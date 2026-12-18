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

# Lint (type-aware; existing violations are frozen in eslint-suppressions.json, docs/adr/0004)
pnpm lint

# After fixing frozen violations, shrink the suppressions file
pnpm exec eslint . --prune-suppressions

# Unused files, exports and dependencies (knip), and duplicated source (jscpd)
pnpm knip
pnpm duplication

# Test the project's own lint rules (eslint-rules/)
pnpm test:eslint-rules

# Run all backend tests (committed tests only)
cd packages/backend && pnpm test

# Run the gitignored real-traffic replay fixtures
cd packages/backend && pnpm test:real

# Run the property tests (*.property.test.ts) with random seeds, as the weekly job does
cd packages/backend && FC_SEED=random FC_NUM_RUNS=10000 pnpm test:properties

# Mutation-test the deterministic core (incremental after the first run), then check each
# file's score against packages/backend/mutation-thresholds.json; --ratchet raises thresholds
cd packages/backend && pnpm test:mutation && cd ../.. && node scripts/check-mutation-scores.ts

# Run a single test file
cd packages/backend && npx vitest run tests/<filename>.test.ts

# Install the git hooks, once per clone
prek install
```

## Decisions and CI

Decisions about tooling, structure and conventions are Architecture Decision Records in
`docs/adr/`; read the relevant one before changing what it covers, and add a new one to change
a decision. `.github/workflows/ci.yml` runs type checks, the ADR check, the audit, tests, the
build with its bundle size budget, and actionlint and zizmor.

## Architecture

**Monorepo** with three packages under `packages/`:

- **backend** — Core reflection detection engine (TypeScript, runs in Caido's Node backend)
- **frontend** — Settings UI (Vue 3 + PrimeVue + TailwindCSS)
- **shared** — Pure TypeScript both sides import by package name, such as `shared/settings`: no Caido SDK, no DOM, nothing from the other packages (`docs/adr/0008-shared-package.md`)

### Backend Entry Flow

`index.ts` → registers Caido event handler `onInterceptResponse` → calls `reflector++.ts:run()` which orchestrates:

1. Header reflection check (`analysis/headerReflection.ts`)
2. Content-type gating and analytics endpoint filtering (`utils/http.ts`, `core/constants.ts`)
3. Body reflection check (`analysis/bodyReflection/bodyReflection.ts`)
4. Encoded signal merging (`analysis/mergeEncodedSignals.ts`)
5. Scoring (`analysis/scoring.ts`) and finding creation (`analysis/reporting.ts`)

### Key Directories (backend/src/)

- `analysis/` — Detection logic. `bodyReflection/` handles HTML/JS/JSON context detection, probe generation, and encoded signal detection. `headerReflection.ts` handles response header reflections.
- `payload/` — Payload generators for probing (body, header, JSON contexts)
- `stores/` — Singletons: `configStore` (runtime settings), `paramStore` (tracked params), `errorStore` (error tracking). The `encodedSignalsStore` singleton lives in `analysis/`
- `utils/` — HTTP helpers, parameter enumeration, query parsing, text matching
- `core/` — Shared types (`types.ts`) and constants (`constants.ts` — analytics hosts, probe keywords)

### Frontend

Vue 3 app registered at `/reflector-config` in Caido's sidebar. Every user setting is one row of `SETTINGS` in `packages/shared/src/settings.ts` (type, default, label, limits); adding a row adds it to storage, the backend and the settings page. The frontend stores settings in Caido's plugin storage and sends each to the backend's one `updateSetting` API method, which checks it with `parseSetting` before `configStore` applies it.

## Module System

Source and tests import a package's source through Node subpath imports declared in that package's `package.json` `imports` field, with no extension: `import { toCanonical } from "#analysis/contextMap"` (backend), `import { Reflector } from "#types"` (frontend). TypeScript, Vite, Vitest and esbuild all resolve them. Relative imports are left only for test helpers inside `tests/`. A new top-level source folder needs its own `#<folder>/*` entry. See `docs/adr/0016-subpath-imports.md`.

## Plugin Configuration

