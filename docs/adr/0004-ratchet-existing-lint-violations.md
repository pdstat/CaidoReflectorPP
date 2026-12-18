# 0004. Ratchet existing lint violations

## Status

Superseded by ADR-0022

## Context

The new rules flag hundreds of existing lines. Fixing them in one change would be unreviewable and
would touch the detection logic that param-repeater ports.

## Decision

- Rules that ESLint fixes mechanically and safely, such as `curly`, are swept in one commit per
  rule. Each sweep is listed in `.git-blame-ignore-revs`.
- Every other rule is an error from the start. Existing violations are frozen in ESLint's bulk
  suppressions file, `eslint-suppressions.json`. New code must be clean, and the frozen counts may
  only fall: `--prune-suppressions` removes entries once fixed.
- A file being changed has its frozen violations fixed in the same change where practical.

## Alternatives considered

- Fix everything at once: an unreviewable diff with real regression risk.
- Warnings instead of errors: warnings accumulate and get ignored.

## Consequences

The codebase converges as it is worked on, and CI blocks any new violation from day one.
