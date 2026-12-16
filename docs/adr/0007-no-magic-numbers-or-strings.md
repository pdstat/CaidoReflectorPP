# 0007. No magic numbers or strings

## Status

Accepted

## Context

Tag names, attribute names and characters such as `<` are the domain of a reflection detector, so a
blanket ban on string literals would bury the code in constants. The literals that cause bugs are
those in branching logic compared against an untyped string.

## Decision

- Numbers: `@typescript-eslint/no-magic-numbers`, allowing `0`, `1`, `-1` and `2`, array indexes,
  enum members, readonly class properties and type positions.
- Repeated strings: `sonarjs/no-duplicate-string`.
- Branching strings: a local rule bans a string literal as an operand of `===`, `!==`, `case`,
  `.includes()`, `.startsWith()` or `Set.has()`, unless the other operand has a string literal
  union type, where the compiler already checks it. Literals remain allowed in constant
  declarations, error messages, regular expressions and tests.
- Tables of canonical values use `as const satisfies`, never `as`, so a table and its type cannot
  drift apart.

## Alternatives considered

- Duplicate detection only: misses single meaningful comparisons and repeats across files.
- Banning nearly all literals: noisy without benefit for payload templates and markup.

## Consequences

The local rule is ours to maintain, with its own tests.
