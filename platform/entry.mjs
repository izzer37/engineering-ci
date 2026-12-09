
import { appendFileSync } from "node:fs";
import { scanSecrets } from "./secrets.mjs";
import { verifyProject } from "./verify.mjs";

export function gate({plan, secrets, verify, count, kind}) {
  if (plan !== "success" || secrets !== "success") throw new Error("Planning or secrets checks did not pass");
  if (!/^\d+$/.test(count ?? "")) throw new Error("No valid matrix result");
  if (kind === "content" && count === "0" && verify === "skipped") return "Content-only repository scanned";
  if (kind === "projects" && Number(count) > 0 && verify === "success") return count + " project jobs passed";
  throw new Error("Planned verification was skipped, unsuccessful or inconsistent");
}

async function main() {
  let verdict;
  switch (process.argv[2]) {
    case "secret-scan":
      await scanSecrets();
      verdict = "Secret scan passed";
      break;
    case "verify": {
      const project = JSON.parse(process.env.CI_PROJECT ?? "");
      await verifyProject(project);
      verdict = project.id + " verification passed";
      break;
    }
    case "gate":
      verdict = gate({
        plan: process.env.CI_PLAN_RESULT, secrets: process.env.CI_SECRETS_RESULT,
        verify: process.env.CI_VERIFY_RESULT, count: process.env.CI_COUNT, kind: process.env.CI_KIND,
      });
      break;
    default:
      throw new Error("Unsupported platform operation");
  }
  console.log(verdict);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, verdict + "\n");
}

if (process.argv[2]) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
