import { CAIDO_CAPABILITIES } from "#core/transport";
import { scanSdk, type PluginSdk } from "#core/caido";
import type { HttpRequest, HttpResponse, Exchange } from "#core/http";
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
import { buildEndpoint, bodyScannable } from "#utils/http";
import {
  type AnalyzedReflectedParameter,
  type RequestParameter,
  SEVERITY_ORDER,
} from "#core/types";
import {
  generateReport,
  buildEncodedSignalsSection,
  buildRequestContextLine,
  buildStructuredDataBlock,
  buildFindingTitle,
} from "#analysis/reporting";
import { COMMON_ANALYTICS_HOSTS_SET, COMMON_ANALYTICS_ENDPOINTS_SET } from "#core/constants";
import { mergeEncodedSignals } from "#analysis/mergeEncodedSignals";
import { applyRequestHeaderDelivery } from "#analysis/delivery";
import { selectReportable } from "#analysis/gadgets";
import { CONTEXT, prettyPrintContext } from "#analysis/contextMap";
import { getEncodedSignals } from "#analysis/encodedSignalsStore";
import { configStore } from "#stores/configStore";
import type { EngineOptions } from "#core/options";
import { isScanAborted, type Scan, type ScanSdk, abortReason } from "#core/scan";
import { scanRetries } from "#stores/scanRetryStore";
import { engineStateStore } from "#stores/engineStateStore";

type ReflectedParameter = AnalyzedReflectedParameter;

// Pre-resolved host / endpoint sets (fixed spelling)
const analyticsHostsSet = COMMON_ANALYTICS_HOSTS_SET;
const analyticsEndpointsSet = COMMON_ANALYTICS_ENDPOINTS_SET;

function firstHeaderValue(raw: unknown): string | undefined {
  const first: unknown = Array.isArray(raw) ? raw[0] : raw;
  return typeof first === "string" ? first : undefined;
}

// An aborted scan's partial results are discarded; it runs once more when its domain is idle.
function dropAbortedScan(scan: Scan, sdk: PluginSdk, input: Exchange, attempt: number): void {
  const outcome = scanRetries.dropped(input, attempt);
  sdk.console.log(
    `[Reflector++] Scan ${String(scan.id)} dropped (${String(abortReason(scan))}); ` +
      (outcome === "pending"
        ? "it runs again when the domain is idle"
        : "missed, not retried again"),
  );
}

/**
 * Runs again, one per idle domain at a time, the scans the probe limiter dropped, until
 * none is ready. Called from the response handler: Caido only runs plugin work while an
 * event handler is pending, so a timer could not drive these.
 */
let isRetrying = false;
export async function retryDroppedScans(sdk: PluginSdk): Promise<void> {
  if (isRetrying) {
    return;
  }
  isRetrying = true;
  try {
    for (;;) {
      const ready = scanRetries.takeReady((host) => engineStateStore.get().limiter.isIdle(host));
      if (ready.length === 0) {
        return;
      }
      await Promise.all(
        ready.map((dropped) => {
          sdk.console.log(`[Reflector++] Retrying dropped scan of ${dropped.label}`);
          return run(dropped.input, sdk, 1).catch((error: unknown) => {
            sdk.console.error(`[Reflector++] Retry failed for ${dropped.label}: ${String(error)}`);
          });
        }),
      );
    }
  } finally {
    isRetrying = false;
  }
}

/** Scans one exchange; `attempt` is 0 for a first scan, 1 for a retry of a dropped one. */
export async function run(input: Exchange, sdk: PluginSdk, attempt = 0): Promise<void> {
  const { request, response } = input;

  if (isPathBlocked(request, sdk)) {
    return;
  }

  await reportCspAllowedJsonp(sdk, request, response);

  const shouldLogUnconfirmed = configStore.get("logUnconfirmedFindings");
  const options = configStore.engineOptions();
  logScanStart(sdk, shouldLogUnconfirmed, options);

  // Every probe of this scan goes through the per-domain limiter via probeSdk.
  const state = engineStateStore.get();
  const scan = state.limiter.beginScan((msg) => {
    sdk.console.log(msg);
  });
  const probeSdk = scanSdk(sdk, scan, options, state);

  const results = await awaitScans(
    startScans(input, sdk, probeSdk, shouldLogUnconfirmed),
    request,
    response,
    probeSdk,
  );
  // A probe failure can be swallowed inside the checks, so the scan's own flag is the
  // authority: an aborted scan's results are partial and must not become a finding.
  if (!results || scan.signal.aborted) {
    dropAbortedScan(scan, sdk, input, attempt);
    return;
  }
  await reportReflections(
    sdk,
    request,
    response,
    results,
    shouldLogUnconfirmed ? getEncodedSignals(input) : undefined,
  );
}

function isPathBlocked(request: HttpRequest, sdk: PluginSdk): boolean {
  const pathBlocklist = configStore.get("pathBlocklist");
  if (pathBlocklist.length > 0) {
    const reqPath = request.getPath();
    for (const pattern of pathBlocklist) {
      try {
        if (new RegExp(pattern).test(reqPath)) {
          sdk.console.log(
            `[Reflector++] Skipping scan - path "${reqPath}" matches blocklist pattern: ${pattern}`,
          );
          return true;
        }
      } catch {
        // skip invalid regex patterns
      }
    }
  }
  return false;
}

