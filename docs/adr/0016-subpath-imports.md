# 0016. Subpath imports

## Status

Accepted

## Context

Imports were relative with `.js` suffixes, so they depended on file depth and needed a Jest mapper
to strip the suffix. The global standards ask for absolute imports.

## Decision

Within a package, imports use Node subpath imports declared in its `package.json` `imports` field,
mapping straight to `.ts` files with no extension: `#analysis/contextMap`. Across packages, imports
use the package name. `no-restricted-imports` bans `../`. The rewrite is one codemod commit in
`.git-blame-ignore-revs`.

## Alternatives considered

- A TypeScript path alias: the mapping must be repeated in the compiler, bundler and test runner.
- Relative imports within a package: the choice study-buddy made, but contrary to the global
  standard.

## Consequences

Moving a file no longer rewrites the imports of its neighbours. Anything that executes the source
outside the build, such as param-repeater's parity script, must resolve the `imports` field.
