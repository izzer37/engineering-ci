
import { spawnSync } from "node:child_process";

export function command(program, args, options = {}) {
  const env = { ...process.env, ...options.env };
  for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GH_TOKEN", "GITHUB_TOKEN"]) {
    delete env[key];
  }
  const result = spawnSync(program, args, {
    cwd: options.cwd,
    env,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
    timeout: options.timeout ?? 300_000,
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
  });
  if (result.error) throw new Error(program + " could not finish: " + (result.error.code ?? "runner error"));
  if (result.status === null || ![0, ...(options.accept ?? [])].includes(result.status)) {
    throw new Error(program + " exited with status " + (result.status ?? result.signal));
  }
  return options.capture ? result.stdout : "";
}
