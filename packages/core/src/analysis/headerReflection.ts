import type { HttpRequest, HttpResponse, Exchange, ProbeSpec } from "#core/http";
import {
  type CorsExposure,
  type RequestParameter,
  type AnalyzedReflectedParameter,
  type RedirectPosition,
  SEVERITY_ORDER,
  type SeverityTier,
} from "#core/types";
import { classifySeverity } from "#analysis/scoring";
import { enumerateRequestParameters } from "#utils/params";
import { sendProbe } from "#analysis/bodyReflection/probes";
import { ResponseHeaderPayloadGenerator } from "#payload/responseHeaderPayloadGenerator";
import {
  classifyRedirectSeverity,
  detectRedirectPosition,
  type PageScheme,
} from "#analysis/redirectAnalysis";
import { type RedirectShape, type RedirectSite, redirectShapes } from "#analysis/redirectShapes";
import { isScanAborted, type ScanSdk, whenAborted, isAborted } from "#core/scan";
import type { TransportCapabilities } from "#core/transport";
import { buildEndpoint, pageSchemeOf } from "#utils/http";
import { UNCONFIRMED_VALUE_CAP } from "#core/constants";
import { contentTypeControl } from "#analysis/contentType";
import { dispositionLabel, dispositionPosition } from "#analysis/responseHeaders";
import { type CrlfResult, crlfLabel, runCrlfLadder } from "#analysis/crlf";
import { randomValue } from "#utils/text";
import { safeDecodeURIComponent } from "#utils/decode";
import { encodeForSource, mutateParamValue, setPathSegment } from "#utils/query";
import { redirectNameParams } from "#analysis/redirectNames";

const ALLOW_ORIGIN_HEADER = "access-control-allow-origin";
const CONTENT_DISPOSITION_HEADER = "content-disposition";
const CONTENT_TYPE_HEADER = "content-type";
const CREDENTIALS_ALLOWED = "true";
const IMAGE_MIME_PREFIX = "image/";
const IPV6_LOOPBACK = "::1";
const OPTIONS = "OPTIONS";
const RESPONSE_HEADER_LABEL = "Response Header";
const SLASH = "/";

type ReflectedParameter = AnalyzedReflectedParameter;

const SKIP_RESPONSE_HEADERS = new Set([
  "x-cache-key",
  "x-vercel-cache-key",
  "x-nextjs-rewritten-path",
  "x-nextjs-page",
  "x-nextjs-prerender",
  "x-nextjs-stale-time",
  "x-matched-path",
  "x-invoke-path",
  "x-original-url",
  "x-rewrite-url",
  "x-request-url",
  "content-location",
  "x-request-id",
  "x-trace-id",
  "x-correlation-id",
  "x-amzn-requestid",
  "x-amzn-trace-id",
  "x-vercel-id",
  "x-powered-by",
  "server",
  "date",
  "etag",
  "x-cache",
  "x-cache-status",
  "x-served-by",
  "cf-ray",
  "cf-cache-status",
  "x-runtime",
]);

// The probe value as it came back, from the canary through the last marker, so what follows
// it is the header's own text (".site.com" after a subdomain, "/path" after a host). Just the
// canary when the last marker did not come back intact.
function probedSpan(header: string, canary: string, valueEnd: string): string {
  const lower = header.toLowerCase();
  const start = lower.indexOf(canary.toLowerCase());
  const end = start < 0 ? -1 : lower.indexOf(valueEnd.toLowerCase(), start + canary.length);
  return end < 0 ? canary : header.slice(start, end + valueEnd.length);
}

// The status and body size of the response to a header probe.
export interface ProbeServed {
  code: number;
  bodyLength: number;
}

function statusOf(response: HttpResponse): number {
  return response.getCode();
}

function bodyLengthOf(response: HttpResponse): number {
  return response.getBody()?.toText().length ?? 0;
}

function servedOf(response: HttpResponse): ProbeServed {
  return { code: statusOf(response), bodyLength: bodyLengthOf(response) };
}

function contentTypeOf(response: HttpResponse): string {
  return (response.getHeader("Content-Type")?.[0] ?? "").toLowerCase();
}

const CANARY_LENGTH = 8;
const FIRST_SUCCESS_STATUS = 200;
const FIRST_REDIRECT_STATUS = 300;
const NO_CONTENT_STATUS = 204;

function isDataStatus(code: number): boolean {
  return code >= FIRST_SUCCESS_STATUS && code < FIRST_REDIRECT_STATUS && code !== NO_CONTENT_STATUS;
}

