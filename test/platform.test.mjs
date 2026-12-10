
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlan } from "../platform/plan.mjs";
import { gate } from "../platform/entry.mjs";
import { publicEnvironment } from "../platform/environment.mjs";
import { command, projectEnvironment } from "../platform/command.mjs";
import { fromGo, fromJsJson, fromJUnit, fromRust, fromTap, verifyEvidence } from "../platform/reports.mjs";
import { scanRange } from "../platform/secrets.mjs";
import { mavenComponents, testKind, validateOsvReport } from "../platform/verify.mjs";
import { validateProject } from "../platform/model.mjs";

function plan(tree, options) {
  const files = Object.keys(tree);
  return createPlan(files, file => tree[file], options);
}

test("only public strings are permitted and platform controls stay private", () => {
  assert.deepEqual(publicEnvironment(), {});
  assert.deepEqual(publicEnvironment('{"EXAMPLE_APP_ORIGIN":"https://example.test","APP_VALUE":""}'), {
    EXAMPLE_APP_ORIGIN: "https://example.test", APP_VALUE: "",
  });
  for (const raw of ['[]','null','{"BUILD_STAGE":true}','{"PATH":"override"}','{"GITHUB_ENV":"override"}',
    '{"NODE_OPTIONS":"override"}','{"NPM_CONFIG_REGISTRY":"override"}','{"TEST_APP_BASE_URL":"override"}',
    '{"PRIVATE_KEY":"secret"}','{"SERVICE_URI":"https://user:pass@example.test"}',
    '{"APP_MODE":"line\\nfeed"}','{"__proto__":"unsafe"}']) {
    assert.throws(() => publicEnvironment(raw), /Public environment/);
  }
  const child = projectEnvironment({CI_PUBLIC_ENV_JSON: "raw", GITHUB_TOKEN: "sensitive", APP_MODE: "test"});
  assert.equal(child.CI_PUBLIC_ENV_JSON, undefined);
  assert.equal(child.GITHUB_TOKEN, undefined);
  assert.equal(child.APP_MODE, "test");
});

test("ordinary content does not fabricate a testing job", () => {
  assert.equal(plan({"README.md": "# Guide"}).kind, "content");
  assert.throws(() => plan({"server.py": "print(1)"}, {directory: "docs"}), /no tracked/);
  assert.throws(() => plan({"main.ts": "const x=1"}), /no supported project/);
});

test("another project's checks do not cover an independent unconfigured source file", () => {
  const tree = {"app/package.json": '{"scripts":{"test":"node --test"}}', "app/package-lock.json": "{}", "app/index.js": "",
    "service/main.py": "print('service')"};
  assert.deepEqual(plan(tree).jobs.map(({dir, stack}) => [dir, stack]), [[".", "python"], ["app", "node"]]);
  assert.equal(plan({...tree, "service/pyproject.toml": "[tool.ruff]"}).jobs.length, 2);
  assert.equal(plan({...tree, ".engineering-ci.json": '{"exclude":["service"]}'}).jobs.length, 1);
});

test("workspace roots install once and independent packages remain separate", () => {
  const result = plan({
    "package.json": '{"workspaces":["packages/*"]}',
    "package-lock.json": "{}",
    "packages/a/package.json": "{}",
    "packages/b/package.json": "{}",
    "tools/python/pyproject.toml": "[tool.ruff]",
    "tools/python/.python-version": "3.12.12",
    "tools/go/go.mod": "module example.test/go\ngo 1.27.5\n",
  });
  assert.equal(result.jobs.length, 3);
  const root = result.jobs.find(project => project.stack === "node");
  assert.deepEqual(root.workspaces, ["packages/a", "packages/b"]);
  assert.equal(root.lock, "package-lock.json");
  assert.equal(result.jobs.find(x => x.stack === "python").version, "3.12.12");
});

test("a workspace with source files cannot borrow another workspace's test results", () => {
  const tree = {
    "package.json": '{"workspaces":["packages/*"]}',
    "package-lock.json": "{}",
    "packages/untested/package.json": "{}",
    "packages/untested/index.ts": "export const value = 1;",
  };
  assert.throws(() => plan(tree), /has source files but no test script/);
  const approved = plan({...tree, ".engineering-ci.json": JSON.stringify({projects: {
    "packages/untested": {tests: {mode: "none", reason: "Generated contract declarations from a verified input"}},
  }})});
  assert.equal(approved.jobs[0].workspaceTests[0].mode, "none");
});

