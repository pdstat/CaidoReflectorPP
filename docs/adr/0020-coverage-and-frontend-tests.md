# 0020. Coverage ratchet and frontend test scope

## Status

Accepted

## Context

Backend coverage was already high. The frontend had no tests; its only logic is reading and writing
settings.

## Decision

- Coverage thresholds sit at the measured statement, branch, function and line coverage, rounded
  down, and rise automatically as coverage improves. CI fails when coverage falls.
- The frontend's settings logic is tested against the shared settings schema (ADR-0008). Vue
  components are not tested.

## Alternatives considered

- A fixed coverage floor: arbitrary, and lower than what is already achieved.
- No coverage gate: mutation testing covers only the core.
- Component tests: would mostly test the component library.

Each package's `pnpm test` measures coverage with `@vitest/coverage-v8`. Its thresholds live in
`vitest.config.ts`, and Vitest's `autoUpdate` rewrites them to the floor of a higher measurement,
for the change to commit.

## Consequences

Coverage cannot erode silently. Mutation testing remains the measure of test strength for the core.
