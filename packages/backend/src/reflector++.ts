// Avoid importing types from '@caido/sdk-workflow' directly (d.ts not a module under NodeNext)
type HttpInput = any; type SDK = any; type Data = any;
import { checkBodyReflections } from "./analysis/bodyReflection/bodyReflection.js";
import { checkHeaderReflections } from "./analysis/headerReflection.js";
import { applyBodyContext } from "./analysis/contentType.js";
import { checkSsti } from "./analysis/ssti.js";
import { checkInputSources } from "./analysis/inputSources.js";
import { applyCacheability, checkCacheHeaders } from "./analysis/cache.js";
import { isJsonpCallback, observeCsp, originOf, registerJsonp, withCspBypass } from "./analysis/jsonp.js";
import { buildEndpoint, bodyScannable } from "./utils/http.js";
import { type AnalyzedReflectedParameter, type RequestParameter, SEVERITY_ORDER } from "./core/types.js";
import {
  generateReport,
  buildEncodedSignalsSection,
  buildRequestContextLine,
  buildStructuredDataBlock,
  buildFindingTitle
} from "./analysis/reporting.js";
import { COMMON_ANALYTICS_HOSTS_SET, COMMON_ANALYTICS_ENDPOINTS_SET } from "./core/constants.js";
import { mergeEncodedSignals } from "./analysis/mergeEncodedSignals.js";
import { applyRequestHeaderDelivery } from "./analysis/delivery.js";
import { selectReportable } from "./analysis/gadgets.js";
import { CONTEXT, prettyPrintContext } from "./analysis/contextMap.js";
import { getEncodedSignals } from "./analysis/encodedSignalsStore.js";
import { ConfigStore } from "./stores/configStore.js";
import { probeLimiter, scanSdk, isScanAborted, type Scan } from "./net/probeLimiter.js";
import { scanRetries } from "./stores/scanRetryStore.js";

type ReflectedParameter = AnalyzedReflectedParameter;

// Pre-resolved host / endpoint sets (fixed spelling)
const analyticsHostsSet = COMMON_ANALYTICS_HOSTS_SET;
const analyticsEndpointsSet = COMMON_ANALYTICS_ENDPOINTS_SET;

/**
 * @param {HttpInput} input
 * @param {SDK} sdk
 * @returns {MaybePromise<Data | undefined>}
 */
// An aborted scan's partial results are discarded; it runs once more when its domain is idle.
function dropAbortedScan(scan: Scan, sdk: SDK, input: HttpInput, attempt: number): void {
    for (const release of scan.onAbort) release();
    const outcome = scanRetries.dropped(input, attempt);
    sdk.console.log(`[Reflector++] Scan ${scan.id} dropped (${scan.abortReason}); `
        + (outcome === "pending" ? "it runs again when the domain is idle" : "missed, not retried again"));
}

/**
 * Runs again, one per idle domain at a time, the scans the probe limiter dropped, until
 * none is ready. Called from the response handler: Caido only runs plugin work while an
 * event handler is pending, so a timer could not drive these.
 */
let retrying = false;
export async function retryDroppedScans(sdk: SDK): Promise<void> {
    if (retrying) return;
    retrying = true;
    try {
        for (;;) {
            const ready = scanRetries.takeReady((host) => probeLimiter.isIdle(host));
            if (ready.length === 0) return;
            await Promise.all(ready.map((d) => {
                sdk.console.log(`[Reflector++] Retrying dropped scan of ${d.label}`);
                return run(d.input, sdk, 1).catch((e) => {
                    sdk.console.error(`[Reflector++] Retry failed for ${d.label}: ${e}`);
                });
            }));
        }
    } finally {
        retrying = false;
    }
}

