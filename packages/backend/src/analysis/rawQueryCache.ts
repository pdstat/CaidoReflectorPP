import type { HttpRequest, HttpResponse, Exchange } from "#core/http";
import {
  type AnalyzedReflectedParameter,
  type RawQueryCache,
  type RequestParameter,
  SEVERITY_ORDER,
  type SeverityTier,
} from "#core/types";
import { isCacheable, servedFromCache } from "#analysis/cache";
import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { isScanAborted, type ScanSdk } from "#net/probeLimiter";
import { addPair } from "#utils/query";
import { randomValue } from "#utils/text";

// A raw query echoed undecoded on a cacheable page reaches a browser only through a cache
// (docs/reflection-gap-plan.md, Q25). No probe sends raw chars: Caido encodes them on the
// wire, and on a cache that ignores the query they would become every visitor's copy.

const GET = "GET";
const MARKER_LENGTH = 8;
const ENCODED_QUOTE = "%22";
const ENCODED_LETTER = "%41";
const PLAIN_LETTER = "A";
const MEDIUM: SeverityTier = "medium";

interface Probe {
  sdk: ScanSdk;
  request: HttpRequest;
}

/** Where the raw query was found, as input source discovery saw it. */
export interface RawQuerySite {
  request: HttpRequest;
  // The discovery response.
  response: HttpResponse;
  sdk: ScanSdk;
  // The `name=value` pair discovery added, which a cache that ignores the query keeps serving.
  discoveryPair: string;
}

async function sendExchange(
  probe: Probe,
  name: string,
  value: string,
): Promise<Exchange | undefined> {
  const spec = probe.request.toSpec();
  addPair(spec, name, value);
  try {
    return await probe.sdk.requests.send(spec);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    probe.sdk.hooks.log(`[Reflector++] Raw query cache probe failed: ${String(error)}`);
    return undefined;
  }
}

async function sendPair(probe: Probe, name: string, value: string): Promise<string | undefined> {
  const exchange = await sendExchange(probe, name, value);
  return exchange && (exchange.response.getBody()?.toText() ?? "");
}

// Whether the query is echoed undecoded, then whether a second request with another query is
// served the first one's copy. A first request served the discovery copy proves it at once.
async function queryKeying(
  probe: Probe,
  discoveryPair: string,
): Promise<"unkeyed" | "keyed" | undefined> {
  const first = randomValue(probe.sdk.hooks, MARKER_LENGTH);
  const echoed = `${first}${ENCODED_QUOTE}${first}`;
  const firstBody = await sendPair(probe, randomValue(probe.sdk.hooks), echoed);
  if (firstBody === undefined) {
    return undefined;
  }
  if (!firstBody.includes(echoed)) {
    return firstBody.includes(discoveryPair) ? "unkeyed" : undefined;
  }
  const secondBody = await sendPair(
    probe,
    randomValue(probe.sdk.hooks),
    randomValue(probe.sdk.hooks, MARKER_LENGTH),
  );
  if (secondBody === undefined) {
    return undefined;
  }
  return secondBody.includes(first) ? "unkeyed" : "keyed";
}

// The query writes a letter percent-encoded, as Caido leaves it (it encodes " ' < > itself):
// a cache that serves the plain-letter query that copy decodes the query before keying it.
async function encodedKeying(probe: Probe): Promise<RawQueryCache | undefined> {
  const name = randomValue(probe.sdk.hooks);
  const [before, after] = [
    randomValue(probe.sdk.hooks, MARKER_LENGTH),
    randomValue(probe.sdk.hooks, MARKER_LENGTH),
  ];
  const encoded = `${before}${ENCODED_LETTER}${after}`;
  const encodedBody = await sendPair(probe, name, encoded);
  if (!encodedBody?.includes(encoded)) {
    return undefined;
  }
  const plainBody = await sendPair(probe, name, `${before}${PLAIN_LETTER}${after}`);
  if (plainBody?.includes(encoded)) {
    return "decoded-key";
  }
  const repeat = await sendExchange(probe, name, encoded);
  return repeat && servedFromCache(repeat.response) ? "raw-key" : undefined;
}

function keyedFinding(
  param: AnalyzedReflectedParameter,
  keying: RawQueryCache,
): AnalyzedReflectedParameter {
  const confirmed = { ...param, confirmed: true, aggressive: [], rawQueryCache: keying };
  if (keying === "raw-key") {
    return { ...confirmed, severity: "low", gadget: "cache-poison-candidate" };
  }
  return { ...confirmed, severity: MEDIUM };
}

function matchesOf(text: string, needle: string): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + 1)) {
    matches.push([start, start + needle.length]);
  }
  return matches;
}

// A raw query whose discovery request was served the copy a cache stored for the request's
// own query: every probe would be too, so the context is read from the stored copy.
export function storedCopyFinding(
  param: RequestParameter,
  query: string,
  bodyText: string,
  sdk: ScanSdk,
): AnalyzedReflectedParameter {
  const matches = matchesOf(bodyText, query);
  const contextInfo = new ResponseBodyPayloadGenerator(bodyText).generate(sdk, query);
  const finding: AnalyzedReflectedParameter = {
    name: param.key,
    matches,
    context: resolveBestContext(matches, bodyText, undefined, contextInfo),
    source: param.source,
    value: param.value,
    severity: "info",
    confirmed: false,
  };
  return unkeyedFinding(finding);
}

function unkeyedFinding(param: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  return { ...param, confirmed: true, severity: MEDIUM, aggressive: [], rawQueryCache: "unkeyed" };
}

/** Re-tests an info or low raw query finding on a cacheable GET for a cache serving it raw. */
export async function checkRawQueryCache(
  site: RawQuerySite,
  param: AnalyzedReflectedParameter,
): Promise<AnalyzedReflectedParameter | undefined> {
  if (SEVERITY_ORDER[param.severity] < SEVERITY_ORDER.low) {
    return undefined;
  }
  if (site.request.getMethod() !== GET || !isCacheable(site.response, site.sdk.hooks.now())) {
    return undefined;
  }
  const probe = { sdk: site.sdk, request: site.request };
  const keying = await queryKeying(probe, site.discoveryPair);
  if (keying === "unkeyed") {
    return unkeyedFinding(param);
  }
  if (keying === undefined) {
    return undefined;
  }
  const encoded = await encodedKeying(probe);
  return encoded ? keyedFinding(param, encoded) : undefined;
}
