
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { command, projectEnvironment, stopProcessGroup } from "./command.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { executable } from "./download.mjs";
import { defaults, validateProject } from "./model.mjs";
import { parsedToml, wrapperProperties } from "./manifests.mjs";
import { parse as parseYaml } from "yaml";
import { publicEnvironment } from "./environment.mjs";
import { fromGo, fromJsJson, fromJUnit, fromRust, fromTap, verifyEvidence } from "./reports.mjs";

const versions = defaults.versions;
const dependencySeverities = ["unknown", "low", "moderate", "medium", "high", "critical"];
const fromSeverity = (value) => dependencySeverities.indexOf(value.toLowerCase());
const nodeScripts = ["lint", "typecheck", "build"];
const ci = { CI: "true", npm_config_engine_strict: "true" };

function reportFiles(dir, accepts, since = 0) {
  const results = [];
  if (!existsSync(dir)) return results;
  const pending = [dir];
  while (pending.length) {
    const source = pending.pop();
    for (const file of readdirSync(source, {withFileTypes: true})) {
      if (file.isSymbolicLink()) continue;
      const path = join(source, file.name);
      if (file.isDirectory() && ![".git", ".next", "node_modules", ".venv"].includes(file.name)) pending.push(path);
      else if (file.isFile() && accepts(path, file.name) && statSync(path).mtimeMs >= since) results.push(path);
    }
  }
  return results;
}

export function testKind(script) {
  if (typeof script !== "string" || /(?:^|\s)--(?:passWithNoTests|allow-no-tests|changed|findRelatedTests|watch(?:All)?)(?=$|\s|=true\b)/i.test(script)) {
    throw new Error("Test command is missing or may skip discovery");
  }
  const tools = new Set([...script.matchAll(/(?:^|[;&|])\s*(?:(?:env|cross-env|npx|pnpm\s+exec|yarn\s+exec)\s+)?(?:[A-Za-z_]\w*=\S+\s+)*(?:(vitest|jest)(?=\s|$)|(node)\s+--test(?=\s|$))/g)]
    .map(match => match[1] ?? match[2]));
  if (tools.size === 1) return [...tools][0];
  throw new Error("Unsupported test reporter; use node --test, Vitest, Jest, or a documented test exemption");
}

async function startPostgres() {
  const name = "engineering-test-pg-" + process.pid;
  const pwd = "ci-postgres-only";
  await command("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=" + pwd,
    "-e", "POSTGRES_DB=engineering_test", "-p", "127.0.0.1::5432", "postgres:15-alpine@sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c"]);
  try {
    const binding = (await command("docker", ["port", name, "5432/tcp"], {capture: true, timeout: 5_000})).trim();
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error("Database is not bound to loopback");
    for (let index = 0; index < 25; index++) {
      const ready = await command("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "engineering_test"], {
        capture: true, accept: [1, 2], timeout: 2_000, result: true,
      });
      if (ready.status === 0) {
        return { name, url: "postgresql://postgres:" + pwd + "@" + binding + "/engineering_test" };
      }
      await setTimeout(1000);
    }
    throw new Error("Disposable database did not become ready");
  } catch (error) {
    try { await command("docker", ["stop", name], {timeout: 12_000}); }
    catch { console.warn("Could not stop disposable PostgreSQL"); }
    throw error;
  }
}

async function startTestServer(dir, env, manager, toolEnv) {
  const socket = createServer();
  await new Promise((ready, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ready));
  const port = socket.address().port;
  await new Promise((ready, fail) => socket.close(err => err ? fail(err) : ready()));
  const url = "http://127.0.0.1:" + port;
  const child = spawn(manager, ["run", "ci:serve"], {
    cwd: dir, detached: true, stdio: "inherit",
    env: projectEnvironment({...toolEnv, ...env, PORT: String(port), HOSTNAME: "127.0.0.1"}),
  });
  let startError;
  child.once("error", error => { startError = error; });
  const stop = () => stopProcessGroup(child);
  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (startError || child.exitCode !== null || child.signalCode !== null) throw new Error("Disposable app process exited before readiness");
      try {
        const response = await fetch(url + "/api/health", {signal: AbortSignal.timeout(2000), redirect: "error"});
        await response.body?.cancel();
        if (response.ok) return {url, stop};
      } catch {
        // The app may still be starting.
      }
      await setTimeout(1000);
    }
    throw new Error("Disposable app did not report healthy");
  } catch (error) {
    try { await stop(); } catch { console.warn("Could not stop disposable app"); }
    throw error;
  }
}

