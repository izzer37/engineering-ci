import { appendFileSync, readFileSync } from "node:fs";

const {maxJobs} = JSON.parse(readFileSync(new URL("./defaults.json", import.meta.url), "utf8"));

export function gate({plan, secrets, verify, count, kind, matrix}) {
  if (plan !== "success") throw new Error("Planning did not pass");
  if (secrets !== "success") throw new Error("Secret scan did not pass");
  if (!/^(?:0|[1-9]\d?)$/.test(count ?? "") || Number(count) > maxJobs) throw new Error("No valid matrix result");
  const entries = JSON.parse(matrix ?? "{}").include;
  if (!Array.isArray(entries) || new Set(entries.map(job => job?.id)).size !== entries.length) {
    throw new Error("Invalid planned matrix");
  }
  if (kind === "content" && count === "0" && entries.length === 1 &&
      entries[0]?.id === "content" && verify === "skipped") return "Content-only repository scanned";
  if (kind === "projects" && Number(count) > 0 && entries.length === Number(count) &&
      entries.every(job => /^[a-z]+-[0-9a-f]{10}$/.test(job?.id)) && verify === "success") {
    return count + " project jobs passed";
  }
  throw new Error("Planned verification was skipped, unsuccessful or inconsistent");
}

async function main() {
  let verdict;
  switch (process.argv[2]) {
    case "secret-scan": {
      const {scanSecrets} = await import("./secrets.mjs");
      await scanSecrets();
      verdict = "Secret scan passed";
      break;
    }
    case "verify": {
      const {verifyProject} = await import("./verify.mjs");
      const project = JSON.parse(process.env.CI_PROJECT ?? "");
      await verifyProject(project);
      verdict = project.id + " verification passed";
      break;
    }
    case "gate":
      verdict = gate({
        plan: process.env.CI_PLAN_RESULT, secrets: process.env.CI_SECRETS_RESULT,
        verify: process.env.CI_VERIFY_RESULT, count: process.env.CI_COUNT, kind: process.env.CI_KIND,
        matrix: process.env.CI_MATRIX,
      });
      break;
    default:
      throw new Error("Expected a platform operation (secret-scan, verify, or gate)");
  }
  console.log(verdict);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, verdict + "\n");
    } catch {
      console.warn("Unable to record the job summary");
    }
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
