
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { command, projectEnvironment } from "./command.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { executable } from "./download.mjs";
import { defaults } from "./plan.mjs";
import { publicEnvironment } from "./environment.mjs";
import { fromGo, fromJsJson, fromJUnit, fromRust, fromTap, verifyEvidence } from "./reports.mjs";

const versions = defaults.versions;
const dependencySeverities = ["unknown", "low", "moderate", "medium", "high", "critical"];
const fromSeverity = (value) => dependencySeverities.indexOf(value.toLowerCase());
const nodeScripts = ["lint", "typecheck", "build"];
const ci = { CI: "true", npm_config_engine_strict: "true" };

function reportFiles(dir, accepts) {
  const results = [];
  const pending = [dir];
  while (pending.length) {
    const source = pending.pop();
    for (const file of readdirSync(source, {withFileTypes: true})) {
      if (file.isSymbolicLink()) continue;
      const path = join(source, file.name);
      if (file.isDirectory() && ![".git", ".next", "node_modules", ".venv"].includes(file.name)) pending.push(path);
      else if (file.isFile() && accepts(path, file.name)) results.push(path);
    }
  }
  return results;
}

function auditOptions(project) {
  return project.severity === "moderate" ? "moderate" : project.severity;
}

function testKind(script) {
  if (!script || /(?:--(?:passWithNoTests|allow-no-tests|changed|findRelatedTests|watch)|pytest\\.skip)/i.test(script)) {
    throw new Error("Test command is missing or may skip discovery");
  }
  if (/(?:^|[;&|]\s*|\s)vitest(?:\s|$)/.test(script)) return "vitest";
  if (/(?:^|[;&|]\s*|\s)jest(?:\s|$)/.test(script)) return "jest";
  if (/(?:^|\s)node\s+--test(?:\s|$)/.test(script)) return "node";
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
        capture: true, accept: [1, 2],
      });
      if (ready.includes("accepting connections")) {
        return { name, url: "postgresql://postgres:" + pwd + "@" + binding + "/engineering_test" };
      }
      await setTimeout(1000);
    }
    throw new Error("Disposable database did not become ready");
  } catch (error) {
    command("docker", ["stop", name], {accept: [1]});
    throw error;
  }
}