test("secret policy syntax, unpinned managers and conflicting locks cannot pass", () => {
  assert.throws(() => plan({"package.json": "{}", "package-lock.json": "{}", "yarn.lock": "x"}), /Conflicting/);
  assert.throws(() => plan({"package.json": "{}", "pnpm-lock.yaml": "x"}), /Pin/);
  assert.throws(() => plan({
    "package.json": '{"packageManager":"pnpm@10X21X0"}', "pnpm-lock.yaml": "x",
  }), /pin an exact/);
  assert.throws(() => plan({"README.md": "test"}, {directory: "../"}), /Invalid directory/);
  assert.throws(() => plan({"README.md": "test", ".engineering-ci.json": '{"tests":{"mode":"none"}}'}), /require/);
});

test("detects JVM toolchain versions and refuses unchecked build wrappers", () => {
  const gradle = plan({
    "gradlew": "shim",
    "settings.gradle.kts": "include(\":app\")",
    "build.gradle.kts": "java { toolchain { languageVersion.set(JavaLanguageVersion.of(25)) } }",
    "app/build.gradle.kts": "",
    "app/gradle.lockfile": "empty=compileClasspath",
    "gradle.lockfile": "empty=compileClasspath",
  }).jobs;
  assert.equal(gradle.length, 1);
  assert.deepEqual(gradle[0].lockFiles, ["gradle.lockfile", "app/gradle.lockfile"]);
  assert.equal(gradle[0].version, "25");
  assert.equal(plan({
    "gradlew": "shim", "settings.gradle": "",
    "build.gradle": "sourceCompatibility = JavaVersion.VERSION_1_8",
  }).jobs[0].version, "8");
  assert.throws(() => plan({"build.gradle.kts": "{}"}), /requires its wrapper/);
});

test("Gradle, Maven, Python, Go, Rust and Docker manifests produce project jobs", () => {
  const types = plan({
    "jvm/gradlew": "shim", "jvm/settings.gradle": "",
    "maven/pom.xml": "<project/>", "python/requirements.txt": "",
    "go/go.mod": "module example.com/sample\ngo 1.27.5\n",
    "rust/Cargo.toml": "[package]", "rust/Cargo.lock": "",
    "docker/Dockerfile": "FROM scratch",
  }).jobs.map(project => project.stack).sort();
  assert.deepEqual(types, ["docker", "go", "gradle", "maven", "python", "rust"]);
});

test("a Maven reactor includes transitive module manifests in its audit", () => {
  const project = plan({
    "pom.xml": "<project><modules><module>core</module></modules></project>",
    "core/pom.xml": "<project><modules><module>child</module></modules></project>",
    "core/child/pom.xml": "<project/>",
  });
  assert.equal(project.jobs.length, 1);
  assert.deepEqual(project.jobs[0].manifests, ["pom.xml", "core/pom.xml", "core/child/pom.xml"]);
});

test("gate fails if a required matrix, scan or plan was not successful", () => {
  const matrix = JSON.stringify({include: [{id: "node-0123456789"}, {id: "go-9876543210"}]});
  const good = {plan: "success", secrets: "success", verify: "success", count: "2", kind: "projects", matrix};
  assert.equal(gate(good), "2 project jobs passed");
  assert.throws(() => gate({...good, verify: "skipped"}));
  assert.throws(() => gate({...good, secrets: "cancelled"}));
  assert.throws(() => gate({...good, plan: "failure"}));
  assert.throws(() => gate({...good, count: "0"}));
  assert.throws(() => gate({...good, count: ""}));
  assert.throws(() => gate({...good, count: "24"}), /inconsistent/);
  assert.throws(() => gate({...good, count: "25"}), /matrix result/);
  assert.doesNotThrow(() => gate({...good, verify: "skipped", count: "0", kind: "content",
    matrix: JSON.stringify({include: [{id: "content"}]})}));
});

test("test reports fail on no tests, unexpected skips and malformed counts", () => {
  const tap = "TAP version 13\nok 1 - example\n1..1\n# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n";
  assert.doesNotThrow(() => verifyEvidence(fromTap(tap)));
  assert.throws(() => verifyEvidence(fromTap(tap.replace("# cancelled 0\n", ""))), /Invalid Node TAP/);
  assert.throws(() => verifyEvidence(fromTap(tap.replace("# pass 1", "# pass 0").replace("# skipped 0", "# skipped 1"))), /No tests/);
  assert.throws(() => verifyEvidence(fromJsJson('{"numTotalTests":3,"numFailedTests":0}')), /Invalid/);
  assert.throws(() => verifyEvidence(fromJUnit([])), /No tests/);
  assert.throws(() => fromJUnit(['<!DOCTYPE junit>']), /declarations/);
  const skipped = "<testsuites><testsuite tests='2' skipped='1'><testcase name='x'/><testcase name='y'><skipped/></testcase></testsuite></testsuites>";
  assert.doesNotThrow(() => verifyEvidence(fromJUnit([skipped]), 1));
  assert.throws(() => verifyEvidence(fromGo('{"Test":"TestExample","Action":"run"}\n{"Test":"TestExample","Action":"skip"}')), /No tests/);
  assert.throws(() => verifyEvidence(fromRust("test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out")), /Unexpected/);
});

