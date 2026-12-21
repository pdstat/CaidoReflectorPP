import { CAIDO_CAPABILITIES } from "@pdstat/reflector-core/core/transport";
import { caidoTransport, type PluginSdk } from "#core/caido";
import type { HttpRequest, HttpResponse, Exchange } from "@pdstat/reflector-core/core/http";
import { createEngine, type ScanResult } from "@pdstat/reflector-core/core/engine";
import { DEFAULT_EXTENSIONS } from "@pdstat/reflector-core/core/extensions";
import { standardHooks } from "@pdstat/reflector-core/core/hooks";
import { buildEndpoint } from "@pdstat/reflector-core/utils/http";
import { type AnalyzedReflectedParameter, SEVERITY_ORDER } from "@pdstat/reflector-core/core/types";
import {
  generateReport,
  buildEncodedSignalsSection,
  buildRequestContextLine,
  buildStructuredDataBlock,
  buildFindingTitle,
} from "@pdstat/reflector-core/analysis/reporting";
import { mergeEncodedSignals } from "@pdstat/reflector-core/analysis/mergeEncodedSignals";
import { selectReportable } from "@pdstat/reflector-core/analysis/gadgets";
import { CONTEXT, prettyPrintContext } from "@pdstat/reflector-core/analysis/contextMap";
import type { EncodedSignal } from "@pdstat/reflector-core/analysis/encodedSignalsStore";
import { configStore } from "#stores/configStore";
import type { EngineOptions } from "@pdstat/reflector-core/core/options";
import { scanRetries } from "#stores/scanRetryStore";
import { engineStateStore } from "#stores/engineStateStore";

type ReflectedParameter = AnalyzedReflectedParameter;

function firstHeaderValue(raw: unknown): string | undefined {
  const first: unknown = Array.isArray(raw) ? raw[0] : raw;
  return typeof first === "string" ? first : undefined;
}

// An aborted scan's partial results are discarded; it runs once more when its domain is idle.
function dropAbortedScan(
  result: ScanResult & { status: "aborted" },
  sdk: PluginSdk,
  input: Exchange,
  attempt: number,
): void {
  const outcome = scanRetries.dropped(input, attempt);
  sdk.console.log(
    `[Reflector++] Scan ${String(result.scanId)} dropped (${result.reason}); ` +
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

  const shouldLogUnconfirmed = configStore.get("logUnconfirmedFindings");
  const options = configStore.engineOptions();
  const engine = createEngine({
    options,
    transport: caidoTransport(sdk),
    hooks: standardHooks((message) => {
      sdk.console.log(message);
    }),
    state: engineStateStore.get(),
    extensions: DEFAULT_EXTENSIONS,
  });
  logScanStart(sdk, shouldLogUnconfirmed, options);
  const result = await engine.scan(input, { shouldIncludeUnconfirmed: shouldLogUnconfirmed });

  // An earlier JSONP callback this page's CSP lets run (Q20).
  for (const { request: jsonpRequest, response: jsonpResponse, param } of result.cspAllowedJsonp) {
    await createFinding(sdk, jsonpRequest, jsonpResponse, [param], undefined);
  }
  if (result.status === "aborted") {
    dropAbortedScan(result, sdk, input, attempt);
    return;
  }
  const reflectedParameters = selectReportable(result.reflections, {
    logLow: configStore.get("logLowFindings"),
    logGadgets: configStore.get("logGadgetFindings"),
  });
  const encodedSignals = shouldLogUnconfirmed ? result.encodedSignals : undefined;
  await createFinding(sdk, request, response, reflectedParameters, encodedSignals);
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

function logScanStart(sdk: PluginSdk, shouldLogUnconfirmed: boolean, options: EngineOptions): void {
  sdk.console.log(
    `[Reflector++] Starting scan (Log unconfirmed findings: ${shouldLogUnconfirmed ? "enabled" : "disabled"})`,
  );
  sdk.console.log(
    `[Reflector++] Starting scan (No-Sniff Content Types: ${options.noSniffContentTypes.join(", ")})`,
  );
  sdk.console.log("=====================================");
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
  encodedSignals: EncodedSignal[] | undefined,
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
  encodedSignals: EncodedSignal[] | undefined,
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
  encodedSignals: EncodedSignal[] | undefined,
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
