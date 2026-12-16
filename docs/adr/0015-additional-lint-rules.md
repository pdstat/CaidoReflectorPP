# 0015. Additional lint rules

## Status

Accepted

## Context

Beyond the rules in their own ADRs, several well-known rule sets catch bugs this codebase has had or
could have.

## Decision

- `no-floating-promises` and `no-misused-promises`: an unawaited promise in the response handler
  stalls until the next event.
- No `any`: `no-explicit-any` and the `no-unsafe-*` family.
- `complexity` 8, `max-lines-per-function` 100, `max-params` 5, `max-depth` 4.
- `switch-exhaustiveness-check`.
- `consistent-type-imports`.
- `no-empty` and `only-throw-error`.
- `import/no-cycle`.
- Test linting through the Vitest plugin: no focused or skipped tests, valid expectations.
- `explicit-module-boundary-types` on exported functions.
- knip for unused files, exports and dependencies, with the exports param-repeater depends on
  listed as deliberately public.

Once these enforce a standard, its prose is removed from CLAUDE.md.

## Alternatives considered

- Looser complexity limits to start: the ratchet of ADR-0004 absorbs existing violations instead.

## Consequences

The payload generators will carry the most frozen complexity violations at first.
