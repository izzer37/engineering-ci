
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { defaults, safeDir, stacks, validateProject } from "./model.mjs";
import { checkShellSource, validateTrackedLinks } from "./source-checks.mjs";
import { publicEnvironment } from "./environment.mjs";
import { beneath, goVersion, goWorkspaceMembers, gradleProjects, joinPath, mavenManifest, matchesWorkspace, nodeWorkspacePatterns, parsedToml, patterns } from "./manifests.mjs";

const configFile = ".engineering-ci.json";
const evidenceSource = /\.(?:[cm]?[jt]sx?|py|java|kt|kts|go|rs|php|rb|cs|fs|cpp|cc|cxx|c|h|hpp|sql|lua|ipynb|swift|sh|ps1|exs?|zig|dart|scala|svelte|vue)$/i;
const languageStacks = [
  [/\.(?:[cm]?[jt]sx?|svelte|vue)$/i, ["node"]],
  [/\.py$/i, ["python"]],
  [/\.(?:java|kt|kts|scala)$/i, ["gradle", "maven"]],
  [/\.go$/i, ["go"]],
  [/\.rs$/i, ["rust"]],
];
const text = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,47}$/;

function fail(message) { throw new Error(message); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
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
function tests(value, label, merged = false) {
  if (value === undefined) return;
  keys(value, ["mode", "reason", "allowSkipped"], label);
  field(value.mode, v => ["required", "none"].includes(v), label + " mode");
  field(value.allowSkipped, integer(0, 200), label + " skip limit");
  field(value.reason, v => typeof v === "string" && Buffer.byteLength(v) <= 512 && !/[\x00-\x1f\x7f]/.test(v), label + " reason");
  if (merged && (value.mode === "none" || value.allowSkipped > 0) &&
      (typeof value.reason !== "string" || value.reason.trim().length < 12)) {
    fail(label + " exemptions require a meaningful reason");
  }
}

export function loadPolicy(read) {
  const body = read(configFile);
  if (body !== undefined && Buffer.byteLength(body) > 65_536) fail("Policy exceeds 64 KiB");
  const config = body === undefined ? {} : JSON.parse(body);
  keys(config, ["schema", "maxJobs", "cache", "severity", "tests", "exclude", "projects", "artifactDays"], "policy");
  if (config.schema !== undefined && config.schema !== 1) fail("Unsupported policy schema");
  field(config.maxJobs, integer(1, defaults.maxJobs), "matrix limit");
  field(config.artifactDays, integer(1, 30), "artifact retention");
  field(config.cache, boolean, "cache option");
  field(config.severity, value => ["moderate", "high", "critical"].includes(value), "advisory severity");
  tests(config.tests, "test policy", true);
  if (config.exclude !== undefined && (!Array.isArray(config.exclude) || config.exclude.length > 256 || !config.exclude.every(safeDir) ||
      config.exclude.includes("."))) fail("Exclude must contain safe repository subdirectories");
  if (config.projects !== undefined) {
    if (!object(config.projects) || Object.keys(config.projects).length > 512) fail("Invalid project map");
    for (const [dir, project] of Object.entries(config.projects)) {
      if (!safeDir(dir)) fail("Invalid configured project directory");
      if ((config.exclude ?? []).some(excluded => dir === excluded || beneath(excluded, dir))) fail("Configured project is excluded: " + dir);
      keys(project, ["stack", "version", "tests", "cache", "integration", "dockerContext"], "project " + dir);
      field(project.stack, value => stacks.has(value), "stack");
      field(project.version, value => typeof value === "string" && text.test(value), "runtime version");
      field(project.cache, boolean, "project cache");
      field(project.integration, value => value === "postgres", "integration profile");
      field(project.dockerContext, safeDir, "Docker build context");
      tests(project.tests, "test policy for " + dir);
    }
  }
  return config;
}

function runtime(read, dir, files, fallback, pattern) {
  for (const name of files) {
    const body = read(joinPath(dir, name));
    if (body === undefined) continue;
    const value = pattern ? body.match(pattern)?.[1] : body.trim().replace(/^v/, "");
    if (!value || !text.test(value)) fail("Unsupported runtime version in " + joinPath(dir, name));
    return value;
  }
  return fallback;
}
function pickOne(values, label) {
  if (values.length > 1) fail("Conflicting " + label);
  return values[0];
}

function workspaceOwners(manifests, selectWorkspace) {
  const roots = [...manifests].filter(([, manifest]) => selectWorkspace(manifest) !== undefined)
    .sort(([a], [b]) => b.length - a.length).map(([dir, manifest]) => {
      const workspace = selectWorkspace(manifest);
      if (!object(workspace)) fail("Invalid workspace in " + dir);
      return {dir, members: patterns(workspace.members, "workspace members in " + dir),
        exclude: patterns(workspace.exclude, "workspace exclusions in " + dir)};
    });
  const owners = new Map();
  for (const [dir, manifest] of manifests) {
    if (selectWorkspace(manifest) !== undefined) continue;
    const owner = roots.find(root => beneath(root.dir, dir) &&
      matchesWorkspace(posix.relative(root.dir, dir), root.members) &&
      !matchesWorkspace(posix.relative(root.dir, dir), root.exclude));
    if (owner) owners.set(dir, owner.dir);
  }
  return owners;
}

export function createPlan(files, read, options = {}) {
  const policy = loadPolicy(read);
  const root = options.directory || ".";
  if (!safeDir(root)) fail("Invalid directory input");
  const all = files.filter(path => beneath(root, path) &&
    !(policy.exclude ?? []).some(dir => path.startsWith(dir + "/")));
  if (!all.length) fail("The selected directory has no tracked project files");
  for (const {path, mode} of options.specialPaths ?? []) {
    if (!beneath(root, path) || (policy.exclude ?? []).some(dir => path === dir || beneath(dir, path))) continue;
    if (mode === "160000" || /(?:^|\/)(?:package\.json|pom\.xml|go\.mod|Cargo\.toml|pyproject\.toml|Dockerfile|[^/]+\.lock|\.engineering-ci\.json)$/.test(path)) {
      fail("Special Git entry requires explicit project handling: " + path);
    }
  }
  const directories = [...new Set(all.map(path => posix.dirname(path)))].sort();
  const tracked = new Set(all);
  const has = (dir, name) => tracked.has(joinPath(dir, name));
  const currentRead = file => tracked.has(file) ? read(file) : undefined;
  const rootDefaults = {
    node: options.node === "24" || !options.node ? defaults.versions.node : options.node,
    python: options.python === "3.12" || !options.python ? defaults.versions.python : options.python,
    java: options.java === "21" || !options.java ? defaults.versions.java : options.java,
  };
  const lockNames = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
  const nodes = directories.filter(dir => has(dir, "package.json")).map(dir => {
    const info = JSON.parse(currentRead(joinPath(dir, "package.json")));
    if (!object(info)) fail("Invalid package.json in " + dir);
    return {dir, info, patterns: nodeWorkspacePatterns(currentRead, dir, info)};
  });
  const nodeDirs = new Set(nodes.map(node => node.dir));
  const workspaceParents = nodes.filter(entry => entry.patterns.length);
  const nodeOwner = new Map(nodes.map(node => {
    const parents = workspaceParents.filter(parent => parent !== node && beneath(parent.dir, node.dir) &&
      matchesWorkspace(posix.relative(parent.dir, node.dir), parent.patterns));
    const owner = parents.sort((a, b) => b.dir.length - a.dir.length)[0];
    if (owner && node.patterns.length) {
      if (!lockNames.some(lock => has(node.dir, lock))) {
        fail("Nested Node workspace requires its own lock file: " + node.dir);
      }
      return [node.dir, node.dir];
    }
    return [node.dir, owner?.dir ?? node.dir];
  }));
  const nodeSourceDirs = new Set();
  for (const file of all) {
    if (!languageStacks[0][0].test(file) || /\.d\.[cm]?ts$/i.test(file) ||
        /(?:^|\/)(?:[^/]+\.config\.[cm]?[jt]s|\.eslintrc\.[cm]?js)$/i.test(file)) continue;
    for (let dir = posix.dirname(file);; dir = posix.dirname(dir)) {
      if (nodeDirs.has(dir)) { nodeSourceDirs.add(dir); break; }
      if (dir === ".") break;
    }
  }
  const gradleRoots = directories.filter(dir => has(dir, "gradlew"));
  const gradleOwners = new Map();
  for (const dir of gradleRoots) {
    const settings = currentRead(joinPath(dir, "settings.gradle")) ?? currentRead(joinPath(dir, "settings.gradle.kts")) ?? "";
    for (const member of gradleProjects(settings, dir)) {
      if (!safeDir(member) || (member !== dir && !beneath(dir, member))) fail("Unsupported Gradle project path: " + member);
      if (member !== dir && !gradleRoots.includes(member)) gradleOwners.set(member, dir);
    }
  }
  const maven = new Map(directories.filter(dir => has(dir, "pom.xml")).map(dir =>
    [dir, mavenManifest(currentRead(joinPath(dir, "pom.xml")))]));
  const mavenModules = new Map();
  for (const [dir, manifest] of maven) {
    for (const name of manifest.modules) {
      const module = posix.normalize(joinPath(dir, name.replace(/^\.\//, "")));
      if (!safeDir(module) || module === dir || !beneath(dir, module) || !maven.has(module) || mavenModules.has(module)) {
        fail("Invalid, missing or multiply owned Maven module " + JSON.stringify(name) + " in " + dir);
      }
      mavenModules.set(module, dir);
    }
  }
  const rust = new Map(directories.filter(dir => has(dir, "Cargo.toml")).map(dir =>
    [dir, parsedToml(currentRead(joinPath(dir, "Cargo.toml")), joinPath(dir, "Cargo.toml"))]));
  const rustOwners = workspaceOwners(rust, manifest => manifest.workspace);
  const python = new Map(directories.filter(dir => has(dir, "pyproject.toml")).map(dir =>
    [dir, parsedToml(currentRead(joinPath(dir, "pyproject.toml")), joinPath(dir, "pyproject.toml"))]));
  const uvOwners = workspaceOwners(python, manifest => manifest.tool?.uv?.workspace);
  const pythonRoots = new Set(directories.filter(dir => ["pyproject.toml", "uv.lock", "requirements.txt",
    "requirements-dev.txt", "setup.py"].some(name => has(dir, name))));
  const implicitPython = all.some(file => file.endsWith(".py") &&
    ![...pythonRoots].some(dir => beneath(dir, file)));
  function ownedMembers(owners, dir) {
    return [...owners].filter(([, owner]) => owner === dir).map(([member]) => member);
  }
  function testSettings(dir, inherited) {
    const settings = {mode: defaults.tests, allowSkipped: defaults.allowSkipped,
      ...policy.tests, ...inherited, ...policy.projects?.[dir]?.tests};
    tests(settings, "effective test policy for " + dir, true);
    return settings;
  }

  const goWorkspaces = new Map();
  for (const dir of directories.filter(dir => has(dir, "go.work"))) {
    const file = joinPath(dir, "go.work");
    const source = currentRead(file);
    for (const entry of goWorkspaceMembers(source)) {
      const member = posix.normalize(joinPath(dir, entry)).replace(/\/$/, "");
      if (!safeDir(member) || !has(member, "go.mod") || goWorkspaces.has(member)) {
        fail("Invalid, missing or multiply owned Go workspace module " + JSON.stringify(entry) + " in " + dir);
      }
      goWorkspaces.set(member, {file, version: goVersion(source)});
    }
  }

  const jobs = [];
  const covered = new Set();
  function add(dir, stack, extra = {}) {
    const own = policy.projects?.[dir];
    if (own?.stack && own.stack !== stack) return;
    if (!safeDir(dir)) fail("Unsafe project directory");
    const {mode, allowSkipped, reason = ""} = testSettings(dir);
    if (own?.integration && stack !== "node") fail("PostgreSQL integration requires a Node project in " + dir);
    jobs.push(validateProject({
      id: stack + "-" + createHash("sha256").update(dir).digest("hex").slice(0, 10),
      dir, stack, mode, allowSkipped,
      reason,
      severity: policy.severity ?? defaults.severity,
      cache: own?.cache ?? policy.cache ?? defaults.cache,
      artifactDays: policy.artifactDays ?? defaults.artifactDays,
      integration: own?.integration ?? "",
      ...extra,
      ...(own?.version ? {version: own.version} : {}),
    }));
    covered.add(dir);
  }

  const projectDirs = implicitPython && !directories.includes(root) ? [root, ...directories] : directories;
  for (const dir of projectDirs) {
    const own = policy.projects?.[dir];
    const contains = name => has(dir, name);
    if (nodeOwner.get(dir) === dir) {
      const lock = pickOne(lockNames.filter(contains), "Node lock files in " + dir);
      if (!lock) fail("Missing Node lock file in " + dir);
      const manager = lock === "pnpm-lock.yaml" ? "pnpm" : lock === "yarn.lock" ? "yarn" : "npm";
      const manifest = nodes.find(node => node.dir === dir).info;
      if (manifest.packageManager &&
          !new RegExp("^" + manager + "@[0-9]+\\.[0-9]+\\.[0-9]+(?:[+][a-z0-9.]+)?$", "i").test(manifest.packageManager)) {
        fail("packageManager must pin an exact compatible version in " + dir);
      }
      if (manager !== "npm" && !manifest.packageManager) fail("Pin the packageManager version for " + dir);
      const workspaces = nodes.filter(node => node.dir !== dir && nodeOwner.get(node.dir) === dir);
      const checks = (node, inherited) => {
        const settings = testSettings(node.dir, inherited);
        const testRequired = nodeSourceDirs.has(node.dir);
        if (testRequired && settings.mode === "required" && !node.info.scripts?.test) {
          fail("Node package has source files but no test script: " + node.dir);
        }
        return {...settings, dir: node.dir, testRequired};
      };
      const rootNode = nodes.find(node => node.dir === dir);
      const rootCheck = checks(rootNode);
      const workspaceTests = workspaces.map(node => {
        const member = policy.projects?.[node.dir];
        if (member && Object.keys(member).some(key => key !== "tests")) {
          fail("Node workspace members share their root stack and tooling: " + node.dir);
        }
        const result = checks(node, own?.tests);
        covered.add(node.dir);
        return result;
      });
      const declared = manifest.engines?.node;
      const engine = typeof declared === "string" && /^\d+\.\d+\.\d+$/.test(declared) ? declared : rootDefaults.node;
      add(dir, "node", {
        version: runtime(currentRead, dir, [".node-version", ".nvmrc"], engine),
        manager, managerVersion: manifest.packageManager?.split("@")[1] ?? "", lock: joinPath(dir, lock),
        workspaces: workspaces.map(node => node.dir), workspaceTests, testRequired: rootCheck.testRequired || !workspaces.length,
      });
    }
    const pythonLock = pickOne(["uv.lock", "poetry.lock", "Pipfile.lock"].filter(contains), "Python lock files in " + dir);
    const pythonRoot = pythonRoots.has(dir) || (dir === root && implicitPython);
    if (uvOwners.has(dir)) {
      if (own) fail("Configure uv workspace members through their root: " + dir);
      covered.add(dir);
    } else if (pythonRoot || pythonLock || own?.stack === "python") {
      const members = ownedMembers(uvOwners, dir);
      if (members.length && pythonLock !== "uv.lock") fail("uv workspace requires a tracked uv.lock in " + dir);
      if (pythonLock && pythonLock !== "uv.lock") fail("Use uv.lock or fully pinned requirements for Python in " + dir);
      add(dir, "python", {
        version: runtime(currentRead, dir, [".python-version"], rootDefaults.python),
        manager: pythonLock ? "uv" : "pip", members,
        lock: pythonLock ? joinPath(dir, pythonLock) : contains("requirements.txt") ? joinPath(dir, "requirements.txt") : "",
      });
    }
    if (contains("gradlew") || (!gradleOwners.has(dir) && (contains("build.gradle") || contains("build.gradle.kts")))) {
      if (!contains("gradlew")) fail("Gradle project requires its wrapper in " + dir);
      const version = runtime(currentRead, dir, [".java-version"], null) ??
        ["build.gradle.kts", "build.gradle"].map(name => currentRead(joinPath(dir, name))
          ?.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
          .match(/JavaLanguageVersion\.of\((\d+)\)|JavaVersion\.VERSION_(?:1_)?(\d+)/)?.slice(1).find(Boolean))
          .find(Boolean) ?? rootDefaults.java;
      const members = [dir, ...ownedMembers(gradleOwners, dir)].sort();
      const lockFiles = members.filter(member => has(member, "gradle.lockfile"))
        .map(member => posix.relative(dir, joinPath(member, "gradle.lockfile")));
      add(dir, "gradle", {version, lockFiles, members});
    }
    if (maven.has(dir) && !mavenModules.has(dir)) {
      const properties = maven.get(dir).java;
      const version = runtime(currentRead, dir, [".java-version"], null) ?? properties["maven.compiler.release"] ??
        properties["java.version"] ?? properties["maven.compiler.target"] ?? rootDefaults.java;
      const members = [dir, ...[...mavenModules.keys()].filter(module => {
        let parent = module;
        while (mavenModules.has(parent)) parent = mavenModules.get(parent);
        return parent === dir;
      })].sort();
      const manifests = members.map(module => posix.relative(dir, joinPath(module, "pom.xml")));
      add(dir, "maven", {version, manifests, members});
    }
    if (contains("go.mod")) {
      const manifest = currentRead(joinPath(dir, "go.mod"));
      const workspace = goWorkspaces.get(dir);
      const version = workspace?.version ?? goVersion(manifest);
      if (!version) fail("Missing Go version in " + dir);
      add(dir, "go", {version, workspace: workspace?.file ?? ""});
    }
    if (rust.has(dir) && !rustOwners.has(dir)) {
      if (!contains("Cargo.lock")) fail("Missing Cargo.lock in " + dir);
      const toolchainFile = joinPath(dir, "rust-toolchain.toml");
      const toolchain = currentRead(toolchainFile) === undefined ? {} :
        parsedToml(currentRead(toolchainFile), toolchainFile).toolchain;
      if (!object(toolchain)) fail("Invalid Rust toolchain configuration in " + dir);
      const version = toolchain.channel ?? runtime(currentRead, dir, ["rust-toolchain"], defaults.versions.rust);
      if (!/^(?:\d+\.\d+\.\d+|nightly-\d{4}-\d{2}-\d{2})(?:-[\w-]+)?$/.test(own?.version ?? version)) {
        fail("Pin the Rust toolchain in " + dir);
      }
      add(dir, "rust", {
        version, profile: toolchain.profile ?? "minimal", components: patterns(toolchain.components, "Rust components"), targets: patterns(toolchain.targets, "Rust targets"),
        lock: joinPath(dir, "Cargo.lock"), members: [dir, ...ownedMembers(rustOwners, dir)].sort(),
      });
    }
    if (contains("Dockerfile")) {
      if (own?.tests?.mode === "required" && (!own.stack || own.stack === "docker")) fail("Docker does not define a test runner in " + dir);
      add(dir, "docker", { mode: "none", reason: "Container build and image audit", context: own?.dockerContext ?? dir });
    }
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
      (languages ? languages.includes(job.stack) : /\.(?:sh|ps1|sql)$/i.test(file)));
    if (!owned) fail("Source file has no supported project: " + file + ". Add a manifest or explicitly exclude auxiliary paths.");
  }
  if (jobs.length > (policy.maxJobs ?? defaults.maxJobs)) fail("Project count exceeds the CI matrix limit");
  if (jobs.some(job => Buffer.byteLength(JSON.stringify(job)) > 32_768) ||
      Buffer.byteLength(JSON.stringify({include: jobs})) > 98_304) {
    fail("Project matrix exceeds the CI output budget");
  }
  const shell = all.filter(file => /\.(?:sh|ps1)$/i.test(file));
  const links = (options.specialPaths ?? []).filter(entry => entry.mode === "120000" && beneath(root, entry.path) &&
    !(policy.exclude ?? []).some(dir => entry.path === dir || beneath(dir, entry.path))).map(entry => entry.path);
  return {jobs, shell, links, kind: jobs.length ? "projects" : "content", severity: policy.severity ?? defaults.severity};
}

function trackedEntries(root) {
  return execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split("\0").filter(Boolean).map(row => {
      const match = row.match(/^(\d+) [a-f0-9]+ 0\t(.+)$/su);
      if (!match) fail("CI requires a fully resolved Git index");
      return {mode: match[1], path: match[2]};
    });
}

export function trackedFiles(root) {
  return trackedEntries(root).filter(entry => ["100644", "100755"].includes(entry.mode)).map(entry => entry.path);
}

if (import.meta.main) {
  try {
    const cwd = process.cwd();
    publicEnvironment(process.env.CI_PUBLIC_ENV_JSON);
    const files = trackedFiles(cwd);
    const available = new Set(files);
    const specialPaths = trackedEntries(cwd).filter(entry => !available.has(entry.path));
    const result = createPlan(files, path => available.has(path) ? readFileSync(join(cwd, path), "utf8") : undefined, {
      specialPaths, directory: process.env.CI_DIRECTORY, node: process.env.CI_NODE, python: process.env.CI_PYTHON, java: process.env.CI_JAVA,
    });
    validateTrackedLinks(cwd, result.links, files);
    await checkShellSource(cwd, result.shell);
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