`caido.config.ts` defines plugin ID `"reflector"` and bundles both packages. CSS is scoped with `prefixwrap` to `#plugin--reflector` to avoid style conflicts in Caido.

## Testing

Vitest, configured in `packages/backend/vitest.config.ts` with two projects: `unit` (every committed test) and `real` (the gitignored fixtures under `tests/replay/fixtures/real/`). `describe`/`it`/`expect`/`vi` are globals. Backend tests live in `packages/backend/tests/`; `packages/shared` and `packages/frontend` have their own `tests/`. Tests cover analysis logic, stores, utilities, and payload generation — no integration tests against Caido SDK (SDK types are mocked or typed as `any`).

Property tests (`docs/adr/0010-property-based-testing.md`, `tests/*.property.test.ts`) run with one fixed seed in every run of the `unit` project, set in `tests/fastCheckSetup.ts`; `.github/workflows/properties.yml` runs them weekly with random seeds. A failure prints a seed and path: replay it with `FC_SEED=<seed> FC_PATH=<path> pnpm test:properties`, then keep the shrunk input as an example test next to the fix.

Mutation tests (`docs/adr/0009-mutation-testing.md`) run Stryker over the files in `packages/backend/stryker.config.json` with `vitest.mutation.config.ts`; `.github/workflows/mutation.yml` runs them incrementally on pull requests and in full weekly, in the shards `packages/backend/mutation-shards.json` defines; renaming a method it names as a cut point fails the plan job until the file names another. On WSL, run Stryker from a checkout on the Linux filesystem: under `/mnt/` its sandbox copy is too slow and the initial test run times out.

Contract tests (`docs/adr/0011-contract-tests.md`) guard the outputs other programs read:

- Every `REFLECTOR_DATA` block a test builds, including one per replay fixture, is validated against `contracts/reflector-data.schema.json` by `tests/contracts/setup.ts`; the test that built a bad block fails. A field or value change means a schema change in the same PR.
- `contracts/context-corpus/expected.json` holds the context of each case in `cases.json`. When detection changes a context, `tests/contracts/contextCorpus.test.ts` fails; rewrite the file with `cd packages/backend && npx vitest run --project unit tests/contracts -u` and review its diff.

## Integration Testing with vuln-reflector

**vuln-reflector** (`/mnt/d/hacking/vuln-reflector`) is a deliberately vulnerable Express 5 server that serves as the integration test harness for Reflector++. It reflects user input across ~55 distinct injection contexts without sanitization.

### Starting vuln-reflector

```bash
cd /mnt/d/hacking/vuln-reflector && node server.js
```

This starts two servers:

- **Port 4444** — Express HTTP server (~40 GET/POST endpoints)
- **Port 4445** — Raw TCP server (CRLF injection testing)

### How it works

Every endpoint accepts any query/body parameter name and reflects the first non-empty value into a specific context (HTML text, attributes, JS, CSS, JSON, headers, etc.). The root endpoint `/` lists all available endpoints.

### Endpoint categories

| Category          | Examples                                                                        | Count  |
| ----------------- | ------------------------------------------------------------------------------- | ------ |
| HTML body         | `/html`, `/attr-quoted`, `/js`, `/css`, `/event-handler`, `/template`           | ~25    |
| JSON response     | `/json-string`, `/json-structure`, `/json-key`, `/json-multi`                   | 10     |
| Header reflection | `/header-location`, `/header-set-cookie`, `/header-csp`, `/header-cors`         | 7      |
| Encoded-only      | `/encoded-url`, `/encoded-html`, `/encoded-json-unicode`                        | 3      |
| Escaped variants  | `/srcset-escaped`, `/srcdoc-escaped`, `/json-script-escaped`                    | 7      |
| Server decoding   | `/decode[-strict]/<filter>/<decoder>/<context>` (see `docs/encoding-matrix.md`) | family |
| Browser decoding  | `/jsurl-entity`, `/svg-animate-scheme`, `/data-url-pct`, `/handler-quot-delim`  | 15     |
| Multi-context     | `/multi` (6 contexts in one response)                                           | 1      |
| POST variants     | `POST /html`, `POST /js-in-quote`                                               | 2      |
| Cookie reflection | `/cookie-reflect` (reflects `username` cookie)                                  | 1      |
| CRLF (port 4445)  | `/header-crlf`, `/header-crlf-location`                                         | 2      |

