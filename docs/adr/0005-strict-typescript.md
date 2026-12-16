# 0005. Strict TypeScript

## Status

Accepted

## Context

The backend set `strict: false`, so `null` and `undefined` vanished from its types. Type-aware lint
rules are only as good as the types beneath them.

## Decision

Both packages extend one root `tsconfig.json` with `strict`, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noImplicitOverride`,
`noFallthroughCasesInSwitch` and `verbatimModuleSyntax`. No package overrides them.

## Alternatives considered

- `strict` alone: production code gains nothing, as the test files hold all of its errors.
- Status quo.

## Consequences

The roughly 100 errors this exposed are fixed by hand before the type-aware lint rules land.
