
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./command.mjs";
import { executable } from "./download.mjs";

export function scanRange(event, base, head, git) {
  const full = /^[a-f0-9]{40}$/;
  if (!full.test(head)) throw new Error("Secrets scan is missing the verified commit");
  if (!base || /^0{40}$/.test(base)) {
    if (event === "pull_request") throw new Error("PR base is missing");
    return head;
  }
  if (!full.test(base)) throw new Error("Invalid base commit");
  const origin = git(["merge-base", base, head]).trim();
  if (!full.test(origin)) throw new Error("Unable to establish a complete secrets scan range");
  return origin === head ? head : origin + ".." + head;
}

export async function scanSecrets() {
  const work = mkdtempSync(join(tmpdir(), "engineering-gitleaks-"));
  try {
    const binary = await executable("gitleaks", work);
    const config = join(work, "gitleaks.toml");
    writeFileSync(config, "[extend]\nuseDefault = true\n", {mode: 0o600});
    const git = args => command("git", args, {capture: true});
    const head = process.env.CI_HEAD || git(["rev-parse", "HEAD"]).trim();
    const range = scanRange(process.env.GITHUB_EVENT_NAME, process.env.CI_BASE, head, git);
    const options = ["--redact=100", "--config", config, "--gitleaks-ignore-path", "/dev/null", "--ignore-gitleaks-allow"];
    command(binary, ["git", ...options, "--log-opts=" + range, process.cwd()]);
    // Scan the resulting tree as well. Old secrets retained by the current branch still count.
    const tree = join(work, "tree");
    command("mkdir", ["-p", tree]);
    command("git", ["checkout-index", "--all", "--prefix=" + tree + "/"]);
    command(binary, ["dir", ...options, tree]);
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
}