// Whether the response holds data a cross-origin reader could use: not a preflight, a 2xx
// other than 204, and a body that is not an image.
function readableData(spec: ProbeSpec, response: HttpResponse): boolean {
  const code = statusOf(response);
  const type = contentTypeOf(response);
  return (
    spec.getMethod() !== OPTIONS &&
    isDataStatus(code) &&
    bodyLengthOf(response) > 0 &&
    !type.startsWith(IMAGE_MIME_PREFIX)
  );
}

const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|corp|lan|home\.arpa)$/i;
const PRIVATE_IPV4 = /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;

// The host without its port: an IPv6 literal from its brackets, a name or IPv4 before one ":".
function hostNameOf(host: string): string {
  const bracketed = /^\[([^\]]+)\]/.exec(host)?.[1];
  if (bracketed !== undefined) {
    return bracketed;
  }
  const parts = host.split(":");
  const [name] = parts;
  return parts.length === 2 && name !== undefined ? name : host;
}

// A host only a browser inside the network reaches: a private or loopback address, or an
// internal name. Names that resolve to private addresses are not seen (no DNS here).
export function isPrivateHost(host: string): boolean {
  const hostName = hostNameOf(host).toLowerCase();
  return (
    PRIVATE_NAME.test(hostName) ||
    PRIVATE_IPV4.test(hostName) ||
    hostName === IPV6_LOOPBACK ||
    /^f[cd][0-9a-f]{2}:/.test(hostName)
  );
}

// Authorization schemes the browser itself stores and replays on a credentialed cross-origin
// request. A token a script sets (Bearer, Api-Key, ...) never goes with the victim's request.
const BROWSER_AUTH = /^(basic|digest|negotiate|ntlm)\s/i;

// What a reflected Access-Control-Allow-Origin lets the echoed origin read, if anything.
// Nothing when the server refused the probe or the response holds no data; otherwise data
// behind the browser's credentials, possibly so when they are allowed but none were sent
// here (a request made with credentials omitted), or what a private-network host serves.
function corsExposureOf(
  request: HttpRequest,
  response: HttpResponse,
  hdrs: Map<string, string[]>,
  served: ProbeServed | undefined,
): CorsExposure | undefined {
  const spec = request.toSpec();
  if (!servedLikeBaseline(response, served) || !readableData(spec, response)) {
    return undefined;
  }
  return readableExposure(spec, hdrs);
}

// A request header's value as the request sent it, "" when it has none.
function sentHeader(spec: ProbeSpec, name: string): string {
  return (spec.getHeader(name)?.join("") ?? "").trim();
}

// What the echoed origin reads of a response that holds data.
function readableExposure(spec: ProbeSpec, hdrs: Map<string, string[]>): CorsExposure | undefined {
  const hasAllowCredentials = baselineHeader(hdrs, "access-control-allow-credentials")
    .toLowerCase()
    .includes(CREDENTIALS_ALLOWED);
  if (hasAllowCredentials) {
    const isCredentialed =
      sentHeader(spec, "Cookie").length > 0 || BROWSER_AUTH.test(sentHeader(spec, "Authorization"));
    return isCredentialed ? "credentialed" : "credentials-unseen";
  }
  return isPrivateHost(spec.getHost()) ? "private-network" : undefined;
}

// Whether the probe got the response the original request did: a server that checks the
// value itself (an Origin it does not trust) can still echo it in a header while refusing
// the request with an error status or an empty body.
function servedLikeBaseline(response: HttpResponse, served: ProbeServed | undefined): boolean {
  if (!served) {
    return false;
  }
  const baselineLength = bodyLengthOf(response);
  return served.code === statusOf(response) && (served.bodyLength > 0 || baselineLength === 0);
}

export type HeaderProbe = {
  confirmed: string[];
  allowedChars: string[];
  canary: string;
  valueEnd: string;
  probeHeaders: Record<string, string | string[]>;
  failed: boolean;
  probeServed?: ProbeServed | undefined;
  // The test value of the redirect shape this probe sent (analysis/redirectShapes.ts).
  redirectTest?: string | undefined;
};

// Which of `headerNames` hold the canary in `headers`, in the order of `headerNames`.
function headersCarrying(
  headers: Record<string, string | string[]>,
  headerNames: string[],
  canary: string,
): string[] {
  const canaryLower = canary.toLowerCase();
  const confirmed: string[] = [];
  for (const headerName of headerNames) {
    const headerValue = headers[headerName];
    const values = Array.isArray(headerValue) ? headerValue : [headerValue];
    if (values.some((val) => typeof val === "string" && val.toLowerCase().includes(canaryLower))) {
      confirmed.push(headerName);
    }
  }
  return confirmed;
}

