# 0002. Pin dependencies and harden pnpm

## Status

Accepted

## Context

`pnpm-lock.yaml` was gitignored and several dependencies used caret ranges, so two installs could
resolve different code. Dependency install scripts and freshly published releases are common supply
chain attack routes.

## Decision

- `pnpm-lock.yaml` is committed; CI installs with `--frozen-lockfile`. Other lockfiles stay ignored.
- Every dependency is pinned to an exact version.
- pnpm itself is pinned through `packageManager`.
- `pnpm-workspace.yaml` sets `minimumReleaseAge: 10080`, `ignoreScripts: true` and
  `strictDepBuilds: true`. The seven days match Dependabot's cooldown, which it applies to every
  installed version: one pinned younger fails its whole run. An urgent fix goes in sooner through
  `minimumReleaseAgeExclude`.
- Dependabot proposes grouped weekly updates after a seven-day cooldown.
- CI fails on any `pnpm audit --prod` advisory. The full audit, dev tooling included, is reported
  but does not fail the build until the dev toolchain is replaced (ADR-0003, ADR-0018).

## Alternatives considered

- Caret ranges with a lockfile: the lockfile alone pins, but ranges invite silent drift when it
  is regenerated.
- Failing on the full audit now: over a hundred advisories sit in tooling that later ADRs remove.

## Consequences

Upgrades arrive only as reviewable Dependabot pull requests. A dependency that needs an install
script must be allowed explicitly.
