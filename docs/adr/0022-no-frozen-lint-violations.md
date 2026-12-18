# 0022. No frozen lint violations

## Status

Accepted

## Context

ADR-0004 froze the violations the lint rules found in existing code in `eslint-suppressions.json`,
to be fixed as files changed. Every frozen violation is now fixed and the file is gone.

## Decision

- There is no suppressions file. Every lint rule applies to every file, and `pnpm lint` fails on
  any violation.
- A line a rule is wrong for carries `// eslint-disable-next-line <rule> -- <reason>`
  (`eslint-comments/require-description` requires the reason).
- A new rule is adopted together with the fixes for the code it flags.
- The commits of the per-rule sweeps are listed in `.git-blame-ignore-revs`.

## Alternatives considered

- Keep an empty suppressions file and the prune step: a new rule could then be frozen again
  instead of fixed.

## Consequences

Supersedes ADR-0004. Adopting a rule costs its fixes up front.
