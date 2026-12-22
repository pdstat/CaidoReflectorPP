# 0011. Contract tests for outputs other programs read

## Status

Accepted

## Context

The backend-to-frontend API is checked by the compiler, since the frontend imports the backend's
types. Two outputs are read by other programs as text and can drift silently: the `REFLECTOR_DATA`
block in each finding, and the context labels param-repeater reproduces in its Java port.

## Decision

- `contracts/reflector-data.schema.json` is a versioned JSON Schema of `REFLECTOR_DATA`, including
  the severity rules. Tests validate every finding the reporting tests produce against it.
- `contracts/context-corpus/` is a golden corpus of bodies and markers with their expected contexts,
  shared with param-repeater's parity corpus. A test fails whenever detection output changes; the
  corpus is regenerated deliberately and its diff is what param-repeater is told.

## Alternatives considered

- Contracts for the frontend API: the compiler already enforces it.
- Contracts against the Caido SDK: the SDK version is pinned and typed; the integration suite
  covers behaviour.

## Consequences

A change to either output is a visible, reviewed diff. Both contracts are now in reflector-core
(ADR-0023); the backend's tests still check the blocks they build, through its published schema.