// A JSONP callback found earlier that this page's CSP lets run (Q20).
async function reportCspAllowedJsonp(
  sdk: PluginSdk,
  request: HttpRequest,
  response: HttpResponse,
): Promise<void> {
  for (const { entry, origins } of observeCsp(
    engineStateStore.get(),
    originOf(request),
    response.getHeader("Content-Security-Policy"),
  )) {
    await createFinding(
      sdk,
      entry.request,
      entry.response,
      [withCspBypass(entry.param, origins)],
      undefined,
    );
  }
}

function logScanStart(sdk: PluginSdk, shouldLogUnconfirmed: boolean, options: EngineOptions): void {
  sdk.console.log(
    `[Reflector++] Starting scan (Log unconfirmed findings: ${shouldLogUnconfirmed ? "enabled" : "disabled"})`,
  );
  sdk.console.log(
    `[Reflector++] Starting scan (No-Sniff Content Types: ${options.noSniffContentTypes.join(", ")})`,
  );
  sdk.console.log("=====================================");
}

const SCANNED_METHODS = new Set(["GET", "POST"]);

function isBodyScanWanted(
  request: HttpRequest,
  response: HttpResponse,
  options: EngineOptions,
): boolean {
  const contentType = response.getHeader("Content-Type");
  if (!bodyScannable(contentType, response.getHeader("X-Content-Type-Options"), options)) {
    return false;
  }
  const reqMethod = request.getMethod();
  if (!SCANNED_METHODS.has(reqMethod)) {
    return false;
  }
  if (analyticsHostsSet.has(request.getHost())) {
    return false;
  }
  if (analyticsEndpointsSet.has(request.getPath())) {
    return false;
  }
  if (response.getBody()?.toText().length === 0) {
    return false;
  }
  return true;
}

interface StartedScans {
  scans: [
    Promise<ReflectedParameter[]>,
    Promise<ReflectedParameter[]>,
    Promise<ReflectedParameter[]>,
    Promise<ReflectedParameter[]>,
  ];
  // Params the header and body scans saw reflected, for the server-side template probe and
  // the Content-Type body context.
  headerEchoed: RequestParameter[];
  bodyEchoed: RequestParameter[];
}

function startScans(
  input: Exchange,
  sdk: PluginSdk,
  probeSdk: ScanSdk,
  shouldLogUnconfirmed: boolean,
): StartedScans {
  const { request, response } = input;
  const headerEchoed: RequestParameter[] = [];
  const bodyEchoed: RequestParameter[] = [];

  // Header reflections are scanned whatever the content type, unless disabled.
  const shouldCheckHeaders = probeSdk.options.checkResponseHeaderReflections;
  const headerScan: Promise<ReflectedParameter[]> = shouldCheckHeaders
    ? checkHeaderReflections(request, response, probeSdk, headerEchoed)
    : Promise.resolve([]);

  const isBodyScanned = isBodyScanWanted(request, response, probeSdk.options);
  if (!isBodyScanned) {
    sdk.console.log(
      "[Reflector++] Body reflection scan skipped due to gating checks; header results retained.",
    );
  }
  const bodyScan: Promise<ReflectedParameter[]> = isBodyScanned
    ? checkBodyReflections(input, probeSdk, shouldLogUnconfirmed, bodyEchoed)
    : Promise.resolve([]);

  // Parameter names and the raw query, from one discovery request per endpoint.
  const inputScan: Promise<ReflectedParameter[]> = isBodyScanned
    ? checkInputSources(request, probeSdk, shouldLogUnconfirmed)
    : Promise.resolve([]);

  // Forwarding headers the request did not carry, once per endpoint (cache poisoning).
  const cacheScan: Promise<ReflectedParameter[]> = checkCacheHeaders(
    request,
    probeSdk,
    shouldLogUnconfirmed,
    { body: isBodyScanned, headers: shouldCheckHeaders },
  );

  return { scans: [headerScan, bodyScan, inputScan, cacheScan], headerEchoed, bodyEchoed };
}

