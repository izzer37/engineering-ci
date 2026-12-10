import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const runnerVariables = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "TERM",
  "SYSTEMROOT", "WINDIR", "USERPROFILE", "PATHEXT", "COMSPEC", "APPDATA", "LOCALAPPDATA",
  "JAVA_HOME", "GOROOT", "VIRTUAL_ENV", "GITHUB_SHA", "GITHUB_REF", "GITHUB_REPOSITORY", "CI",
]);
const groupSupported = process.platform !== "win32";

export function projectEnvironment(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runnerVariables.has(key.toUpperCase())));
  const merged = {...env, ...overrides};
  for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GH_TOKEN", "GITHUB_TOKEN", "CI_PUBLIC_ENV_JSON"]) {
    delete merged[key];
  }
  return merged;
}

function signalGroup(child, signal) {
  if (!child.pid) return false;
  try {
    return groupSupported ? process.kill(-child.pid, signal) : child.kill(signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

export async function stopProcessGroup(child) {
  if (signalGroup(child, "SIGTERM")) {
    await delay(500);
    signalGroup(child, "SIGKILL");
  }
}

export async function command(program, args, options = {}) {
  const child = spawn(program, args, {
    cwd: options.cwd,
    env: projectEnvironment(options.env),
    stdio: [options.input === undefined ? "ignore" : "pipe", options.capture ? "pipe" : "inherit", "inherit"],
    detached: groupSupported,
    shell: false,
  });
  const chunks = [];
  const maxCapture = options.maxCapture ?? 128 * 1024 * 1024;
  let size = 0;
  let error;
  let shutdown;
  function stop(cause) {
    if (!shutdown) {
      error = cause;
      shutdown = stopProcessGroup(child).catch(failure => { cause.stopFailure = failure; });
    }
  }

  child.stdout?.on("data", chunk => {
    size += chunk.length;
    if (size > maxCapture) {
      stop(new Error("captured output exceeded " + maxCapture + " bytes"));
      return;
    }
    chunks.push(chunk);
    if (options.streamOutput) process.stdout.write(chunk);
  });
  child.stdin?.on("error", cause => {
    if (cause.code !== "EPIPE") stop(cause);
  });
  child.stdin?.end(options.input);
  const timeout = setTimeout(() => stop(new Error("operation timed out")), options.timeout ?? 300_000);
  const {status, signal} = await new Promise(resolve => {
    child.once("error", cause => { error ??= cause; });
    child.once("close", (status, signal) => resolve({status, signal}));
  });
  clearTimeout(timeout);
  await shutdown;

  const stdout = Buffer.concat(chunks).toString("utf8");
  if (error || status === null || (status !== 0 && !options.accept?.includes(status))) {
    if (options.showOutputOnFailure && !options.streamOutput && stdout) process.stderr.write(stdout.slice(-16_384) + "\n");
    throw new Error(program + " failed (" + (error?.message ?? status ?? signal) + ") in " + (options.cwd ?? process.cwd()), {cause: error});
  }
  if (options.result) return {status, stdout};
  return options.capture ? stdout : "";
}
