# reflector-core plan

The steps of [ADR-0023](adr/0023-extract-reflector-core.md). In phase 1 every pull request
keeps behaviour identical: its full vuln-reflector suite diff is empty, and mutation thresholds
move with their files. In phase 3 each core release is taken by a Reflector++ pull request
with a suite diff.

## Phase 0: decisions

- [x] 1. ADR-0023, this plan, MIT license

## Phase 1: the boundary inside Reflector++

- [ ] 2. `packages/core` workspace package: tsconfig with `lib: ["ES2022"]` and no Node or DOM
      types, browser-bundle CI job. Move what is already clean: `payload/`, pure `utils/`,
      `core/types`, `contextMap`, codecs
- [ ] 3. Request and response interfaces renamed to neutral names (`CaidoRequest` →
      `HttpRequest`, …) and moved to the core; `sendSpec` stays the plugin's transport
- [ ] 4. `EngineOptions` replaces the `configStore` reads in engine code; the plugin maps its
      settings onto it; lint bans `#stores/configStore` in `analysis/**`
- [ ] 5. Hooks: logger (in place of `console.log`), yield (`yieldToHost`), random, clock
- [ ] 6. Engine context, part 1: param and error stores, the caches of `cache.ts`, `ssti.ts`,
      `inputSources.ts`, the `probeRunner` WeakMaps
- [ ] 7. Engine context, part 2: probe limiter, JSONP and CSP correlation maps
- [ ] 8. `AbortSignal` replaces `scan.onAbort` and `abortReason`; the plugin turns its 90 s
      deadline into a signal; scan retries stay in the plugin
- [ ] 9. `Transport.send(spec, { signal })` with capabilities defaulting to Caido's; report
      advice follows the capabilities
- [ ] 10. `engine.scan()` runs the pipeline of `run()`; the plugin keeps the gate, the `log*`
      filters and `createFinding`
- [ ] 11. Move `analysis/` and `net/`, their tests, the REFLECTOR_DATA schema and the context
      corpus into `packages/core`: moves and import rewrites only

## Phase 2: its own repo

- [ ] 12. `pdstat/reflector-core` from `git filter-repo` of `packages/core`, with copies of the
      lint config and rules, hooks, CI (lint, typecheck, test, browser bundle, weekly mutation
      and property runs), the relevant ADRs and a CLAUDE.md. Gitignored fixtures stay local
- [ ] 13. Publish 0.1.0 (tag-triggered, npm provenance); Reflector++ drops `packages/core` and
      pins `@pdstat/reflector-core`
- [ ] 14. param-repeater's `generate.sh` and the parity notes point at the core repo

## Phase 3: extension API, toward 1.0

- [ ] 15. Extension API ADR: `Check`, `Enricher`, `InputSource`, `Codec`, `SeverityRule`,
      `engine.use()`, fail-fast option validation, per-check error isolation
- [ ] 16. Codecs on `Codec`
- [ ] 17. Input sources on `InputSource`
- [ ] 18. Checks on `Check`: raw query cache first (the worked example), then SSTI, CRLF,
      JSONP, cache, header, body
- [ ] 19. Enrichers (delivery, cacheability, JSONP correlation), severity and gadget rules
- [ ] 20. Namespaced contexts and gadgets, `extra`; REFLECTOR_DATA schema version bump
- [ ] 21. `/testing` subpath (fake transport, builders, replay harness), `CONTRIBUTING.md`,
      QuickJS time budget per replay fixture in CI
- [ ] 22. 1.0.0
