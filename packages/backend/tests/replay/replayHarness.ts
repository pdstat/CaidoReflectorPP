// Offline replay harness for the finding-audit self-improving loop.
//
// A finding's `confirmed`/chars/severity are decided by *probe* responses that are sent
// live during detection and never stored. A single captured request/response therefore
// cannot reproduce a confirmed verdict offline. This harness closes that gap by modelling
// the server's reflection behaviour as a transformation, not by replaying fixed bytes:
// each fixture is a tiny "mock vulnerable server" that, for ANY probe value the real
// detection code injects (random markers included), regenerates the response by inserting
// the (decoded) injected value into a captured template and applying a per-character
// escaping map observed at capture time.
//
// The harness drives the REAL detection functions (checkBodyReflections /
// checkHeaderReflections) through a mocked `sdk.requests.send`, exactly as the existing
// unit tests do, so a fixture is a permanent, deterministic regression fixture for a real
// finding without needing the live target on re-runs.

import type { CaidoRequest, CaidoResponse, Exchange, ProbeSpec } from "#core/caido";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import type { ScanSdk } from "#net/probeLimiter";
import { fakeBody, fakeResponse, fakeScanSdk } from "#fakes/caido";
import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { checkSsti } from "#analysis/ssti";
import { configStore } from "#stores/configStore";
import { buildStructuredDataBlock } from "#analysis/reporting";
import { SETTINGS } from "shared/settings";
import { unescape as lenientUnescape } from "node:querystring";

// Mirror of packages/frontend/src/core/constants.ts NO_SNIFF_CONTENT_TYPES. The backend has
// no built-in default -- the frontend pushes this set at runtime -- so the harness must seed
// it to reproduce production gating. Keep in sync with the frontend list.
export const DEFAULT_NO_SNIFF_CONTENT_TYPES = SETTINGS.noSniffContentTypes.default;

export type EscapeMode = "raw" | "drop" | "htmlentity" | "backslash" | "percent";

export interface EscapeSpec {
  default?: EscapeMode;
  map?: Record<string, EscapeMode>;
  sequences?: Record<string, string>;
  /**
   * After the per-char pass and before `sequences`, JSON-string-escape the value this many
   * times (" and \ escaped per layer), e.g. 2 for a JSON string nested in a JS string literal.
   */
  jsonStringLayers?: number;
  /** Last step: arbitrary server transform the declarative options cannot express. */
  custom?: (value: string) => string;
}

export interface ReflectionSpec {
  /** Where the reflected parameter comes from. */
  source: "URL" | "Body" | "BodyJsonRaw" | "Header" | "Cookie" | "Path";
  /**
   * The parameter name the value is carried in (URL/Body), the cookie name, the request header
   * name, or for Path the index of the segment among the non-empty ones.
   */
  param: string;
  /** For BodyJsonRaw: the JSON path to the reflected string leaf in the request body. */
  jsonPath?: string[];
  /**
   * Response body with every occurrence of the reflected value replaced by the sentinel
   * `__REFLECT__`. The prober substitutes the (transformed) injected value back in.
   */
  bodyTemplate?: string;
  /** Same idea for response headers (e.g. { Location: "https://h/p?x=__REFLECT__" }). */
  headerTemplates?: Record<string, string>;
  /**
   * Per-character transformation the server applies to the reflected value. `sequences`
   * replaces multi-char sequences last (e.g. { "</": "\\u003C/" } for a
   * serializer that escapes "</" while a lone "<" survives).
   */
  escape?: EscapeSpec | undefined;
  /**
   * Extra sentinels for positions the server escapes differently from `escape`, e.g.
   * { __REFLECT_HTML__: { map: { "<": "htmlentity" } } } for an HTML-text copy of a value
   * that is JS-escaped elsewhere on the page. Must not contain `__REFLECT__` as a substring.
   */
  extraSentinels?: Record<string, EscapeSpec>;
}