function confirmedChars(
  headers: Record<string, string | string[]>,
  markers: Parameters<typeof ResponseHeaderPayloadGenerator.detect>[1],
  confirmed: string[],
): string[] {
  if (!confirmed.length) {
    return [];
  }
  return ResponseHeaderPayloadGenerator.detect(headers, markers).allowedChars;
}

// `prefix` goes before the canary: the original value, for a server that checks how it starts.
// The probe is encoded once, as the source needs: a query, form or cookie value is
// percent-encoded, while a request header, path segment, JSON leaf or wrapped value carries
// the chars raw (encoding those leaves %3A in the reflection, so no char is ever seen).
export async function confirmHeaderReflection(
  originalRequest: HttpRequest,
  param: RequestParameter,
  headerNames: string[],
  sdk: ScanSdk,
  prefix = "",
): Promise<HeaderProbe> {
  const canary = `hdrcanary${randomValue(sdk.hooks, CANARY_LENGTH)}`;
  try {
    const requestSpec = originalRequest.toSpec();
    // Build header probing plan (context-aware chars)
    const plan = ResponseHeaderPayloadGenerator.buildPlan(sdk.hooks, headerNames);
    const combinedValue = encodeForSource(param, prefix + canary + plan.injectedValue);
    const valueEnd = plan.markers[plan.markers.length - 1]?.suf ?? canary;
    const probeParams: RequestParameter[] = [{ ...param, value: combinedValue }];
    sdk.hooks.log(
      `[Reflector++] Sending header confirmation request for parameter "${param.key}" with canary ${canary} and ${String(plan.markers.length)} header probes`,
    );
    const result: Exchange = await sendProbe(sdk, requestSpec, probeParams);
    let confirmed: string[] = [];
    let allowedChars: string[] = [];
    let probeHeaders: Record<string, string | string[]> = {};
    let hasFailed = false;
    try {
      const newHeaders = result.response.getHeaders();
      probeHeaders = newHeaders;
      confirmed = headersCarrying(newHeaders, headerNames, canary);
      allowedChars = confirmedChars(newHeaders, plan.markers, confirmed);
    } catch (error) {
      hasFailed = true;
      sdk.hooks.log(`[Reflector++] Error reading headers for confirmation: ${String(error)}`);
    }
    const probeServed = servedOf(result.response);
    return {
      confirmed,
      allowedChars,
      canary,
      valueEnd,
      probeHeaders,
      failed: hasFailed,
      probeServed,
    };
  } catch (error) {
    sdk.hooks.log(`[Reflector++] Error confirming header reflection: ${String(error)}`);
    return {
      confirmed: [],
      allowedChars: [],
      canary,
      valueEnd: canary,
      probeHeaders: {},
      failed: true,
    };
  }
}

function baselineHeader(hdrs: Map<string, string[]>, name: string): string {
  const key = [...hdrs.keys()].find((k) => k.toLowerCase() === name);
  return key ? (hdrs.get(key)?.[0] ?? "") : "";
}

// The labels of the Content-Type (MIME, charset, parameters; Q10) and Content-Disposition
// (type, filename; Q11) control the confirmed headers show.
async function headerControlLabels(
  scan: HeaderScan,
  request: HttpRequest,
  hit: HeaderHit,
): Promise<string[]> {
  const { hdrs } = scan;
  const { param, probe } = hit;
  const names = new Set(probe.confirmed.map((header) => header.toLowerCase()));
  const labels: string[] = [];
  if (names.has(CONTENT_TYPE_HEADER)) {
    const contentType = await contentTypeControl(
      scan.track.sdk,
      request,
      param,
      baselineHeader(hdrs, "content-type"),
      probe.allowedChars,
    );
    if (contentType) {
      labels.push(contentType);
    }
  }
  if (names.has(CONTENT_DISPOSITION_HEADER)) {
    const position = dispositionPosition(
      baselineHeader(hdrs, "content-disposition"),
      param.value ?? "",
    );
    if (position) {
      labels.push(dispositionLabel(position));
    }
  }
  return labels;
}

