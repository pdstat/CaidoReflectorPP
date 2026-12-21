import type { Exchange, HttpRequest, HttpResponse } from "#core/http";
import type { EngineHooks } from "#core/hooks";
import type { EngineOptions } from "#core/options";
import { abortReason, isScanAborted, type Scan, type ScanSdk } from "#core/scan";
import type { EngineState } from "#core/state";
import type { Transport } from "#core/transport";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { applyBodyContext } from "#analysis/contentType";
import { checkSsti } from "#analysis/ssti";
import { checkInputSources } from "#analysis/inputSources";
import { applyCacheability, checkCacheHeaders } from "#analysis/cache";
import {
  isJsonpCallback,
  observeCsp,
  originOf,
  registerJsonp,
  withCspBypass,
} from "#analysis/jsonp";
import { applyRequestHeaderDelivery } from "#analysis/delivery";
import { type EncodedSignal, getEncodedSignals } from "#analysis/encodedSignalsStore";
import { COMMON_ANALYTICS_HOSTS_SET, COMMON_ANALYTICS_ENDPOINTS_SET } from "#core/constants";
import { bodyScannable } from "#utils/http";

type Found = AnalyzedReflectedParameter[];

/** What an engine is built from; the integrator owns each part (docs/adr/0023). */
export interface EngineConfig {
  options: EngineOptions;
  transport: Transport;
  hooks: EngineHooks;
  /** Kept by the host across engines, so limits and tested params carry over. */
  state: EngineState;
}

/** How one exchange is scanned. */
export interface ScanOptions {
  /** Whether unconfirmed reflections are looked for and returned. */
  shouldIncludeUnconfirmed: boolean;
  /** Aborts the scan: its probes stop and its result is `aborted`. */
  signal?: AbortSignal;
}

/** An earlier JSONP callback the scanned response's CSP lets run, with its own exchange. */
export interface CspAllowedJsonp {
  request: HttpRequest;
  response: HttpResponse;
  param: AnalyzedReflectedParameter;
}

interface ScanOutcome {
  scanId: number;
  cspAllowedJsonp: CspAllowedJsonp[];
}

/** A scan's result: every reflection found, or why the scan was aborted. */
export type ScanResult =
  | (ScanOutcome & {
      status: "complete";
      reflections: AnalyzedReflectedParameter[];
      encodedSignals: EncodedSignal[] | undefined;
    })
  | (ScanOutcome & { status: "aborted"; reason: string });

/** The detection engine: scans exchanges, probing through the transport. */
export interface Engine {
  scan: (exchange: Exchange, options: ScanOptions) => Promise<ScanResult>;
}

const HOST_ABORT = "aborted by the host";
const SCANNED_METHODS = new Set(["GET", "POST"]);

/** An engine over `config`. */
export function createEngine(config: EngineConfig): Engine {
  return { scan: (exchange, options) => scanExchange(config, exchange, options) };
}

async function scanExchange(
  config: EngineConfig,
  exchange: Exchange,
  options: ScanOptions,
): Promise<ScanResult> {
  const { request, response } = exchange;
  const cspAllowedJsonp = observeCsp(
    config.state,
    originOf(request),
    response.getHeader("Content-Security-Policy"),
  ).map(({ entry, origins }) => ({
    request: entry.request,
    response: entry.response,
    param: withCspBypass(entry.param, origins),
  }));
  const scan = config.state.limiter.beginScan(config.hooks.log);
  followHostSignal(scan, options.signal);
  const sdk = scanSdk(config, scan);
  const results = await awaitScans(
    startScans(exchange, sdk, options.shouldIncludeUnconfirmed),
    sdk,
  );
  const outcome = { scanId: scan.id, cspAllowedJsonp };
  // A probe failure can be swallowed inside the checks, so the scan's own flag is the
  // authority: an aborted scan's results are partial.
  const reason = abortReason(scan);
  if (!results || reason !== undefined) {
    return { ...outcome, status: "aborted", reason: reason ?? HOST_ABORT };
  }
  return {
    ...outcome,
    status: "complete",
    reflections: enrich(config, exchange, results.flat()),
    encodedSignals: getEncodedSignals(exchange),
  };
}

function followHostSignal(scan: Scan, signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    scan.abort(HOST_ABORT);
    return;
  }
  signal?.addEventListener(
    "abort",
    () => {
      scan.abort(HOST_ABORT);
    },
    { once: true },
  );
}

