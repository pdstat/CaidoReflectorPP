# 0021. Narrow interfaces for Caido's SDK objects

## Status

Accepted

## Context

The backend typed Caido's SDK, request, response and request-spec objects as `any`, which is the
source of most of the `no-unsafe-*` violations frozen under ADR-0004. Caido's own types
(`caido:plugin`, `caido:utils`) describe every member of these objects, and `RequestSpec` is a
class that exists only inside Caido, so a test can stand one in only through a cast.

## Decision

- Interfaces declare only the members the plugin uses. The request and response ones have
  neutral names, as the engine of ADR-0023 uses them: `HttpRequest`, `ProbeSpec`,
  `HttpResponse`, `HttpBody`, `Exchange` from `@pdstat/reflector-core`. `PluginSdk`, `FindingSpec` and
  `SendOptions` are in `#core/caido`. Source code types these objects with them and never
  imports from `caido:plugin` or `caido:utils`, except `index.ts` and `#core/caido`.
- `index.ts` passes Caido's objects to code typed with these interfaces, so the compiler checks
  there that Caido's types still fit them.
- `sendSpec` in `#core/caido` is the one place a `ProbeSpec` is asserted to be Caido's
  `RequestSpec`. Every spec the plugin sends comes from `HttpRequest.toSpec()`, which in Caido
  returns a `RequestSpec`.
- Tests build these objects with the fakes of `@pdstat/reflector-core/testing`, which implement
  each interface in full.

## Alternatives considered

- Caido's own types everywhere: every test fake needs a cast, and the compiler no longer checks
  that a fake has the members the code calls.

## Consequences

A member the plugin starts using is added to its interface first. A Caido SDK update that
changes a member the plugin uses fails the type check in `index.ts`.
