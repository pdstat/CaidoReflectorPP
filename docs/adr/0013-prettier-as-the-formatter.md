# 0013. Prettier as the formatter

## Status

Accepted

## Context

There was no formatter. Files mixed tabs with spaces and single with double quotes.

## Decision

Prettier 3, with two-space indentation, double quotes, semicolons, a 100-character line width and
trailing commas. It formats TypeScript, Vue, JSON, YAML and Markdown. `eslint-config-prettier` turns
off conflicting lint rules. The initial reformat is one commit listed in `.git-blame-ignore-revs`.

## Alternatives considered

- oxfmt, the default in the global standards: still before 1.0, so its output may change between
  versions. Its output aims to match Prettier's, so switching later is cheap; revisit at 1.0.
- Formatting through ESLint stylistic rules: slow, and discouraged by ESLint itself.

## Consequences

Formatting is never discussed in review.
