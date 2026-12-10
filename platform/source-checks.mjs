import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { command } from "./command.mjs";

const parsePowerShell = [
  "$tokens=$null; $errors=$null;",
  "[System.Management.Automation.Language.Parser]::ParseFile($env:CI_SOURCE_FILE,[ref]$tokens,[ref]$errors) | Out-Null;",
  "if ($errors.Count) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }",
].join(" ");

export async function checkShellSource(root, files) {
  for (const file of files) {
    const path = join(root, file);
    if (file.toLowerCase().endsWith(".sh")) {
      await command("bash", ["--noprofile", "--norc", "-n", "--", path], {cwd: root, timeout: 20_000});
    } else if (file.toLowerCase().endsWith(".ps1")) {
      await command("pwsh", ["-NonInteractive", "-NoProfile", "-Command", parsePowerShell],
        {cwd: root, env: {CI_SOURCE_FILE: path}, timeout: 30_000});
    }
  }
}

export function validateTrackedLinks(root, links, regularFiles) {
  const known = new Set(regularFiles);
  for (const link of links) {
    const file = join(root, link);
    const destination = lstatSync(file).isSymbolicLink() ? realpathSync(file) : resolve(dirname(file), readFileSync(file, "utf8").trim());
    const target = relative(root, destination);
    const normalized = target.replaceAll("\\", "/");
    if (isAbsolute(target) || normalized === ".." || normalized.startsWith("../") ||
        (!known.has(normalized) && !regularFiles.some(path => path.startsWith(normalized + "/")))) {
      throw new Error("Tracked link must point to nearby tracked source: " + link);
    }
  }
}
