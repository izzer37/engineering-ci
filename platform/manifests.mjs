import { matchesGlob, posix } from "node:path";
import { SaxesParser } from "saxes";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

export const joinPath = (dir, name) => dir === "." ? name : dir + "/" + name;
export const beneath = (parent, path) => parent === "." || path.startsWith(parent + "/");

export function xml(source, events) {
  const parser = new SaxesParser({xmlns: false});
  parser.on("doctype", () => { throw new Error("DOCTYPE declarations are not supported"); });
  for (const [event, handler] of Object.entries(events)) parser.on(event, handler);
  parser.write(source).close();
}

export function mavenManifest(source) {
  const parents = [];
  const result = {modules: [], java: {}};
  let value = "";
  xml(source, {
    opentag(tag) {
      parents.push(tag.name.split(":").at(-1));
      value = "";
    },
    text(text) { value += text; },
    cdata(text) { value += text; },
    closetag() {
      const path = parents.join("/");
      if (path === "project/modules/module") result.modules.push(value.trim());
      if (parents.length === 3 && parents[0] === "project" && parents[1] === "properties" && /^\d+$/.test(value.trim())) {
        result.java[parents[2]] = value.trim();
      }
      parents.pop();
      value = "";
    },
  });
  return result;
}

export function parsedToml(source, name) {
  try {
    return parseToml(source);
  } catch (error) {
    throw new Error("Invalid TOML in " + name, {cause: error});
  }
}

export function nodeWorkspacePatterns(read, dir, manifest) {
  const file = joinPath(dir, "pnpm-workspace.yaml");
  const pnpm = read(file);
  const declared = pnpm === undefined ? (manifest.workspaces?.packages ?? manifest.workspaces) :
    parseYaml(pnpm, {maxAliasCount: 16})?.packages;
  return patterns(declared, "workspace packages in " + dir);
}

export function patterns(values, label) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > 512 ||
      !values.every(value => typeof value === "string" && value.length > 0 && value.length <= 160)) {
    throw new Error("Invalid " + label);
  }
  return values;
}

export function matchesWorkspace(dir, patterns) {
  const matches = pattern => matchesGlob(dir, posix.normalize(pattern).replace(/\/$/, ""));
  return patterns.some(pattern => !pattern.startsWith("!") && matches(pattern)) &&
    !patterns.some(pattern => pattern.startsWith("!") && matches(pattern.slice(1)));
}

export function gradleProjects(source, dir) {
  const projects = new Set([dir]);
  const settings = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const line of settings.matchAll(/^\s*include\b\s*(?:\(([^)]*)\)|([^\n]+))/gm)) {
    for (const name of (line[1] ?? line[2]).matchAll(/["']:?([A-Za-z0-9_.:-]+)["']/g)) {
      projects.add(joinPath(dir, name[1].replaceAll(":", "/")));
    }
  }
  for (const change of settings.matchAll(/project\s*\(\s*["']:([^"']+)["']\s*\)\s*\.projectDir\s*=\s*file\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    projects.delete(joinPath(dir, change[1].replaceAll(":", "/")));
    projects.add(joinPath(dir, change[2]));
  }
  return projects;
}

export function goWorkspaceMembers(source) {
  const paths = [];
  let block = false;
  for (const row of source.split(/\r?\n/)) {
    const trimmed = row.trim();
    if (/^use\s*\(/.test(trimmed)) { block = true; continue; }
    if (block && /^\)/.test(trimmed)) { block = false; continue; }
    const line = block ? trimmed : trimmed.match(/^use\s+(.+)$/)?.[1];
    if (!line || line.startsWith("//")) continue;
    const path = line.match(/^(?:"([^"]+)"|([^\s]+))(?:\s+\/\/.*)?$/);
    if (!path) throw new Error("Unsupported go.work use directive");
    paths.push(path[1] ?? path[2]);
  }
  if (block) throw new Error("Unclosed go.work use block");
  return paths;
}

export function wrapperProperties(source) {
  const properties = new Map();
  for (const row of source.split(/\r?\n/)) {
    const match = row.match(/^\s*(distributionUrl|distributionSha256Sum|wrapperUrl|wrapperSha256Sum)\s*[=:]\s*(\S+)\s*$/);
    if (!match) continue;
    if (properties.has(match[1])) throw new Error("Duplicate wrapper property: " + match[1]);
    properties.set(match[1], match[2].replace(/\\:/g, ":"));
  }
  function validUrl(value) {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return url?.protocol === "https:" && !url.username && !url.password;
  }
  const sha = /^[0-9a-f]{64}$/i;
  if (!validUrl(properties.get("distributionUrl")) || !sha.test(properties.get("distributionSha256Sum"))) {
    throw new Error("Build wrapper requires an HTTPS distribution URL and SHA-256");
  }
  if (properties.has("wrapperUrl") &&
      (!validUrl(properties.get("wrapperUrl")) || !sha.test(properties.get("wrapperSha256Sum")))) {
    throw new Error("Downloaded wrapper binaries require an HTTPS URL and SHA-256");
  }
  return properties;
}

export function goVersion(source) {
  const version = /^go[ \t]+([\d.]+)(?:[ \t]*\/\/[^\r\n]*)?[ \t]*\r?$/m;
  const toolchain = /^toolchain[ \t]+go([\d.]+)(?:[ \t]*\/\/[^\r\n]*)?[ \t]*\r?$/m;
  return source.match(toolchain)?.[1] ?? source.match(version)?.[1];
}