export async function run(
    input: HttpInput,
    sdk: SDK,
    attempt = 0
): Promise<Data | undefined> {
    const { request, response } = input;

    if (!request || !response) {
        sdk.console.log("[Reflector++] Skipping scan - request or response is missing");
        return;
    }

    const pathBlocklist = ConfigStore.getPathBlocklist();
    if (pathBlocklist.length > 0) {
        const reqPath = request.getPath();
        for (const pattern of pathBlocklist) {
            try {
                if (new RegExp(pattern).test(reqPath)) {
                    sdk.console.log(`[Reflector++] Skipping scan - path "${reqPath}" matches blocklist pattern: ${pattern}`);
                    return;
                }
            } catch {
                // skip invalid regex patterns
            }
        }
    }

    // A JSONP callback found earlier that this page's CSP lets run (Q20).
    for (const { entry, origins } of observeCsp(originOf(request), response.getHeader("Content-Security-Policy"))) {
        await createFinding(sdk, entry.request, entry.response, [withCspBypass(entry.param, origins)], undefined);
    }

    const LOG_UNCONFIRMED_FINDINGS = ConfigStore.getLogUnconfirmedFindings();
    const noSniffContentTypes = ConfigStore.getNoSniffContentTypes();
    sdk.console.log(`[Reflector++] Starting scan (Log unconfirmed findings: ${LOG_UNCONFIRMED_FINDINGS ? "enabled" : "disabled"})`);
    sdk.console.log(`[Reflector++] Starting scan (No-Sniff Content Types: ${Array.from(noSniffContentTypes).join(", ")})`);
    sdk.console.log("=====================================");

    // Every probe of this scan goes through the per-domain limiter via probeSdk.
    const scan = probeLimiter.beginScan((msg) => sdk.console.log(msg));
    const probeSdk = scanSdk(sdk, scan);

    // Params the header and body scans saw reflected, for the server-side template probe and
    // the Content-Type body context.
    const headerEchoed: RequestParameter[] = [];
    const bodyEchoed: RequestParameter[] = [];

    // 1. Always attempt header reflection detection regardless of content-type gating unless disabled
    const checkResponseHeaderReflections = ConfigStore.getCheckResponseHeaderReflections();
    const headerScan: Promise<ReflectedParameter[]> = checkResponseHeaderReflections
        ? checkHeaderReflections(request, response, probeSdk, headerEchoed)
        : Promise.resolve([]);

    // 2. Apply body/content related gating only for body reflection scanning
    const rawContentType = response.getHeader("Content-Type");
    const rawNoSniff = response.getHeader("X-Content-Type-Options");
    const proceedBody = (() => {
        if (!bodyScannable(rawContentType, rawNoSniff)) return false;
        const reqMethod = request.getMethod();
        if (reqMethod !== "GET" && reqMethod !== "POST") return false;
        if (analyticsHostsSet.has(request.getHost())) return false;
        if (analyticsEndpointsSet.has(request.getPath())) return false;
        if (response.getBody()?.toText() === "") return false;
        return true;
    })();

    if (!proceedBody) {
        sdk.console.log("[Reflector++] Body reflection scan skipped due to gating checks; header results retained.");
    }
    const bodyScan: Promise<ReflectedParameter[]> = proceedBody
        ? checkBodyReflections(input, probeSdk, LOG_UNCONFIRMED_FINDINGS, bodyEchoed)
        : Promise.resolve([]);

    // Parameter names and the raw query, from one discovery request per endpoint.
    const inputScan: Promise<ReflectedParameter[]> = proceedBody
        ? checkInputSources(request, probeSdk, LOG_UNCONFIRMED_FINDINGS)
        : Promise.resolve([]);

    // Forwarding headers the request did not carry, once per endpoint (cache poisoning).
    const cacheScan: Promise<ReflectedParameter[]> = checkCacheHeaders(request, probeSdk,
        LOG_UNCONFIRMED_FINDINGS, { body: proceedBody, headers: checkResponseHeaderReflections });

    let results: ReflectedParameter[][] | undefined;
    try {
        const [headerRaw, bodyFound, inputFound, cacheFound] =
            await Promise.all([headerScan, bodyScan, inputScan, cacheScan]);
        const headerFound = await applyBodyContext(
            probeSdk, request, headerRaw, { header: headerEchoed, body: bodyEchoed }, bodyFound);
        const sstiFound = await checkSsti(request, response, probeSdk, [...headerEchoed, ...bodyEchoed]);
        results = [headerFound, bodyFound, sstiFound, inputFound, cacheFound];
    } catch (e) {
        if (!isScanAborted(e)) throw e;
    }
    // A probe failure can be swallowed inside the checks, so the scan's own flag is the
    // authority: an aborted scan's results are partial and must not become a finding.
    if (!results || scan.abortReason) {
        dropAbortedScan(scan, sdk, input, attempt);
        return;
    }
    const allReflections = applyCacheability(applyRequestHeaderDelivery(results.flat()), request, response)
        .map((p) => (isJsonpCallback(p.context) ? registerJsonp(request, response, p) : p));
    const reflectedParameters = selectReportable(allReflections, {
        logLow: ConfigStore.getLogLowFindings(),
        logGadgets: ConfigStore.getLogGadgetFindings(),
    });

    const encodedSignals = getEncodedSignals(input);
    await createFinding(sdk, request, response, reflectedParameters,
        LOG_UNCONFIRMED_FINDINGS ? encodedSignals : undefined);
}

