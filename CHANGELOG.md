
# Changelog

## [2.0.0] — Unreleased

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
