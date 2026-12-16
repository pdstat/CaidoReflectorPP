# 0017. TypeScript everywhere

## Status

Accepted

## Context

The only JavaScript left in the repository was configuration: `eslint.config.mjs` and
`jest.config.cjs`. That configuration now carries project policy and deserves type checking.

## Decision

Configuration and scripts are TypeScript. Node runs scripts in `scripts/` directly with type
stripping. CI fails on any committed `.js`, `.mjs` or `.cjs` file outside `dist/`, apart from an
allow-list of files a tool cannot read as TypeScript.

## Alternatives considered

- Keeping JavaScript configuration: no type checking of the rules that encode policy.

## Consequences

`jiti` is added so ESLint can load `eslint.config.ts`.
