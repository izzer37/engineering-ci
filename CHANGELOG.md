
# Changelog

## Unreleased

- Validate workspace membership and test evidence, including individual Node
  packages, Rust workspace members, Go workspace modules and nested JUnit suites.
- Parse workspace manifests using lockfile-pinned XML, YAML and TOML parsers.
- Run the credential scan before executing project jobs and use trusted scanner
  configuration for dependency and container checks.
- Check matrix consistency, avoid a hard dependency on JVM artifact uploads
  producing JAR files, and verify releases against the actual default branch.

The stricter verification defaults are intended for the next major release.

## [2.1.0] — 2026-12-09

- Support validated public environment variables from a caller input or from
  the caller repository's `ENGINEERING_CI_ENV` variable.
- Remove application-specific environment names from the reusable workflow.
- Keep the existing workflow inputs. Callers using project-specific GitHub
  variables can move them into the public environment map before upgrading.

## [2.0.0] — 2026-12-09

- Add project discovery and a bounded matrix for workspaces and monorepositories.
- Require actual test execution by default and report configured exemptions.
- Add a stable Quality Gate that checks the outcomes of the plan, scans and matrix.
- Scan the relevant Git history and the resulting tree for secrets.
- Validate output from the selected dependency auditing and container scanning tools.
- Cache only dependency downloads, with cache writes limited to successful pushes
  to the default branch.
- Keep the four existing workflow inputs. Projects that relied on implicit test
  skips must now supply tests or document an exemption.
- Publish stable tagged versions as GitHub Releases.

## [1.2.0] — 2026-12-08

- First independently published reusable workflow with stack-based verification
  and pinned credential scanning.
