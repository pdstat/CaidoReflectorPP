import type { HttpRequest, HttpResponse, Exchange } from "#core/http";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import { isScanAborted, type ScanSdk, whenAborted } from "#core/scan";
import { buildEndpoint } from "#utils/http";
import { addPair } from "#utils/query";
import { randomValue } from "#utils/text";
import { checkBodyParams } from "#analysis/bodyReflection/bodyReflection";
import { checkRawQueryCache, storedCopyFinding } from "#analysis/rawQueryCache";
import { isCacheable } from "#analysis/cache";

// Parameter names and the raw query as input sources (docs/reflection-gap-plan.md, Q18).
// Once per endpoint the request is re-sent with an extra `<name>=<value>` pair. Where the
// body echoes the pair whole, the page reflects the raw query (source RawUrl); where it
// echoes the name alone, a parameter name (source ParamName). Either is then probed through
// the normal body pipeline, with the discovery response as the baseline.

const PARAM_NAME_KEY = "(param name)";
const RAW_QUERY_KEY = "(raw query)";

export function sourcesIn(
  text: string,
  name: string,
  value: string,
): { paramName: boolean; rawQuery: boolean } {
  const pair = `${name}=${value}`;
  return {
    paramName: text.split(pair).some((part) => part.includes(name)),
    rawQuery: text.includes(pair),
  };
}

function discoveredParams(
  request: HttpRequest,
  response: HttpResponse,
  bodyText: string,
  name: string,
  value: string,
): RequestParameter[] {
  const found = sourcesIn(bodyText, name, value);
  const base = {
    method: request.getMethod(),
    code: response.getCode(),
    parentKey: name,
  };
  const params: RequestParameter[] = [];
  if (found.paramName) {
    params.push({ ...base, key: PARAM_NAME_KEY, value: name, source: "ParamName" });
  }
  if (found.rawQuery) {
    params.push({ ...base, key: RAW_QUERY_KEY, value, source: "RawUrl" });
  }
  return params;
}

// The shortest query whose echo, in place of the discovery pair, proves a stored copy.
const MIN_ECHOED_QUERY_LENGTH = 4;

// A cache that ignores the query serves discovery the page stored for the request's own
// query: the body echoes that query whole and nothing of the added pair. The raw query is then
// probed through its first pair.
function cachedQueryEcho(
  request: HttpRequest,
  response: HttpResponse,
  bodyText: string,
  value: string,
  now: number,
): RequestParameter | undefined {
  const query = request.getQuery();
  const [first = ""] = query.split("&");
  const separator = first.indexOf("=");
  if (
    query.length < MIN_ECHOED_QUERY_LENGTH ||
    separator < 1 ||
    separator === first.length - 1 ||
    !bodyText.includes(query) ||
    bodyText.includes(value) ||
    !isCacheable(response, now)
  ) {
    return undefined;
  }
  return {
    method: request.getMethod(),
    code: response.getCode(),
    parentKey: first.slice(0, separator),
    key: RAW_QUERY_KEY,
    value: first.slice(separator + 1),
    source: "RawUrl",
  };
}

interface Discovery {
  input: Exchange;
  params: RequestParameter[];
  // The response was the copy a cache stored for the request's own query.
  isUnkeyed: boolean;
  name: string;
  value: string;
}

const EVIDENCE_RADIUS = 40;

// The added pair and where the discovery response echoed it: the finding was found in that
// response, not the one it is reported on.
function evidenceOf(found: Discovery, param: AnalyzedReflectedParameter): string {
  const pair = `${found.name}=${found.value}`;
  const body = found.input.response.getBody()?.toText() ?? "";
  if (found.isUnkeyed) {
    const value = param.value ?? "";
    return `added ${pair}, served the copy stored for the original query: ${excerptAt(body, body.indexOf(value), value.length)}`;
  }
  const needle = param.source === "RawUrl" ? pair : found.name;
  const location =
    param.source === "RawUrl"
      ? body.indexOf(pair)
      : body.split(pair).join(" ".repeat(pair.length)).indexOf(needle);
  return `added ${pair}: ${excerptAt(body, location, needle.length)}`;
}