test("secrets scanner uses all history when there is no push base and refuses incomplete PR history", async () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  assert.equal(await scanRange("push", "0".repeat(40), head, () => assert.fail()), head);
  assert.equal(await scanRange("pull_request", base, head, () => base + "\n"), base + ".." + head);
  await assert.rejects(() => scanRange("pull_request", "", head, () => ""), /base is missing/);
  await assert.rejects(() => scanRange("pull_request", base, head, () => ""), /complete/);
});

test("charges each Node package for tests in its own source tree", () => {
  const tree = {
    "package.json": '{"workspaces":["packages/*"]}',
    "package-lock.json": "{}",
    "src/app.js": "export const app = 1;",
    "packages/lib/package.json": '{"scripts":{"test":"node --test"}}',
    "packages/lib/lib.test.js": "",
  };
  assert.throws(() => plan(tree), /no test script: \.$/);
  const nested = {
    ...tree,
    "package.json": '{"workspaces":["packages/*"],"scripts":{"test":"node --test"}}',
    "packages/sub/package.json": '{"workspaces":["modules/*"]}',
    "packages/sub/package-lock.json": "{}",
    "packages/sub/modules/lib/package.json": '{"scripts":{"test":"node --test"}}',
    "packages/sub/modules/lib/lib.test.js": "",
  };
  const result = plan(nested);
  assert.deepEqual(result.jobs.map(({dir, workspaces}) => [dir, workspaces]), [
    [".", ["packages/lib"]], ["packages/sub", ["packages/sub/modules/lib"]],
  ]);
});

test("reads pnpm workspace YAML and Go directives with comments", () => {
  const result = plan({
    "package.json": '{"packageManager":"pnpm@10.21.0"}',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'",
    "pnpm-workspace.yaml": "packages: ['./packages/*']",
    "packages/lib/package.json": '{"scripts":{"test":"node --test"}}',
    "packages/lib/lib.test.js": "",
    "build/go/go.mod": "module example.test/build\ngo 1.27.5 // compiler version\n",
  });
  assert.deepEqual(result.jobs.map(({dir, version}) => [dir, version]), [
    [".", "24.23.0"], ["build/go", "1.27.5"],
  ]);
  assert.deepEqual(result.jobs[0].workspaces, ["packages/lib"]);
});

test("represents standalone Rust and Gradle projects inside a monorepo", () => {
  const result = plan({
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/tool"]',
    "Cargo.lock": "version = 4",
    "crates/lib/Cargo.toml": '[package]\nname = "lib"',
    "crates/tool/Cargo.toml": '[package]\nname = "tool"',
    "crates/tool/Cargo.lock": "version = 4",
    "jvm/gradlew": "",
    "jvm/settings.gradle": "include ':app'",
    "jvm/app/build.gradle": "",
    "jvm/tools/gradlew": "",
    "jvm/tools/build.gradle": "",
  });
  assert.deepEqual(result.jobs.map(({dir, members}) => [dir, members]), [
    [".", [".", "crates/lib"]], ["crates/tool", ["crates/tool"]],
    ["jvm", ["jvm", "jvm/app"]], ["jvm/tools", ["jvm/tools"]],
  ]);
});

test("uv members share one locked project and Maven validates module references", () => {
  const result = plan({
    "pyproject.toml": '[tool.uv.workspace]\nmembers = ["packages/*"]',
    "uv.lock": "version = 1",
    "packages/lib/pyproject.toml": '[project]\nname = "lib"',
    "packages/lib/lib.py": "",
  });
  assert.deepEqual(result.jobs.map(({dir, manager, members}) => [dir, manager, members]), [
    [".", "uv", ["packages/lib"]],
  ]);
  assert.throws(() => plan({"pom.xml": "<project><modules><module>missing</module></modules></project>"}), /Maven module/);
  assert.throws(() => plan({"pom.xml": "<project><modules><module>.</module></modules></project>"}), /Maven module/);
});

