
# Contributing

Open a focused pull request with a description of the behavior change. Use a
feature branch, and include the expected result for both success and failure.
Keep the reusable workflow thin. Put discovery, test evidence or scanner logic in
the appropriate module under `platform/`.

With Node 24, install the platform parsers and run the unit tests:

```sh
npm --prefix platform ci --ignore-scripts --no-fund
node --test test/platform.test.mjs
```

Validate workflows with actionlint. The GitHub validation workflow runs the full
fixture matrix, including a disposable PostgreSQL server and Docker image scan.
Review action SHA pins, tool checksums and lock files when changing dependencies.

Add a changelog entry for user-facing changes. Preserve existing workflow inputs
and default behavior within a major version. A stricter default that rejects a
previously accepted workflow is a major release change. Use a GitHub pull request
and wait for the repository checks before merge. A maintainer publishes a release
by tagging a verified default-branch commit with a stable Semantic Versioning tag.
Enable immutable releases in the repository settings to protect published tags.