### Mandatory testing workflow for new features

When adding new detection capabilities to Reflector++:

1. **Add a test endpoint** to vuln-reflector's `server.js` that exercises the new reflection type
2. **Build the plugin** (`npx caido-dev build` from project root) and ask the user to update in Caido
3. **Start vuln-reflector** and send requests via `curl -x http://127.0.0.1:8080` through the Caido proxy
4. **Validate findings** using `caido-mode` — retrieve Caido findings to confirm detection with expected context, severity, and confirmation status

This ensures every detection capability has a corresponding integration test target.

### Integration testing procedure

Send requests through the Caido proxy (`http://127.0.0.1:8080`) to vuln-reflector (`http://localhost:4444`):

```bash
curl -s -o /dev/null -x http://127.0.0.1:8080 "http://localhost:4444/html?xss=reflector_test123"
```

Retrieve findings with caido-mode, then verify:

1. **Response verification** — curl each endpoint directly (no proxy) and confirm the reflected value appears in the expected context (HTML text, script tag, attribute, header, etc.)
2. **REFLECTOR_DATA validation** — every finding contains a `<!-- REFLECTOR_DATA ... -->` structured data block. Verify each entry has valid `param`, `source` (URL/Body/Cookie), `context`, `severity` (critical/high/medium/low/info), `confirmed` (boolean), `chars` (array), `reflections` (>= 1) and `gadget` (boolean). Gadget entries (`gadget: true`) also carry `gadgetType` from the catalogue in `docs/reflection-gap-plan.md`. An entry whose chars got through only encoded carries `variants`: per char, every form that got through as `{form, via, layer}`, `layer` being `server` or `browser`
3. **Severity rules** — unconfirmed must be `info`; confirmed must not be `info`; unconfirmed must have empty chars; a gadget is always confirmed. Low findings are reported only with "Log low severity findings" on, or as gadgets with "Log gadget findings" on (the default)
4. **Reflection counts** — curl the endpoint and count literal occurrences of the test value; must match the `reflections` count in REFLECTOR_DATA
5. **Snippet accuracy** — body reflections should have snippets showing the reflected value in surrounding context; header-only reflections must NOT have body snippets
6. **Multi-param findings** — endpoints reflecting in both headers and body (e.g., `/header-location`) should have separate REFLECTOR_DATA entries for each context
7. **Dedupe awareness** — Caido deduplicates findings by `METHOD:URL|param@context`. Use a different parameter name (e.g., `?check=...` instead of `?xss=...`) to force new findings when retesting

Batch requests with `&` and `wait` for throughput. Parallelize finding retrieval with `xargs -P`. Use `--compact` flag on caido-mode when exploring, full output when validating.

### Known test gaps

`/mnt/d/hacking/vuln-reflector/reflector-bugs.md` tracks known detection gaps in Reflector++ against this harness.

## Context detection is mirrored in param-repeater

param-repeater (`/mnt/c/Users/pauls/IdeaProjects/param-repeater`, https://github.com/pdstat/param-repeater) labels the reflections of its own replays with this plugin's canonical context names, using a Java port of:

- `payload/responseBodyPayloadGenerator.ts` (`generate()` and its node handlers)
- `analysis/bodyReflection/contextResolution.ts` (priority order)
- `analysis/contextMap.ts` (canonical names and aliases)
- `analysis/bodyReflection/context.ts` (parser-free fallback)
- `payload/jsResponseBodyPayloadGenerator.ts` (JS response lexer)

When you change how any of these decide a context, or rename a canonical context, the context corpus test fails (see Testing); the diff of `contracts/context-corpus/expected.json` is what to tell the param-repeater side. There, `scripts/reflector-parity/generate.sh /path/to/Reflector++` re-runs this code over its parity corpus, and `ReflectorParityTest` shows where the port now differs.

## Caido SDK & Developer Docs

- Developer documentation: https://developer.caido.io
- SDK source and API reference: https://github.com/caido/sdk-js
