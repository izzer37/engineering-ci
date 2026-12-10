import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./command.mjs";
import { executable } from "./download.mjs";

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export async function scanRange(event, base, head, git) {
  if (!objectId.test(head)) throw new Error("Secrets scan is missing the verified commit");
  if (!base || /^0{40}$|^0{64}$/.test(base)) {
    if (event === "pull_request") throw new Error("PR base is missing");
    return head;
  }
  if (!objectId.test(base) || base.length !== head.length) throw new Error("Invalid base commit");
  let origin;
  try {
    origin = (await git(["merge-base", base, head])).trim();
  } catch (error) {
    throw new Error("Unable to establish a complete secrets scan range", {cause: error});
  }
  if (!objectId.test(origin) || origin.length !== head.length) throw new Error("Unable to establish a complete secrets scan range");
  return origin === head ? null : origin + ".." + head;
}

export async function scanSecrets() {
  const git = args => command("git", args, {capture: true});
  const checkout = (await git(["rev-parse", "HEAD"])).trim();
  const head = process.env.CI_HEAD || checkout;
  const event = process.env.GITHUB_EVENT_NAME;
  const range = await scanRange(event, process.env.CI_BASE, head, git);
  if (head !== checkout) {
    if (event !== "pull_request") throw new Error("Secrets scan HEAD differs from checkout");
    await git(["merge-base", "--is-ancestor", head, checkout]);
  }
  if ((await git(["write-tree"])).trim() !== (await git(["rev-parse", "HEAD^{tree}"])).trim()) {
    throw new Error("Secrets scan requires an index matching the checkout");
  }

  const work = mkdtempSync(join(tmpdir(), "engineering-gitleaks-"));
  try {
    const binary = await executable("gitleaks", work);
    const config = join(work, "gitleaks.toml");
    writeFileSync(config, "[extend]\nuseDefault = true\n", {mode: 0o600});
    const options = ["--redact=100", "--config", config, "--gitleaks-ignore-path", "/dev/null", "--ignore-gitleaks-allow"];
    if (range) await command(binary, ["git", ...options, "--log-opts=--diff-merges=first-parent " + range, process.cwd()],
      {timeout: 420_000});
    const tree = join(work, "tree");
    mkdirSync(tree);
    await git(["checkout-index", "--all", "--prefix=" + tree + "/"]);
    await command(binary, ["dir", ...options, tree]);
  } finally {
    try {
      rmSync(work, {recursive: true, force: true});
    } catch {
      console.warn("Unable to remove the temporary secret scan directory");
    }
  }
}
