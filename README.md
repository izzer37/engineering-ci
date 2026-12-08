# Engineering CI

This repository contains a reusable GitHub Actions workflow for GitHub-hosted runners. Call .github/workflows/shared-ci.yml at a release tag. The workflow receives no deployment credentials.

It detects npm, pnpm, Yarn, Gradle, Maven, Python, Go, Rust and Docker projects from their normal build files and applies the corresponding checks. Use workflow inputs to select a project directory or runtime versions. Branch workflows can opt into non-secret variables for framework build settings.

Only generic verification logic belongs here. Account policies, onboarding automation, hosting configuration and credentials belong in a separate private control repository.