export interface ReplayFixture {
  /** Human label, e.g. the endpoint or finding id this was captured from. */
  name: string;
  request: {
    query?: string;
    body?: string;
    method?: string;
    cookies?: string;
    https?: boolean;
    host?: string;
    path?: string;
    contentType?: string;
    headers?: Record<string, string>;
  };
  /** The recorded baseline response (pre-probe). */
  baseline: {
    body?: string;
    code?: number;
    headers?: Record<string, string | string[]>;
  };
  /** Status of a probe response, from the injected value (e.g. a 500 on a template error). */
  probeCode?: ((injected: string) => number) | undefined;
  /** A whole probe body that replaces the reflection, e.g. a filter's error page; undefined reflects. */
  probeBody?: (injected: string) => string | undefined;
  reflection: ReflectionSpec;
  /**
   * Plugin configuration in effect when the finding was produced. Part of faithfully
   * reproducing a finding offline. Defaults to production defaults when omitted.
   */
  config?: {
    noSniffContentTypes?: string[];
    checkJsResponseReflections?: boolean;
  };
}

const SENTINEL = "__REFLECT__";

function htmlEntity(char: string): string {
  switch (char) {
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case "&":
      return "&amp;";
    case '"':
      return "&quot;";
    case "'":
      return "&#39;";
    default:
      return char;
  }
}

function transformChar(char: string, mode: EscapeMode): string {
  switch (mode) {
    case "raw":
      return char;
    case "drop":
      return "";
    case "htmlentity":
      return htmlEntity(char);
    case "backslash":
      return "\\" + char;
    case "percent":
      return encodeURIComponent(char);
    default:
      return char;
  }
}

function escapeChars(value: string, escape: EscapeSpec | undefined): string {
  const map = escape?.map ?? {};
  const def: EscapeMode = escape?.default ?? "raw";
  let out = "";
  for (const char of value) {
    out += transformChar(char, map[char] ?? def);
  }
  return out;
}

function jsonStringEscape(value: string, layers: number): string {
  let out = value;
  for (let i = 0; i < layers; i++) {
    out = JSON.stringify(out).slice(1, -1);
  }
  return out;
}

function replaceSequences(value: string, sequences: Record<string, string>): string {
  let out = value;
  for (const [seq, replacement] of Object.entries(sequences)) {
    out = out.split(seq).join(replacement);
  }
  return out;
}

function applyEscape(value: string, escape?: EscapeSpec): string {
  let out = escapeChars(value, escape);
  out = jsonStringEscape(out, escape?.jsonStringLayers ?? 0);
  out = replaceSequences(out, escape?.sequences ?? {});
  return escape?.custom ? escape.custom(out) : out;
}

// Decodes as Express does (querystring.unescape): a malformed sequence such as an overlong
// %C0%BC becomes U+FFFD instead of failing the whole value.
function safeDecode(value: string): string {
  return lenientUnescape(value.replace(/\+/g, "%20"));
}

function bodyText(spec: ProbeSpec): string {
  return spec.getBody()?.toText() || "";
}

function bodyJsonRawValue(spec: ProbeSpec, jsonPath: string[]): string | undefined {
  const body = bodyText(spec);
  try {
    let target: unknown = JSON.parse(body);
    for (const seg of jsonPath) {
      target = Reflect.get(new Object(target), /^\d+$/.test(seg) ? parseInt(seg, 10) : seg);
      if (target === null || target === undefined) {
        return undefined;
      }
    }
    return typeof target === "string" ? target : undefined;
  } catch {
    return undefined;
  }
}

// A cookie parser URL-decodes the value but leaves "+"; a router decodes a path segment.
function cookieValue(spec: ProbeSpec, name: string): string | undefined {
  for (const pair of (spec.getHeader("Cookie")?.[0] ?? "").split(/;\s*/)) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex !== -1 && pair.slice(0, eqIndex) === name) {
      return lenientUnescape(pair.slice(eqIndex + 1));
    }
  }
  return undefined;
}