// One finding for `reflectedParameters` on this request; `encodedSignals` are added when
// unconfirmed findings are logged.
async function createFinding(
    sdk: SDK, request: any, response: any, reflectedParameters: ReflectedParameter[],
    encodedSignals: ReturnType<typeof getEncodedSignals> | undefined
): Promise<void> {
    if (encodedSignals?.length) {
        const merged = mergeEncodedSignals(encodedSignals);
        for (const [name, m] of merged.entries()) {
            let ctx: string;
            if (m.contexts.has(CONTEXT.ATTRIBUTE_ESCAPED)) {
                ctx = CONTEXT.ATTRIBUTE_ESCAPED;
            } else if (m.contexts.has(CONTEXT.EVENT_HANDLER_ESCAPED)) {
                ctx = CONTEXT.EVENT_HANDLER_ESCAPED;
            } else if (m.contexts.has(CONTEXT.JSON_ESCAPED)) {
                ctx = CONTEXT.JSON_ESCAPED;
            } else {
                ctx = CONTEXT.HTML;
            }
            reflectedParameters.push({
                name,
                matches: new Array(m.count).fill([0, 0]) as Array<[number, number]>,
                context: prettyPrintContext(ctx) ?? ctx,
                source: m.source as ReflectedParameter["source"],
                confirmed: false,
                severity: 'info'
            });
        }
    }

    const hasLiteral = reflectedParameters.length > 0;
    const hasEncoded = !!encodedSignals?.length;

    if (hasLiteral || hasEncoded) {
        sdk.console.log(`[Reflector++] Found ${reflectedParameters.length} reflected parameter(s)`);

        const endpoint = buildEndpoint(request);
        const method = request.getMethod?.() || "GET";
        const statusCode = response.getCode?.() ?? 0;
        const bodyText = response.getBody()?.toText() || "";
        const ctHeader = response.getHeader("Content-Type");
        const cspHeader = response.getHeader("Content-Security-Policy");
        const xctoHeader = response.getHeader("X-Content-Type-Options");
        const contentType = Array.isArray(ctHeader)
            ? ctHeader[0] : (typeof ctHeader === "string" ? ctHeader : undefined);
        const csp = Array.isArray(cspHeader)
            ? cspHeader[0] : (typeof cspHeader === "string" ? cspHeader : undefined);
        const xcto = Array.isArray(xctoHeader)
            ? xctoHeader[0] : (typeof xctoHeader === "string" ? xctoHeader : undefined);

        let description = buildRequestContextLine({
            method, url: endpoint, statusCode, contentType, csp, xcto
        });
        description += '\n\n---\n\n';

        reflectedParameters.sort(
            (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
        );

        for (const p of reflectedParameters) {
            description += generateReport(p, bodyText) + '\n\n---\n\n';
        }

        if (hasEncoded && encodedSignals) {
            description += buildEncodedSignalsSection(encodedSignals);
            description += '\n\n---\n\n';
        }

        description += buildStructuredDataBlock(reflectedParameters);

        const title = buildFindingTitle(reflectedParameters, hasLiteral);

        // A redirect's position is part of the key: a later value of the param that reaches
        // further (a relative path, then an absolute URL on the site's origin) is a finding
        // of its own, where the same position again is a duplicate.
        const keyParts = reflectedParameters
            .map(r => `${r.name}@${(r.context || "").toLowerCase()}`
                + (r.redirectPosition ? `#${r.redirectPosition}` : ""))
            .sort();
        const dedupeKey = `${method}:${endpoint}|${keyParts.join(",")}`;

        await sdk.findings.create({
            title,
            reporter: "Reflector++",
            request,
            description,
            dedupeKey
        });
    } else {
        sdk.console.log("[Reflector++] No reflected parameters found");
    }

}
