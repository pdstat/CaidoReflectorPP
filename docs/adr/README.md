# Architecture Decision Records

The format and rules are in [ADR-0001](0001-record-architecture-decisions.md).
`scripts/check-adrs.ts` checks every record in CI.

| ADR                                              | Title                                          |
| ------------------------------------------------ | ---------------------------------------------- |
| [0001](0001-record-architecture-decisions.md)    | Record architecture decisions                  |
| [0002](0002-pin-dependencies-and-harden-pnpm.md) | Pin dependencies and harden pnpm               |
| [0003](0003-eslint-as-the-linter.md)             | ESLint as the linter                           |
| [0004](0004-ratchet-existing-lint-violations.md) | Ratchet existing lint violations               |
| [0005](0005-strict-typescript.md)                | Strict TypeScript                              |
| [0006](0006-naming-conventions.md)               | Naming conventions                             |
| [0007](0007-no-magic-numbers-or-strings.md)      | No magic numbers or strings                    |
| [0008](0008-shared-package.md)                   | A shared package for frontend and backend      |
| [0009](0009-mutation-testing.md)                 | Mutation testing with Stryker                  |
| [0010](0010-property-based-testing.md)           | Property-based testing with fast-check         |
| [0011](0011-contract-tests.md)                   | Contract tests for outputs other programs read |
| [0012](0012-comment-policy.md)                   | Comment policy                                 |
| [0013](0013-prettier-as-the-formatter.md)        | Prettier as the formatter                      |
| [0014](0014-ci-pipeline-and-merge-gates.md)      | CI pipeline and merge gates                    |
| [0015](0015-additional-lint-rules.md)            | Additional lint rules                          |
| [0016](0016-subpath-imports.md)                  | Subpath imports                                |
| [0017](0017-typescript-everywhere.md)            | TypeScript everywhere                          |
| [0018](0018-vitest-as-the-test-runner.md)        | Vitest as the test runner                      |
| [0019](0019-function-declarations.md)            | Function declarations for named functions      |
| [0020](0020-coverage-and-frontend-tests.md)      | Coverage ratchet and frontend test scope       |
| [0021](0021-narrow-caido-interfaces.md)          | Narrow interfaces for Caido's SDK objects      |
| [0022](0022-no-frozen-lint-violations.md)        | No frozen lint violations                      |
| [0023](0023-extract-reflector-core.md)           | Extract the engine into reflector-core         |
