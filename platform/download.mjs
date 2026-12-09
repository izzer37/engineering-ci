
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command } from "./command.mjs";

const tools = {
  gitleaks: {
    url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    tar: true,
  },
  trivy: {
    url: "https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz",
    sha256: "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6",
    tar: true,
  },
  "osv-scanner": {
    url: "https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner_linux_amd64",
    sha256: "fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8",
  },
};

export async function executable(tool, target) {
  const pin = tools[tool];
  if (!pin || process.platform !== "linux" || process.arch !== "x64") throw new Error("Unsupported scanner platform");
  const response = await fetch(pin.url, {signal: AbortSignal.timeout(90_000)});
  if (!response.ok) throw new Error("Scanner download failed: " + response.status);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(buffer).digest("hex") !== pin.sha256) {
    throw new Error("Scanner checksum mismatch: " + tool);
  }
  const path = join(target, tool);
  if (pin.tar) {
    const tar = path + ".tar.gz";
    writeFileSync(tar, buffer, {mode: 0o600});
    command("tar", ["-C", target, "-xzf", tar, tool]);
  } else {
    writeFileSync(path, buffer, {mode: 0o700});
  }
  chmodSync(path, 0o700);
  return path;
}
