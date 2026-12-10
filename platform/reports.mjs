import { xml } from "./manifests.mjs";

function counts(tests, skips, failures = 0) {
  if (![tests, skips, failures].every(v => Number.isSafeInteger(v) && v >= 0) || skips + failures > tests) {
    throw new Error("Invalid test evidence");
  }
  return {tests, skips, failures};
}

export function verifyEvidence(evidence, allowSkipped = 0) {
  if (!Number.isSafeInteger(allowSkipped) || allowSkipped < 0) throw new Error("Invalid test skip budget");
  const {tests, skips, failures} = counts(evidence.tests, evidence.skips, evidence.failures);
  if (tests === 0 || skips === tests) throw new Error("No tests actually ran");
  if (failures) throw new Error("Test report records failures");
  if (skips > allowSkipped) throw new Error("Unexpected skipped tests: " + skips + " (allowed " + allowSkipped + ")");
  return evidence;
}

export function fromTap(output) {
  const headers = output.match(/^TAP version 13\r?$/gm) ?? [];
  const plans = output.match(/^1\.\.\d+\r?$/gm) ?? [];
  if (headers.length !== 1 || plans.length !== 1) throw new Error("Expected one complete Node TAP report");
  const header = output.indexOf(headers[0]);
  const plan = output.indexOf(plans[0], header + headers[0].length);
  if (plan < 0) throw new Error("Node TAP plan must follow its header");
  const expected = Number(plans[0].trim().slice(3));
  const rows = [...output.slice(header, plan).matchAll(/^(?:not )?ok (\d+)(?:\s+-|\s*$)/gm)];
  if (rows.length !== expected || rows.some((row, i) => Number(row[1]) !== i + 1)) {
    throw new Error("Node TAP plan does not match the test events");
  }
  const summary = output.slice(plan + plans[0].length);
  const field = name => {
    const values = [...summary.matchAll(new RegExp("^# " + name + " (\\d+)\\r?$", "gm"))];
    if (values.length !== 1) throw new Error("Invalid Node TAP summary field: " + name);
    return Number(values[0][1]);
  };
  const result = counts(field("tests"), field("skipped") + field("todo"), field("fail") + field("cancelled"));
  if (field("pass") + result.skips + result.failures !== result.tests) throw new Error("Inconsistent Node TAP summary");
  return result;
}

export function fromJsJson(text) {
  const report = JSON.parse(text);
  const pending = counts(report.numTotalTests, report.numPendingTests, report.numFailedTests);
  const todo = report.numTodoTests === undefined ? 0 : counts(report.numTodoTests, 0).tests;
  const result = counts(pending.tests, pending.skips + todo, pending.failures);
  if (report.numPassedTests !== undefined && report.numPassedTests !== result.tests - result.skips - result.failures) {
    throw new Error("Inconsistent JavaScript test report");
  }
  return result;
}

export function fromJUnit(reports) {
  let total = counts(0, 0, 0);
  for (const report of reports) {
    const stack = [];
    xml(report, {
      opentag({name, attributes}) {
        const parent = stack.at(-1);
        const suite = name === "testsuite" && (!parent || ["testsuite", "testsuites"].includes(parent.name));
        const test = name === "testcase" && parent?.suite;
        if (parent?.test && ["skipped", "failure", "error"].includes(name)) {
          const outcome = name === "skipped" ? "skip" : "fail";
          if (parent.outcome && parent.outcome !== outcome) throw new Error("Conflicting JUnit test outcome");
          parent.outcome = outcome;
        }
        stack.push({name, attributes, suite, test, tests: 0, skips: 0, failures: 0});
      },
      closetag() {
        const item = stack.pop();
        const parent = stack.at(-1);
        if (item.test) {
          parent.tests++;
          if (item.outcome === "skip") parent.skips++;
          if (item.outcome === "fail") parent.failures++;
        }
        if (!item.suite) return;
        const expected = {tests: item.tests, skipped: item.skips};
        if (item.attributes.failures !== undefined || item.attributes.errors !== undefined) {
          const failures = item.attributes.failures ?? "0";
          const errors = item.attributes.errors ?? "0";
          if (!/^\d+$/.test(failures) || !/^\d+$/.test(errors) || Number(failures) + Number(errors) !== item.failures) {
            throw new Error("JUnit suite has inconsistent failures");
          }
        }
        for (const [key, actual] of Object.entries(expected)) {
          if (item.attributes[key] !== undefined && (!/^\d+$/.test(item.attributes[key]) || Number(item.attributes[key]) !== actual)) {
            throw new Error("JUnit suite has inconsistent " + key);
          }
        }
        if (parent?.suite) {
          parent.tests += item.tests;
          parent.skips += item.skips;
          parent.failures += item.failures;
        } else {
          total = counts(total.tests + item.tests, total.skips + item.skips, total.failures + item.failures);
        }
      },
    });
  }
  return total;
}

export function fromGo(output) {
  const events = new Map();
  for (const row of output.trim().split("\n").filter(Boolean)) {
    const {Action, Package, Test} = JSON.parse(row);
    if (Action === "fail" && !Test) throw new Error("Go package tests failed");
    if (!Test || !["run", "pass", "skip", "fail"].includes(Action)) continue;
    const key = Package + "\0" + Test;
    const current = events.get(key);
    if (Action === "run" ? current !== undefined : current !== "run") throw new Error("Incomplete or duplicate Go test event");
    events.set(key, Action);
  }
  const parents = new Set();
  for (const key of events.keys()) {
    for (let slash = key.lastIndexOf("/"); slash > key.indexOf("\0"); slash = key.lastIndexOf("/", slash - 1)) {
      parents.add(key.slice(0, slash));
    }
  }
  let tests = 0, skips = 0, failures = 0;
  for (const [key, status] of events) {
    if (status === "run") throw new Error("Incomplete Go test event");
    if (status === "pass" && parents.has(key)) continue;
    tests++;
    if (status === "skip") skips++;
    if (status === "fail") failures++;
  }
  return counts(tests, skips, failures);
}

export function fromRust(output) {
  let tests = 0, skips = 0, failures = 0;
  for (const row of output.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out/mg)) {
    const [passed, failed, ignored, measured, filtered] = row.slice(1).map(Number);
    tests += passed + failed + ignored + measured + filtered;
    skips += ignored + measured + filtered;
    failures += failed;
  }
  return counts(tests, skips, failures);
}
