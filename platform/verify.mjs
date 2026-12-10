
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, relative, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { command, projectEnvironment } from "./command.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { executable } from "./download.mjs";
import { defaults } from "./plan.mjs";
import { parsedToml } from "./manifests.mjs";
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
  command("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=" + pwd,
    "-e", "POSTGRES_DB=engineering_test", "-p", "127.0.0.1::5432", "postgres:15-alpine"]);
  try {
    const binding = command("docker", ["port", name, "5432/tcp"], {capture: true}).trim();
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error("Database is not bound to loopback");
    for (let index = 0; index < 25; index++) {
      const ready = command("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "engineering_test"], {
        capture: true, accept: [1, 2], timeout: 2_000, result: true,
      });
      if (ready.status === 0) {
        return { name, url: "postgresql://postgres:" + pwd + "@" + binding + "/engineering_test" };
      }
      await setTimeout(1000);
    }
    throw new Error("Disposable database did not become ready");
  } catch (error) {
    try { command("docker", ["stop", name], {timeout: 12_000}); }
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
  const stop = async () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGTERM");
      await setTimeout(500);
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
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
    command("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts",
      "--registry=https://registry.npmjs.org", tool], {cwd: work, env: ci});
    toolEnv.PATH = bin + delimiter + process.env.PATH;
    if (!npm) command(join(bin, "corepack"), ["enable", "--install-directory", bin, project.manager], {cwd: work, env: toolEnv});
  }
  const run = (args, options = {}) => command(project.manager, args, {
    ...options, cwd: options.cwd ?? dir, env: {...toolEnv, ...options.env},
  });
  const actual = run(["--version"], {capture: true}).trim();
  if (project.managerVersion && actual !== project.managerVersion.split("+")[0]) {
    throw new Error("Selected " + project.manager + " version differs from the plan");
  }
  const severity = project.severity;
  switch (project.manager) {
    case "npm":
      run(["audit", "--include=dev", "--audit-level=" + severity]);
      run(["ci", "--no-audit", "--no-fund"], {env: environment});
      break;
    case "pnpm":
      run(["audit", "--audit-level", severity]);
      run(["install", "--frozen-lockfile"], {env: environment});
      break;
    case "yarn": {
      const classic = actual.startsWith("1.");
      const install = classic ? "--frozen-lockfile" : "--immutable";
      if (classic) {
        const output = run(["audit", "--json"], {capture: true, accept: Array.from({length: 31}, (_, i) => i + 1)});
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
        run(["install", install, "--mode=skip-build"]);
        run(["npm", "audit", "--all", "--recursive", "--severity", severity], {
          env: {YARN_NPM_AUDIT_EXCLUDE: "", YARN_NPM_AUDIT_IGNORE_ADVISORIES: ""},
        });
      }
      run(["install", install], {env: environment});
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
        command("docker", ["exec", "-i", pg.name, "psql", "-U", "postgres", "-d", "engineering_test", "-v", "ON_ERROR_STOP=1"], {cwd: dir, input: readFileSync(fixture, "utf8")});
      }
      run(["run", "db:migrate"], {env: {...environment, DATABASE_ADMIN_URL: pg.url}});
      testEnv.TEST_DATABASE_URL = pg.url;
      testEnv.DATABASE_URL = pg.url;
    }
    const members = [project, ...project.workspaceTests];
    for (const [index, member] of members.entries()) {
      const cwd = resolve(root, member.dir);
      const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      const scripts = manifest.scripts ?? {};
      for (const name of nodeScripts) if (scripts[name]) run(["run", name], {cwd, env: environment});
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
        const output = run(["run", "test"], {
          cwd, capture: true, showOutputOnFailure: true, env: { ...testEnv, NODE_OPTIONS: "--test-reporter=tap" },
        });
        counted = fromTap(output);
      } else {
        const file = join(work, "node-report-" + index + ".json");
        const opts = kind === "vitest" ? ["--reporter=json", "--outputFile=" + file] : ["--json", "--outputFile=" + file];
        let testError;
        try {
          run(["run", "test", ...(project.manager === "npm" ? ["--"] : []), ...opts], {cwd, env: testEnv});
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
      if (pg) command("docker", ["stop", pg.name], {timeout: 12_000, accept: [1]});
    }
  }
}

