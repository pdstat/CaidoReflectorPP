import type { HttpRequest, HttpResponse } from "#core/http";
import type { AnalyzedReflectedParameter, RequestParameter, SeverityTier } from "#core/types";
import { isScanAborted, type ScanSdk } from "#core/scan";
import type { EngineState } from "#core/state";
import { isJsSpace } from "#payload/tagPositions";
import { encodeForSource, mutateParamValue } from "#utils/query";
import { randomValue } from "#utils/text";

// JSONP callbacks and the CSPs they bypass (docs/reflection-gap-plan.md, Q20).
//
// A value that names the function a script response calls, where only identifier chars
// (and ".") survive, cannot inject code, but it lets a page call any global function of its
// choosing (same-origin method execution), and it loads as a script from wherever a CSP
// allows this host. The session keeps every origin's script-src hosts and every callback
// found, and matches each new one against the other side.

const JSONP = "JSONP Callback";
const JSONP_CSP = "JSONP Callback (CSP bypass)";

export const JSONP_LABEL = /^jsonp callback(?: \(csp bypass\))?$/;

export function jsonpSeverity(label: string): SeverityTier {
  return label === JSONP_CSP ? "medium" : "low";
}

const CALLBACK_PART_LENGTH = 6;

const CALL_AFTER = new Set([";", "{", "}"]);
const CALL_AFTER_PAIRS = new Set(["*/", "&&", "||"]);

// The value is called: after the body start, a statement end, a block start ("try{cb("),
// a comment or a guard ("typeof cb === 'function' && cb("), and before "(".
//
// Reads only the whitespace around each match: a regex over the text before a match
// rescans the body up to it, which on a multi-megabyte script with hundreds of matches
// holds QuickJS for minutes.
const OPEN_PAREN = "(";

export function inCallbackPosition(body: string, matches: Array<[number, number]>): boolean {
  return matches.some(
    ([start, end]) => calledAfter(body, start) && body[skipSpaceFrom(body, end)] === OPEN_PAREN,
  );
}

function skipSpaceFrom(body: string, pos: number): number {
  while (pos < body.length && isJsSpace(body.charCodeAt(pos))) {
    pos++;
  }
  return pos;
}

function calledAfter(body: string, start: number): boolean {
  let pos = start;
  while (pos > 0 && isJsSpace(body.charCodeAt(pos - 1))) {
    pos--;
  }
  if (pos === 0) {
    return true;
  }
  if (CALL_AFTER.has(body[pos - 1] as string)) {
    return true;
  }
  return pos >= 2 && CALL_AFTER_PAIRS.has(body.slice(pos - 2, pos));
}

function calledAt(body: string, name: string): boolean {
  let pos = -1;
  while ((pos = body.indexOf(name, pos + 1)) !== -1) {
    if (inCallbackPosition(body, [[pos, pos + name.length]])) {
      return true;
    }
  }
  return false;
}

function calledCallback(body: string, first: string, second: string): { dot: boolean } | undefined {
  if (calledAt(body, `${first}.${second}`)) {
    return { dot: true };
  }
  if (calledAt(body, `${first}${second}`)) {
    return { dot: false };
  }
  return undefined;
}