async function verifyNode(project, root, work, environment) {
  const dir = resolve(root, project.dir);
  const toolEnv = {...ci};
  const npm = project.manager === "npm";
  if (!npm || project.managerVersion) {
    const prefix = join(work, "node-tools");
    const bin = join(prefix, "bin");
    const tool = npm ? "npm@" + project.managerVersion.split("+")[0] : "corepack@" + versions.corepack;
    await command("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts",
      "--registry=https://registry.npmjs.org", tool], {cwd: work, env: ci});
    toolEnv.PATH = bin + delimiter + process.env.PATH;
    if (!npm) await command(join(bin, "corepack"), ["enable", "--install-directory", bin, project.manager], {cwd: work, env: toolEnv});
  }
  const run = (args, options = {}) => command(project.manager, args, {
    ...options, cwd: options.cwd ?? dir, env: {...toolEnv, ...options.env},
  });
  const actual = (await run(["--version"], {capture: true})).trim();
  if (project.managerVersion && actual !== project.managerVersion.split("+")[0]) {
    throw new Error("Selected " + project.manager + " version differs from the plan");
  }
  const severity = project.severity;
  switch (project.manager) {
    case "npm":
      await run(["audit", "--include=dev", "--audit-level=" + severity]);
      await run(["ci", "--no-audit", "--no-fund"], {env: environment});
      break;
    case "pnpm":
      await run(["audit", "--audit-level", severity]);
      await run(["install", "--frozen-lockfile"], {env: environment});
      break;
    case "yarn": {
      const classic = actual.startsWith("1.");
      const install = classic ? "--frozen-lockfile" : "--immutable";
      if (classic) {
        const output = await run(["audit", "--json"], {capture: true, accept: Array.from({length: 31}, (_, i) => i + 1)});
        const messages = output.trim().split("\n").map(row => JSON.parse(row));
        const result = messages.find(message => message.type === "auditSummary")?.data?.vulnerabilities;
        if (!result || messages.some(message => message.type === "error") ||
            !["info", "low", "moderate", "high", "critical"].every(level => Number.isSafeInteger(result[level]) && result[level] >= 0)) {
          throw new Error("Yarn returned no usable advisory report");
        }
        if (Object.entries(result).some(([level, count]) =>
            count > 0 && (level !== "info" && fromSeverity(level) <= 0 || fromSeverity(level) >= fromSeverity(severity)))) {
          throw new Error("Yarn dependency advisories exceed the configured severity");
        }
      } else {
        for (let directory = dir;; directory = dirname(directory)) {
          const file = join(directory, ".yarnrc.yml");
          if (existsSync(file)) {
            const config = parseYaml(readFileSync(file, "utf8"), {maxAliasCount: 16});
            if (["npmAuditExcludePackages", "npmAuditIgnoreAdvisories"].some(key => config?.[key]?.length)) {
              throw new Error("Project Yarn settings cannot suppress pipeline security findings");
            }
          }
          if (directory === root || dirname(directory) === directory) break;
        }
        await run(["install", install, "--mode=skip-build"]);
        await run(["npm", "audit", "--all", "--recursive", "--severity", severity], {
          env: {YARN_NPM_AUDIT_REGISTRY: "https://registry.npmjs.org"},
        });
      }
      await run(["install", install], {env: environment});
      break;
    }
    default: throw new Error("Unsupported package manager");
  }

  let pg, server;
  const testEnv = {...environment};
  try {
    if (project.integration === "postgres" && [project, ...project.workspaceTests].some(member => member.mode === "required")) {
      const rootScripts = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {};
      if (!rootScripts["db:migrate"]) throw new Error("PostgreSQL profile requires db:migrate");
      pg = await startPostgres();
      const fixture = join(dir, ".engineering-ci-db.sql");
      if (existsSync(fixture)) {
        if (statSync(fixture).size > 1_048_576) throw new Error("PostgreSQL fixture SQL exceeds 1 MiB");
        await command("docker", ["exec", "-i", pg.name, "psql", "-U", "postgres", "-d", "engineering_test", "-v", "ON_ERROR_STOP=1"], {cwd: dir, input: readFileSync(fixture, "utf8")});
      }
      await run(["run", "db:migrate"], {env: {...environment, DATABASE_ADMIN_URL: pg.url}});
      testEnv.TEST_DATABASE_URL = pg.url;
      testEnv.DATABASE_URL = pg.url;
    }
    const members = [project, ...project.workspaceTests];
    for (const [index, member] of members.entries()) {
      const cwd = resolve(root, member.dir);
      const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      const scripts = manifest.scripts ?? {};
      for (const name of nodeScripts) if (scripts[name]) await run(["run", name], {cwd, env: environment});
      if (index === 0 && pg && scripts["ci:serve"]) {
        server = await startTestServer(cwd, testEnv, project.manager, toolEnv);
        testEnv.TEST_APP_BASE_URL = server.url;
      }
      if (!scripts.test && member.mode === "required" && member.testRequired) {
        throw new Error("Required Node test script is missing in " + member.dir);
      }
      if (!scripts.test || member.mode === "none") {
        if (index > 0 && member.mode === "none") {
          console.log("Tests explicitly exempted for " + member.dir + ": " + member.reason.replace(/[\r\n]+/g, " "));
        }
        continue;
      }
      const kind = testKind(scripts.test);
      let counted;
      if (kind === "node") {
        const output = await run(["run", "test"], {
          cwd, capture: true, showOutputOnFailure: true, env: { ...testEnv, NODE_OPTIONS: "--test-reporter=tap" },
        });
        counted = fromTap(output);
      } else {
        const file = join(work, "node-report-" + index + ".json");
        const opts = kind === "vitest" ? ["--reporter=json", "--outputFile=" + file] : ["--json", "--outputFile=" + file];
        let testError;
        try {
          await run(["run", "test", ...(project.manager === "npm" ? ["--"] : []), ...opts], {cwd, env: testEnv});
        } catch (error) {
          testError = error;
          if (!existsSync(file)) throw testError;
        }
        const report = readFileSync(file, "utf8");
        if (testError) {
          let suites;
          try { suites = JSON.parse(report).testResults; } catch { throw testError; }
          for (const suite of suites ?? []) {
            for (const test of suite.assertionResults ?? []) {
              if (test.status === "failed") console.error("Failed test: " + JSON.stringify(test.fullName ?? test.title));
            }
          }
          throw testError;
        }
        counted = fromJsJson(report);
      }
      verifyEvidence(counted, member.allowSkipped);
    }
  } finally {
    try {
      await server?.stop();
    } finally {
      if (pg) await command("docker", ["stop", pg.name], {timeout: 12_000, accept: [1]});
    }
  }
}

