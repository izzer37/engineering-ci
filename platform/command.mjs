
import { spawnSync } from "node:child_process";

export function projectEnvironment(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GH_TOKEN", "GITHUB_TOKEN", "CI_PUBLIC_ENV_JSON"]) {
    delete env[key];
  }
  return env;
}

export function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd,
    env: projectEnvironment(options.env),
    encoding: "utf8",
    input: options.input,
    stdio: [options.input === undefined ? "ignore" : "pipe", options.capture ? "pipe" : "inherit", "inherit"],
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
