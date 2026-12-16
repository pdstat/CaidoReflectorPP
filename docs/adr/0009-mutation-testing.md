# 0009. Mutation testing with Stryker

## Status

Accepted

## Context

Coverage shows code ran, not that tests would notice it breaking. Mutating all of the source against
the full suite would take hours.

## Decision

StrykerJS with the Vitest runner and per-test coverage, over the deterministic core: scoring,
context mapping and resolution, the payload generators, the JS quote table, encoded signal merging,
transforms and the utilities. Code bound to Caido I/O is excluded. Pull requests touching that code
run incrementally against a cached baseline; a weekly run tests every mutant and refreshes the
baseline. Each file's break threshold is set just under its first measured score and only rises.
More files join as they meet a threshold.

## Alternatives considered

- All of `src/` at a low threshold: slow, and a low bar hides weak tests in the code that matters.

## Consequences

Context detection, the logic param-repeater ports, gets the strictest test check in the project.