// Header control replaces the plain header finding when it ranks at least as high.
async function headerControlOverride(
  scan: HeaderScan,
  request: HttpRequest,
  hit: HeaderHit,
  current: SeverityTier,
): Promise<{ label: string; severity: SeverityTier } | undefined> {
  const labels = await headerControlLabels(scan, request, hit);
  let best: { label: string; severity: SeverityTier } | undefined;
  for (const label of labels) {
    const severity = classifySeverity({
      confirmed: true,
      allowedChars: hit.probe.allowedChars,
      context: label,
    });
    if (SEVERITY_ORDER[severity] <= SEVERITY_ORDER[best?.severity ?? current]) {
      best = { label, severity };
    }
  }
  return best;
}

type HeaderTracking = { sdk: ScanSdk; endpoint: string; probed: RequestParameter[] };

// Marks a completed header probe: the value is tested, and either `confirmedAs` is confirmed
// (the param, deduped by name, or its redirectKindKey) or the param is counted towards its
// unconfirmed-value cap for these headers.
function recordHeaderOutcome(
  track: HeaderTracking,
  param: RequestParameter,
  headerContexts: string[],
  confirmedAs?: RequestParameter,
): void {
  const tested = track.sdk.state.headerParams;
  track.probed.push(param);
  tested.addParam(track.endpoint, param);
  if (confirmedAs) {
    if (confirmedAs !== param) {
      track.probed.push(confirmedAs);
    }
    tested.markConfirmed(track.endpoint, confirmedAs);
  } else if (tested.recordUnconfirmed(track.endpoint, param, headerContexts)) {
    track.sdk.hooks.log(
      `[Reflector++] "${param.key}" on ${track.endpoint} capped after ` +
        `${String(UNCONFIRMED_VALUE_CAP)} unconfirmed values in headers {${headerContexts.join(", ")}}; ` +
        `not probing new values there until reload`,
    );
  }
}

// A redirect confirmed below high is deduped by the kind of value, not by name: a relative
// value ("/account") can stay on the site where a later absolute one ("https://site.com/x")
// is probed with the site's own origin. Absolute, relative or anything else.
function redirectKind(value: string): "absolute" | "relative" | "other" {
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) {
    return "absolute";
  }
  return value.startsWith(SLASH) ? "relative" : "other";
}

// The value as the server decoded it: the last of a param's needles.
function decodedNeedle(needles: string[]): string {
  return needles.at(-1) ?? "";
}

function redirectKindKey(param: RequestParameter, needles: string[]): RequestParameter {
  const value = decodedNeedle(needles);
  return { ...param, key: `${param.key}\u0000redirect:${redirectKind(value)}` };
}

// `reflectedOut` collects each param confirmed in a header, for the server-side template
// probe (analysis/ssti.ts).
// `params` defaults to the request's own, with any pair name that starts a redirect target.
// The server URL-decodes a query, form or cookie value ("+" a space in a query or form pair),
// so a header may hold the value as sent or its decoded text: a redirect URL sent as
// https%3A%2F%2F... comes back in Location as https://...
const PLUS_SPACE_SOURCES = new Set(["URL", "Body", "ParamName"]);

function headerNeedles(param: RequestParameter): string[] {
  const raw = param.value ?? "";
  let decoded = raw;
  if (PLUS_SPACE_SOURCES.has(param.source)) {
    decoded = safeDecodeURIComponent(raw.replace(/\+/g, " "));
  }
  if (param.source === "Cookie") {
    decoded = safeDecodeURIComponent(raw);
  }
  return decoded === raw ? [raw] : [raw, decoded];
}

const REDIRECT_HEADER = /^(location|refresh)$/i;

// Where in a Location or Refresh header the value lands. Classified from where the unique canary
// reflected in the probe response, not from a re-search of the original value: a short or
// common value ("1") can collide with incidental content earlier in the redirect URL (the "1"
// in host "1rx.io"), which would mis-read a trailing-query reflection as a host breakout.
function redirectPositionOf(
  confirmedHeaders: string[],
  probe: { canary: string; valueEnd: string; headers: Record<string, string | string[]> },
  hdrs: Map<string, string[]>,
  needles: string[],
  scheme: PageScheme,
): RedirectPosition | undefined {
  const header = confirmedHeaders.find((name) => REDIRECT_HEADER.test(name));
  if (!header) {
    return undefined;
  }
  const probeVals = probe.headers[header];
  const probeValue = Array.isArray(probeVals) ? probeVals[0] : probeVals;
  const { canary, valueEnd } = probe;
  if (typeof probeValue === "string" && probeValue.toLowerCase().includes(canary.toLowerCase())) {
    return detectRedirectPosition(
      probeValue,
      probedSpan(probeValue, canary, valueEnd),
      header,
      scheme,
    );
  }
  const value = hdrs.get(header)?.[0];
  if (value === undefined) {
    return undefined;
  }
  return detectRedirectPosition(value, needleIn(value, needles), header, scheme);
}