function pinnedRequirements(path) {
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const item = line.replace(/\s+#.*$/, "").trim();
    if (item && !item.startsWith("#") && !/^[\w.-]+(?:\[[\w,.-]+\])?==[0-9][^ *<>=~!;]*(?:\s*;.*)?$/.test(item)) {
      throw new Error("Requirements must pin each dependency or use uv.lock: " + basename(path));
    }
  }
}
async function verifyPython(project, dir, work, environment) {
  const tools = join(work, "tool-env");
  const runtime = join(work, "runtime");
  command("python", ["-m", "venv", tools], {cwd: dir});
  const tool = name => join(tools, "bin", name);
  command(tool("python"), ["-m", "pip", "install", "--no-deps", "pip==" + versions.pip], {cwd: dir});
  command(tool("python"), ["-m", "pip", "install", "ruff==" + versions.ruff, "bandit==" + versions.bandit,
    "pip-audit==" + versions.pipAudit, ...(project.manager === "uv" ? ["uv==" + versions.uv] : [])], {cwd: dir});
  const python = join(runtime, "bin", "python");
  if (project.manager === "uv") {
    const interpreter = command("python", ["-I", "-c", "import sys; print(sys.executable)"], {cwd: work, capture: true}).trim();
    command(tool("uv"), ["sync", "--locked", "--no-python-downloads", "--python", interpreter,
      ...(project.members.length ? ["--all-packages"] : [])], {cwd: dir, env: {...environment, UV_PROJECT_ENVIRONMENT: runtime}});
  } else {
    command("python", ["-m", "venv", runtime], {cwd: dir});
    command(python, ["-m", "pip", "install", "--no-deps", "pip==" + versions.pip], {cwd: dir});
    const names = ["requirements.txt", "requirements-dev.txt"].filter(name => existsSync(join(dir, name)));
    for (const name of names) pinnedRequirements(join(dir, name));
    if (names.length) command(python, ["-I", "-m", "pip", "install", "--no-deps", ...names.flatMap(name => ["-r", name])], {cwd: dir, env: environment});
    const manifest = join(dir, "pyproject.toml");
    const metadata = existsSync(manifest) ? parsedToml(readFileSync(manifest, "utf8"), manifest) : {};
    if (existsSync(join(dir, "setup.py")) || metadata["build-system"] || metadata.project) {
      if (!names.length) throw new Error("Packaged Python projects must lock their build and runtime dependencies");
      command(python, ["-I", "-m", "pip", "install", "--no-build-isolation", "--no-deps", "."], {cwd: dir, env: environment});
    }
  }
  command(python, ["-I", "-c", "import sys; sys.exit(sys.prefix == sys.base_prefix)"], {cwd: work});
  if (project.mode === "required" && project.manager === "pip") {
    const installed = command(python, ["-c", "import importlib.util; print(importlib.util.find_spec('pytest') is not None)"], {
      cwd: dir, capture: true,
    }).trim();
    if (installed === "False") command(python, ["-m", "pip", "install", "pytest==" + versions.pytest], {cwd: dir});
  }
  if (project.manager === "pip") command(python, ["-I", "-m", "pip", "check"], {cwd: work});
  const paths = JSON.parse(command(python, ["-I", "-c",
    "import json,sysconfig; print(json.dumps([sysconfig.get_path(key) for key in ('purelib','platlib')]))"],
  {cwd: work, capture: true}));
  command(tool("pip-audit"), ["--strict", ...[...new Set(paths)].flatMap(site => ["--path", site])], {cwd: work});
  command(tool("ruff"), ["check", "."], {cwd: dir});
  command(tool("bandit"), ["-q", "-r", ".", "--exclude", "./node_modules,./.venv", "--severity-level", "medium"], {cwd: dir});
  command(python, ["-m", "compileall", "-q", "."], {cwd: dir});
  if (project.mode !== "required") return;
  const locations = [project.dir, ...project.members];
  for (const [index, location] of locations.entries()) {
    const cwd = resolve(process.cwd(), location);
    if (index === 0 && locations.length > 1 && !existsSync(join(cwd, "tests"))) continue;
    const report = join(work, "pytest-" + index + ".xml");
    command(python, ["-m", "pytest", "-q", "--junitxml", report], {cwd, env: environment});
    verifyEvidence(fromJUnit([readFileSync(report, "utf8")]), project.allowSkipped);
  }
}

export function validateOsvReport(data, status) {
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
  return affected;
}

