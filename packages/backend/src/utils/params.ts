import type { ParamSource, RequestParameter, Wrapping } from "#core/types";
import { buildEndpoint } from "#utils/http";
import { reqParamsStore } from "#stores/paramStore";
import type { TrackedParam } from "#stores/trackedParam";
import { configStore } from "#stores/configStore";
import { unwrap } from "#utils/wrapped";

const CHECKED_REQUEST_HEADERS = [
  "User-Agent",
  "Referer",
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "Origin",
  "Accept-Language",
];

const SKIP_REQUEST_HEADERS = new Set([
  "host",
  "cookie",
  "authorization",
  "proxy-authorization",
  "content-type",
  "content-length",
  "accept",
  "accept-encoding",
  "connection",
  "upgrade",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "if-modified-since",
  "if-none-match",
  "cache-control",
  "pragma",
  "te",
  "transfer-encoding",
]);

// Minimum length for a reflected request-header value to be tracked. Headers
// alone are gated (query/cookie params are not) because short header values
// match common substrings; 4 keeps realistic short values (e.g. 'en-US',
// short IPs) while filtering 1-3 char noise. Coincidental short matches still
// fail probe confirmation, so this only trades coverage against probe volume.
const MIN_HEADER_VALUE_LEN = 4;

const MIN_JSON_STRING_LEN = 4;
const MAX_JSON_PARAMS = 20;
const MAX_JSON_DEPTH = 5;

const MIN_PATH_SEGMENT_LEN = 4;

// Structural path segments only: infrastructure, build/asset dirs, framework
// names, and JS literals -- segments that are route plumbing, never a
// meaningful reflection target. Application words (search, admin, login, user,
// config, page, ...) are deliberately NOT skipped: a reflected app segment is
// a real finding, and the Path count-probe already suppresses natural-word
// false positives (a segment that only appears as page text reflects 0 times).
const COMMON_PATH_SEGMENTS = new Set([
  "api",
  "app",
  "www",
  "web",
  "src",
  "lib",
  "bin",
  "css",
  "img",
  "font",
  "fonts",
  "dist",
  "build",
  "static",
  "assets",
  "public",
  "images",
  "scripts",
  "styles",
  "index",
  "null",
  "true",
  "false",
  "undefined",
  "next",
  "react",
  "vue",
  "angular",
  "svelte",
  "node",
  "modules",
  "components",
  "views",
  "layout",
  "layouts",
]);

interface JsonSubParam {
  key: string;
  value: string;
  parentKey: string;
  jsonPath: string[];
}

function buildJsonPathDisplay(path: string[]): string {
  return path.reduce((acc, p) => {
    if (/^\d+$/.test(p)) {
      return `${acc}[${p}]`;
    }
    return acc ? `${acc}.${p}` : p;
  }, "");
}

function startsLikeJson(text: string): boolean {
  const first = text.trimStart()[0];
  return first === "{" || first === "[";
}

function extractJsonStringValues(parentKey: string, rawValue: string): JsonSubParam[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawValue.replace(/\+/g, " "));
  } catch {
    return [];
  }
  if (!startsLikeJson(decoded)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) {
    return [];
  }
  return collectJsonStringLeaves(parsed).map((leaf) => ({
    key: `${parentKey}.${leaf.display}`,
    value: leaf.value,
    parentKey,
    jsonPath: leaf.jsonPath,
  }));
}

interface WrappedSubParam extends JsonSubParam {
  wrapping: Wrapping;
  jsonPath: string[];
}

// A base64 or JWT value (docs/reflection-gap-plan.md, Q15): its JSON string leaves, or its
// whole text when that is not JSON. A JWT is always JSON; only its claims are probed.
function extractWrappedValues(parentKey: string, rawValue: string): WrappedSubParam[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    return [];
  }
  const found = unwrap(decoded);
  if (!found) {
    return [];
  }
  const tag = `${parentKey}[${found.wrapping === "jwt" ? "jwt" : "b64"}]`;
  const parsed = jsonObjectOf(found.text);
  if (parsed) {
    return collectJsonStringLeaves(parsed).map((leaf) => ({
      key: `${tag}.${leaf.display}`,
      value: leaf.value,
      parentKey,
      jsonPath: leaf.jsonPath,
      wrapping: found.wrapping,
    }));
  }
  if (found.wrapping === "jwt" || found.text.length < MIN_JSON_STRING_LEN) {
    return [];
  }
  return [{ key: tag, value: found.text, parentKey, jsonPath: [], wrapping: found.wrapping }];
}

