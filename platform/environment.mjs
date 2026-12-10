import { parseDocument } from "yaml";

const reserved = /^(?:ACTIONS_|AWS_|AZURE_|CI(?:_|$)|CC$|CXX$|AR$|CFLAGS$|CXXFLAGS$|CPPFLAGS$|LDFLAGS$|PKG_CONFIG|CLASSPATH$|CMAKE_|COREPACK_|CARGO_|DOCKER_|GITHUB_|GH_|GIT_|GO(?:FLAGS$|TOOLCHAIN$|PROXY$|SUMDB$|ENV$|ROOT$|PATH$|DEBUG$|EXPERIMENT$|WORK$|PRIVATE$|NO(?:PROXY|SUMDB)$)|CGO_|GRADLE_|JAVA_|JDK_|LD_|DYLD_|MAVEN_|NODE_|NPM_|PIP_|PNPM_|PYTHON|RUST|RUNNER_|SSL_|UV_|YARN_|TRIVY_|OSV_|BASH|SHELLOPTS$|ENV$|HOME$|HOSTNAME$|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$|PATH$|PORT$|SHELL$|TMP(?:DIR)?$|TEST_APP_BASE_URL$|TEST_DATABASE_URL$|DATABASE(?:_ADMIN)?_URL$)/;
const credential = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|API_KEY)(?:_|$)/;

export function publicEnvironment(raw = "") {
  if (raw === "") return {};
  if (Buffer.byteLength(raw) > 12_000) throw new Error("Public environment exceeds the configuration limit");
  let entries;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || Object.getPrototypeOf(parsed) !== Object.prototype || parseDocument(raw, {schema: "json"}).errors.length) {
      throw new Error();
    }
    entries = Object.entries(parsed);
  } catch {
    throw new Error("Public environment must be a JSON object with unique names");
  }
  if (entries.length > 32) throw new Error("Public environment has too many entries");
  for (const [key, value] of entries) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || reserved.test(key) || credential.test(key)) {
      throw new Error("Public environment contains a reserved or invalid variable name");
    }
    if (typeof value !== "string" || Buffer.byteLength(value) > 2_048 ||
        /[\x00-\x1f\x7f]/.test(value) || /:\/\/[^\/\s]+@/.test(value)) {
      throw new Error("Public environment values must be single-line strings without embedded credentials");
    }
  }
  return Object.fromEntries(entries);
}
