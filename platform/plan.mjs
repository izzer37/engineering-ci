
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, matchesGlob, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const defaults = JSON.parse(readFileSync(new URL("./defaults.json", import.meta.url), "utf8"));
const configFile = ".engineering-ci.json";
const ignored = /(^|\/)(?:node_modules|vendor|\.git|\.venv|target|dist|build|coverage|\.next)(\/|$)/;
const evidenceSource = /\.(?:[cm]?[jt]sx?|py|java|kt|kts|go|rs|php|rb|cs|fs|cpp|cc|c|swift|sh|ps1|exs?|zig|dart|scala|svelte|vue)$/i;
const languageStacks = [
  [/\.(?:[cm]?[jt]sx?|svelte|vue)$/i, ["node"]],
  [/\.py$/i, ["python"]],
  [/\.(?:java|kt|kts|scala)$/i, ["gradle", "maven"]],
  [/\.go$/i, ["go"]],
  [/\.rs$/i, ["rust"]],
];
const known = new Set(["node", "python", "gradle", "maven", "go", "rust", "docker"]);
const text = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$/;

function fail(message) { throw new Error(message); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function safeDir(value) {
  return value === "." || (typeof value === "string" && value.length <= 160 &&
    /^[A-Za-z0-9_.@ /+-]+$/.test(value) && value.split("/").every(part => part && part !== "." && part !== ".."));
}
function field(value, valid, name) {
  if (value !== undefined && !valid(value)) fail("Invalid " + name);
  return value;
}
const boolean = value => typeof value === "boolean";
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
function keys(value, allowed, label) {
  if (!object(value)) fail("Invalid " + label);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail("Unknown " + label + " option: " + key);
}
function tests(value, label) {
  if (value === undefined) return;
  keys(value, ["mode", "reason", "allowSkipped"], label);
  field(value.mode, v => ["required", "none"].includes(v), label + " mode");
  field(value.allowSkipped, integer(0, 200), label + " skip limit");
  if ((value.mode === "none" || value.allowSkipped > 0) &&
      (typeof value.reason !== "string" || value.reason.trim().length < 12)) {
    fail(label + " exemptions require a meaningful reason");
  }
}

export function loadPolicy(read) {
  const config = read(configFile) ? JSON.parse(read(configFile)) : {};
  keys(config, ["schema", "maxJobs", "cache", "severity", "tests", "exclude", "projects", "artifactDays"], "policy");
  if (config.schema !== undefined && config.schema !== 1) fail("Unsupported policy schema");
  field(config.maxJobs, integer(1, defaults.maxJobs), "matrix limit");
  field(config.artifactDays, integer(1, 30), "artifact retention");
  field(config.cache, boolean, "cache option");
  field(config.severity, value => ["moderate", "high", "critical"].includes(value), "advisory severity");
  tests(config.tests, "test policy");
  if (config.exclude !== undefined && (!Array.isArray(config.exclude) || !config.exclude.every(safeDir) ||
      config.exclude.includes("."))) fail("Exclude must contain safe repository subdirectories");
  if (config.projects !== undefined) {
    keys(config.projects, Object.keys(config.projects), "project map");
    for (const [dir, project] of Object.entries(config.projects)) {
      if (!safeDir(dir)) fail("Invalid configured project directory");
      keys(project, ["stack", "version", "tests", "cache", "integration"], "project " + dir);
      field(project.stack, value => known.has(value), "stack");
      field(project.version, value => typeof value === "string" && text.test(value), "runtime version");
      field(project.cache, boolean, "project cache");
      field(project.integration, value => value === "postgres", "integration profile");
      tests(project.tests, "test policy for " + dir);
    }
  }
  return config;
}

function runtime(read, dir, files, fallback, pattern) {
  for (const name of files) {
    const body = read(joinPath(dir, name));
    if (!body) continue;
    const value = pattern ? body.match(pattern)?.[1] : body.trim().replace(/^v/, "");
    if (!value || !text.test(value)) fail("Unsupported runtime version in " + joinPath(dir, name));
    return value;
  }
  return fallback;
}
const joinPath = (dir, name) => dir === "." ? name : dir + "/" + name;
function workspacePatterns(read, dir, manifest) {
  const declared = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
  if (declared && !Array.isArray(declared)) fail("Invalid workspaces in " + joinPath(dir, "package.json"));
  const pnpm = read(joinPath(dir, "pnpm-workspace.yaml"));
  if (!pnpm) return declared ?? [];
  const block = pnpm.match(/(?:^|\n)packages:\s*\r?\n((?:[ \t]+[^\r\n]*\r?\n?)*)/);
  if (!block) fail("pnpm workspace must use a packages list");
  return block[1].split(/\r?\n/).map(line => line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/)?.[1]).filter(Boolean);
}
function included(patterns, dir) {
  const include = patterns.some(pattern => typeof pattern === "string" && !pattern.startsWith("!") && matchesGlob(dir, pattern));
  return include && !patterns.some(pattern => typeof pattern === "string" && pattern.startsWith("!") && matchesGlob(dir, pattern.slice(1)));
}
function pickOne(values, label) {
  if (values.length > 1) fail("Conflicting " + label);
  return values[0];
}

