import type { HttpRequest, HttpResponse, Exchange } from "#core/http";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import type { EngineOptions } from "#core/options";
import { isScanAborted, type ScanSdk, whenAborted } from "#core/scan";
import { buildEndpoint } from "#utils/http";
import { addPair } from "#utils/query";
import { randomValue } from "#utils/text";
import type { EngineHooks } from "#core/hooks";
import { checkBodyParams } from "#analysis/bodyReflection/bodyReflection";
import { checkHeaderReflections } from "#analysis/headerReflection";

// Cache poisoning (docs/reflection-gap-plan.md, Q19).
//
// Passive: a confirmed reflection of a request header or cookie on a cacheable response is
// a cache-poison-candidate gadget, unless `Vary` keys the response on it. Whether the cache
// key really ignores it is never verified.
//
// Active: once per endpoint, headers that proxies and frameworks trust for the host, scheme
// and path are sent with a marker each and a cache-buster pair. A marker that comes back
// makes its header a normal Header source, probed from that request.

const GET = "GET";

// The routing headers rewrite the path, which would hide what the host headers do to the
// page, so they go in a request of their own.
const CACHE_PROBE_GROUPS: Array<Array<{ name: string; prefix: string }>> = [
  [
    { name: "X-Forwarded-Host", prefix: "" },
    { name: "X-Forwarded-Scheme", prefix: "" },
    { name: "X-Forwarded-Proto", prefix: "" },
    { name: "X-Host", prefix: "" },
    { name: "X-Forwarded-Server", prefix: "" },
    { name: "Forwarded", prefix: "host=" },
  ],
  [
    { name: "X-Original-URL", prefix: "/" },
    { name: "X-Rewrite-URL", prefix: "/" },
  ],
];

const CACHE_STATUS_HEADERS = [
  "x-cache",
  "x-cache-status",
  "cf-cache-status",
  "cache-status",
  "x-proxy-cache",
  "x-vercel-cache",
  "x-nextjs-cache",
  "x-drupal-cache",
  "akamai-cache-status",
];

function headerText(response: HttpResponse, name: string): string | undefined {
  const values = response.getHeader(name);
  if (values === undefined) {
    return undefined;
  }
  return values.length ? values.join(", ").toLowerCase() : undefined;
}

function freshFor(cacheControl: string): boolean | undefined {
  const shared = /s-maxage\s*=\s*(\d+)/.exec(cacheControl);
  if (shared) {
    return Number(shared[1]) > 0;
  }
  const max = /max-age\s*=\s*(\d+)/.exec(cacheControl);
  if (max) {
    return Number(max[1]) > 0;
  }
  return /\bpublic\b/.test(cacheControl) ? true : undefined;
}

// The cache nearest the client served this response from storage: the last entry of each
// status header (Fastly lists shield then edge: "HIT, MISS" is an edge miss) or a non-zero Age.
export function servedFromCache(response: HttpResponse): boolean {
  if (Number(headerText(response, "age")) > 0) {
    return true;
  }
  return CACHE_STATUS_HEADERS.some((header) => {
    const last = headerText(response, header)?.split(",").pop() ?? "";
    return /hit|stale/.test(last);
  });
}

// A cache in front of the response stored it or would: it reports a cache status or an Age,
// or the response's own headers let a shared cache keep it. A response marked private or
// no-store counts only when a cache demonstrably served it anyway.
export function isCacheable(response: HttpResponse, now: number): boolean {
  if (headerText(response, "vary")?.includes("*")) {
    return false;
  }
  const cacheControl = headerText(response, "cache-control") ?? "";
  if (/no-store|private/.test(cacheControl)) {
    return servedFromCache(response);
  }
  if (headerText(response, "age") !== undefined) {
    return true;
  }
  const status = CACHE_STATUS_HEADERS.map((header) => headerText(response, header))
    .filter(Boolean)
    .join(" ");
  if (/hit|miss|stale|expired|revalidated|updating/.test(status)) {
    return true;
  }
  const isFresh = freshFor(cacheControl);
  if (isFresh !== undefined) {
    return isFresh;
  }
  return isUnexpired(headerText(response, "expires"), headerText(response, "date"), now);
}

// An Expires later than the response's Date, or than `now` when it has none.
function isUnexpired(
  expiresText: string | undefined,
  dateText: string | undefined,
  now: number,
): boolean {
  const expires = Date.parse(expiresText ?? "");
  const sentAt = Date.parse(dateText ?? "") || now;
  return !Number.isNaN(expires) && expires > sentAt;
}

