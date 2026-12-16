# 0019. Function declarations for named functions

## Status

Accepted

## Context

Named functions were mostly declarations, with a minority of arrow functions assigned to constants.

## Decision

`func-style: declaration` for named functions; `prefer-arrow-callback` for callbacks. Declarations
are hoisted, so a module can read top-down, the exported entry point before its helpers.

## Alternatives considered

- Arrow functions everywhere, as study-buddy does: converts most of the codebase for no behavioural
  gain.

## Consequences

The arrow-function constants are converted as their files are changed.
