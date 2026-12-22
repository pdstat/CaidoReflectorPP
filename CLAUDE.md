# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Reflector++ is a **Caido plugin** that detects HTTP parameter reflections in responses. It identifies literal reflections, header reflections, and encoded reflections, then scores findings by context and severity. It creates Caido findings for security analysis.

## Build & Development Commands

```bash
# Install dependencies (pnpm monorepo)
pnpm install

# Build the Caido plugin (outputs to dist/)
pnpm build

# Watch mode for development
pnpm watch

# Type-check all packages
pnpm typecheck

# Lint (type-aware; no frozen violations, docs/adr/0022)
pnpm lint

# Unused files, exports and dependencies (knip), and duplicated source (jscpd)
pnpm knip
pnpm duplication

# Test the project's own lint rules (eslint-rules/)
pnpm test:eslint-rules

# Run the backend's committed tests with coverage; when coverage rises, the thresholds in
# its vitest.config.ts are rewritten to the new floor: commit them (docs/adr/0020)
cd packages/backend && pnpm test

# Run a single test file
cd packages/backend && npx vitest run tests/<filename>.test.ts

# Install the git hooks, once per clone
prek install
```

## Decisions and CI

Decisions about tooling, structure and conventions are Architecture Decision Records in
`docs/adr/`; read the relevant one before changing what it covers, and add a new one to change
a decision. Conventions that a linter, hook or CI job enforces are not repeated here: the CI jobs
are in `.github/workflows/ci.yml` (docs/adr/0014), the hooks in `.pre-commit-config.yaml`.

## Architecture

**Monorepo** with three packages under `packages/`, around the engine:

