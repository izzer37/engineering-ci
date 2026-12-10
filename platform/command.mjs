import { spawnSync } from "node:child_process";

const runnerVariables = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "TERM",
  "SYSTEMROOT", "WINDIR", "USERPROFILE", "PATHEXT", "COMSPEC", "APPDATA", "LOCALAPPDATA",
  "JAVA_HOME", "GOROOT", "VIRTUAL_ENV", "GITHUB_SHA", "GITHUB_REF", "GITHUB_REPOSITORY", "CI",
]);

export function projectEnvironment(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runnerVariables.has(key.toUpperCase())));
  const merged = {...env, ...overrides};
  for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GH_TOKEN", "GITHUB_TOKEN", "CI_PUBLIC_ENV_JSON"]) {
    delete merged[key];
  }
  return merged;
}

export function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    cwd: options.cwd,
    env: projectEnvironment(options.env),
    encoding: "utf8",
    input: options.input,
    stdio: [options.input === undefined ? "ignore" : "pipe", options.capture ? "pipe" : "inherit", "inherit"],
    timeout: options.timeout ?? 300_000,
    maxBuffer: 32 * 1024 * 1024,
    shell: false,
  });
  if (result.error || result.status === null || ![0, ...(options.accept ?? [])].includes(result.status)) {
    if (options.showOutputOnFailure && result.stdout) process.stderr.write(result.stdout.slice(-16_384) + "\n");
    const status = result.error?.code ?? result.status ?? result.signal;
    throw new Error(program + " failed (" + status + ") in " + (options.cwd ?? process.cwd()), {cause: result.error});
  }
  if (options.result) return {status: result.status, stdout: result.stdout};
  return options.capture ? result.stdout : "";
}