async function startTestServer(dir, env, manager) {
  const socket = createServer();
  await new Promise((ready, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ready));
  const port = socket.address().port;
  await new Promise((ready, fail) => socket.close(err => err ? fail(err) : ready()));
  const url = "http://127.0.0.1:" + port;
  const child = spawn(manager, ["run", "ci:serve"], {
    cwd: dir, detached: true, stdio: "inherit",
    env: projectEnvironment({...ci, ...env, PORT: String(port), HOSTNAME: "127.0.0.1"}),
  });
  let startError;
  child.once("error", error => { startError = error; });
  const stop = () => {
    if (!child.pid || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  try {
    for (let attempt = 0; attempt < 45; attempt++) {
      if (startError || child.exitCode !== null) throw new Error("Disposable app process exited before readiness");
      try {
        const response = await fetch(url + "/api/health", {signal: AbortSignal.timeout(2000), redirect: "error"});
        if (response.ok) return {url, stop};
      } catch {
        // The app may still be starting.
      }
      await setTimeout(1000);
    }
    throw new Error("Disposable app did not report healthy");
  } catch (error) {
    stop();
    throw error;
  }
}

async function verifyNode(project, root, work, environment) {
  const dir = resolve(root, project.dir);
  const run = (args, options = {}) => command(project.manager, args, {
    ...options, cwd: options.cwd ?? dir, env: {...ci, ...options.env},
  });
  if (project.manager !== "npm") {
    command("npm", ["install", "--global", "corepack@" + versions.corepack], {cwd: dir, env: ci});
    command("corepack", ["enable", project.manager], {cwd: dir, env: ci});
  } else if (project.managerVersion) {
    command("npm", ["install", "--global", "npm@" + project.managerVersion], {cwd: dir, env: ci});
  }
  let yarnClassic = false;
  const severity = auditOptions(project);
  switch (project.manager) {
    case "npm":
      run(["ci", "--no-audit", "--no-fund"], {env: environment});
      run(["audit", "--audit-level=" + severity]);
      break;
    case "pnpm":
      run(["install", "--frozen-lockfile"], {env: environment});
      run(["audit", "--audit-level", severity]);
      break;
    case "yarn":
      yarnClassic = run(["--version"], {capture: true}).trim().startsWith("1.");
      run(["install", yarnClassic ? "--frozen-lockfile" : "--immutable"], {env: environment});
      if (!yarnClassic) {
        run(["npm", "audit", "--all", "--recursive", "--severity", severity]);
      } else {
        const output = run(["audit", "--json"], {capture: true, accept: Array.from({length: 31}, (_, i) => i + 1)});
        const messages = output.trim().split("\n").map(row => JSON.parse(row));
        const result = messages.find(message => message.type === "auditSummary")?.data?.vulnerabilities;
        if (!result || messages.some(message => message.type === "error")) throw new Error("Yarn returned no usable advisory report");
        if (Object.entries(result).some(([level, count]) => fromSeverity(level) >= fromSeverity(severity) && count > 0)) {
          throw new Error("Yarn dependency advisories exceed the configured severity");
        }
      }
      break;
    default: throw new Error("Unsupported package manager");
  }

  let pg, server;
  const testEnv = {...environment};
  try {
    if (project.integration === "postgres") {
      const rootScripts = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {};
      if (!rootScripts["db:migrate"]) throw new Error("PostgreSQL profile requires db:migrate");
      pg = await startPostgres();
      const fixture = join(dir, ".engineering-ci-db.sql");
      if (existsSync(fixture)) {
        command("docker", ["exec", "-i", pg.name, "psql", "-U", "postgres", "-d", "engineering_test", "-v", "ON_ERROR_STOP=1"], {cwd: dir, input: readFileSync(fixture, "utf8")});
      }
      run(["run", "db:migrate"], {env: {...environment, DATABASE_ADMIN_URL: pg.url}});
      testEnv.TEST_DATABASE_URL = pg.url;
      testEnv.DATABASE_URL = pg.url;
    }
    let total = {tests: 0, skips: 0, failures: 0};
    const members = [project, ...project.workspaceTests];
    for (const [index, member] of members.entries()) {
      const cwd = resolve(root, member.dir);
      const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      const scripts = manifest.scripts ?? {};
      for (const name of nodeScripts) if (scripts[name]) run(["run", name], {cwd, env: environment});
      if (index === 0 && pg && scripts["ci:serve"]) {
        server = await startTestServer(cwd, testEnv, project.manager);
        testEnv.TEST_APP_BASE_URL = server.url;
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
          cwd, capture: true, env: { ...testEnv, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--test-reporter=tap"].filter(Boolean).join(" ") },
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
        counted = fromJsJson(report);
        if (testError) {
          for (const suite of JSON.parse(report).testResults ?? []) {
            for (const test of suite.assertionResults ?? []) {
              if (test.status === "failed") console.error("Failed test: " + JSON.stringify(test.fullName ?? test.title));
            }
          }
          throw testError;
        }
      }
      verifyEvidence(counted, member.allowSkipped);
      total = {tests: total.tests + counted.tests, skips: total.skips + counted.skips, failures: total.failures + counted.failures};
    }
    if (project.mode === "required") verifyEvidence(total, total.skips);
  } finally {
    server?.stop();
    if (pg) command("docker", ["stop", pg.name], {accept: [1]});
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
    command(tool("uv"), ["sync", "--locked"], {cwd: dir, env: { ...environment, UV_PROJECT_ENVIRONMENT: runtime }});
  } else {
    command("python", ["-m", "venv", runtime], {cwd: dir});
    command(python, ["-m", "pip", "install", "--no-deps", "pip==" + versions.pip], {cwd: dir});
    const names = ["requirements.txt", "requirements-dev.txt"].filter(name => existsSync(join(dir, name)));
    for (const name of names) pinnedRequirements(join(dir, name));
    if (names.length) command(python, ["-m", "pip", "install", "--no-deps", ...names.flatMap(name => ["-r", name])], {cwd: dir});
    if (existsSync(join(dir, "pyproject.toml")) &&
        /^\[build-system\]/m.test(readFileSync(join(dir, "pyproject.toml"), "utf8"))) {
      if (!names.length) throw new Error("Packaged Python projects must lock their build and runtime dependencies");
      command(python, ["-m", "pip", "install", "--no-build-isolation", "--no-deps", "."], {cwd: dir, env: environment});
    }
  }
  command(python, ["-c", "import sys; assert sys.prefix != sys.base_prefix"], {cwd: dir});
  if (project.manager === "pip") command(python, ["-m", "pip", "check"], {cwd: dir});
  if (project.mode === "required" && project.manager === "pip") {
    const installed = command(python, ["-c", "import importlib.util; print(importlib.util.find_spec('pytest') is not None)"], {
      cwd: dir, capture: true,
    }).trim();
    if (installed === "False") command(python, ["-m", "pip", "install", "pytest==" + versions.pytest], {cwd: dir});
  }
  const site = command(python, ["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], {cwd: dir, capture: true}).trim();
  command(tool("pip-audit"), ["--strict", "--path", site], {cwd: dir});
  command(tool("ruff"), ["check", "."], {cwd: dir});
  command(tool("bandit"), ["-q", "-r", ".", "--exclude", "./node_modules,./.venv,./tests", "--severity-level", "medium"], {cwd: dir});
  command(python, ["-m", "compileall", "-q", "."], {cwd: dir});
  if (project.mode !== "required") return;
  const report = join(work, "pytest.xml");
  command(python, ["-m", "pytest", "-q", "--junitxml", report], {cwd: dir, env: environment});
  verifyEvidence(fromJUnit([readFileSync(report, "utf8")]), project.allowSkipped);
}

async function osv(project, work, dir, locks) {
  const bin = await executable("osv-scanner", work);
  const data = command(bin, ["scan", "source", "--format=json", ...locks.map(file => "--lockfile=" + file)], {
    cwd: dir, capture: true, accept: [1],
  });
  const report = JSON.parse(data);
  if (!Array.isArray(report.results)) throw new Error("OSV returned no usable dependency report");
  const entries = report.results.flatMap(result => result.packages ?? []);
  const affected = entries.flatMap(entry => (entry.vulnerabilities ?? []).map(advisory => ({
    dependency: entry.package?.name, version: entry.package?.version, advisory: advisory.id,
  })));
  if (affected.length) {
    for (const item of affected.slice(0, 100)) console.error("Dependency advisory: " + JSON.stringify(item));
    // OSV severity coverage varies by ecosystem. Unknown severities cannot make an advisory green.
    throw new Error("OSV found " + affected.length + " advisory entries for " + project.stack + " dependencies");
  }
}
async function verifier(project, root, work, environment) {
  const cwd = resolve(root, project.dir);
  switch (project.stack) {
    case "node": return verifyNode(project, root, work, environment);
    case "python": return verifyPython(project, cwd, work, environment);
    case "gradle": {
      if (project.lockFiles.length === 0) throw new Error("Gradle dependency locking is required");
      command("bash", ["./gradlew", "--no-daemon", "--console=plain", "clean", "build"], {cwd, env: environment});
      if (project.mode === "required") verifyEvidence(fromJUnit(reportFiles(cwd, (path, name) =>
        /[/\\]build[/\\]test-results[/\\]/.test(path) && /^TEST-.+\.xml$/.test(name)).map(file => readFileSync(file, "utf8"))), project.allowSkipped);
      return osv(project, work, cwd, project.lockFiles);
    }
    case "maven": {
      if (!existsSync(join(cwd, "mvnw"))) throw new Error("A checked-in Maven wrapper is required");
      command("bash", ["./mvnw", "--batch-mode", "clean", "verify"], {cwd, env: environment});
      if (project.mode === "required") verifyEvidence(fromJUnit(reportFiles(cwd, (path, name) =>
        /[/\\](?:surefire|failsafe)-reports[/\\]/.test(path) && /^TEST-.+\.xml$/.test(name)).map(file => readFileSync(file, "utf8"))), project.allowSkipped);
      return osv(project, work, cwd, project.lockFiles);
    }
    case "go": {
      const verify = (args, opts = {}) => command("go", args, {...opts, cwd, env: {...opts.env, GOFLAGS: "-mod=readonly", GOTOOLCHAIN: "local"}});
      verify(["vet", "./..."]);
      if (project.mode === "required") verifyEvidence(fromGo(verify(["test", "-json", "./..."], {capture: true, env: environment})), project.allowSkipped);
      verify(["build", "./..."], {env: environment});
      verify(["run", "golang.org/x/vuln/cmd/govulncheck@v" + versions.goVuln, "./..."]);
      break;
    }
    case "rust": {
      const rust = "+" + project.version;
      command("rustup", ["toolchain", "install", project.version, "--profile", "minimal", "--component", "rustfmt,clippy"], {cwd});
      command("cargo", [rust, "fmt", "--all", "--", "--check"], {cwd});
      command("cargo", [rust, "clippy", "--all-targets", "--locked", "--", "-D", "warnings"], {cwd, env: environment});
      if (project.mode === "required") verifyEvidence(fromRust(command("cargo", [rust, "test", "--locked"], {
        cwd, capture: true, env: environment,
      })), project.allowSkipped);
      return osv(project, work, cwd, ["Cargo.lock"]);
    }
    case "docker": {
      const tag = "local/engineering-" + project.id + ":verification";
      command("docker", ["build", "--pull", "--tag", tag, "."], {cwd});
      const trivy = await executable("trivy", work);
      const levels = project.severity === "critical" ? "CRITICAL,UNKNOWN" :
        project.severity === "moderate" ? "MEDIUM,HIGH,CRITICAL,UNKNOWN" : "HIGH,CRITICAL,UNKNOWN";
      command(trivy, ["image", "--scanners", "vuln", "--ignorefile", "/dev/null", "--severity", levels,
        "--exit-code", "1", "--exit-on-eol", "1", tag], {cwd});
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
