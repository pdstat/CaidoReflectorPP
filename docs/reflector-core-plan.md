# reflector-core plan

The steps of [ADR-0023](adr/0023-extract-reflector-core.md). In phase 1 every pull request
keeps behaviour identical: its full vuln-reflector suite diff is empty, and mutation thresholds
move with their files. In phase 3 each core release is taken by a Reflector++ pull request
with a suite diff.

## Phase 0: decisions

- [x] 1. ADR-0023, this plan, MIT license

## Phase 1: the boundary inside Reflector++

- [x] 2. The engine boundary, files in place: `packages/backend/tsconfig.engine.json` lists
      the engine files (no Node or DOM types), `engine-globals.d.ts` declares the host
      globals they use, `scripts/check-engine.ts` rejects imports outside the list and
      bundles them for a browser. Starts with the 29 import-closed files: `payload/`, pure
      `utils/`, `core/types`, `core/constants`, 13 analysis modules. Each later step adds the
      files it cleans
- [x] 3. Request and response interfaces renamed (`CaidoRequest` → `HttpRequest`,
      `CaidoResponse` → `HttpResponse`, `CaidoBody` → `HttpBody`) into the engine file
      `core/http.ts`; `core/caido.ts` keeps `PluginSdk`, `FindingSpec` and `sendSpec`. The
      engine list gains `core/http`, `utils/query` and `analysis/charsetMeta`
- [x] 4. `EngineOptions` (`core/options.ts`) replaces the `configStore` reads in engine
      code, carried on the scan SDK. The plugin reads its settings into it once per scan,
      so a settings change applies from the next scan. Probe limits stay in `configStore`
      until step 7. The engine list gains `core/options`, `utils/http` and
      `analysis/redirectNames`
- [x] 5. Hooks (`core/hooks.ts`, `EngineHooks` on the scan SDK): logger (in place of
      `console.log`), yield (`yieldToHost`), random (every probe marker and SSTI factor) and
      clock. The plugin builds them with `standardHooks`
- [x] 6. Engine context, part 1: `EngineState` (`core/state.ts`) on the scan SDK holds the
      param and error stores and the endpoints `cache.ts`, `ssti.ts` and `inputSources.ts`
      probed; the plugin keeps one. The `probeRunner` WeakMaps stay in the module: they
      memoise parsing per response object, so no engine reads another's entries. The engine
      list gains `core/state`, the param stores and `utils/params`
- [x] 7. Engine context, part 2: the probe limiter and the JSONP and CSP correlation maps move
      into `EngineState`; the limiter takes its limits from a callback the integrator
      supplies. `Scan`, `ScanSdk` and the abort error move to `core/scan.ts`, and the Caido
      glue `scanSdk` to `core/caido.ts`. The whole analysis tree is now in the engine list
- [x] 8. `AbortSignal` replaces `scan.onAbort` and `abortReason`: each `Scan` carries a
      signal the limiter aborts with the reason, and `whenAborted` releases recorded state on
      it. The 90 s deadline stays in the limiter, which counts it from the scan's first
      dispatch; scan retries stay in the plugin. A host signal joins at `scan()` (step 10)
- [x] 9. `Transport.send(spec, { signal })` with capabilities defaulting to Caido's; report
      advice follows the capabilities. `core/transport.ts` holds `Transport` and
      `CAIDO_CAPABILITIES`; the limiter sends through the transport with the scan's signal,
      `ScanSdk.capabilities` decides the "//" path probe over HTTP, and `generateReport`
      takes the capabilities for the raw-chars advice
- [x] 10. `engine.scan()` runs the pipeline of `run()`; the plugin keeps the gate, the `log*`
      filters and `createFinding`. `createEngine(config)` in `core/engine.ts` takes the
      options, transport, hooks and state; `scan(exchange, options)` returns the reflections
      and encoded signals, or the abort reason, with the JSONP callbacks the page's CSP lets
      run, and a host `signal` aborts it. The plugin keeps the state, one engine per scan
- [x] 11a. Engine tests scan with `testEngine` (`tests/fakes/engine.ts`: options, limits and
      state), not the plugin's `configStore` and `engineStateStore`; the tests of `run()` and
      of the Caido transport are in files of their own. Only plugin tests import plugin code
- [x] 11b. Create the `packages/core` workspace package, `@pdstat/reflector-core` (private,
      `exports` `"./*"` like `shared`), and move the engine files, their tests, coverage and
      Stryker configs, the REFLECTOR_DATA schema and the context corpus into it: moves and
      import rewrites only. The backend imports deep paths until a public index (step 13),
      and the fakes and replay harness from `testing/*`; the real-traffic fixtures stay in the
      backend

## Phase 2: its own repo

- [x] 12. `pdstat/reflector-core` from `git filter-repo` of `packages/core`, with copies of the
      lint config and rules, hooks, CI (lint, typecheck, test, browser bundle, weekly mutation
      and property runs), the relevant ADRs and a CLAUDE.md. Gitignored fixtures stay local.
      Private until 0.1.0; the history keeps each engine file's earlier paths, and PR numbers in
      its messages name pdstat/CaidoReflectorPP. Until step 13, engine changes land here first
- [x] 13. Publish 0.1.0 (tag-triggered, npm provenance); Reflector++ drops `packages/core` and
      pins `@pdstat/reflector-core`. The package is compiled JavaScript with type declarations
      (reflector-core's ADR-0024) and ships the REFLECTOR_DATA schema and contract setup, which
      the backend's tests load. Engine changes now land in the core repo
- [x] 14. param-repeater's `generate.sh` and the parity notes point at the core repo
      (pdstat/param-repeater#13). Reflector++'s CLAUDE.md gives the steps to try an unreleased
      engine change in the plugin, and `scripts/check-core-pin.ts` keeps the pin a release

## Phase 3: extension API, toward 1.0

- [x] 15. Extension API ADR: `Check`, `Enricher`, `InputSource`, `Codec`, `SeverityRule`,
      fail-fast option validation, per-check error isolation. ADR-0025 in reflector-core:
      extensions are a list given to `createEngine` (`DEFAULT_EXTENSIONS` for the built-ins), with
      ids that key their options, state and errors; a check names the checks it needs
- [x] 16. Codecs on `Codec`
- [x] 17. Input sources on `InputSource`
- [x] 18. Checks on `Check`: `responseHeaders`, `responseBody`, `ssti` (needing both),
      `inputSources` and `cacheHeaders`, with `ScanResult.errors`. CRLF and JSONP stay in the
      header and body checks, the raw query cache in `inputSources`; the Content-Type body
      context stays an engine step after the checks
- [x] 19. Enrichers `delivery`, `cacheability`, `jsonp` and `gadgets` (each reflection carries
      its gadget), contributed severity rules that only raise; scoring stays in the checks
- [x] 20. Per-extension options and state (`extensionOptions`, `ctx.options`, `ctx.state`); a
      host leaves a built-in out in place of an on/off flag; `optionalNeeds` for checks
- [x] 21. Contributed `owner/name` contexts and gadgets, gadget rules, `extra` and `assessment`;
      contributed results checked at run time; REFLECTOR_DATA schema v2
- [x] 22. `/testing` subpath (fake transport, builders, replay harness), `CONTRIBUTING.md` with
      a contributed check as the worked example, QuickJS time budget per replay fixture in CI;
      Reflector++ imports from the package root; the real-traffic fixtures move to the clone
- [x] 23. 1.0.0: `exports` keeps only the root, `./testing/*` and `./contracts/*`