test("validates effective test policy, public environment and Docker settings", () => {
  for (const policy of ["", '{"projects":null}', '{"tests":{"reason":4}}',
    JSON.stringify({tests: {reason: "x".repeat(513)}})]) {
    assert.throws(() => plan({"README.md": "", ".engineering-ci.json": policy}));
  }
  assert.throws(() => plan({"go.mod": "go 1.27.5", ".engineering-ci.json":
    '{"projects":{".":{"integration":"postgres"}}}'}), /requires a Node project/);
  assert.throws(() => plan({"Dockerfile": "FROM scratch", ".engineering-ci.json":
    '{"projects":{".":{"tests":{"mode":"required"}}}}'}), /does not define a test runner/);
  assert.throws(() => publicEnvironment('{"APP_MODE":"development","APP_MODE":"test"}'), /unique names/);
  assert.throws(() => publicEnvironment('{"COREPACK_ENABLE_PROJECT_SPEC":"0"}'), /reserved/);
  assert.throws(() => plan({"migration.sql": "select 1;"}), /no supported project/);
});

test("uses well-formed test evidence and distinguishes measured Rust benchmarks", () => {
  const nested = "<testsuite tests='1'><testsuite tests='1'><testcase name='ok'/></testsuite></testsuite>";
  assert.deepEqual(fromJUnit([nested]), {tests: 1, skips: 0, failures: 0});
  assert.throws(() => fromJUnit(["<testsuite tests='2'><testcase name='ok'/></testsuite>"]), /inconsistent/);
  assert.throws(() => fromJsJson('{"numTotalTests":2,"numPendingTests":0,"numTodoTests":true,"numFailedTests":0}'));
  assert.throws(() => verifyEvidence(fromRust("test result: ok. 0 passed; 0 failed; 0 ignored; 1 measured; 0 filtered out")), /No tests/);
  assert.equal(testKind("cross-env APP_MODE=test vitest run --watch=false"), "vitest");
  assert.throws(() => testKind("vitest --watch"), /skip discovery/);
});

test("rejects incomplete OSV results and distinguishes a failure report", () => {
  assert.deepEqual(validateOsvReport('{"results":[]}', 0), []);
  assert.throws(() => validateOsvReport('{"results":[]}', 1), /failed without/);
  assert.throws(() => validateOsvReport('{"results":[{"source":{"path":"Cargo.lock"}}]}', 0), /incomplete/);
});

test("checks parsed project plans again before running tools", () => {
  const project = plan({"go.mod": "module example.test/project\ngo 1.27.5"}).jobs[0];
  assert.equal(validateProject(project), project);
  assert.throws(() => validateProject({...project, workspace: "../untracked"}), /Go workspace/);
  assert.throws(() => validateProject({...project, version: "latest"}), /runtime version/);
});

test("assigns Go modules to their shared go.work file", () => {
  const result = plan({
    "go.work": "go 1.27.5\nuse (\n  ./pkg/a\n  ./pkg/b\n)\n",
    "pkg/a/go.mod": "module example.test/a\ngo 1.27.4\n",
    "pkg/b/go.mod": "module example.test/b\ngo 1.27.4\n",
    "tools/go.mod": "module example.test/tools\ngo 1.27.3\n",
  });
  assert.deepEqual(result.jobs.map(({workspace, version}) => [workspace, version]), [
    ["go.work", "1.27.5"], ["go.work", "1.27.5"], ["", "1.27.3"],
  ]);
});

test("captures process status, reports failures and times out waiting workers", async () => {
  const ok = await command(process.execPath, ["-e", "process.stdout.write('ok')"], {capture: true, result: true});
  assert.deepEqual(ok, {status: 0, stdout: "ok"});
  await assert.rejects(command(process.execPath, ["-e", "process.exit(3)"]), /failed \(3\)/);
  await assert.rejects(command(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {timeout: 50}), /timed out/);
});

test("keeps Maven test-scope transitive dependencies in the audit inventory", () => {
  const coordinates = {groupId: "org.example.fixture", artifactId: "sample", version: "1.0.0"};
  const transitive = {groupId: "org.example.test", artifactId: "transitive", version: "1.1.0", scope: "test"};
  const tree = {...coordinates, children: [{...coordinates, artifactId: "unit", scope: "test", children: [transitive]}]};
  assert.deepEqual(mavenComponents(tree).map(({purl}) => purl), [
    "pkg:maven/org.example.fixture/unit@1.0.0", "pkg:maven/org.example.test/transitive@1.1.0",
  ]);
  assert.throws(() => mavenComponents({...coordinates, children: [{}]}), /invalid dependency coordinates/);
});
