
function counts(tests, skips, failures = 0) {
  if (![tests, skips, failures].every(v => Number.isSafeInteger(v) && v >= 0) || skips + failures > tests) {
    throw new Error("Invalid test evidence");
  }
  return {tests, skips, failures};
}
export function verifyEvidence(evidence, allowSkipped = 0) {
  const {tests, skips, failures} = counts(evidence.tests, evidence.skips, evidence.failures);
  if (tests === 0 || skips === tests) throw new Error("No tests actually ran");
  if (failures) throw new Error("Test report records failures");
  if (skips > allowSkipped) throw new Error("Unexpected skipped tests: " + skips + " (allowed " + allowSkipped + ")");
  return evidence;
}
export function fromTap(output) {
  const tests = output.match(/^# tests (\d+)\s*$/m);
  const skips = output.match(/^# skipped (\d+)\s*$/m);
  const failures = output.match(/^# fail (\d+)\s*$/m);
  if (!tests || !skips || !failures) throw new Error("Node returned no TAP summary");
  const todo = Number(output.match(/^# todo (\d+)\s*$/m)?.[1] ?? 0);
  return counts(Number(tests[1]), Number(skips[1]) + todo, Number(failures[1]));
}
export function fromJsJson(text) {
  const r = JSON.parse(text);
  return counts(r.numTotalTests, r.numPendingTests + (r.numTodoTests ?? 0), r.numFailedTests);
}
export function fromJUnit(reports) {
  let total = counts(0, 0, 0);
  for (const report of reports) {
    if (/<!DOCTYPE|<!ENTITY/i.test(report)) throw new Error("Unexpected declarations in JUnit report");
    for (const match of report.matchAll(/<testsuite\b[^>]*>/g)) {
      const get = (key, fallback = 0) => Number(match[0].match(new RegExp("\\b" + key + '="(\\d+)"'))?.[1] ?? fallback);
      const evidence = counts(get("tests", NaN), get("skipped"), get("failures") + get("errors"));
      total = counts(total.tests + evidence.tests, total.skips + evidence.skips, total.failures + evidence.failures);
    }
  }
  return total;
}
export function fromGo(output) {
  let tests = 0, skips = 0, failures = 0;
  for (const row of output.trim().split("\n").filter(Boolean)) {
    const event = JSON.parse(row);
    if (event.Test && ["pass","skip","fail"].includes(event.Action)) {
      tests++;
      if (event.Action === "skip") skips++;
      if (event.Action === "fail") failures++;
    }
  }
  return counts(tests, skips, failures);
}
export function fromRust(output) {
  let tests = 0, skips = 0, failures = 0;
  for (const row of output.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out/mg)) {
    const [passed, failed, ignored, measured, filtered] = row.slice(1).map(Number);
    tests += passed + failed + ignored + measured + filtered;
    skips += ignored + filtered;
    failures += failed;
  }
  return counts(tests, skips, failures);
}