// The first needle `value` holds, else the value as sent.
function needleIn(value: string, needles: string[]): string {
  const lower = value.toLowerCase();
  return needles.find((needle) => lower.includes(needle.toLowerCase())) ?? needles[0] ?? "";
}

// One probe of a redirect with a shaped target (analysis/redirectShapes.ts) in place of the
// value. It carries no test chars: the position of its canary is what it measures.
async function sendRedirectShape(
  request: HttpRequest,
  param: RequestParameter,
  redirects: string[],
  sdk: ScanSdk,
  probe: { shape: RedirectShape; canary: string },
): Promise<HeaderProbe> {
  const { shape, canary } = probe;
  const spec = request.toSpec();
  if (shape.raw) {
    setPathSegment(spec, param, shape.value);
  } else {
    mutateParamValue(spec, param, encodeForSource(param, shape.value), sdk);
  }
  try {
    const { response } = await sdk.requests.send(spec);
    const headers = response.getHeaders();
    const confirmed = headersCarrying(headers, redirects, canary);
    const probeServed = servedOf(response);
    return {
      confirmed,
      allowedChars: [],
      canary,
      valueEnd: shape.end,
      probeHeaders: headers,
      failed: false,
      probeServed,
      redirectTest: shape.test,
    };
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] Redirect probe for "${param.key}" failed: ${String(error)}`);
    return {
      confirmed: [],
      allowedChars: [],
      canary,
      valueEnd: canary,
      probeHeaders: {},
      failed: true,
    };
  }
}

type RedirectContext = { needles: string[]; hdrs: Map<string, string[]>; scheme: PageScheme };

// How far a probe's canary took the redirect: its severity rank (lower is stronger) and
// position. Undefined when no redirect header carried it.
function redirectReach(
  probe: HeaderProbe,
  ctx: RedirectContext,
): { rank: number; position: RedirectPosition | undefined } | undefined {
  if (!probe.confirmed.some((header) => REDIRECT_HEADER.test(header))) {
    return undefined;
  }
  const headers = { canary: probe.canary, valueEnd: probe.valueEnd, headers: probe.probeHeaders };
  const position = redirectPositionOf(probe.confirmed, headers, ctx.hdrs, ctx.needles, ctx.scheme);
  return { rank: SEVERITY_ORDER[classifyRedirectSeverity(position, probe.allowedChars)], position };
}

// Between probes of the same reach, one with more chars, or the first to confirm, wins.
function isFuller(probe: HeaderProbe, best: HeaderProbe): boolean {
  const hasMoreChars = probe.allowedChars.length > best.allowedChars.length;
  const isFirstConfirmed = best.confirmed.length === 0 && probe.confirmed.length > 0;
  return hasMoreChars || isFirstConfirmed;
}

// Positions a shaped target can take further than the plain probe went: right after a leading
// "/", inside the host, or unclassified. A value in a fixed site's path, query or fragment
// stays there whatever it holds.
const IMPROVABLE = new Set<RedirectPosition | undefined>(["path-root", "subdomain", "unknown"]);

// The shaped targets in turn, stopping at the first that leaves the site; then, if the plain
// probe never came back in the redirect, the probe appended to the original value (an
// allowlist that checks how the value starts takes "https://site.com" + the probe).
// The strongest probe, the plain one included.
async function probeRedirectTarget(
  request: HttpRequest,
  param: RequestParameter,
  potential: string[],
  sdk: ScanSdk,
  ctx: RedirectContext & { plain: HeaderProbe },
): Promise<HeaderProbe> {
  const redirects = potential.filter((header) => REDIRECT_HEADER.test(header));
  const original = decodedNeedle(ctx.needles);
  let best = ctx.plain;
  let bestRank = redirectReach(ctx.plain, ctx)?.rank ?? Infinity;
  function consider(probe: HeaderProbe): boolean {
    const rank = redirectReach(probe, ctx)?.rank ?? Infinity;
    if (rank < bestRank || (rank === bestRank && isFuller(probe, best))) {
      [best, bestRank] = [probe, rank];
    }
    return bestRank === SEVERITY_ORDER.high;
  }
  const canary = `hdrcanary${randomValue(sdk.hooks, CANARY_LENGTH)}`;
  for (const shape of redirectShapes(param, original, canary, siteOf(request, sdk.capabilities))) {
    if (isAborted(sdk.scan)) {
      return best;
    }
    if (consider(await sendRedirectShape(request, param, redirects, sdk, { shape, canary }))) {
      return best;
    }
  }
  if (isAborted(sdk.scan) || redirectReach(ctx.plain, ctx)) {
    return best;
  }
  consider(await confirmHeaderReflection(request, param, potential, sdk, original));
  return best;
}

// Caido sends a path starting "//" over HTTPS only (502 on plain HTTP).
function siteOf(request: HttpRequest, capabilities: TransportCapabilities): RedirectSite {
  const spec = request.toSpec();
  const isHttps = spec.getTls();
  return {
    https: isHttps,
    host: spec.getHost(),
    canSendDoubleSlashPath: isHttps || capabilities.sendsDoubleSlashPathOverHttp,
  };
}

// The plain probe starts the redirect URL, but its canary carries no scheme and no "//": a
// filter that refuses those lets it through. The first shaped target that leaves the site is
// the test; the probe keeps its own reach.
async function proveFullUrl(
  request: HttpRequest,
  param: RequestParameter,
  potential: string[],
  sdk: ScanSdk,
  ctx: RedirectContext & { plain: HeaderProbe },
): Promise<HeaderProbe> {
  const redirects = potential.filter((header) => REDIRECT_HEADER.test(header));
  const original = decodedNeedle(ctx.needles);
  const canary = `hdrcanary${randomValue(sdk.hooks, CANARY_LENGTH)}`;
  for (const shape of redirectShapes(param, original, canary, siteOf(request, sdk.capabilities))) {
    if (isAborted(sdk.scan)) {
      break;
    }
    const probe = await sendRedirectShape(request, param, redirects, sdk, { shape, canary });
    if (redirectReach(probe, ctx)?.rank === SEVERITY_ORDER.high) {
      return { ...ctx.plain, redirectTest: probe.redirectTest };
    }
  }
  return ctx.plain;
}

// A server that checks a redirect target refuses the plain probe (a canary and test chars is
// no URL), and one that copies the path along puts it after the leading "/". Either way the
// redirect is probed with the targets it may take. Other headers the plain probe confirmed
// (the same value in Set-Cookie) are kept beside it.
async function probeHeaderValue(
  request: HttpRequest,
  param: RequestParameter,
  potential: string[],
  sdk: ScanSdk,
  ctx: RedirectContext,
): Promise<HeaderProbe> {
  const probe = await confirmHeaderReflection(request, param, potential, sdk);
  if (probe.failed || isAborted(sdk.scan)) {
    return probe;
  }
  if (!potential.some((header) => REDIRECT_HEADER.test(header))) {
    return probe;
  }
  const reach = redirectReach(probe, ctx);
  if (reach?.position === "full-url") {
    return proveFullUrl(request, param, potential, sdk, { ...ctx, plain: probe });
  }
  if (isSettledReach(reach)) {
    return probe;
  }
  sdk.hooks.log(
    `[Reflector++] "${param.key}" probing redirect targets (plain probe ${reachText(reach)})`,
  );
  const best = await probeRedirectTarget(request, param, potential, sdk, { ...ctx, plain: probe });
  return mergedProbe(probe, best);
}

type RedirectReach = ReturnType<typeof redirectReach>;

// A plain probe that already left the site, or reached a position no shaped target improves.
function isSettledReach(reach: RedirectReach): boolean {
  return (
    reach !== undefined && (reach.rank === SEVERITY_ORDER.high || !IMPROVABLE.has(reach.position))
  );
}

function reachText(reach: RedirectReach): string {
  return reach ? `at ${String(reach.position)}` : "refused";
}

// The strongest probe, keeping the headers and chars the plain probe confirmed beside it.
function mergedProbe(probe: HeaderProbe, best: HeaderProbe): HeaderProbe {
  if (best === probe) {
    return probe;
  }
  return {
    ...best,
    confirmed: [...new Set([...probe.confirmed, ...best.confirmed])],
    allowedChars: [...new Set([...probe.allowedChars, ...best.allowedChars])],
    probeServed: probe.confirmed.length ? probe.probeServed : best.probeServed,
  };
}

type HeaderScan = {
  track: HeaderTracking;
  hdrs: Map<string, string[]>;
  scheme: PageScheme;
  joinedLower: Map<string, string>;
};

type HeaderCandidate = {
  needles: string[];
  potential: string[];
  headerContexts: string[];
  kindKey: RequestParameter;
};

type HeaderHit = { param: RequestParameter; candidate: HeaderCandidate; probe: HeaderProbe };

function responseHeaderMap(response: HttpResponse): Map<string, string[]> {
  const hdrs = new Map<string, string[]>();
  for (const [name, value] of Object.entries(response.getHeaders())) {
    const values = Array.isArray(value) ? value : [value];
    hdrs.set(
      name,
      values.filter((item): item is string => typeof item === "string"),
    );
  }
  return hdrs;
}

function joinedLowerHeaders(hdrs: Map<string, string[]>): Map<string, string> {
  const joinedLower = new Map<string, string>();
  for (const [name, values] of hdrs.entries()) {
    joinedLower.set(name, values.join("\n").toLowerCase());
  }
  return joinedLower;
}

function headersHoldingNeedles(joinedLower: Map<string, string>, needles: string[]): string[] {
  const potential: string[] = [];
  for (const [name, joined] of joinedLower.entries()) {
    if (SKIP_RESPONSE_HEADERS.has(name.toLowerCase())) {
      continue;
    }
    if (needles.some((needle) => joined.includes(needle.toLowerCase()))) {
      potential.push(name);
    }
  }
  return potential;
}

// The headers a param's value shows up in, unless the param is already tested or capped there.
function headerCandidate(
  track: HeaderTracking,
  joinedLower: Map<string, string>,
  param: RequestParameter,
): HeaderCandidate | undefined {
  if (!param.value) {
    return undefined;
  }
  const needles = headerNeedles(param);
  const potential = headersHoldingNeedles(joinedLower, needles);
  if (potential.length === 0) {
    return undefined;
  }
  const headerContexts = potential.map((name) => name.toLowerCase());
  const tested = track.sdk.state.headerParams;
  const kindKey = redirectKindKey(param, needles);
  if (
    tested.paramTested(track.endpoint, param) ||
    tested.paramTested(track.endpoint, kindKey) ||
    tested.capped(track.endpoint, param, headerContexts)
  ) {
    return undefined;
  }
  return { needles, potential, headerContexts, kindKey };
}

function findingBase(param: RequestParameter, confirmedHeaders: string[]) {
  const syntheticMatches: Array<[number, number]> = confirmedHeaders.map((unusedHeader, index) => [
    index,
    index,
  ]);
  return {
    name: param.key,
    matches: syntheticMatches,
    source: param.source,
    headers: confirmedHeaders,
    value: param.value,
    confirmed: true as const,
  };
}

type HeaderVerdict = {
  label: string;
  severity: SeverityTier;
  redirectPosition: RedirectPosition | undefined;
  corsExposure: CorsExposure | undefined;
  isLowRedirect: boolean;
};

async function headerVerdict(
  scan: HeaderScan,
  request: HttpRequest,
  response: HttpResponse,
  hit: HeaderHit,
): Promise<HeaderVerdict> {
  const { hdrs } = scan;
  const { candidate, probe } = hit;
  const isAcaoReflected = probe.confirmed.some(
    (name) => name.toLowerCase() === ALLOW_ORIGIN_HEADER,
  );
  const corsExposure = isAcaoReflected
    ? corsExposureOf(request, response, hdrs, probe.probeServed)
    : undefined;
  const redirectPosition = redirectPositionOf(
    probe.confirmed,
    { canary: probe.canary, valueEnd: probe.valueEnd, headers: probe.probeHeaders },
    hdrs,
    candidate.needles,
    scan.scheme,
  );
  let label = "Response Header";
  let severity = classifySeverity({
    confirmed: true,
    allowedChars: probe.allowedChars,
    context: label,
    header: true,
    headerNames: probe.confirmed,
    redirectPosition,
    corsExposure,
  });
  const control = await headerControlOverride(scan, request, hit, severity);
  if (control) {
    ({ label, severity } = control);
  }
  const isLowRedirect =
    redirectPosition !== undefined && SEVERITY_ORDER[severity] > SEVERITY_ORDER.high;
  return { label, severity, redirectPosition, corsExposure, isLowRedirect };
}

function plainHeaderFinding(
  base: ReturnType<typeof findingBase>,
  probe: HeaderProbe,
  verdict: HeaderVerdict,
): ReflectedParameter {
  const { redirectPosition, corsExposure } = verdict;
  const headerChars = probe.allowedChars;
  return {
    ...base,
    context: verdict.label,
    aggressive: headerChars.length ? headerChars : undefined,
    severity: verdict.severity,
    redirectPosition,
    ...(corsExposure ? { corsExposure } : {}),
    // A shaped target is the test only where it proved the redirect leaves the site.
    ...(redirectPosition && probe.redirectTest && !verdict.isLowRedirect
      ? { redirectTest: probe.redirectTest }
      : {}),
  };
}

function crlfFindings(
  base: ReturnType<typeof findingBase>,
  split: CrlfResult,
  verdict: HeaderVerdict,
  headerFinding: ReflectedParameter,
): ReflectedParameter[] {
  const crlfContext = crlfLabel(split);
  const findings: ReflectedParameter[] = [
    {
      ...base,
      context: crlfContext,
      aggressive: [split.variant.label],
      severity: classifySeverity({
        confirmed: true,
        allowedChars: [split.variant.label],
        context: crlfContext,
        header: false,
        headerNames: base.headers,
        corsExposure: verdict.corsExposure,
      }),
    },
  ];
  // The splitting finding says all a plain header reflection would; an open redirect or a
  // header the value controls (Content-Type, Content-Disposition) is a finding of its own.
  if (verdict.redirectPosition || verdict.label !== RESPONSE_HEADER_LABEL) {
    findings.push(headerFinding);
  }
  return findings;
}

async function confirmedHeaderFindings(
  scan: HeaderScan,
  request: HttpRequest,
  response: HttpResponse,
  hit: HeaderHit,
): Promise<ReflectedParameter[]> {
  const { param, candidate, probe } = hit;
  const base = findingBase(param, probe.confirmed);
  const verdict = await headerVerdict(scan, request, response, hit);
  recordHeaderOutcome(
    scan.track,
    param,
    candidate.headerContexts,
    verdict.isLowRedirect ? candidate.kindKey : param,
  );
  const headerFinding = plainHeaderFinding(base, probe, verdict);
  // A line break that injects a header of its own (Extended probes, Q12).
  const split = scan.track.sdk.options.extendedProbes
    ? await runCrlfLadder(scan.track.sdk, request, param)
    : undefined;
  if (!split) {
    return [headerFinding];
  }
  return crlfFindings(base, split, verdict, headerFinding);
}

export async function checkHeaderReflections(
  request: HttpRequest,
  response: HttpResponse,
  sdk: ScanSdk,
  reflectedOut: RequestParameter[] = [],
  params: RequestParameter[] = [
    ...enumerateRequestParameters(request, sdk, response.getCode(), false),
    ...redirectNameParams(request, response),
  ],
): Promise<ReflectedParameter[]> {
  const confirmed: ReflectedParameter[] = [];
  if (params.length === 0) {
    return confirmed;
  }
  const scan = headerScan(request, response, sdk);
  for (const param of params) {
    const hit = await probeParam(scan, request, param);
    if (!hit) {
      continue;
    }
    reflectedOut.push(param);
    confirmed.push(...(await confirmedHeaderFindings(scan, request, response, hit)));
  }
  return confirmed;
}

function headerScan(request: HttpRequest, response: HttpResponse, sdk: ScanSdk): HeaderScan {
  // Params probed here are deduped across requests; if this scan is later dropped they
  // are released so the next request retests them.
  const track: HeaderTracking = { sdk, endpoint: buildEndpoint(request), probed: [] };
  whenAborted(sdk.scan, () => {
    track.sdk.state.headerParams.release(track.endpoint, track.probed);
  });
  const scheme = pageSchemeOf(request);
  const hdrs = responseHeaderMap(response);
  return { track, hdrs, scheme, joinedLower: joinedLowerHeaders(hdrs) };
}

// Probes a param's value in the headers it shows up in: the hit when a header confirms it.
async function probeParam(
  scan: HeaderScan,
  request: HttpRequest,
  param: RequestParameter,
): Promise<HeaderHit | undefined> {
  const { track, hdrs, scheme } = scan;
  const candidate = headerCandidate(track, scan.joinedLower, param);
  if (!candidate) {
    return undefined;
  }
  const probe = await probeHeaderValue(request, param, candidate.potential, track.sdk, {
    needles: candidate.needles,
    hdrs,
    scheme,
  });
  if (probe.failed || isAborted(track.sdk.scan)) {
    return undefined;
  }
  if (probe.confirmed.length === 0) {
    recordHeaderOutcome(track, param, candidate.headerContexts);
    return undefined;
  }
  return { param, candidate, probe };
}