export function createPlan(files, read, options = {}) {
  const policy = loadPolicy(read);
  const root = options.directory || ".";
  if (!safeDir(root)) fail("Invalid directory input");
  const all = files.filter(path => !ignored.test(path) && (root === "." || path.startsWith(root + "/")) &&
    !(policy.exclude ?? []).some(dir => path.startsWith(dir + "/")));
  if (!all.length) fail("The selected directory has no tracked project files");
  const directories = [...new Set(all.map(path => posix.dirname(path)))].sort();
  const tracked = new Set(all);
  const has = (dir, name) => tracked.has(joinPath(dir, name));
  const currentRead = file => tracked.has(file) ? read(file) : undefined;
  const rootDefaults = {
    node: options.node === "24" || !options.node ? defaults.versions.node : options.node,
    python: options.python === "3.12" || !options.python ? defaults.versions.python : options.python,
    java: options.java === "21" || !options.java ? defaults.versions.java : options.java,
  };
  const nodes = directories.filter(dir => has(dir, "package.json")).map(dir => {
    const info = JSON.parse(currentRead(joinPath(dir, "package.json")));
    return { dir, info, patterns: workspacePatterns(currentRead, dir, info) };
  });
  const workspaceParents = nodes.filter(entry => entry.patterns.length);
  const nodeOwner = new Map(nodes.map(node => {
    const parents = workspaceParents.filter(parent => parent !== node &&
      (parent.dir === "." || node.dir.startsWith(parent.dir + "/")) &&
      included(parent.patterns, posix.relative(parent.dir, node.dir)));
    const owner = parents.sort((a, b) => b.dir.length - a.dir.length)[0];
    return [node.dir, owner?.dir ?? node.dir];
  }));
  const gradleRoots = directories.filter(dir => has(dir, "gradlew") &&
    (has(dir, "settings.gradle") || has(dir, "settings.gradle.kts")));
  const coveredByGradle = dir => gradleRoots.some(parent => parent !== dir &&
    (parent === "." || dir.startsWith(parent + "/")));
  const mavenModules = new Map();
  for (const dir of directories.filter(directory => has(directory, "pom.xml"))) {
    const block = currentRead(joinPath(dir, "pom.xml")).match(/<modules>([\s\S]*?)<\/modules>/)?.[1] ?? "";
    for (const item of block.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
      if (!safeDir(item[1])) fail("Unsafe Maven module name");
      mavenModules.set(joinPath(dir, item[1]), dir);
    }
  }

  const jobs = [];
  const covered = new Set();
  function add(dir, stack, extra = {}) {
    const own = policy.projects?.[dir];
    if (own?.stack && own.stack !== stack) return;
    if (!safeDir(dir)) fail("Unsafe project directory");
    const mode = own?.tests?.mode ?? policy.tests?.mode ?? defaults.tests;
    const allowSkipped = own?.tests?.allowSkipped ?? policy.tests?.allowSkipped ?? defaults.allowSkipped;
    jobs.push({
      id: stack + "-" + createHash("sha256").update(dir).digest("hex").slice(0, 10),
      dir, stack, mode, allowSkipped,
      reason: own?.tests?.reason ?? policy.tests?.reason ?? "",
      severity: policy.severity ?? defaults.severity,
      cache: own?.cache ?? policy.cache ?? defaults.cache,
      artifactDays: policy.artifactDays ?? defaults.artifactDays,
      integration: own?.integration ?? "",
      ...extra,
      ...(own?.version ? {version: own.version} : {}),
    });
    covered.add(dir);
  }

  for (const dir of directories) {
    const own = policy.projects?.[dir];
    const contains = name => has(dir, name);
    if (nodeOwner.get(dir) === dir) {
      const lock = pickOne(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"].filter(contains), "Node lock files in " + dir);
      if (!lock) fail("Missing Node lock file in " + dir);
      const manager = lock === "pnpm-lock.yaml" ? "pnpm" : lock === "yarn.lock" ? "yarn" : "npm";
      const manifest = nodes.find(node => node.dir === dir).info;
      if (manifest.packageManager &&
          !new RegExp("^" + manager + "@[0-9]+\\.[0-9]+\\.[0-9]+(?:[+][a-z0-9.]+)?$", "i").test(manifest.packageManager)) {
        fail("packageManager must pin an exact compatible version in " + dir);
      }
      if (manager !== "npm" && !manifest.packageManager) fail("Pin the packageManager version for " + dir);
      const workspaces = nodes.filter(node => node.dir !== dir && nodeOwner.get(node.dir) === dir);
      const workspaceTests = workspaces.map(node => {
        const member = policy.projects?.[node.dir];
        if (member && Object.keys(member).some(key => key !== "tests")) {
          fail("Node workspace members share their root stack and tooling: " + node.dir);
        }
        const settings = { ...policy.tests, ...own?.tests, ...member?.tests };
        const runnable = all.some(file => file.startsWith(node.dir + "/") &&
          /\.(?:[cm]?[jt]sx?|svelte|vue)$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file));
        if (runnable && settings.mode !== "none" && !node.info.scripts?.test) {
          fail("Node workspace has source files but no test script: " + node.dir);
        }
        covered.add(node.dir);
        return { dir: node.dir, mode: settings.mode ?? defaults.tests,
          allowSkipped: settings.allowSkipped ?? defaults.allowSkipped, reason: settings.reason ?? "" };
      });
      const declared = manifest.engines?.node;
      const engine = typeof declared === "string" && /^\d+\.\d+\.\d+$/.test(declared) ? declared : rootDefaults.node;
      add(dir, "node", {
        version: runtime(currentRead, dir, [".node-version", ".nvmrc"], engine),
        manager, managerVersion: manifest.packageManager?.split("@")[1] ?? "", lock: joinPath(dir, lock),
        workspaces: workspaces.map(node => node.dir), workspaceTests,
      });
    }
    const pythonLock = pickOne(["uv.lock", "poetry.lock", "Pipfile.lock"].filter(contains), "Python lock files in " + dir);
    const pythonRoot = contains("pyproject.toml") || contains("requirements.txt") || contains("setup.py") ||
      (dir === root && !nodes.some(node => node.dir === dir) && all.some(path => posix.dirname(path) === dir && path.endsWith(".py")));
    if (pythonRoot || pythonLock || own?.stack === "python") {
      if (pythonLock && pythonLock !== "uv.lock") fail("Use uv.lock or fully pinned requirements for Python in " + dir);
      add(dir, "python", {
        version: runtime(currentRead, dir, [".python-version"], rootDefaults.python),
        manager: pythonLock ? "uv" : "pip",
        lock: pythonLock ? joinPath(dir, pythonLock) : contains("requirements.txt") ? joinPath(dir, "requirements.txt") : "",
      });
    }
    if (contains("gradlew") || (!coveredByGradle(dir) && (contains("build.gradle") || contains("build.gradle.kts")))) {
      if (!contains("gradlew")) fail("Gradle project requires its wrapper in " + dir);
      const version = runtime(currentRead, dir, [".java-version"], null) ??
        ["build.gradle.kts","build.gradle"].map(name => currentRead(joinPath(dir, name))?.match(/JavaLanguageVersion\.of\((\d+)\)|JavaVersion\.VERSION_(?:1_)?(\d+)/)?.slice(1).find(Boolean)).find(Boolean) ??
        rootDefaults.java;
      const isWithin = file => dir === "." || file.startsWith(dir + "/");
      const lockFiles = all.filter(file => posix.basename(file) === "gradle.lockfile" && isWithin(file) &&
        !gradleRoots.some(parent => parent !== dir && isWithin(parent) && file.startsWith(parent + "/")))
        .map(file => posix.relative(dir, file));
      add(dir, "gradle", {version, lockFiles});
    }
    if (contains("pom.xml") && !mavenModules.has(dir)) {
      const version = runtime(currentRead, dir, [".java-version"], null) ??
        currentRead(joinPath(dir, "pom.xml")).match(/<maven\.compiler\.release>\s*(\d+)\s*<\/maven\.compiler\.release>/)?.[1] ??
        rootDefaults.java;
      const modules = [...mavenModules.keys()].filter(module => {
        let root = module;
        while (mavenModules.has(root)) root = mavenModules.get(root);
        return root === dir;
      });
      const lockFiles = ["pom.xml", ...modules.map(module => posix.relative(dir, joinPath(module, "pom.xml")))];
      add(dir, "maven", {version, lockFiles});
    }
    if (contains("go.mod")) {
      const manifest = currentRead(joinPath(dir, "go.mod"));
      const version = manifest.match(/^toolchain go([\d.]+)$/m)?.[1] ?? manifest.match(/^go ([\d.]+)$/m)?.[1];
      if (!version) fail("Missing Go version in " + dir);
      add(dir, "go", {version, lock: contains("go.sum") ? joinPath(dir, "go.sum") : joinPath(dir, "go.mod")});
    }
    if (contains("Cargo.toml") && !directories.some(parent => parent !== dir &&
         (parent === "." || dir.startsWith(parent + "/")) &&
         /^\[workspace\]/m.test(currentRead(joinPath(parent, "Cargo.toml")) ?? ""))) {
      if (!contains("Cargo.lock")) fail("Missing Cargo.lock in " + dir);
      add(dir, "rust", {
        version: runtime(currentRead, dir, ["rust-toolchain.toml"], null, /^channel\s*=\s*"([^"]+)"/m) ??
          runtime(currentRead, dir, ["rust-toolchain"], defaults.versions.rust),
        lock: joinPath(dir, "Cargo.lock"),
      });
    }
    if (contains("Dockerfile")) add(dir, "docker", { mode: "none", reason: "Container build and image audit" });
    if (own?.stack && !jobs.some(job => job.dir === dir && job.stack === own.stack)) {
      fail("Configured " + own.stack + " project has no supported manifest in " + dir);
    }
  }

  for (const dir of Object.keys(policy.projects ?? {})) {
    if ((root === "." || root === dir || dir.startsWith(root + "/")) && !covered.has(dir)) {
      fail("Configured project was not detected: " + dir);
    }
  }
  for (const file of all) {
    if (!evidenceSource.test(file)) continue;
    const languages = languageStacks.find(([pattern]) => pattern.test(file))?.[1];
    const owned = jobs.some(job => (job.dir === "." || file.startsWith(job.dir + "/")) &&
      (languages ? languages.includes(job.stack) : /\.(?:sh|ps1)$/i.test(file)));
    if (!owned) fail("Source file has no supported project: " + file + ". Add a manifest or explicitly exclude auxiliary paths.");
  }
  if (jobs.length > (policy.maxJobs ?? defaults.maxJobs)) fail("Project count exceeds the CI matrix limit");
  return { jobs, kind: jobs.length ? "projects" : "content", severity: policy.severity ?? defaults.severity };
}

export function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split("\0").filter(Boolean).map(row => row.match(/^(100644|100755) [a-f0-9]+ 0\t(.+)$/su)?.[2]).filter(Boolean);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const cwd = process.cwd();
    const files = trackedFiles(cwd);
    const available = new Set(files);
    const result = createPlan(files, path => available.has(path) ? readFileSync(join(cwd, path), "utf8") : undefined, {
      directory: process.env.CI_DIRECTORY, node: process.env.CI_NODE, python: process.env.CI_PYTHON, java: process.env.CI_JAVA,
    });
    const matrix = {include: result.jobs.length ? result.jobs : [{id: "content", dir: ".", stack: "content"}]};
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "matrix=" + JSON.stringify(matrix) + "\ncount=" +
        result.jobs.length + "\nkind=" + result.kind + "\n");
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error("Unable to plan CI: " + error.message);
    process.exitCode = 1;
  }
}
