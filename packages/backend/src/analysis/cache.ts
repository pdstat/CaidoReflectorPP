import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { isScanAborted } from "#net/probeLimiter";
import { buildEndpoint } from "#utils/http";
import { addPair } from "#utils/query";
import { randomValue } from "#utils/text";
import { yieldToHost } from "#utils/schedule";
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

function headerText(response: any, name: string): string | undefined {
  const v = response?.getHeader?.(name);
  if (v === undefined) {
    return undefined;
  }
  const values = Array.isArray(v) ? v : [v];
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
function servedFromCache(response: any): boolean {
  if (Number(headerText(response, "age")) > 0) {
    return true;
  }
  return CACHE_STATUS_HEADERS.some((h) => {
    const last = headerText(response, h)?.split(",").pop() ?? "";
    return /hit|stale/.test(last);
  });
}

// A cache in front of the response stored it or would: it reports a cache status or an Age,
// or the response's own headers let a shared cache keep it. A response marked private or
// no-store counts only when a cache demonstrably served it anyway.
export function isCacheable(response: any): boolean {
  if (headerText(response, "vary")?.includes("*")) {
    return false;
  }
  const cc = headerText(response, "cache-control") ?? "";
  if (/no-store|private/.test(cc)) {
    return servedFromCache(response);
  }
  if (headerText(response, "age") !== undefined) {
    return true;
  }
  const status = CACHE_STATUS_HEADERS.map((h) => headerText(response, h))
    .filter(Boolean)
    .join(" ");
  if (/hit|miss|stale|expired|revalidated|updating/.test(status)) {
    return true;
  }
  const fresh = freshFor(cc);
  if (fresh !== undefined) {
    return fresh;
  }
  return isUnexpired(headerText(response, "expires"), headerText(response, "date"));
}

// An Expires later than the response's Date, or than now when it has none.
function isUnexpired(expiresText: string | undefined, dateText: string | undefined): boolean {
  const expires = Date.parse(expiresText ?? "");
  const now = Date.parse(dateText ?? "") || Date.now();
  return !Number.isNaN(expires) && expires > now;
}

// Response headers a cached copy of the attacker's value can do nothing with: another
// visitor's browser only shows the attacker's origin its resource timing.
const CACHE_INERT_HEADERS = new Set(["timing-allow-origin"]);

function onlyCacheInert(p: AnalyzedReflectedParameter): boolean {
  return !!p.headers?.length && p.headers.every((h) => CACHE_INERT_HEADERS.has(h.toLowerCase()));
}

// The request header (or "cookie") a reflection's value comes from.
function inputHeader(p: AnalyzedReflectedParameter): string | undefined {
  if (p.source === "Cookie") {
    return "cookie";
  }
  if (p.source === "Header") {
    return p.name.replace(/^header:/i, "").toLowerCase();
  }
  return undefined;
}

export function applyCacheability(
  reflections: AnalyzedReflectedParameter[],
  request: any,
  response: any,
): AnalyzedReflectedParameter[] {
  if ((request?.getMethod?.() ?? "GET") !== "GET" || !isCacheable(response)) {
    return reflections;
  }
  const vary = (headerText(response, "vary") ?? "").split(",").map((h) => h.trim());
  return reflections.map((p) => {
    const header = inputHeader(p);
    if (!p.confirmed || !header || vary.includes(header) || onlyCacheInert(p)) {
      return p;
    }
    return { ...p, gadget: "cache-poison-candidate" };
  });
}

const probed = new Set<string>();

interface Hit {
  param: RequestParameter;
  inBody: boolean;
  inHeaders: boolean;
}
interface Discovery {
  input: any;
  hits: Hit[];
}
interface ProbeResponse {
  getCode?: () => number;
}
interface SentProbe {
  response?: ProbeResponse;
}

function codeOf(response: ProbeResponse | undefined): number {
  return response?.getCode?.() ?? 0;
}

function headerValues(response: any): string {
  const all: Record<string, string | string[]> = response?.getHeaders?.() ?? {};
  return Object.values(all).flat().join("\n").toLowerCase();
}

// Characters of body lowercased per turn by containsIgnoringCase: about 25 ms in QuickJS.
const LOWERCASE_SLICE = 1 << 20;

// For each lowercase needle, whether body.toLowerCase() contains it. An exact match settles
// a needle at once; the rest are looked for one lowercased slice per turn, the slices
// overlapping by a needle's length so a match across a boundary is found. Lowercasing a
// multi-megabyte body in one call holds QuickJS for hundreds of milliseconds.
export async function containsIgnoringCase(body: string, needles: string[]): Promise<boolean[]> {
  const found = needles.map((n) => body.includes(n));
  const overlap = Math.max(0, ...needles.map((n) => n.length));
  for (let at = 0; at < body.length && !found.every(Boolean); at += LOWERCASE_SLICE) {
    await yieldToHost();
    const lower = body.slice(Math.max(0, at - overlap), at + LOWERCASE_SLICE).toLowerCase();
    needles.forEach((n, i) => {
      if (!found[i] && lower.includes(n)) {
        found[i] = true;
      }
    });
  }
  return found;
}

async function hitsIn(response: any, params: RequestParameter[]): Promise<Hit[]> {
  const body: string = response?.getBody?.()?.toText?.() ?? "";
  const headers = headerValues(response);
  const markers = params.map((param) => (param.value ?? "").toLowerCase());
  const inBody = await containsIgnoringCase(body, markers);
  return params
    .map((param, i) => ({ param, inBody: inBody[i]!, inHeaders: headers.includes(markers[i]!) }))
    .filter((h) => h.inBody || h.inHeaders);
}

async function discover(
  request: any,
  sdk: any,
  group: (typeof CACHE_PROBE_GROUPS)[number],
): Promise<Discovery | undefined> {
  const carried = new Set(Object.keys(request.getHeaders?.() ?? {}).map((h) => h.toLowerCase()));
  const headers = group.filter((h) => !carried.has(h.name.toLowerCase()));
  if (!headers.length) {
    return undefined;
  }
  const spec = request.toSpec();
  const buster = randomValue();
  addPair(spec, buster, randomValue());
  const base = { method: "GET", code: 0, cacheBuster: buster, source: "Header" as const };
  const params: RequestParameter[] = headers.map((h) => {
    const marker = randomValue();
    spec.setHeader(h.name, h.prefix + marker);
    return { ...base, key: `header:${h.name}`, value: marker, valuePrefix: h.prefix };
  });
  try {
    const probe: SentProbe = await sdk.requests.send(spec);
    const code = codeOf(probe.response);
    const found = await hitsIn(probe.response, params);
    const hits = found.map((h) => ({ ...h, param: { ...h.param, code } }));
    return hits.length ? { input: probe, hits } : undefined;
  } catch (e) {
    if (isScanAborted(e)) {
      throw e;
    }
    sdk.console.log(`[Reflector++] Cache header probe failed for ${buildEndpoint(request)}: ${e}`);
    return undefined;
  }
}

// The header sent and where the probe response echoed its marker.
function evidenceOf(found: Discovery, p: AnalyzedReflectedParameter): string {
  const hit = found.hits.find((h) => h.param.key === p.name);
  const marker = hit?.param.value ?? "";
  const sent = `${p.name.replace(/^header:/, "")}: ${hit?.param.valuePrefix ?? ""}${marker}`;
  const inHeader = p.headers?.length ? headerEvidence(found, marker) : undefined;
  if (inHeader) {
    return `sent ${sent}: ${inHeader}`;
  }
  return `sent ${sent}: ${bodyEvidence(found, marker)}`;
}

// The first probe response header that echoed the marker, as "name: value".
function headerEvidence(found: Discovery, marker: string): string | undefined {
  const all: Record<string, string | string[]> = found.input.response?.getHeaders?.() ?? {};
  for (const [name, v] of Object.entries(all)) {
    const value = [v].flat().find((s) => s.toLowerCase().includes(marker));
    if (value) {
      return `${name}: ${value}`;
    }
  }
  return undefined;
}

function bodyEvidence(found: Discovery, marker: string): string {
  const body: string = found.input.response?.getBody?.()?.toText?.() ?? "";
  const at = body.toLowerCase().indexOf(marker);
  const around = body.slice(Math.max(0, at - 40), at + marker.length + 40).replace(/\s+/g, " ");
  return `...${around}...`;
}

async function probeFound(
  found: Discovery,
  sdk: any,
  logUnconfirmed: boolean,
  scan: { body: boolean; headers: boolean },
): Promise<AnalyzedReflectedParameter[]> {
  const inBody = found.hits.filter((h) => h.inBody).map((h) => h.param);
  const inHeaders = found.hits.filter((h) => h.inHeaders).map((h) => h.param);
  const [body, headers] = await Promise.all([
    scan.body && inBody.length ? checkBodyParams(found.input, sdk, inBody, logUnconfirmed) : [],
    scan.headers && inHeaders.length
      ? checkHeaderReflections(found.input.request, found.input.response, sdk, [], inHeaders)
      : [],
  ]);
  return [...headers, ...body].map((p) => ({ ...p, evidence: evidenceOf(found, p) }));
}

function isCacheProbingOn(): boolean {
  return configStore.get("extendedProbes") && configStore.getCheckRequestHeaderReflections();
}

// Only a GET is probed, and only when its body or headers are scanned.
function isProbeable(method: unknown, scan: { body: boolean; headers: boolean }): boolean {
  return method === "GET" && (scan.body || scan.headers);
}

// `scan` says which of the probe response's body and headers to look at, as for the request.
export async function checkCacheHeaders(
  request: any,
  sdk: any,
  logUnconfirmed: boolean,
  scan: { body: boolean; headers: boolean },
): Promise<AnalyzedReflectedParameter[]> {
  if (!isCacheProbingOn()) {
    return [];
  }
  if (!isProbeable(request.getMethod?.(), scan)) {
    return [];
  }
  const endpoint = buildEndpoint(request);
  if (probed.has(endpoint)) {
    return [];
  }
  probed.add(endpoint);
  sdk.scan?.onAbort.push(() => probed.delete(endpoint));
  const out: AnalyzedReflectedParameter[] = [];
  for (const group of CACHE_PROBE_GROUPS) {
    const found = await discover(request, sdk, group);
    if (!found) {
      continue;
    }
    sdk.console.log(
      `[Reflector++] ${endpoint} reflects ${found.hits.map((h) => h.param.key).join(", ")}`,
    );
    out.push(...(await probeFound(found, sdk, logUnconfirmed, scan)));
  }
  return out;
}
