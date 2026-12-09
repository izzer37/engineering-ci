
# Contributing

Open a focused pull request with a description of the behavior change. Use a
feature branch, and include the expected result for both success and failure.
Keep the reusable workflow thin. Put discovery, test evidence or scanner logic in
the appropriate module under `platform/`.

Run `node --test` with Node 24 and validate the workflow files with actionlint.
The published platform also exercises its workflow from fixture projects in CI.
Review action SHA pins, tool checksums and lock files when changing dependencies.

Add a changelog entry for user-facing changes. Preserve existing workflow inputs
and default behavior within a major version. A stricter default that rejects a
previously accepted workflow is a major release change. Use a GitHub pull request
and wait for the repository checks before merge. A maintainer publishes a release
by tagging a verified commit with an immutable stable Semantic Versioning tag.