// Every probe of the scan goes through the state's limiter, so none bypasses the limits.
function scanSdk(config: EngineConfig, scan: Scan): ScanSdk {
  const { hooks, options, state, transport } = config;
  return {
    hooks,
    options,
    state,
    requests: { send: (spec) => state.limiter.send(transport, spec, scan) },
    capabilities: transport.capabilities,
    scan,
  };
}

function isBodyScanWanted(
  request: HttpRequest,
  response: HttpResponse,
  options: EngineOptions,
): boolean {
  const contentType = response.getHeader("Content-Type");
  if (!bodyScannable(contentType, response.getHeader("X-Content-Type-Options"), options)) {
    return false;
  }
  if (!SCANNED_METHODS.has(request.getMethod())) {
    return false;
  }
  if (COMMON_ANALYTICS_HOSTS_SET.has(request.getHost())) {
    return false;
  }
  if (COMMON_ANALYTICS_ENDPOINTS_SET.has(request.getPath())) {
    return false;
  }
  return response.getBody()?.toText().length !== 0;
}

interface StartedScans {
  scans: [Promise<Found>, Promise<Found>, Promise<Found>, Promise<Found>];
  exchange: Exchange;
  // Params the header and body scans saw reflected, for the server-side template probe and
  // the Content-Type body context.
  headerEchoed: RequestParameter[];
  bodyEchoed: RequestParameter[];
}

function startScans(
  exchange: Exchange,
  sdk: ScanSdk,
  shouldIncludeUnconfirmed: boolean,
): StartedScans {
  const { request, response } = exchange;
  const headerEchoed: RequestParameter[] = [];
  const bodyEchoed: RequestParameter[] = [];

  // Header reflections are scanned whatever the content type, unless disabled.
  const shouldCheckHeaders = sdk.options.checkResponseHeaderReflections;
  const headerScan: Promise<Found> = shouldCheckHeaders
    ? checkHeaderReflections(request, response, sdk, headerEchoed)
    : Promise.resolve([]);

  const isBodyScanned = isBodyScanWanted(request, response, sdk.options);
  if (!isBodyScanned) {
    sdk.hooks.log(
      "[Reflector++] Body reflection scan skipped due to gating checks; header results retained.",
    );
  }
  const bodyScan: Promise<Found> = isBodyScanned
    ? checkBodyReflections(exchange, sdk, shouldIncludeUnconfirmed, bodyEchoed)
    : Promise.resolve([]);

  // Parameter names and the raw query, from one discovery request per endpoint.
  const inputScan: Promise<Found> = isBodyScanned
    ? checkInputSources(request, sdk, shouldIncludeUnconfirmed)
    : Promise.resolve([]);

  // Forwarding headers the request did not carry, once per endpoint (cache poisoning).
  const cacheScan: Promise<Found> = checkCacheHeaders(request, sdk, shouldIncludeUnconfirmed, {
    body: isBodyScanned,
    headers: shouldCheckHeaders,
  });

  return {
    scans: [headerScan, bodyScan, inputScan, cacheScan],
    exchange,
    headerEchoed,
    bodyEchoed,
  };
}

// Undefined when a probe aborted the scan.
async function awaitScans(started: StartedScans, sdk: ScanSdk): Promise<Found[] | undefined> {
  const { exchange, headerEchoed, bodyEchoed } = started;
  try {
    const [headerRaw, bodyFound, inputFound, cacheFound] = await Promise.all(started.scans);
    const headerFound = await applyBodyContext(
      sdk,
      exchange.request,
      headerRaw,
      { header: headerEchoed, body: bodyEchoed },
      bodyFound,
    );
    const sstiFound = await checkSsti(exchange.request, exchange.response, sdk, [
      ...headerEchoed,
      ...bodyEchoed,
    ]);
    return [headerFound, bodyFound, sstiFound, inputFound, cacheFound];
  } catch (error) {
    if (!isScanAborted(error)) {
      throw error;
    }
    return undefined;
  }
}

// How each reflection is delivered and cached, and the JSONP callbacks a later CSP can use.
function enrich(config: EngineConfig, exchange: Exchange, found: Found): Found {
  const { request, response } = exchange;
  return applyCacheability(
    applyRequestHeaderDelivery(found),
    request,
    response,
    config.hooks.now(),
  ).map((param) =>
    isJsonpCallback(param.context) ? registerJsonp(config.state, request, response, param) : param,
  );
}
