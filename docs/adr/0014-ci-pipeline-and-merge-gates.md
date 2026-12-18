# 0014. CI pipeline and merge gates

## Status

Accepted

## Context

The project had no CI. Every check depended on someone running it locally.

## Decision

`.github/workflows/ci.yml` runs on pull requests and pushes to `main`:

- `static`: frozen install, type checks, audit (ADR-0002), ADR format, lint, format, dead code
  and duplication (ADR-0015).
- `comments`: on pull requests, the comment check of ADR-0012 over the lines they add.
- `test`: the committed test suite. Real-traffic fixtures are never committed and never run in CI.
- `build`: the plugin bundles, and each bundle stays within its size budget.
- `workflows`: actionlint and zizmor, through the same prek hooks used locally.

A mutation workflow (ADR-0009) and a weekly deep property run (ADR-0010) sit beside it. Actions are
pinned to commit SHAs, credentials are not persisted, and permissions are read-only. Once the jobs
have run green, branch protection requires them and blocks direct pushes to `main`.

## Alternatives considered

- Reporting without required checks: relies on discipline the checks exist to replace.
- Mutation as report-only: it runs only when the mutated core changes, and incrementally.

## Consequences

prek mirrors the cheap checks locally so most failures appear before a push.
