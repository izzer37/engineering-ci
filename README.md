
# Engineering CI

Engineering CI provides a reusable GitHub Actions workflow for mixed-stack
repositories. It discovers projects from tracked files, runs a bounded matrix on
GitHub-hosted runners, and publishes one required check named **Quality Gate**.
It has no dependency on a private GitHub repository, account App or server.

## Quick start

1. Copy [examples/ci.yml](examples/ci.yml) into `.github/workflows/ci.yml`.
   Replace `OWNER/REPOSITORY` with the repository hosting the published workflow
   and match the default branch name to your repository.
2. Commit your build files, lock files and test commands. Open a pull request to
   see the planned projects, credential scan, stack-specific jobs and Quality Gate.
3. Where branch protection is available, require the full check name
   `shared / Quality Gate` for the caller in the example.

The workflow runs on Ubuntu runners provided by GitHub. It uses read-only access
and does not need secrets. Private repositories use the account's included
Actions quota. Keep a matrix bound and cancel outdated runs in your caller.

## Caller inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `directory` | `.` | Restrict detection to a tracked repository subdirectory. |
| `java` | `21` | Java baseline when the project does not declare a version. |
| `node` | `24` | Node baseline when `.node-version` or `.nvmrc` is absent. |
| `python` | `3.12` | Python baseline when `.python-version` is absent. |
| `environment` | Empty | JSON object of nonsecret application settings. |

The standard default values resolve to exact versions listed in
[`platform/defaults.json`](platform/defaults.json). An explicit exact version in
the project overrides the baseline. Pin exact versions when reproducibility is
required. Major-only overrides can receive newer patch versions from the setup
action. `projects` reports the number of planned verification jobs.

## Public environment

Set the caller repository variable `ENGINEERING_CI_ENV` to a JSON object
such as `{"PUBLIC_APP_ORIGIN":"https://example.test"}`. A caller may instead
supply the reusable workflow's `environment` string input. An explicit nonempty
input replaces the repository variable. Use `{}` to disable the fallback.

Use public configuration only. GitHub configuration variables and workflow
inputs can appear in job logs. The platform validates names and values, reserves
runner and package-manager controls, and passes the selected values to project
installation, build and test commands. It does not forward the configuration to dependency
audits, the secret scanner, or Docker build arguments. Run pull requests only on
isolated GitHub-hosted runners with production credentials kept elsewhere. The PostgreSQL test
profile uses its own connection strings.

## Technology support

| Stack | Discovery and checks |
| --- | --- |
| Node.js / TypeScript | npm, pnpm and Yarn lock files. Supports package workspaces. Uses frozen installs, the native dependency audit, declared lint and build scripts, and Node TAP, Vitest or Jest reports. pnpm and Yarn need a pinned `packageManager` value. |
| Python | `uv.lock` or fully pinned requirements. Ruff, Bandit, pip-audit, compile checks and pytest reports. Python 3.10 or later. Locked Python projects must include pytest in their test dependencies. |
| Java / Kotlin / Fabric | Gradle wrapper validation, locked Gradle dependencies, build and JUnit evidence. Maven uses its checked-in wrapper, audits a resolved reactor dependency inventory, and verifies Surefire or Failsafe reports. Both JVM wrappers require checksum-pinned HTTPS distributions. OSV checks JVM dependency manifests. |
| Go | Version from `go.mod` or its toolchain line, plus vet, build, native test reports and govulncheck. |
| Rust | Cargo workspace, checked-in lock file, pinned toolchain, format, clippy and test results. OSV scans the Cargo lock. |
| Containers | Build the Dockerfile then scan the built image for vulnerabilities and credentials with Trivy. |
| Content | Credential scan when there are no supported project manifests or recognized source code. |

Source files without a recognized project produce a planning error. A Git submodule
needs its own CI and an explicit exclusion in the parent repository. Specify an
appropriate project manifest or an explicit exclusion for auxiliary files. A
failed, skipped or cancelled required job cannot produce a green Quality Gate.
Tests must execute. Node workspace packages with source files, including the
root package, need a test script or an explicit per-directory exemption. An
independent nested Node workspace needs its own lock file. Exemptions appear in
the job log. uv workspace members use the root lock file. Rust workspace jobs
run Clippy and tests across the workspace.

## Project policy

Put a JSON file named `.engineering-ci.json` in the repository root if the
defaults need changes. See the [example](examples/project-policy.json).

| Key | Behavior |
| --- | --- |
| `schema` | Use 1. Unsupported values fail planning. |
| `maxJobs` | Bound the matrix size. The platform maximum is 24. |
| `exclude` | Relative subdirectories intentionally left out of project discovery. The secret scan still covers tracked files there. |
| `severity` | Threshold for npm, pnpm, Yarn and Trivy. OSV, pip-audit and govulncheck use their documented conservative defaults. |
| `cache` | Enable the exact npm download cache. PRs can restore it; successful default branch pushes write it. |
| `artifactDays` | Retain available JAR, WAR and EAR outputs for this many days. |
| `tests` | Repository-wide test settings. `mode: "none"` or a positive `allowSkipped` needs a meaningful `reason`. |
| `projects` | Per-directory stack, runtime, test settings, cache, integration profile or `dockerContext`. |

For a Node app that needs PostgreSQL tests, set `integration: "postgres"`.
The platform starts a disposable PostgreSQL service without production secrets,
runs the project's `db:migrate` script, and injects `TEST_DATABASE_URL` into its
tests. If necessary, add a minimal `.engineering-ci-db.sql` containing fixture
schema. Treat that data as temporary.

## Versions and security

New functionality uses a minor release when it can preserve compatible defaults.
Breaking changes use a major release. Use full SemVer tags or commit SHAs.
[Releases](../../releases) contain published
versions. See the [changelog](CHANGELOG.md), [contributing guide](CONTRIBUTING.md)
and [security policy](SECURITY.md).

The MIT license applies to this repository's authored code and documentation.
External actions, runtimes and scanners retain their original licenses.
