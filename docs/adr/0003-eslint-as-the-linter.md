# 0003. ESLint as the linter

## Status

Accepted

## Context

The coding standards are to be enforced by lint rules rather than prose. Several of the rules
wanted need type information or have no equivalent outside ESLint: `naming-convention`,
`no-floating-promises`, `switch-exhaustiveness-check`, sonarjs duplicate detection, and project
rules of our own.

## Decision

ESLint 10 with a flat config, typescript-eslint with type-aware rules, `eslint-plugin-sonarjs`,
`eslint-plugin-vue` and a local plugin for project rules. Formatting is left to the formatter
(ADR-0013).

## Alternatives considered

- oxlint, the default in the global standards: much faster, but lacks type-aware
  `naming-convention`, sonarjs and a stable custom-rule API.
- oxlint and ESLint together: two configurations to keep in step for little gain on a codebase of
  this size.

## Consequences

Linting is slower than oxlint. Revisit when oxlint gains type-aware rules and stable plugins.