function pinnedRequirements(path, root, active = new Set()) {
  const actual = realpathSync(path);
  const rel = relative(root, actual);
  if (isAbsolute(rel) || rel.startsWith("..") || active.has(actual) || active.size >= 16 || statSync(actual).size > 1_048_576) {
    throw new Error("Unsupported requirements inclusion: " + basename(path));
  }
  active.add(actual);
  const source = readFileSync(actual, "utf8").replace(/\\\r?\n[ \t]*/g, " ");
  for (const line of source.split(/\r?\n/)) {
    const item = line.replace(/\s+#.*$/, "").trim();
    if (!item || item.startsWith("#")) continue;
    const include = item.match(/^(?:-r\s*|--requirement[=\s]+)([A-Za-z0-9_.\/-]+)$/);
    if (include) {
      pinnedRequirements(resolve(dirname(actual), include[1]), root, active);
      continue;
    }
    const spec = item.replace(/\s+--hash=sha256:[a-f0-9]{64}\b/gi, "");
    if (!/^[\w.-]+(?:\[[\w,.-]+\])?==[0-9][^ *<>=~!;]*(?:\s*;[^\r\n]+)?$/.test(spec)) {
      throw new Error("Requirements must pin each dependency or use uv.lock: " + basename(actual));
    }
  }
  active.delete(actual);
}

async function verifyPython(project, dir, work, environment) {
  const tools = join(work, "tool-env");
  const runtime = join(work, "runtime");
  await command("python", ["-I", "-m", "venv", tools], {cwd: work});
  const tool = name => join(tools, "bin", name);
  const toolsLock = fileURLToPath(new URL("./python-tools.lock", import.meta.url));
  await command(tool("python"), ["-I", "-m", "pip", "install", "--require-hashes", "--only-binary=:all:",
    "-r", toolsLock], {cwd: work});
  const python = join(runtime, "bin", "python");
  let inspectedLock = false;
  async function auditRequirements(files) {
    await command(tool("pip-audit"), ["--strict", "--disable-pip", "--no-deps",
      ...files.flatMap(file => ["-r", file])], {cwd: work});
    inspectedLock = true;
  }
  if (project.manager === "uv") {
    const interpreter = (await command("python", ["-I", "-c", "import sys; print(sys.executable)"], {cwd: work, capture: true})).trim();
    const requirements = join(work, "uv-requirements.txt");
    const members = project.members.length ? ["--all-packages"] : [];
    await command(tool("uv"), ["export", "--locked", "--no-python-downloads", "--python", interpreter,
      "--no-emit-workspace", "--no-hashes", "--output-file", requirements, ...members], {cwd: dir});
    await auditRequirements([requirements]);
    await command(tool("uv"), ["sync", "--locked", "--no-python-downloads", "--python", interpreter,
      ...members], {cwd: dir, env: {...environment, UV_PROJECT_ENVIRONMENT: runtime}});
  } else {
    await command("python", ["-I", "-m", "venv", runtime], {cwd: work});
    await command(python, ["-m", "pip", "install", "--no-deps", "pip==" + versions.pip], {cwd: dir});
    const names = ["requirements.txt", "requirements-dev.txt"].filter(name => existsSync(join(dir, name)));
    for (const name of names) pinnedRequirements(join(dir, name), realpathSync(dir));
    if (names.length) {
      await auditRequirements(names.map(name => join(dir, name)));
      await command(python, ["-I", "-m", "pip", "install", "--no-deps", "--only-binary=:all:",
        ...names.flatMap(name => ["-r", name])], {cwd: dir, env: environment});
    }
    const manifest = join(dir, "pyproject.toml");
    const metadata = existsSync(manifest) ? parsedToml(readFileSync(manifest, "utf8"), manifest) : {};
    if (existsSync(join(dir, "setup.py")) || metadata["build-system"] || metadata.project) {
      if (!names.length) throw new Error("Packaged Python projects must lock their build and runtime dependencies");
      await command(python, ["-I", "-m", "pip", "install", "--no-build-isolation", "--no-deps", "."], {cwd: dir, env: environment});
    }
  }
  await command(python, ["-I", "-c", "import sys; sys.exit(sys.prefix == sys.base_prefix)"], {cwd: work});
  if (project.mode === "required" && project.manager === "pip") {
    const installed = (await command(python, ["-I", "-c", "import importlib.util; print(importlib.util.find_spec('pytest') is not None)"], {
      cwd: work, capture: true,
    })).trim();
    if (installed === "False") {
      if (project.lock || existsSync(join(dir, "requirements-dev.txt"))) {
        throw new Error("Include pytest in the locked project test requirements");
      }
      const testLock = fileURLToPath(new URL("./python-test-tools.lock", import.meta.url));
      await command(python, ["-I", "-m", "pip", "install", "--require-hashes", "--only-binary=:all:",
        "-r", testLock], {cwd: work});
    }
  }
  if (project.manager === "pip") await command(python, ["-I", "-m", "pip", "check"], {cwd: work});
  const paths = JSON.parse(await command(python, ["-I", "-c",
    "import json,sysconfig; print(json.dumps([sysconfig.get_path(key) for key in ('purelib','platlib')]))"],
  {cwd: work, capture: true}));
  if (!inspectedLock) {
    await command(tool("pip-audit"), ["--strict", ...[...new Set(paths)].flatMap(site => ["--path", site])], {cwd: work});
  }
  await command(tool("ruff"), ["check", "."], {cwd: dir});
  await command(tool("bandit"), ["-q", "-r", ".", "--exclude", "./node_modules,./.venv", "--severity-level", "medium"], {cwd: dir});
  await command(python, ["-m", "compileall", "-q", "."], {cwd: dir});
  if (project.mode !== "required") return;
  const locations = [project.dir, ...project.members];
  for (const [index, location] of locations.entries()) {
    const cwd = resolve(process.cwd(), location);
    if (index === 0 && locations.length > 1 && !existsSync(join(cwd, "tests"))) continue;
    const report = join(work, "pytest-" + index + ".xml");
    const scope = index === 0 && locations.length > 1 ? ["tests"] : [];
    await command(python, ["-m", "pytest", "-q", "--junitxml", report, ...scope], {cwd, env: environment});
    verifyEvidence(fromJUnit([readFileSync(report, "utf8")]), project.allowSkipped);
  }
}

export function validateOsvReport(data, status, dir = ".", expected = []) {
  const report = JSON.parse(data);
  if (!Array.isArray(report?.results)) throw new Error("OSV returned no usable dependency report");
  const affected = report.results.flatMap(result => {
    if (typeof result?.source?.path !== "string" || !Array.isArray(result?.packages)) {
      throw new Error("OSV returned an incomplete dependency report");
    }
    return result.packages.flatMap(entry => {
      const {package: pkg, vulnerabilities = []} = entry ?? {};
      if (!pkg || typeof pkg.name !== "string" || typeof pkg.version !== "string" ||
          !Array.isArray(vulnerabilities) || vulnerabilities.some(item => typeof item?.id !== "string" || !item.id)) {
        throw new Error("OSV returned malformed advisory data");
      }
      return vulnerabilities.map(({id}) => ({dependency: pkg.name, version: pkg.version, advisory: id}));
    });
  });
  if (status === 1 && !affected.length) throw new Error("OSV failed without a usable advisory report");
  const sources = new Set(report.results.map(result => resolve(dir, result.source.path)));
  for (const file of expected) {
    if (!sources.has(resolve(dir, file))) throw new Error("OSV did not return a dependency inventory for " + file);
  }
  return affected;
}

async function osv(project, work, dir, manifests, sbom = false) {
  if (manifests.length === 0) throw new Error("No dependency inventory for " + project.stack);
  const bin = await executable("osv-scanner", work);
  const config = join(work, "osv-scanner.toml");
  writeFileSync(config, "# Engineering CI defaults\n", {mode: 0o600});
  const {stdout, status} = await command(bin, ["scan", "source", "--config=" + config, "--format=json", "--all-packages",
    ...manifests.map(file => (sbom ? "--sbom=" : "--lockfile=") + file)], {cwd: dir, capture: true, accept: [1], result: true});
  const expected = sbom ? manifests : manifests.filter(file => {
    const source = readFileSync(resolve(dir, file), "utf8");
    if (project.stack === "gradle") return /^[^#\s][^=\r\n]*:[^=\r\n]+=/m.test(source);
    if (project.stack === "rust") return /^source\s*=\s*"registry\+/m.test(source);
    return false;
  });
  const affected = validateOsvReport(stdout, status, dir, expected);
  if (affected.length) {
    for (const item of affected.slice(0, 100)) console.error("Dependency advisory: " + JSON.stringify(item));
    throw new Error("OSV found " + affected.length + " advisory entries for " + project.stack + " dependencies");
  }
}

export function mavenComponents(tree) {
  const components = new Map();
  function visit(node, root = false) {
    if (!node || ![node.groupId, node.artifactId, node.version].every(field => typeof field === "string" && field)) {
      throw new Error("Maven returned invalid dependency coordinates");
    }
    if (!root) {
      const {groupId: group, artifactId: name, version} = node;
      const purl = "pkg:maven/" + [group, name].map(encodeURIComponent).join("/") + "@" + encodeURIComponent(version);
      components.set(purl, {type: "library", group, name, version, purl});
    }
    const {children = []} = node;
    if (!Array.isArray(children)) throw new Error("Maven returned an invalid dependency tree");
    for (const child of children) visit(child);
  }
  visit(tree, true);
  return [...components.values()];
}

async function auditMaven(project, work, cwd, root) {
  const file = "target/engineering-ci-" + process.pid + "/dependencies.json";
  await command("bash", ["./mvnw", "--batch-mode",
    "org.apache.maven.plugins:maven-dependency-plugin:3.9.0:tree",
    "-DoutputType=json", "-DoutputFile=" + file, "-DappendOutput=false",
  ], {cwd, timeout: 480_000});
  const components = new Map();
  for (const member of project.members) {
    const path = resolve(root, member, file);
    if (!existsSync(path)) throw new Error("Missing resolved Maven dependency inventory for " + member);
    const tree = JSON.parse(readFileSync(path, "utf8"));
    for (const component of mavenComponents(tree)) components.set(component.purl, component);
  }
  if (!components.size) return;
  const sbom = join(work, "maven.cdx.json");
  writeFileSync(sbom, JSON.stringify({bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
    components: [...components.values()]}), {mode: 0o600});
  await osv(project, work, cwd, [sbom], true);
}

function jvmEvidence(project, root, started, stack) {
  const jvmDirectory = stack === "gradle" ? "build/test-results" : "target";
  const members = project.members.map(member => resolve(root, member));
  let tested = 0;
  let skips = 0;
  for (const member of members) {
    const reports = reportFiles(join(member, jvmDirectory), (path, name) =>
      (stack === "gradle" || /[/\\](?:surefire|failsafe)-reports[/\\]/.test(path)) && /^TEST-.+\.xml$/.test(name), started);
    if (reports.length === 0) {
      if (existsSync(join(member, "src/test")) || existsSync(join(member, "src/integrationTest"))) {
        throw new Error("Missing current JVM test reports in " + relative(root, member));
      }
      continue;
    }
    const evidence = fromJUnit(reports.map(file => readFileSync(file, "utf8")));
    verifyEvidence(evidence, project.allowSkipped);
    tested += evidence.tests;
    skips += evidence.skips;
  }
  verifyEvidence({tests: tested, skips, failures: 0}, project.allowSkipped);
}

async function verifier(project, root, work, environment) {
  const cwd = resolve(root, project.dir);
  switch (project.stack) {
    case "node": return verifyNode(project, root, work, environment);
    case "python": return verifyPython(project, cwd, work, environment);
    case "gradle": {
      wrapperProperties(readFileSync(join(cwd, "gradle", "wrapper", "gradle-wrapper.properties"), "utf8"));
      const locked = new Set(project.lockFiles);
      for (const member of project.members) {
        const location = resolve(root, member);
        if (["build.gradle", "build.gradle.kts"].some(name => existsSync(join(location, name))) &&
            !locked.has(relative(cwd, join(location, "gradle.lockfile")).replaceAll("\\", "/"))) {
          throw new Error("Missing Gradle dependency lock in " + member);
        }
      }
      await osv(project, work, cwd, project.lockFiles);
      const init = join(work, "dependency-locking.gradle");
      writeFileSync(init, "gradle.projectsEvaluated {\n" +
        "  gradle.rootProject.allprojects { p ->\n" +
        "    p.dependencyLocking.lockAllConfigurations()\n" +
        "    p.dependencyLocking.lockMode = org.gradle.api.artifacts.dsl.LockMode.STRICT\n" +
        "  }\n}\n");
      const started = Date.now();
      await command("bash", ["./gradlew", "--no-daemon", "--console=plain", "--init-script", init, "clean", "build",
        ...(project.mode === "none" ? ["-x", "test"] : [])], {cwd, env: environment, timeout: 1_200_000});
      if (project.mode === "required") jvmEvidence(project, root, started, "gradle");
      break;
    }
    case "maven": {
      if (!existsSync(join(cwd, "mvnw"))) throw new Error("A checked-in Maven wrapper is required");
      wrapperProperties(readFileSync(join(cwd, ".mvn", "wrapper", "maven-wrapper.properties"), "utf8"));
      await auditMaven(project, work, cwd, root);
      const started = Date.now();
      await command("bash", ["./mvnw", "--batch-mode", "clean", "verify",
        ...(project.mode === "none" ? ["-DskipTests", "-DskipITs"] : [])], {cwd, env: environment, timeout: 1_200_000});
      if (project.mode === "required") jvmEvidence(project, root, started, "maven");
      break;
    }
    case "go": {
      const verify = (args, opts = {}) => command("go", args, {...opts, cwd, env: {...opts.env, GOFLAGS: "-mod=readonly", GOTOOLCHAIN: "local", GOWORK: project.workspace ? resolve(root, project.workspace) : "off"}});
      await verify(["run", "golang.org/x/vuln/cmd/govulncheck@v" + versions.goVuln, "./..."]);
      await verify(["vet", "./..."], {env: environment});
      if (project.mode === "required") verifyEvidence(fromGo(await verify(["test", "-count=1", "-json", "./..."], {capture: true, showOutputOnFailure: true, env: environment})), project.allowSkipped);
      await verify(["build", "./..."], {env: environment});
      break;
    }
    case "rust": {
      const rust = "+" + project.version;
      await osv(project, work, cwd, ["Cargo.lock"]);
      const components = [...new Set(["rustfmt", "clippy", ...project.components])];
      await command("rustup", ["toolchain", "install", project.version, "--profile", project.profile, "--component", components.join(","),
        ...(project.targets.length ? ["--target", project.targets.join(",")] : [])], {cwd});
      await command("cargo", [rust, "fmt", "--all", "--", "--check"], {cwd});
      await command("cargo", [rust, "clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"], {cwd, env: environment});
      if (project.mode === "required") verifyEvidence(fromRust(await command("cargo", [rust, "test", "--workspace", "--locked"], {
        cwd, capture: true, showOutputOnFailure: true, env: environment,
      })), project.allowSkipped);
      break;
    }
    case "docker": {
      const tag = "local/engineering-" + project.id + ":verification";
      await command("docker", ["build", "--pull", "--file", join(cwd, "Dockerfile"), "--tag", tag, resolve(root, project.context)], {cwd});
      const trivy = await executable("trivy", work);
      const levels = project.severity === "critical" ? "CRITICAL,UNKNOWN" :
        project.severity === "moderate" ? "MEDIUM,HIGH,CRITICAL,UNKNOWN" : "HIGH,CRITICAL,UNKNOWN";
      try {
        const {stdout, status} = await command(trivy, ["image", "--config", "", "--scanners", "vuln,secret",
          "--ignorefile", "/dev/null", "--secret-config", "", "--format", "json", "--severity", levels,
          "--exit-code", "1", "--exit-on-eol", "1", tag], {cwd: work, capture: true, accept: [1], result: true});
        const report = JSON.parse(stdout);
        if (report?.SchemaVersion !== 2 || (report.Results !== undefined && !Array.isArray(report.Results))) {
          throw new Error("Trivy returned an invalid verification report");
        }
        const results = report.Results ?? [];
        const vulnerabilities = results.flatMap(item => item.Vulnerabilities ?? []);
        const secrets = results.flatMap(item => item.Secrets ?? []);
        for (const item of vulnerabilities.slice(0, 100)) {
          console.error("Container advisory: " + JSON.stringify({id: item.VulnerabilityID, package: item.PkgName}));
        }
        if (status !== 0 || vulnerabilities.length || secrets.length) {
          throw new Error("Container scan failed (" + vulnerabilities.length + " vulnerabilities, " + secrets.length + " secret findings)");
        }
      } finally {
        await command("docker", ["image", "rm", tag], {cwd: work, timeout: 12_000, accept: [1]});
      }
      break;
    }
    default: throw new Error("Unknown planned stack");
  }
}

export async function verifyProject(project) {
  validateProject(project);
  const tmp = mkdtempSync(join(tmpdir(), "engineering-verify-"));
  try {
    if (project.mode === "none") console.log("Tests explicitly exempted: " + project.reason.replace(/[\r\n]+/g, " "));
    await verifier(project, process.cwd(), tmp, publicEnvironment(process.env.CI_PUBLIC_ENV_JSON));
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
}