// The object or array `text` parses to when it looks like JSON, else undefined.
function jsonObjectOf(text: string): object | undefined {
  if (!startsLikeJson(text)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parsed && typeof parsed === "object" ? parsed : undefined;
}

interface JsonLeaf {
  display: string;
  value: string;
  jsonPath: string[];
}

// Walk a parsed JSON value and collect its string leaves (path + value), bounded by the
// same depth/count/length limits as extractJsonStringValues. Shared by the query/form-JSON
// path (which URL-decodes first) and the raw application/json request-body path.
function collectJsonStringLeaves(parsed: unknown): JsonLeaf[] {
  const results: JsonLeaf[] = [];
  function walk(obj: unknown, path: string[], depth: number) {
    if (depth > MAX_JSON_DEPTH || results.length >= MAX_JSON_PARAMS) {
      return;
    }
    if (typeof obj === "string") {
      if (obj.length >= MIN_JSON_STRING_LEN) {
        results.push({ display: buildJsonPathDisplay(path), value: obj, jsonPath: [...path] });
      }
      return;
    }
    for (const [k, v] of childEntries(obj)) {
      walk(v, [...path, k], depth + 1);
    }
  }
  walk(parsed, [], 0);
  return results;
}

// The key and value of each element of an array or entry of an object, in order.
function childEntries(obj: unknown): Array<[string, unknown]> {
  if (Array.isArray(obj)) {
    const entries: Array<[string, unknown]> = [];
    for (let i = 0; i < obj.length; i++) {
      entries.push([String(i), obj[i]]);
    }
    return entries;
  }
  if (typeof obj === "object" && obj !== null) {
    return Object.entries(obj);
  }
  return [];
}

interface RequestBody {
  toText?: () => string;
}

interface RequestSpec {
  getMethod?: () => string;
  getQuery?: () => string;
  getHeader?: (name: string) => string[] | undefined;
  getHeaders?: () => Record<string, string | string[]>;
  getBody?: () => RequestBody | undefined;
  getPath?: () => string;
}

interface EnumerationContext {
  endpoint: string;
  respCode: number;
  store: ReturnType<typeof reqParamsStore.get>;
  method: string;
  isTracking: boolean;
  params: RequestParameter[];
}

interface BaseParam {
  key: string;
  value: string;
  source: ParamSource;
}

type ParamExtras = Pick<RequestParameter, "parentKey" | "jsonPath" | "wrapping">;

interface PairSources {
  plain: ParamSource;
  wrapped: "UrlB64" | "BodyB64";
  json: ParamSource;
  shouldTrimKey: boolean;
}

function addParam(ctx: EnumerationContext, base: BaseParam, extras: ParamExtras): void {
  const candidate: TrackedParam = { ...base, method: ctx.method, code: ctx.respCode };
  if (ctx.isTracking) {
    if (!candidate.key || ctx.store.paramTested(ctx.endpoint, candidate)) {
      return;
    }
    ctx.store.addParam(ctx.endpoint, candidate);
  }
  ctx.params.push({
    key: base.key,
    value: base.value,
    source: base.source,
    method: ctx.method,
    code: ctx.respCode,
    ...extras,
  });
}

function addWrappedParams(
  ctx: EnumerationContext,
  key: string,
  value: string,
  sources: PairSources,
) {
  for (const sub of extractWrappedValues(key, value)) {
    addParam(
      ctx,
      { key: sub.key, value: sub.value, source: sources.wrapped },
      {
        parentKey: sub.parentKey,
        wrapping: sub.wrapping,
        ...(sub.jsonPath.length ? { jsonPath: sub.jsonPath } : {}),
      },
    );
  }
}

function addJsonParams(ctx: EnumerationContext, key: string, value: string, sources: PairSources) {
  for (const sub of extractJsonStringValues(key, value)) {
    addParam(
      ctx,
      { key: sub.key, value: sub.value, source: sources.json },
      { parentKey: sub.parentKey, jsonPath: sub.jsonPath },
    );
  }
}

// Query strings and urlencoded bodies: each key=value pair, then its wrapped and JSON leaves.
function addEncodedPairs(ctx: EnumerationContext, text: string, sources: PairSources): void {
  for (const pair of text.split("&")) {
    if (!pair) {
      continue;
    }
    const eq = pair.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const rawKey = pair.slice(0, eq);
    const key = sources.shouldTrimKey ? rawKey.trim() : rawKey;
    const value = pair.slice(eq + 1);
    addParam(ctx, { key, value, source: sources.plain }, {});
    addWrappedParams(ctx, key, value, sources);
    addJsonParams(ctx, key, value, sources);
  }
}

function addQueryParams(ctx: EnumerationContext, spec: RequestSpec): void {
  const rawQuery = spec.getQuery?.();
  if (rawQuery) {
    addEncodedPairs(ctx, rawQuery, {
      plain: "URL",
      wrapped: "UrlB64",
      json: "UrlJson",
      shouldTrimKey: false,
    });
  }
}

function addCookieParams(ctx: EnumerationContext, spec: RequestSpec): void {
  const cookiesHeader = spec.getHeader?.("Cookie")?.join("; ") ?? "";
  if (!cookiesHeader) {
    return;
  }
  for (const cookie of cookiesHeader.split(";")) {
    const eq = cookie.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = cookie.slice(0, eq).trim();
    const value = cookie.slice(eq + 1).trim();
    addParam(ctx, { key, value, source: "Cookie" }, {});
  }
}

// A raw application/json body: its string leaves, for JSON APIs that reflect body values.
function addRawJsonBodyParams(ctx: EnumerationContext, text: string): void {
  if (!startsLikeJson(text)) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  for (const leaf of collectJsonStringLeaves(parsed)) {
    addParam(
      ctx,
      { key: `body.${leaf.display}`, value: leaf.value, source: "BodyJsonRaw" },
      { jsonPath: leaf.jsonPath },
    );
  }
}

function firstHeaderValue(spec: RequestSpec, name: string): string {
  return spec.getHeader?.(name)?.[0] ?? "";
}

function addBodyParams(ctx: EnumerationContext, spec: RequestSpec): void {
  const bodyObj = ctx.method === "POST" ? spec.getBody?.() : undefined;
  if (!bodyObj) {
    return;
  }
  const contentType = firstHeaderValue(spec, "Content-Type");
  if (contentType.includes("application/json")) {
    addRawJsonBodyParams(ctx, bodyObj.toText?.() ?? "");
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    addEncodedPairs(ctx, (bodyObj.toText as () => string)(), {
      plain: "Body",
      wrapped: "BodyB64",
      json: "BodyJson",
      shouldTrimKey: true,
    });
  }
}

interface HeaderScan {
  ctx: EnumerationContext;
  spec: RequestSpec;
  seenHeaders: Set<string>;
}

function addHeaderParam(scan: HeaderScan, name: string): void {
  const lower = name.toLowerCase();
  if (scan.seenHeaders.has(lower)) {
    return;
  }
  const vals = scan.spec.getHeader?.(name);
  const value = Array.isArray(vals) ? vals[0] : vals;
  if (!value || value.length < MIN_HEADER_VALUE_LEN) {
    return;
  }
  scan.seenHeaders.add(lower);
  addParam(scan.ctx, { key: `header:${name}`, value, source: "Header" }, {});
}

// Request headers reflected in the response body: the usual suspects, then any custom ones.
function addHeaderParams(ctx: EnumerationContext, spec: RequestSpec): void {
  if (!configStore.getCheckRequestHeaderReflections()) {
    return;
  }
  const scan: HeaderScan = { ctx, spec, seenHeaders: new Set<string>() };
  for (const name of CHECKED_REQUEST_HEADERS) {
    addHeaderParam(scan, name);
  }
  const allHeaders: Record<string, string | string[]> =
    typeof spec.getHeaders === "function" ? spec.getHeaders() : {};
  for (const name of Object.keys(allHeaders)) {
    const lower = name.toLowerCase();
    if (SKIP_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    if (lower.startsWith("sec-")) {
      continue;
    }
    addHeaderParam(scan, name);
  }
}

function addPathParams(ctx: EnumerationContext, spec: RequestSpec): void {
  if (!configStore.getCheckPathSegmentReflections()) {
    return;
  }
  const path = spec.getPath?.() || "";
  const segments = path.split("/").filter(Boolean);
  for (const [index, segment] of segments.entries()) {
    const seg = decodeURIComponent(segment);
    if (seg.length < MIN_PATH_SEGMENT_LEN) {
      continue;
    }
    if (COMMON_PATH_SEGMENTS.has(seg.toLowerCase())) {
      continue;
    }
    if (/^\d+$/.test(seg)) {
      continue;
    }
    addParam(ctx, { key: `path:${index}:${seg}`, value: seg, source: "Path" }, {});
  }
}

interface ConsoleSdk {
  console?: { log?: (message: string) => void };
}

function logNoParams(sdk: unknown): void {
  (sdk as ConsoleSdk | null | undefined)?.console?.log?.("[Reflector++] No (new) parameters found");
}

function createContext(
  spec: RequestSpec,
  responseCode: number | undefined,
  isTracking: boolean,
): EnumerationContext {
  return {
    endpoint: buildEndpoint(spec),
    respCode: typeof responseCode === "number" ? responseCode : 0,
    store: reqParamsStore.get(),
    method: spec.getMethod?.() || "GET",
    isTracking,
    params: [],
  };
}

// Unified parameter enumeration (URL query, Cookie, body, request headers, path segments)
// Set track=false to avoid paramStore mutations (e.g., header-only scans)
export function enumerateRequestParameters(
  requestOrSpec: (RequestSpec & { toSpec?: () => RequestSpec }) | undefined,
  sdk: unknown,
  responseCode?: number,
  track: boolean = true,
): RequestParameter[] {
  const spec = typeof requestOrSpec?.toSpec === "function" ? requestOrSpec.toSpec() : requestOrSpec;
  if (!spec) {
    return [];
  }
  const ctx = createContext(spec, responseCode, track);
  addQueryParams(ctx, spec);
  addCookieParams(ctx, spec);
  addBodyParams(ctx, spec);
  addHeaderParams(ctx, spec);
  addPathParams(ctx, spec);
  if (ctx.params.length === 0) {
    logNoParams(sdk);
  }
  return ctx.params;
}
