# 0018. Vitest as the test runner

## Status

Accepted

## Context

Jest with ts-jest in ESM mode needed a module mapper to strip `.js` suffixes, did not report type
errors in tests, and resolves modules differently from the Vite build.

## Decision

Vitest replaces Jest. Its configuration is `vitest.config.ts`. It uses the build's resolver, so
subpath imports (ADR-0016) resolve identically in tests and the bundle, and it can test `.vue`
files.
The migration changes the runner only; test counts and outcomes must match before and after.

## Alternatives considered

- Keeping Jest: matches study-buddy, but keeps two module resolvers and the ts-jest toolchain.

## Consequences

In reflector-core, Stryker uses `@stryker-mutator/vitest-runner`, and fast-check uses
`@fast-check/vitest`.
