import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { command } from "./command.mjs";

const tools = {
  gitleaks: {
    asset: "https://api.github.com/repos/gitleaks/gitleaks/releases/assets/378332058",
    url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    tar: true,
  },
  trivy: {
    asset: "https://api.github.com/repos/aquasecurity/trivy/releases/assets/816999499",
    url: "https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz",
    sha256: "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6",
    tar: true,
  },
  "osv-scanner": {
    asset: "https://api.github.com/repos/google/osv-scanner/releases/assets/726165286",
    url: "https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner_linux_amd64",
    sha256: "fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8",
  },
};
const maxBytes = 160 * 1024 * 1024;

async function download(tool, pin, file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch(attempt === 1 ? pin.asset : pin.url, {
        signal: AbortSignal.timeout(45_000), headers: {Accept: "application/octet-stream"},
      });
      if (!response.ok || !response.body || response.headers.get("content-type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new Error("HTTP " + response.status);
      }
      if (Number(response.headers.get("content-length")) > maxBytes) {
        await response.body.cancel();
        throw new Error("Scanner archive exceeds download limit");
      }
      let size = 0;
      const hash = createHash("sha256");
      const verify = new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          if (size > maxBytes) return done(new Error("Scanner archive exceeds download limit"));
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(file, {mode: 0o600}));
      if (hash.digest("hex") !== pin.sha256) throw new Error("Scanner checksum mismatch: " + tool);
      return;
    } catch (error) {
      await rm(file, {force: true});
      if (attempt === 2 || /checksum mismatch|download limit/.test(error.message)) {
        throw new Error("Unable to download " + tool + ": " + error.message, {cause: error});
      }
      await setTimeout(1000 * (attempt + 1));
    }
  }
  throw new Error("Scanner asset unavailable: " + tool);
}

export async function executable(tool, target) {
  if (!Object.hasOwn(tools, tool)) throw new Error("Unknown scanner: " + tool);
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Scanner requires Linux x64");
  const pin = tools[tool];
  const path = join(target, tool);
  const file = path + (pin.tar ? ".tar.gz" : ".download");
  await download(tool, pin, file);

  if (pin.tar) await command("tar", ["-C", target, "-xzf", file, tool]);
  else await rename(file, path);
  await chmod(path, 0o700);
  return path;
}
