import { readFileSync } from "node:fs";

export const defaults = JSON.parse(readFileSync(new URL("./defaults.json", import.meta.url), "utf8"));
export const stacks = new Set(["node", "python", "gradle", "maven", "go", "rust", "docker"]);
const versionPatterns = {
  node: /^(?:v?\d+(?:\.(?:\d+|x)){0,2}|lts\/[a-z*!-]+)$/,
  python: /^\d+(?:\.(?:\d+|x)){0,2}(?:[ab]\d+|rc\d+)?$/,
  go: /^\d+\.\d+(?:\.\d+)?(?:rc\d+|beta\d+)?$/,
  gradle: /^\d+(?:\.\d+){0,2}(?:\+[A-Za-z0-9.]+)?$/,
  maven: /^\d+(?:\.\d+){0,2}(?:\+[A-Za-z0-9.]+)?$/,
  rust: /^(?:\d+\.\d+\.\d+|nightly-\d{4}-\d{2}-\d{2})(?:-[A-Za-z0-9_-]+)?$/,
};

export function safeDir(value) {
  return value === "." || (typeof value === "string" && value.length <= 160 &&
    /^[\p{L}\p{M}\p{N}_.@ /+-]+$/u.test(value) && value.split("/").every(part => part && part !== "." && part !== ".."));
}

function validTests(value) {
  return ["required", "none"].includes(value?.mode) && Number.isSafeInteger(value.allowSkipped) &&
    value.allowSkipped >= 0 && value.allowSkipped <= 200 &&
    ((value.mode === "required" && value.allowSkipped === 0) ||
      (typeof value.reason === "string" && value.reason.trim().length >= 12));
}

function validPaths(value) {
  return Array.isArray(value) && value.length <= 512 && value.every(safeDir);
}

export function validateProject(project) {
  const stack = project?.stack;
  if (!stacks.has(stack) || !safeDir(project.dir) || !validTests(project) ||
      !new RegExp("^" + stack + "-[0-9a-f]{10}$").test(project.id) ||
      !["moderate", "high", "critical"].includes(project.severity) || typeof project.cache !== "boolean") {
    throw new Error("Invalid planned project");
  }
  if (stack !== "docker" && (typeof project.version !== "string" || !versionPatterns[stack].test(project.version))) {
    throw new Error("Invalid " + stack + " runtime version for " + project.dir);
  }
  switch (stack) {
    case "node":
      if (!["npm", "yarn", "pnpm"].includes(project.manager) || !safeDir(project.lock) ||
          !Array.isArray(project.workspaceTests) || project.workspaceTests.length > 512 ||
          !project.workspaceTests.every(member => safeDir(member.dir) && validTests(member)) ||
          !["", "postgres"].includes(project.integration)) throw new Error("Invalid planned Node project");
      break;
    case "python":
      if (!["pip", "uv"].includes(project.manager) || !validPaths(project.members)) throw new Error("Invalid planned Python project");
      break;
    case "maven":
      if (!validPaths(project.manifests) || !project.manifests.length || !validPaths(project.members)) {
        throw new Error("Invalid planned Maven project");
      }
      break;
    case "gradle":
      if (!validPaths(project.lockFiles) || !validPaths(project.members)) throw new Error("Invalid planned Gradle project");
      break;
    case "rust":
      if (!safeDir(project.lock) || !validPaths(project.members) || !["minimal", "default", "complete"].includes(project.profile) ||
          !Array.isArray(project.components) ||
          !Array.isArray(project.targets)) throw new Error("Invalid planned Rust project");
      break;
    case "docker":
      if (!safeDir(project.context)) throw new Error("Invalid planned Docker context");
      break;
    case "go":
      if (project.workspace !== "" && !safeDir(project.workspace)) throw new Error("Invalid planned Go workspace");
      break;
  }
  return project;
}
