# 0023. Extract the engine into reflector-core

## Status

Accepted

## Context

Detection and probing make up most of `packages/backend/src`: context resolution, payload
generation, confirmation, encodings, cache, CRLF, SSTI and JSONP checks, and the probe limiter.
Other hosts could run the same engine: a Chrome extension, or a CLI that AI agents call. Today
the engine reads the global `configStore`, keeps state in process-wide singletons and module
caches, logs through the Caido SDK, and is ordered by the plugin's `run()`. The repo had no
license, so nobody could reuse the code.

## Decision

- The engine becomes `@pdstat/reflector-core`, in its own repo `pdstat/reflector-core`, MIT
  licensed. Reflector++ is MIT licensed too and consumes the core from npm, pinned exactly.
- The core is standard JavaScript only: no Node, DOM or Caido dependency. It runs unchanged
  in QuickJS (Caido), browsers and Node or Deno. Its runtime dependencies are
  `node-html-parser` and `tldts`, both browser-safe. Until the move,
  `packages/backend/tsconfig.engine.json` lists the engine files and loads no Node or DOM
  types; `engine-globals.d.ts` declares the few host globals they use, and
  `scripts/check-engine.ts` rejects an import outside the list and bundles them for a browser.
- It does passive analysis and active probing. `createEngine(options, transport, hooks)` owns
  all state in memory, and `scan(exchange, { signal })` runs the whole pipeline and returns
  every result. Hosts decide what to scan and which results to report.
- Requests and responses keep the narrow method interfaces of ADR-0021, under neutral names.
  The core also ships builders for plain data.
- The transport declares its capabilities (redirect following, forbidden headers, query
  char encoding). A probe it cannot run is reported as not tested.
- Options are typed per check, with documented defaults, validated fail-fast, and carry no
  UI metadata: configuration belongs to the integrator. Logging, yielding, randomness and the
  clock are hooks. Cancellation is an `AbortSignal`.
- The core owns the result type, the REFLECTOR_DATA schema, the markdown formatter and the
  context corpus. `dedupeKey`, findings and settings stay in the plugin.
- Toward 1.0 the engine opens extension points: `Check`, `Enricher`, `InputSource`, `Codec`
  and `SeverityRule`, through which the built-ins are registered too. Context detection stays
  internal. Contributed contexts and gadgets use namespaced ids and an `extra` field. A check
  that throws is reported in `errors` and the scan goes on. Contributed checks are trusted
  code, run without a sandbox.
- The extraction is done in place first: each step is a pull request whose vuln-reflector
  suite diff is empty. The core then moves out with `git filter-repo`, keeping its history.
  `docs/reflector-core-plan.md` lists the steps.

## Alternatives considered

- The core inside this monorepo: contributors and other hosts would depend on a Caido
  plugin's repo.
- Passive analysis only: every host would rebuild confirmation and probing, and drift.
- Rewriting the engine onto plain data objects: about 70 call sites change, and Caido's
  objects would need an adapter.
- A shared config package for both repos' tooling: two copies are not yet worth one.

## Consequences

Supersedes ADR-0021 once the core exists: the request interfaces move there. Detection fixes
land in the core and reach the plugin by a version bump, checked by the vuln-reflector suite.
param-repeater's Java port follows the core repo's context corpus.