function pathSegmentValue(spec: ProbeSpec, index: string): string | undefined {
  const segment = spec.getPath().split("/").filter(Boolean)[Number(index)];
  return segment === undefined ? undefined : lenientUnescape(segment);
}

function formValue(raw: string, name: string): string | undefined {
  for (const pair of raw.split("&")) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    if (pair.slice(0, eqIndex) === name) {
      return safeDecode(pair.slice(eqIndex + 1));
    }
  }
  return undefined;
}

function formText(spec: ProbeSpec, source: ReflectionSpec["source"]): string {
  return source === "Body" ? bodyText(spec) : spec.getQuery();
}

/** Extract the current value of the reflected param from a mutated request spec. */
function extractInjected(spec: ProbeSpec, reflection: ReflectionSpec): string | undefined {
  if (reflection.source === "BodyJsonRaw") {
    return bodyJsonRawValue(spec, reflection.jsonPath ?? []);
  }
  if (reflection.source === "Header") {
    return spec.getHeader(reflection.param)?.[0];
  }
  if (reflection.source === "Cookie") {
    return cookieValue(spec, reflection.param);
  }
  if (reflection.source === "Path") {
    return pathSegmentValue(spec, reflection.param);
  }
  return formValue(formText(spec, reflection.source), reflection.param);
}

function substitute(template: string, injected: string, probe: ReflectionSpec): string {
  let out = template;
  for (const [sentinel, spec] of Object.entries(probe.extraSentinels ?? {})) {
    out = out.split(sentinel).join(applyEscape(injected, spec));
  }
  return out.split(SENTINEL).join(applyEscape(injected, probe.escape));
}

function probeResponseBody(fixture: ReplayFixture, injected: string): string {
  const reflection = fixture.reflection;
  return (
    fixture.probeBody?.(injected) ??
    (reflection.bodyTemplate !== undefined
      ? substitute(reflection.bodyTemplate, injected, reflection)
      : (fixture.baseline.body ?? ""))
  );
}

function probeResponseHeaders(
  fixture: ReplayFixture,
  injected: string,
): Record<string, string | string[]> {
  const reflection = fixture.reflection;
  const headers: Record<string, string | string[]> = {};
  for (const [k, value] of Object.entries(fixture.baseline.headers ?? {})) {
    headers[k] = value;
  }
  for (const [k, tpl] of Object.entries(reflection.headerTemplates ?? {})) {
    headers[k] = substitute(tpl, injected, reflection);
  }
  return headers;
}

// Exact-name header lookup, as the fixtures were captured with.
function exactHeader(
  headers: Record<string, string | string[]>,
  name: string,
): string[] | undefined {
  const value = headers[name];
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value : [value];
}

function replayResponse(
  code: number,
  body: string,
  headers: Record<string, string | string[]>,
): CaidoResponse {
  return fakeResponse(
    { code, body, headers },
    { getHeader: (name: string) => exactHeader(headers, name) },
  );
}

/**
 * Build a mocked SDK whose `requests.send` behaves like the fixture's vulnerable server:
 * it reads the probe's injected value, transforms it per the escape map, and reflects it
 * into the body/header templates. This is what makes confirmation deterministic offline.
 */
export function buildReplaySdk(fixture: ReplayFixture): ScanSdk {
  return fakeScanSdk(
    (spec: ProbeSpec): Promise<Exchange> =>
      new Promise((resolve) => {
        const injected = extractInjected(spec, fixture.reflection) ?? "";
        const code = fixture.probeCode?.(injected) ?? fixture.baseline.code ?? 200;
        const body = probeResponseBody(fixture, injected);
        const headers = probeResponseHeaders(fixture, injected);
        resolve({ request: sentRequest(spec), response: replayResponse(code, body, headers) });
      }),
  );
}

