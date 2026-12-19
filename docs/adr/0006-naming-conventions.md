# 0006. Naming conventions

## Status

Accepted

## Context

Private class members carried a `_` prefix on top of the `private` keyword. Names of one or two
letters were common. Nothing enforced either.

## Decision

Enforced by `@typescript-eslint/naming-convention` and `id-length`:

| Construct                                             | Convention                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| Variables, functions, methods, parameters             | camelCase                                                        |
| Types, interfaces, classes, enums                     | PascalCase, no `I` prefix                                        |
| Module-level constants of primitives or frozen tables | UPPER_SNAKE_CASE                                                 |
| Booleans                                              | prefixed `is`, `has`, `can`, `should` or `was`                   |
| Leading underscore                                    | only on unused parameters; never on functions, members or keys   |
| Length                                                | at least three characters; loop indices and coordinates excepted |

Privacy is expressed with the TypeScript `private` modifier, or a closure. `no-unused-vars` with
`reportUsedIgnorePattern` reports a `_` parameter that is used. Property names another program
fixes are exempt: `__esModule` in a `vi.mock` factory and `__NAME__` placeholders.

## Alternatives considered

- ES `#private` fields: runtime privacy protects nothing in a single-user plugin and may cost speed
  in QuickJS on hot paths.
- Keeping the underscore: it restates `private` and predates real privacy in JavaScript.

## Consequences

Renames in files that param-repeater ports change no behaviour, but its Java names drift unless
renamed there too.