// Undefined when a probe aborted the scan.
async function awaitScans(
  started: StartedScans,
  request: HttpRequest,
  response: HttpResponse,
  probeSdk: ScanSdk,
): Promise<ReflectedParameter[][] | undefined> {
  const { headerEchoed, bodyEchoed } = started;
  try {
    const [headerRaw, bodyFound, inputFound, cacheFound] = await Promise.all(started.scans);
    const headerFound = await applyBodyContext(
      probeSdk,
      request,
      headerRaw,
      { header: headerEchoed, body: bodyEchoed },
      bodyFound,
    );
    const sstiFound = await checkSsti(request, response, probeSdk, [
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

// `encodedSignals` are given only when unconfirmed findings are logged.
async function reportReflections(
  sdk: PluginSdk,
  request: HttpRequest,
  response: HttpResponse,
  results: ReflectedParameter[][],
  encodedSignals: ReturnType<typeof getEncodedSignals>,
): Promise<void> {
  const allReflections = applyCacheability(
    applyRequestHeaderDelivery(results.flat()),
    request,
    response,
    Date.now(),
  ).map((param) =>
    isJsonpCallback(param.context)
      ? registerJsonp(engineStateStore.get(), request, response, param)
      : param,
  );
  const reflectedParameters = selectReportable(allReflections, {
    logLow: configStore.get("logLowFindings"),
    logGadgets: configStore.get("logGadgetFindings"),
  });

  await createFinding(sdk, request, response, reflectedParameters, encodedSignals);
}

function escapedContext(contexts: Set<string>): string {
  if (contexts.has(CONTEXT.ATTRIBUTE_ESCAPED)) {
    return CONTEXT.ATTRIBUTE_ESCAPED;
  }
  if (contexts.has(CONTEXT.EVENT_HANDLER_ESCAPED)) {
    return CONTEXT.EVENT_HANDLER_ESCAPED;
  }
  if (contexts.has(CONTEXT.JSON_ESCAPED)) {
    return CONTEXT.JSON_ESCAPED;
  }
  return CONTEXT.HTML;
}

function appendEncodedSignals(
  reflectedParameters: ReflectedParameter[],
  encodedSignals: ReturnType<typeof getEncodedSignals> | undefined,
): void {
  if (!encodedSignals?.length) {
    return;
  }
  const merged = mergeEncodedSignals(encodedSignals);
  for (const [name, signal] of merged.entries()) {
    const ctx = escapedContext(signal.contexts);
    reflectedParameters.push({
      name,
      matches: new Array(signal.count).fill([0, 0]) as Array<[number, number]>,
      context: prettyPrintContext(ctx) ?? ctx,
      source: signal.source as ReflectedParameter["source"],
      confirmed: false,
      severity: "info",
    });
  }
}

// The report body: the request context line, one section per reflection (most severe
// first, sorting `reflectedParameters` in place), the encoded signals and the data block.
function findingDescription(
  response: HttpResponse,
  target: { method: string; endpoint: string },
  reflectedParameters: ReflectedParameter[],
  encodedSignals: ReturnType<typeof getEncodedSignals> | undefined,
): string {
  const statusCode = response.getCode();
  const bodyText = response.getBody()?.toText() || "";
  const ctHeader = response.getHeader("Content-Type");
  const cspHeader = response.getHeader("Content-Security-Policy");
  const xctoHeader = response.getHeader("X-Content-Type-Options");
  const contentType = firstHeaderValue(ctHeader);
  const csp = firstHeaderValue(cspHeader);
  const xcto = firstHeaderValue(xctoHeader);

  let description = buildRequestContextLine({
    method: target.method,
    url: target.endpoint,
    statusCode,
    contentType,
    csp,
    xcto,
  });
  description += "\n\n---\n\n";

  reflectedParameters.sort(
    (left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity],
  );

  for (const param of reflectedParameters) {
    description += generateReport(param, bodyText, CAIDO_CAPABILITIES) + "\n\n---\n\n";
  }

  if (encodedSignals?.length) {
    description += buildEncodedSignalsSection(encodedSignals);
    description += "\n\n---\n\n";
  }

  return description + buildStructuredDataBlock(reflectedParameters);
}

// A redirect's position is part of the key: a later value of the param that reaches
// further (a relative path, then an absolute URL on the site's origin) is a finding
// of its own, where the same position again is a duplicate.
function dedupeKeyOf(
  target: { method: string; endpoint: string },
  reflectedParameters: ReflectedParameter[],
): string {
  const keyParts = reflectedParameters
    .map(
      (param) =>
        `${param.name}@${(param.context || "").toLowerCase()}` +
        (param.redirectPosition ? `#${param.redirectPosition}` : ""),
    )
    .sort((left, right) => (left < right ? -1 : Number(left > right)));
  return `${target.method}:${target.endpoint}|${keyParts.join(",")}`;
}

// One finding for `reflectedParameters` on this request; `encodedSignals` are added when
// unconfirmed findings are logged.
async function createFinding(
  sdk: PluginSdk,
  request: HttpRequest,
  response: HttpResponse,
  reflectedParameters: ReflectedParameter[],
  encodedSignals: ReturnType<typeof getEncodedSignals> | undefined,
): Promise<void> {
  appendEncodedSignals(reflectedParameters, encodedSignals);

  const hasLiteral = reflectedParameters.length > 0;
  const hasEncoded = !!encodedSignals?.length;

  if (!hasLiteral && !hasEncoded) {
    sdk.console.log("[Reflector++] No reflected parameters found");
    return;
  }
  sdk.console.log(
    `[Reflector++] Found ${String(reflectedParameters.length)} reflected parameter(s)`,
  );

  const target = { method: request.getMethod() || "GET", endpoint: buildEndpoint(request) };
  const description = findingDescription(response, target, reflectedParameters, encodedSignals);
  const title = buildFindingTitle(reflectedParameters, hasLiteral);

  await sdk.findings.create({
    title,
    reporter: "Reflector++",
    request,
    description,
    dedupeKey: dedupeKeyOf(target, reflectedParameters),
  });
}