function fixtureHeader(
  fixture: ReplayFixture,
  headers: Record<string, string>,
  name: string,
  body: string,
): string[] | undefined {
  const value = headers[name];
  if (value !== undefined) {
    return [value];
  }
  if (name === "Cookie" && fixture.request.cookies) {
    return [fixture.request.cookies];
  }
  if (name === "Content-Type") {
    if (fixture.request.contentType) {
      return [fixture.request.contentType];
    }
    if (body) {
      return ["application/x-www-form-urlencoded"];
    }
  }
  return undefined;
}

function headerLists(headers: Record<string, string>): Record<string, string[]> {
  const lists: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    lists[name] = [value];
  }
  return lists;
}

// The fixture's request as a mutable spec, as Caido's toSpec() gives one.
function replaySpec(fixture: ReplayFixture): ProbeSpec {
  let query = fixture.request.query ?? "";
  let body = fixture.request.body ?? "";
  let path = fixture.request.path ?? "/path";
  const headers: Record<string, string> = { ...fixture.request.headers };
  const isTls = Boolean(fixture.request.https);
  const host = fixture.request.host ?? "example.com";
  return {
    getHost: () => host,
    getPort: () => (isTls ? 443 : 80),
    getTls: () => isTls,
    getMethod: () => fixture.request.method ?? (body ? "POST" : "GET"),
    getPath: () => path,
    getQuery: () => query,
    getUrl: () => `${isTls ? "https" : "http"}://${host}${path}${query ? "?" : ""}${query}`,
    getHeaders: () => headerLists(headers),
    getHeader: (name: string) => fixtureHeader(fixture, headers, name, body),
    getBody: () => (body ? fakeBody(body) : undefined),
    setQuery: (value: string) => {
      query = value;
    },
    setPath: (value: string) => {
      path = value;
    },
    setBody: (value: string) => {
      body = value;
    },
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
  };
}

// The request a probe exchange carries: the spec as it was sent.
function sentRequest(spec: ProbeSpec): CaidoRequest {
  return { ...spec, toSpec: () => spec };
}

function replayRequest(fixture: ReplayFixture): CaidoRequest {
  return { ...replaySpec(fixture), toSpec: () => replaySpec(fixture) };
}

export interface ReplayResult {
  body: AnalyzedReflectedParameter[];
  header: AnalyzedReflectedParameter[];
  ssti: AnalyzedReflectedParameter[];
}

function baselineResponse(fixture: ReplayFixture): CaidoResponse {
  const { baseline } = fixture;
  return replayResponse(baseline.code ?? 200, baseline.body ?? "", baseline.headers ?? {});
}

/**
 * Run a fixture through the real detection code and return the body + header findings
 * (AnalyzedReflectedParameter[]). Assert on context / severity / confirmed / chars to
 * regression-test a captured real-world case without the live target.
 */
export async function runFixture(fixture: ReplayFixture): Promise<ReplayResult> {
  // Seed plugin config to match the environment the finding was produced in.
  configStore.set(
    "noSniffContentTypes",
    fixture.config?.noSniffContentTypes ?? DEFAULT_NO_SNIFF_CONTENT_TYPES,
  );
  configStore.set("checkJsResponseReflections", fixture.config?.checkJsResponseReflections ?? true);
  const sdk = buildReplaySdk(fixture);
  const request = replayRequest(fixture);
  const response = baselineResponse(fixture);
  const reflected: RequestParameter[] = [];
  const body = await checkBodyReflections({ request, response }, sdk, false, reflected);
  const header = await checkHeaderReflections(request, response, sdk, reflected);
  const ssti = await checkSsti(request, response, sdk, reflected);
  // The finding data run() would build from these, so tests/contracts/setup.ts checks every
  // fixture's findings against the REFLECTOR_DATA contract.
  const found = [...body, ...header, ...ssti];
  if (found.length > 0) {
    buildStructuredDataBlock(found);
  }
  return { body, header, ssti };
}

/** The finding a test expects to exist; throws when there is none, failing the test. */
export function required<T>(finding: T | undefined): T {
  if (finding === undefined) {
    throw new Error("Expected a finding, but the replay produced none");
  }
  return finding;
}
