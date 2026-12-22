# 0010. Property-based testing with fast-check

## Status

Accepted

## Context

The code parses and classifies hostile input. Example-based tests miss inputs nobody thought of,
including those that stall the QuickJS runtime.

## Decision

fast-check through `@fast-check/vitest`, for these properties:

1. Payload generation and context resolution return within a time budget, without throwing, for any
   body with the marker inserted anywhere, and only return canonical contexts.
2. Decoders round-trip, and leave input without escapes unchanged.
3. Encoded signal merging is order-independent, and scoring keeps the severity rules.
4. Every reported reflection position holds the marker or a transform of it.

Pull requests run each property with a fixed seed. A weekly job runs about 10,000 cases with random
seeds; a failure is shrunk and kept as an example test.

## Alternatives considered

- Fixed-seed runs alone: never explore beyond the inputs already seen.

## Consequences

The properties and their weekly job are now in reflector-core, with the code they test (ADR-0023).

Runtime stalls become test failures rather than reports from a browsing session.