function excerptAt(body: string, location: number, length: number): string {
  const around = body
    .slice(Math.max(0, location - EVIDENCE_RADIUS), location + length + EVIDENCE_RADIUS)
    .replace(/\s+/g, " ");
  return `...${around}...`;
}

async function discover(request: HttpRequest, sdk: ScanSdk): Promise<Discovery | undefined> {
  const name = randomValue(sdk.hooks);
  const value = randomValue(sdk.hooks);
  const spec = request.toSpec();
  addPair(spec, name, value);
  try {
    const probe = await sdk.requests.send(spec);
    const bodyText = probe.response.getBody()?.toText() ?? "";
    const params = discoveredParams(request, probe.response, bodyText, name, value);
    const cached = params.length
      ? undefined
      : cachedQueryEcho(request, probe.response, bodyText, value, sdk.hooks.now());
    return {
      input: probe,
      params: cached ? [cached] : params,
      isUnkeyed: !!cached,
      name,
      value,
    };
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(
      `[Reflector++] Input source discovery failed for ${buildEndpoint(request)}: ${String(error)}`,
    );
    return undefined;
  }
}

export async function checkInputSources(
  request: HttpRequest,
  sdk: ScanSdk,
  shouldLogUnconfirmed: boolean,
): Promise<AnalyzedReflectedParameter[]> {
  if (!sdk.options.extendedProbes) {
    return [];
  }
  const endpoint = buildEndpoint(request);
  const discovered = sdk.state.inputSourceEndpoints;
  if (discovered.has(endpoint)) {
    return [];
  }
  discovered.add(endpoint);
  whenAborted(sdk.scan, () => discovered.delete(endpoint));
  const found = await discover(request, sdk);
  if (!found || found.params.length === 0) {
    return [];
  }
  sdk.hooks.log(
    `[Reflector++] ${endpoint} reflects ${found.params.map((param) => param.key).join(", ")}`,
  );
  return found.isUnkeyed
    ? storedCopyFindings(request, sdk, found)
    : probedFindings(request, sdk, found, shouldLogUnconfirmed);
}

// Discovery was served the copy a cache stored for the request's own query: no probe would
// reach the server either.
function storedCopyFindings(
  request: HttpRequest,
  sdk: ScanSdk,
  found: Discovery,
): AnalyzedReflectedParameter[] {
  return found.params.map((param) => {
    const body = found.input.response.getBody()?.toText() ?? "";
    const finding = storedCopyFinding(param, request.getQuery(), body, sdk);
    return { ...finding, evidence: evidenceOf(found, finding) };
  });
}

// Unconfirmed findings come back too: a raw query the probes could not confirm may still
// reach a victim through a cache.
async function probedFindings(
  request: HttpRequest,
  sdk: ScanSdk,
  found: Discovery,
  shouldLogUnconfirmed: boolean,
): Promise<AnalyzedReflectedParameter[]> {
  const results = await checkBodyParams(found.input, sdk, found.params, true);
  const out: AnalyzedReflectedParameter[] = [];
  for (const result of results) {
    const param = await withRawQueryCache(request, sdk, found, result);
    if (param.confirmed || shouldLogUnconfirmed) {
      out.push({ ...param, evidence: evidenceOf(found, param) });
    }
  }
  return out;
}

async function withRawQueryCache(
  request: HttpRequest,
  sdk: ScanSdk,
  found: Discovery,
  param: AnalyzedReflectedParameter,
): Promise<AnalyzedReflectedParameter> {
  if (param.source !== "RawUrl") {
    return param;
  }
  const site = {
    request,
    response: found.input.response,
    sdk,
    discoveryPair: `${found.name}=${found.value}`,
  };
  return (await checkRawQueryCache(site, param)) ?? param;
}