// Response headers a cached copy of the attacker's value can do nothing with: another
// visitor's browser only shows the attacker's origin its resource timing.
const CACHE_INERT_HEADERS = new Set(["timing-allow-origin"]);

function onlyCacheInert(reflection: AnalyzedReflectedParameter): boolean {
  return (
    !!reflection.headers?.length &&
    reflection.headers.every((header) => CACHE_INERT_HEADERS.has(header.toLowerCase()))
  );
}

// The request header (or "cookie") a reflection's value comes from.
function inputHeader(reflection: AnalyzedReflectedParameter): string | undefined {
  if (reflection.source === "Cookie") {
    return "cookie";
  }
  if (reflection.source === "Header") {
    return reflection.name.replace(/^header:/i, "").toLowerCase();
  }
  return undefined;
}

export function applyCacheability(
  reflections: AnalyzedReflectedParameter[],
  request: HttpRequest,
  response: HttpResponse,
  now: number,
): AnalyzedReflectedParameter[] {
  if (request.getMethod() !== GET || !isCacheable(response, now)) {
    return reflections;
  }
  const vary = (headerText(response, "vary") ?? "").split(",").map((header) => header.trim());
  return reflections.map((reflection) => {
    const header = inputHeader(reflection);
    if (!reflection.confirmed || !header || vary.includes(header) || onlyCacheInert(reflection)) {
      return reflection;
    }
    return { ...reflection, gadget: "cache-poison-candidate" };
  });
}

interface Hit {
  param: RequestParameter;
  inBody: boolean;
  inHeaders: boolean;
}
interface Discovery {
  input: Exchange;
  hits: Hit[];
}

function headerValues(response: HttpResponse): string {
  return Object.values(response.getHeaders()).flat().join("\n").toLowerCase();
}

// Characters of body lowercased per turn by containsIgnoringCase: about 25 ms in QuickJS.
const LOWERCASE_SLICE = 1_048_576;

// For each lowercase needle, whether body.toLowerCase() contains it. An exact match settles
// a needle at once; the rest are looked for one lowercased slice per turn, the slices
// overlapping by a needle's length so a match across a boundary is found. Lowercasing a
// multi-megabyte body in one call holds QuickJS for hundreds of milliseconds.
export async function containsIgnoringCase(
  body: string,
  needles: string[],
  hooks: EngineHooks,
): Promise<boolean[]> {
  const found = needles.map((needle) => body.includes(needle));
  const overlap = Math.max(0, ...needles.map((needle) => needle.length));
  for (let offset = 0; offset < body.length && !found.every(Boolean); offset += LOWERCASE_SLICE) {
    await hooks.yieldToHost();
    const lower = body.slice(Math.max(0, offset - overlap), offset + LOWERCASE_SLICE).toLowerCase();
    needles.forEach((needle, i) => {
      if (!found[i] && lower.includes(needle)) {
        found[i] = true;
      }
    });
  }
  return found;
}

async function hitsIn(
  response: HttpResponse,
  params: RequestParameter[],
  hooks: EngineHooks,
): Promise<Hit[]> {
  const body = response.getBody()?.toText() ?? "";
  const headers = headerValues(response);
  const markers = params.map((param) => (param.value ?? "").toLowerCase());
  const inBody = await containsIgnoringCase(body, markers, hooks);
  return params
    .map((param, i) => ({
      param,
      inBody: inBody[i] === true,
      inHeaders: headers.includes(markers[i] ?? ""),
    }))
    .filter((hit) => hit.inBody || hit.inHeaders);
}

async function discover(
  request: HttpRequest,
  sdk: ScanSdk,
  group: (typeof CACHE_PROBE_GROUPS)[number],
): Promise<Discovery | undefined> {
  const carried = new Set(Object.keys(request.getHeaders()).map((header) => header.toLowerCase()));
  const headers = group.filter((header) => !carried.has(header.name.toLowerCase()));
  if (!headers.length) {
    return undefined;
  }
  const spec = request.toSpec();
  const buster = randomValue(sdk.hooks);
  addPair(spec, buster, randomValue(sdk.hooks));
  const base = { method: GET, code: 0, cacheBuster: buster, source: "Header" as const };
  const params: RequestParameter[] = headers.map((header) => {
    const marker = randomValue(sdk.hooks);
    spec.setHeader(header.name, header.prefix + marker);
    return { ...base, key: `header:${header.name}`, value: marker, valuePrefix: header.prefix };
  });
  try {
    const probe = await sdk.requests.send(spec);
    const code = probe.response.getCode();
    const found = await hitsIn(probe.response, params, sdk.hooks);
    const hits = found.map((hit) => ({ ...hit, param: { ...hit.param, code } }));
    return hits.length ? { input: probe, hits } : undefined;
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(
      `[Reflector++] Cache header probe failed for ${buildEndpoint(request)}: ${String(error)}`,
    );
    return undefined;
  }
}