async function osv(project, work, dir, manifests) {
  if (manifests.length === 0) throw new Error("No dependency inventory for " + project.stack);
  const bin = await executable("osv-scanner", work);
  const config = join(work, "osv-scanner.toml");
  writeFileSync(config, "# Engineering CI defaults\n", {mode: 0o600});
  const {stdout, status} = command(bin, ["scan", "source", "--config=" + config, "--format=json",
    ...manifests.map(file => "--lockfile=" + file)], {cwd: dir, capture: true, accept: [1], result: true});
  const affected = validateOsvReport(stdout, status);
  if (affected.length) {
    for (const item of affected.slice(0, 100)) console.error("Dependency advisory: " + JSON.stringify(item));
    throw new Error("OSV found " + affected.length + " advisory entries for " + project.stack + " dependencies");
  }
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
      const started = Date.now() - 1000;
      command("bash", ["./gradlew", "--no-daemon", "--console=plain", "--init-script", init, "clean", "build",
        ...(project.mode === "none" ? ["-x", "test"] : [])], {cwd, env: environment, timeout: 1_200_000});
      if (project.mode === "required") jvmEvidence(project, root, started, "gradle");
      break;
    }
    case "maven": {
      if (!existsSync(join(cwd, "mvnw"))) throw new Error("A checked-in Maven wrapper is required");
      await osv(project, work, cwd, project.manifests);
      const started = Date.now() - 1000;
      command("bash", ["./mvnw", "--batch-mode", "clean", "verify",
        ...(project.mode === "none" ? ["-DskipTests", "-DskipITs"] : [])], {cwd, env: environment, timeout: 1_200_000});
      if (project.mode === "required") jvmEvidence(project, root, started, "maven");
      break;
    }
    case "go": {
      const verify = (args, opts = {}) => command("go", args, {...opts, cwd, env: {...opts.env, GOFLAGS: "-mod=readonly", GOTOOLCHAIN: "local", GOWORK: project.workspace ? resolve(root, project.workspace) : "off"}});
      verify(["run", "golang.org/x/vuln/cmd/govulncheck@v" + versions.goVuln, "./..."]);
      verify(["vet", "./..."], {env: environment});
      if (project.mode === "required") verifyEvidence(fromGo(verify(["test", "-count=1", "-json", "./..."], {capture: true, showOutputOnFailure: true, env: environment})), project.allowSkipped);
      verify(["build", "./..."], {env: environment});
      break;
    }
    case "rust": {
      const rust = "+" + project.version;
      await osv(project, work, cwd, ["Cargo.lock"]);
      const components = [...new Set(["rustfmt", "clippy", ...project.components])];
      command("rustup", ["toolchain", "install", project.version, "--profile", "minimal", "--component", components.join(","),
        ...(project.targets.length ? ["--target", project.targets.join(",")] : [])], {cwd});
      command("cargo", [rust, "fmt", "--all", "--", "--check"], {cwd});
      command("cargo", [rust, "clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"], {cwd, env: environment});
      if (project.mode === "required") verifyEvidence(fromRust(command("cargo", [rust, "test", "--workspace", "--locked"], {
        cwd, capture: true, showOutputOnFailure: true, env: environment,
      })), project.allowSkipped);
      break;
    }
    case "docker": {
      const tag = "local/engineering-" + project.id + ":verification";
      command("docker", ["build", "--pull", "--tag", tag, "."], {cwd});
      const trivy = await executable("trivy", work);
      const levels = project.severity === "critical" ? "CRITICAL,UNKNOWN" :
        project.severity === "moderate" ? "MEDIUM,HIGH,CRITICAL,UNKNOWN" : "HIGH,CRITICAL,UNKNOWN";
      try {
        command(trivy, ["image", "--config", "", "--scanners", "vuln,secret", "--ignorefile", "/dev/null",
          "--secret-config", "", "--severity", levels, "--exit-code", "1", "--exit-on-eol", "1", tag], {cwd: work});
      } finally {
        command("docker", ["image", "rm", tag], {cwd: work, timeout: 12_000, accept: [1]});
      }
      break;
    }
    default: throw new Error("Unknown planned stack");
  }
}

export async function verifyProject(project) {
  const tmp = mkdtempSync(join(tmpdir(), "engineering-verify-"));
  try {
    if (project.mode === "none") console.log("Tests explicitly exempted: " + project.reason.replace(/[\r\n]+/g, " "));
    await verifier(project, process.cwd(), tmp, publicEnvironment(process.env.CI_PUBLIC_ENV_JSON));
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
}