- **`@pdstat/reflector-core`** (npm, from https://github.com/pdstat/reflector-core, clone at `/mnt/d/hacking/reflector-core`) — the detection and probing engine: no Node, DOM or Caido API
- **backend** — The Caido plugin around the engine: the intercept handler, settings, findings
- **frontend** — Settings UI (Vue 3 + PrimeVue + TailwindCSS)
- **shared** — Pure TypeScript both sides import by package name, such as `shared/settings`: no Caido SDK, no DOM, nothing from the other packages (`docs/adr/0008-shared-package.md`)

### Backend Entry Flow

`index.ts` → registers Caido event handler `onInterceptResponse` → calls `reflector++.ts:run()`, which checks the path blocklist, builds an engine (`createEngine` from `@pdstat/reflector-core`) over Caido's transport (`core/caido.ts`) and the plugin's state (`stores/engineStateStore.ts`), runs `engine.scan()`, filters the results by the log settings and creates the finding. `engine.scan()` runs:

1. Header reflection check (`analysis/headerReflection.ts`)
2. Content-type gating and analytics endpoint filtering (`utils/http.ts`, `core/constants.ts`)
3. Body reflection check (`analysis/bodyReflection/bodyReflection.ts`)
4. Input source, cache header and template checks
5. Contributed severity rules, then the delivery, cacheability, JSONP and gadget enrichers; the report is built with `analysis/reporting.ts`

### Key Directories (reflector-core's src/)

- `analysis/` — Detection logic. `bodyReflection/` handles HTML/JS/JSON context detection, probe generation, and encoded signal detection. `headerReflection.ts` handles response header reflections.
- `payload/` — Payload generators for probing (body, header, JSON contexts)
- `stores/` — `paramStore` (tracked params) and `errorStore` (error tracking), held in `EngineState`. The plugin's own stores (`configStore`, `engineStateStore`, `scanRetryStore`) are in `backend/src/stores/`
- `utils/` — HTTP helpers, parameter enumeration, query parsing, text matching, `Pacer` (splits long work into turns)
- `net/` — The per-domain probe limiter
- `core/` — The engine API (`engine.ts`, `transport.ts`, `scan.ts`, `options.ts`, `hooks.ts`, `state.ts`), the extension kinds (`check.ts`, `codec.ts`, `inputSource.ts`, `enricher.ts`, `extensions.ts`), shared types (`types.ts`) and constants (`constants.ts`)

### Frontend

Vue 3 app registered at `/reflector-config` in Caido's sidebar. Every user setting is one row of `SETTINGS` in `packages/shared/src/settings.ts` (type, default, label, limits); adding a row adds it to storage, the backend and the settings page. The frontend stores settings in Caido's plugin storage and sends each to the backend's one `updateSetting` API method, which checks it with `parseSetting` before `configStore` applies it.

### Engine

The detection and probing engine is the npm package `@pdstat/reflector-core`
(`docs/adr/0023-extract-reflector-core.md`, steps in `docs/reflector-core-plan.md`), pinned
exactly in `packages/backend/package.json` and exempt from pnpm's release-age wait. Engine
changes are made, tested and released in its own repo (its CLAUDE.md and ADRs cover its tests,
mutation and property runs); here, bump the pin. The backend imports it from the package
root, `@pdstat/reflector-core`, and its test helpers from `@pdstat/reflector-core/testing`.

To check an engine change here before it is released (its unit tests and the
real-traffic fixtures, `pnpm test:real`, run in reflector-core; the vuln-reflector suite runs here):

1. In `/mnt/d/hacking/reflector-core`, on a branch with the change: `pnpm build`.
2. Here, add `"@pdstat/reflector-core": "link:/mnt/d/hacking/reflector-core"` to `pnpm.overrides`
   in the root `package.json`, then `pnpm install`. The backend now runs the clone's `dist/`:
   rebuild it there after each change.
3. `cd packages/backend && pnpm test`, then `pnpm build` and the suite diff.
4. Merge and release the engine change in reflector-core (its CLAUDE.md, "Releasing"); here,
   remove the override, pin the new version in `packages/backend/package.json` and
   `pnpm install`. `scripts/check-core-pin.ts` (a hook and a CI step) rejects a committed
   override or a version range.

## Module System

Source is imported through each package's `package.json` `imports` field, with no extension: `import { toCanonical } from "#analysis/contextMap"`. A new top-level source folder needs its own `#<folder>/*` entry (`docs/adr/0016-subpath-imports.md`).

## Plugin Configuration

`caido.config.ts` defines plugin ID `"reflector"` and bundles both packages. CSS is scoped with `prefixwrap` to `#plugin--reflector` to avoid style conflicts in Caido.

## Testing

Vitest. The engine's tests are in the reflector-core repo. The plugin's tests are in `packages/backend/tests/`, and the gitignored real-traffic fixtures are in the reflector-core clone. `describe`/`it`/`expect`/`vi` are globals. `packages/shared` and `packages/frontend` have their own `tests/`. No test runs against the Caido SDK; vuln-reflector (below) is the integration test.

Contract tests (`docs/adr/0011-contract-tests.md`) guard the outputs other programs read:

- Every `REFLECTOR_DATA` block a backend test builds is validated against the engine's `contracts/reflector-data.schema.json` by the setup file `@pdstat/reflector-core/testing/setup`; the test that built a bad block fails.
- The context corpus (`contracts/context-corpus/` in reflector-core) holds the context of each case; it is tested and updated there.

## Integration Testing with vuln-reflector

**vuln-reflector** (`/mnt/d/hacking/vuln-reflector`) is a deliberately vulnerable Express 5 server that serves as the integration test harness for Reflector++. It reflects user input in about 370 endpoints without sanitization.

### Starting vuln-reflector

```bash
cd /mnt/d/hacking/vuln-reflector && node server.js
```

This starts three servers:

- **Port 4444** — Express HTTP server
- **Port 4445** — Raw TCP server (CRLF injection testing)
- **Port 4446** — The Express app over HTTPS

### How it works

Every endpoint accepts any query/body parameter name and reflects the first non-empty value into a specific context (HTML text, attributes, JS, CSS, JSON, headers, etc.). The root endpoint `/` lists all available endpoints.

### Mandatory testing workflow for new features

When adding new detection capabilities to Reflector++:

1. **Add a test endpoint** to vuln-reflector's `server.js` that exercises the new reflection type
2. **Build the plugin** (`pnpm build` from the project root) and ask the user to update it in Caido
3. **Start vuln-reflector** and send requests via `curl -x http://127.0.0.1:8081` through the Caido proxy
4. **Validate findings** using `caido-mode` — retrieve Caido findings to confirm detection with expected context, severity, and confirmation status

This ensures every detection capability has a corresponding integration test target.

### Integration testing procedure

Send requests through the Caido proxy (`http://127.0.0.1:8081`) to vuln-reflector (`http://localhost:4444`):

```bash
curl -s -o /dev/null -x http://127.0.0.1:8081 "http://localhost:4444/html?xss=reflector_test123"
```

Retrieve findings with caido-mode, then verify:

1. **Response verification** — curl each endpoint directly (no proxy) and confirm the reflected value appears in the expected context (HTML text, script tag, attribute, header, etc.)
2. **REFLECTOR_DATA validation** — every finding contains a `<!-- REFLECTOR_DATA ... -->` structured data block, valid against `node_modules/@pdstat/reflector-core/contracts/reflector-data.schema.json`
3. **Severity rules** — unconfirmed must be `info`; confirmed must not be `info`; unconfirmed must have empty chars; a gadget is always confirmed. Low findings are reported only with "Log low severity findings" on, or as gadgets with "Log gadget findings" on (the default)
4. **Reflection counts** — curl the endpoint and count literal occurrences of the test value; must match the `reflections` count in REFLECTOR_DATA
5. **Snippet accuracy** — body reflections should have snippets showing the reflected value in surrounding context; header-only reflections must NOT have body snippets
6. **Multi-param findings** — endpoints reflecting in both headers and body (e.g., `/header-location`) should have separate REFLECTOR_DATA entries for each context
7. **Dedupe awareness** — Caido deduplicates findings by `METHOD:URL|param@context` (`#<position>` follows a redirect's context). Use a different parameter name (e.g., `?check=...` instead of `?xss=...`) to force new findings when retesting

Batch requests with `&` and `wait` for throughput. Parallelize finding retrieval with `xargs -P`. Use `--compact` flag on caido-mode when exploring, full output when validating.

### Known test gaps

`/mnt/d/hacking/vuln-reflector/reflector-bugs.md` tracks known detection gaps in Reflector++ against this harness.

## Context detection is mirrored in param-repeater

param-repeater (`/mnt/c/Users/pauls/IdeaProjects/param-repeater`, https://github.com/pdstat/param-repeater) labels the reflections of its own replays with this plugin's canonical context names, using a Java port of:

- `payload/responseBodyPayloadGenerator.ts` (`generate()` and its node handlers)
- `analysis/bodyReflection/contextResolution.ts` (priority order)
- `analysis/contextMap.ts` (canonical names and aliases)
- `analysis/bodyReflection/context.ts` (parser-free fallback)
- `payload/jsResponseBodyPayloadGenerator.ts` and `payload/jsQuoteTable.ts` (JS lexers)
- `payload/tagPositions.ts` (tag and attribute name positions)
- `analysis/xmlSse.ts` (XML and event-stream labels)

These files are in reflector-core. When a change there alters how they decide a context, or renames a canonical context, its context corpus test fails; the diff of reflector-core's `contracts/context-corpus/expected.json` is what to tell the param-repeater side. There, `scripts/reflector-parity/generate.sh /mnt/d/hacking/reflector-core` re-runs this code over its parity corpus, and `ReflectorParityTest` shows where the port now differs.

## Caido SDK & Developer Docs

- Developer documentation: https://developer.caido.io
- SDK source and API reference: https://github.com/caido/sdk-js