// The header sent and where the probe response echoed its marker.
function evidenceOf(found: Discovery, reflection: AnalyzedReflectedParameter): string {
  const hit = found.hits.find((candidate) => candidate.param.key === reflection.name);
  const marker = hit?.param.value ?? "";
  const sent = `${reflection.name.replace(/^header:/, "")}: ${hit?.param.valuePrefix ?? ""}${marker}`;
  const inHeader = reflection.headers?.length ? headerEvidence(found, marker) : undefined;
  if (inHeader) {
    return `sent ${sent}: ${inHeader}`;
  }
  return `sent ${sent}: ${bodyEvidence(found, marker)}`;
}

// The first probe response header that echoed the marker, as "name: value".
function headerEvidence(found: Discovery, marker: string): string | undefined {
  for (const [name, headerValue] of Object.entries(found.input.response.getHeaders())) {
    const value = [headerValue].flat().find((item) => item.toLowerCase().includes(marker));
    if (value) {
      return `${name}: ${value}`;
    }
  }
  return undefined;
}

// Characters of body shown either side of the echoed marker.
const EVIDENCE_CONTEXT = 40;

function bodyEvidence(found: Discovery, marker: string): string {
  const body = found.input.response.getBody()?.toText() ?? "";
  const offset = body.toLowerCase().indexOf(marker);
  const around = body
    .slice(Math.max(0, offset - EVIDENCE_CONTEXT), offset + marker.length + EVIDENCE_CONTEXT)
    .replace(/\s+/g, " ");
  return `...${around}...`;
}

async function probeFound(
  found: Discovery,
  sdk: ScanSdk,
  shouldLogUnconfirmed: boolean,
  scan: { body: boolean; headers: boolean },
): Promise<AnalyzedReflectedParameter[]> {
  const inBody = found.hits.filter((hit) => hit.inBody).map((hit) => hit.param);
  const inHeaders = found.hits.filter((hit) => hit.inHeaders).map((hit) => hit.param);
  const [body, headers] = await Promise.all([
    scan.body && inBody.length
      ? checkBodyParams(found.input, sdk, inBody, shouldLogUnconfirmed)
      : [],
    scan.headers && inHeaders.length
      ? checkHeaderReflections(found.input.request, found.input.response, sdk, [], inHeaders)
      : [],
  ]);
  return [...headers, ...body].map((reflection) => ({
    ...reflection,
    evidence: evidenceOf(found, reflection),
  }));
}

function isCacheProbingOn(options: EngineOptions): boolean {
  return options.extendedProbes && options.checkRequestHeaderReflections;
}

// Only a GET is probed, and only when its body or headers are scanned.
function isProbeable(method: string, scan: { body: boolean; headers: boolean }): boolean {
  return method === GET && (scan.body || scan.headers);
}

// `scan` says which of the probe response's body and headers to look at, as for the request.
export async function checkCacheHeaders(
  request: HttpRequest,
  sdk: ScanSdk,
  shouldLogUnconfirmed: boolean,
  scan: { body: boolean; headers: boolean },
): Promise<AnalyzedReflectedParameter[]> {
  if (!isCacheProbingOn(sdk.options)) {
    return [];
  }
  if (!isProbeable(request.getMethod(), scan)) {
    return [];
  }
  const endpoint = buildEndpoint(request);
  const probed = sdk.state.cacheEndpoints;
  if (probed.has(endpoint)) {
    return [];
  }
  probed.add(endpoint);
  whenAborted(sdk.scan, () => probed.delete(endpoint));
  const out: AnalyzedReflectedParameter[] = [];
  for (const group of CACHE_PROBE_GROUPS) {
    const found = await discover(request, sdk, group);
    if (!found) {
      continue;
    }
    sdk.hooks.log(
      `[Reflector++] ${endpoint} reflects ${found.hits.map((hit) => hit.param.key).join(", ")}`,
    );
    out.push(...(await probeFound(found, sdk, shouldLogUnconfirmed, scan)));
  }
  return out;
}
