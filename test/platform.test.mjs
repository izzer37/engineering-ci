
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlan } from "../platform/plan.mjs";
import { gate } from "../platform/entry.mjs";
import { publicEnvironment } from "../platform/environment.mjs";
import { projectEnvironment } from "../platform/command.mjs";
import { fromGo, fromJsJson, fromJUnit, fromRust, fromTap, verifyEvidence } from "../platform/reports.mjs";
import { scanRange } from "../platform/secrets.mjs";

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
  const tree = {"app/package.json": "{}", "app/package-lock.json": "{}", "app/index.js": "",
    "service/main.py": "print('service')"};
  assert.throws(() => plan(tree), /no supported project: service\/main.py/);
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
  assert.deepEqual(gradle[0].lockFiles, ["app/gradle.lockfile", "gradle.lockfile"]);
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
  assert.deepEqual(project.jobs[0].lockFiles, ["pom.xml", "core/pom.xml", "core/child/pom.xml"]);
});

test("gate fails if a required matrix, scan or plan was not successful", () => {
  const good = {plan: "success", secrets: "success", verify: "success", count: "2", kind: "projects"};
  assert.equal(gate(good), "2 project jobs passed");
  assert.throws(() => gate({...good, verify: "skipped"}));
  assert.throws(() => gate({...good, secrets: "cancelled"}));
  assert.throws(() => gate({...good, plan: "failure"}));
  assert.throws(() => gate({...good, count: "0"}));
  assert.throws(() => gate({...good, count: ""}));
  assert.doesNotThrow(() => gate({...good, verify: "skipped", count: "0", kind: "content"}));
});

test("test reports fail on no tests, unexpected skips and malformed counts", () => {
  assert.throws(() => verifyEvidence(fromTap("# tests 0\n# fail 0\n# skipped 0")), /No tests/);
  assert.throws(() => verifyEvidence(fromTap("# tests 3\n# fail 0\n# skipped 2")), /Unexpected/);
  assert.throws(() => verifyEvidence(fromJsJson('{"numTotalTests":3,"numFailedTests":0}')), /Invalid/);
  assert.throws(() => verifyEvidence(fromJUnit([])), /No tests/);
  assert.throws(() => fromJUnit(['<!DOCTYPE junit>']), /declarations/);
  assert.doesNotThrow(() => verifyEvidence(fromJUnit(['<testsuite tests="2" skipped="1" failures="0" errors="0">']), 1));
  assert.throws(() => verifyEvidence(fromGo('{"Test":"TestExample","Action":"skip"}')), /No tests/);
  assert.throws(() => verifyEvidence(fromRust("test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out")), /Unexpected/);
});

test("secrets scanner uses all history when there is no push base and refuses incomplete PR history", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  assert.equal(scanRange("push", "0".repeat(40), head, () => assert.fail()), head);
  assert.equal(scanRange("pull_request", base, head, () => base + "\n"), base + ".." + head);
  assert.throws(() => scanRange("pull_request", "", head, () => ""), /base is missing/);
  assert.throws(() => scanRange("pull_request", base, head, () => ""), /complete/);
});