// One request with a fresh dotted name: whether a callback of our choosing is called, and
// whether its "." survives.
export async function probeCallback(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<{ dot: boolean } | undefined> {
  const first = randomValue(sdk.hooks, CALLBACK_PART_LENGTH);
  const second = randomValue(sdk.hooks, CALLBACK_PART_LENGTH);
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, `${first}.${second}`), sdk);
  try {
    const probe = await sdk.requests.send(spec);
    const body = probe.response.getBody()?.toText() ?? "";
    return calledCallback(body, first, second);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] JSONP callback probe failed for ${param.key}: ${String(error)}`);
    return undefined;
  }
}

export function jsonpFinding(
  param: RequestParameter,
  matches: Array<[number, number]>,
  hasDot: boolean,
): AnalyzedReflectedParameter {
  return {
    name: param.key,
    matches,
    context: JSONP,
    source: param.source,
    value: param.value ?? "",
    confirmed: true,
    severity: "low",
    ...(hasDot ? { aggressive: ["."] } : {}),
  };
}

export interface CspSource {
  scheme?: string | undefined;
  host: string;
  port?: string | undefined;
  path?: string | undefined;
}

// The host sources a policy loads scripts from: script-src, else default-src. None when the
// policy does not restrict scripts, or when 'strict-dynamic' makes browsers ignore hosts.
// "*" and bare schemes are left out: they already allow the attacker's own server.
const SCRIPT_SRC = "script-src";
const DEFAULT_SRC = "default-src";
const STRICT_DYNAMIC = "'strict-dynamic'";

// A host source: optional scheme, a host or "*." wildcard host, optional port and path.
const CSP_SOURCE = new RegExp(
  String.raw`^(?:([a-z][a-z0-9+.-]*):\/\/)?` +
    String.raw`(\*\.[^/:]+|[^/:*']+)` +
    String.raw`(?::(\d+|\*))?` +
    String.raw`(\/.*)?$`,
  "i",
);

export function scriptHosts(csp: string): CspSource[] {
  const directives = csp.split(";").map((directive) => directive.trim().split(/\s+/));
  const found =
    directives.find((directive) => directive[0]?.toLowerCase() === SCRIPT_SRC) ??
    directives.find((directive) => directive[0]?.toLowerCase() === DEFAULT_SRC);
  if (!found) {
    return [];
  }
  const tokens = found.slice(1);
  if (tokens.some((token) => token.toLowerCase() === STRICT_DYNAMIC)) {
    return [];
  }
  const out: CspSource[] = [];
  for (const token of tokens) {
    const match = CSP_SOURCE.exec(token);
    const [, scheme, host, port, path] = match ?? [];
    if (host === undefined) {
      continue;
    }
    out.push({ scheme: scheme?.toLowerCase(), host: host.toLowerCase(), port, path });
  }
  return out;
}

const DEFAULT_PORT: Record<string, string> = { "http:": "80", "https:": "443" };
const WILDCARD_HOST_PREFIX = "*.";
const HTTP_SCHEME = "http";
const HTTPS_PROTOCOL = "https:";
const ANY_PORT = "*";
const SLASH = "/";

function hostAllows(src: CspSource, url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return src.host.startsWith(WILDCARD_HOST_PREFIX)
    ? host.endsWith(src.host.slice(1))
    : host === src.host;
}

// An http: source also allows https: (CSP's scheme upgrade).
function schemeAllows(src: CspSource, url: URL): boolean {
  return !(
    src.scheme &&
    src.scheme !== url.protocol.slice(0, -1) &&
    !(src.scheme === HTTP_SCHEME && url.protocol === HTTPS_PROTOCOL)
  );
}

// A source with no port allows only the URL scheme's default port.
function portAllows(src: CspSource, url: URL): boolean {
  const port = url.port || DEFAULT_PORT[url.protocol];
  return src.port === ANY_PORT || (src.port ?? DEFAULT_PORT[url.protocol]) === port;
}

function pathAllows(src: CspSource, url: URL): boolean {
  if (!src.path) {
    return true;
  }
  return src.path.endsWith(SLASH) ? url.pathname.startsWith(src.path) : url.pathname === src.path;
}

function allows(src: CspSource, url: URL): boolean {
  return (
    hostAllows(src, url) && schemeAllows(src, url) && portAllows(src, url) && pathAllows(src, url)
  );
}

export interface JsonpEntry {
  url: string;
  origin: string;
  request: HttpRequest;
  response: HttpResponse;
  param: AnalyzedReflectedParameter;
  reportedTo: Set<string>;
}

// What the correlation reads and records: every origin's policy, every callback found.
type Correlation = Pick<EngineState, "cspPolicies" | "jsonpCallbacks">;

export function originOf(request: HttpRequest): string {
  const isTls = request.getTls();
  const port = request.getPort();
  const host = request.getHost();
  const [scheme, defaultPort] = schemeAndDefaultPort(isTls);
  const portPart = port && String(port) !== defaultPort ? `:${String(port)}` : "";
  return `${scheme}://${host}${portPart}`;
}

function schemeAndDefaultPort(isTls: boolean): [string, string] {
  return isTls ? ["https", "443"] : ["http", "80"];
}

function allowingOrigins(state: Correlation, entry: { url: string; origin: string }): string[] {
  const url = new URL(entry.url);
  return [...state.cspPolicies.entries()]
    .filter(
      ([origin, sources]) =>
        origin !== entry.origin && sources.some((source) => allows(source, url)),
    )
    .map(([origin]) => origin);
}

export function withCspBypass(
  param: AnalyzedReflectedParameter,
  origins: string[],
): AnalyzedReflectedParameter {
  return { ...param, context: JSONP_CSP, severity: "medium", cspBypassFor: origins };
}

// Adds a page's CSP host sources to its origin's (pages of one origin can send different
// policies); returns the callbacks it newly makes a bypass for, each with every origin that
// allows it.
export function observeCsp(
  state: Correlation,
  origin: string,
  header: string | string[] | undefined,
): Array<{ entry: JsonpEntry; origins: string[] }> {
  const csp = (Array.isArray(header) ? header : [header ?? ""]).join(";");
  if (!csp) {
    return [];
  }
  const sources = scriptHosts(csp);
  if (!sources.length) {
    return [];
  }
  mergePolicy(state, origin, sources);
  return newlyBypassed(state, origin);
}

function mergePolicy(state: Correlation, origin: string, sources: CspSource[]): void {
  const known = state.cspPolicies.get(origin) ?? [];
  const seen = new Set(known.map((source) => JSON.stringify(source)));
  state.cspPolicies.set(origin, [
    ...known,
    ...sources.filter((source) => !seen.has(JSON.stringify(source))),
  ]);
}

function newlyBypassed(
  state: Correlation,
  origin: string,
): Array<{ entry: JsonpEntry; origins: string[] }> {
  const out: Array<{ entry: JsonpEntry; origins: string[] }> = [];
  for (const entry of state.jsonpCallbacks.values()) {
    const origins = allowingOrigins(state, entry);
    if (entry.reportedTo.has(origin) || !origins.includes(origin)) {
      continue;
    }
    for (const origin of origins) {
      entry.reportedTo.add(origin);
    }
    out.push({ entry, origins });
  }
  return out;
}

// Records a JSONP callback finding; returns it as a CSP bypass when a known policy allows it.
export function registerJsonp(
  state: Correlation,
  request: HttpRequest,
  response: HttpResponse,
  param: AnalyzedReflectedParameter,
): AnalyzedReflectedParameter {
  const origin = originOf(request);
  const url = `${origin}${request.getPath()}`;
  const key = `${url}|${param.name}`;
  const entry: JsonpEntry = state.jsonpCallbacks.get(key) ?? {
    url,
    origin,
    request,
    response,
    param: param,
    reportedTo: new Set(),
  };
  state.jsonpCallbacks.set(key, entry);
  const origins = allowingOrigins(state, entry);
  for (const origin of origins) {
    entry.reportedTo.add(origin);
  }
  return origins.length ? withCspBypass(param, origins) : param;
}

export function isJsonpCallback(context: string): boolean {
  return JSONP_LABEL.test(context.toLowerCase());
}

const ASSESSMENT: Record<string, string> = {
  [JSONP]:
    "The value names the function this script response calls; only identifier chars " +
    "survive: a page can call any global function (same-origin method execution), and the " +
    "endpoint loads as a script wherever a CSP allows this host",
  [JSONP_CSP]:
    "The value names the function this script response calls, and these origins' " +
    "script-src allows this endpoint: `<script src>` with a chosen callback runs there",
};

export function jsonpAssessment(label: string): string | undefined {
  return ASSESSMENT[label];
}

export function jsonpPayload(label: string): string | undefined {
  if (label === JSONP_CSP) {
    return "alert";
  }
  return label === JSONP ? "opener.document.body.firstElementChild.click" : undefined;
}
