import type { HttpRequest, Exchange } from "#core/http";
import type { EngineHooks, HookSdk } from "#core/hooks";
import type { AnalyzedReflectedParameter, RequestParameter, UrlSink } from "#core/types";
import type { ScanSdk } from "#net/probeLimiter";
import { findBaselineMatches, type BaselineMatch } from "#utils/text";
import {
  buildEndpoint,
  isEventStream,
  pageSchemeOf,
  isJsContentType,
  isXmlContentType,
  nonBlankHeaderValue,
} from "#utils/http";
import { enumerateRequestParameters } from "#utils/params";
import { classifySeverity } from "#analysis/scoring";
import { toCanonical, CONTEXT } from "#analysis/contextMap";
import JsonResponseBodyPayloadGenerator from "#payload/jsonResponseBodyPayloadGenerator";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import {
  SseResponseBodyPayloadGenerator,
  XmlResponseBodyPayloadGenerator,
} from "#payload/xmlResponseBodyPayloadGenerator";
import { EVENT_STREAM, stylesheetControl, xmlLabel } from "#analysis/xmlSse";
import { inCallbackPosition, jsonpFinding, probeCallback } from "#analysis/jsonp";
import { attributeControlAt, attributeControlLabel } from "#analysis/attributeControl";
import { getTags } from "#analysis/bodyReflection/context";
import { modifyAmbiguousParameters, type OwnBaseline } from "#analysis/bodyReflection/probes";
import { errorParamsStore } from "#stores/errorStore";
import { reqParamsStore } from "#stores/paramStore";
import { UNCONFIRMED_VALUE_CAP } from "#core/constants";
import { runProbes, runCountProbe, type ProbeResult } from "#analysis/bodyReflection/probeRunner";
import { safeDecodeURIComponent } from "#utils/decode";
import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";
import { detectEncodedOnly } from "#analysis/bodyReflection/encodedSignalDetection";
import { withLowerCasedProbes } from "#analysis/bodyReflection/caseFold";
import {
  CHARSET_ESCAPES,
  charsetLabel,
  lacksCharset,
  loadableAsPage,
  metaLabel,
  metaTagAt,
  metaWithBody,
} from "#analysis/charsetMeta";
import { SEVERITY_ORDER } from "#core/types";

const JSON_MIME = "application/json";
const RSC_FLIGHT_MIME = "text/x-component";
const SEMICOLON = ";";

type ReflectedParameter = AnalyzedReflectedParameter;

// Contexts where a reflection is only exploitable if a breakout char survives. In these,
// a 'low' severity means no breakout was achieved, so the finding is not confirmed. Code
// contexts (js/eventHandler/jsUri/importMap) are exploitable by the reflection itself and
// are excluded; JSON string contexts are handled inside runProbes.
// Chars of page text kept each side of the echoed value in an evidence line.
const EVIDENCE_RADIUS = 40;
const REDIRECT_CODES_START = 300;
const REDIRECT_CODES_END = 400;

const NEEDS_BREAKOUT = new Set<string>([
  CONTEXT.HTML,
  CONTEXT.HTML_COMMENT,
  CONTEXT.HTML_BASE_INJECTION,
  CONTEXT.SVG_CONTEXT,
  CONTEXT.MATH_CONTEXT,
  CONTEXT.RAWTEXT_ELEMENT,
  CONTEXT.ATTRIBUTE,
  CONTEXT.ATTRIBUTE_IN_QUOTE,
  CONTEXT.ATTRIBUTE_ESCAPED,
  CONTEXT.CSS,
  CONTEXT.CSS_IN_QUOTE,
  CONTEXT.XML,
]);

// What a payload generator finds where a value reflects: the chars to probe and the contexts.
interface GeneratedPayload {
  payload: string[];
  context: string[];
}

// A generated payload, with the URL attributes that hold the value (Q4).
type ContextInfo = GeneratedPayload & { hostSinks?: Array<{ url: string; sink: UrlSink }> };

interface BodyScan {
  sdk: ScanSdk;
  input: Exchange;
  request: HttpRequest;
  bodyText: string;
  tags: ReturnType<typeof getTags>;
  payloadGenerator: {
    generate: (sdk: HookSdk, value: string) => GeneratedPayload;
    // URL attributes holding a value, on an HTML page (Q4).
    urlSinksWith?: (value: string) => Array<{ url: string; sink: UrlSink }>;
    // Builds a script's lexer table over several turns, before generate (large bundles).
    prepare?: (hooks: EngineHooks) => Promise<void>;
  };
  baselineCode: number;
  endpoint: string;
  isJsResponse: boolean;
  isNonRenderedBody: boolean;
  // An XML document or an event stream, read by its own generator (Q16).
  structured?: "xml" | "sse" | undefined;
  // A script or JSON response, where a value can name a JSONP callback (Q20).
  scriptLike: boolean;
  logUnconfirmed: boolean;
  reflectedOut: RequestParameter[];
  // An HTML page with no declared charset: ISO-2022-JP escapes join each batch (Q13).
  noCharset: boolean;
  // Whether a victim's browser can load the response as a page, the only place it guesses a
  // charset: without that the escapes are not probed, and the page is a no-charset gadget.
  loadableAsPage: boolean;
  // Findings beside a param's own: its no-charset finding.
  extra: ReflectedParameter[];
}

// `reflectedOut` collects every param whose value the body echoes literally, confirmed or
// not, for the server-side template probe (analysis/ssti.ts).
export async function checkBodyReflections(
  input: Exchange,
  sdk: ScanSdk,
  shouldLogUnconfirmed = false,
  reflectedOut: RequestParameter[] = [],
): Promise<ReflectedParameter[]> {
  const { request, response } = input;
  sdk.hooks.log("[Reflector++] Checking parameters for reflection (payload-based)...");
  const endpoint = buildEndpoint(input.request);

  let requestParameters = enumerateRequestParameters(request.toSpec(), sdk, response.getCode());
  // If the scan is aborted (throttled host, deadline), these params were never fully
  // tested: release them so the next request carrying them is probed again. Snapshot
  // first -- modifyAmbiguousParameters rewrites short values in place.
  const enumerated = requestParameters.map((param) => ({ ...param }));
  sdk.scan.onAbort.push(() => {
    reqParamsStore.get().release(endpoint, enumerated);
  });
  let own: OwnBaseline[];
  [input, requestParameters, own] = await modifyAmbiguousParameters(sdk, input, requestParameters);
  const ownKeys = new Set(own.map(({ param }) => paramId(param)));
  // A short value was swapped for a random one: the response to that swap is the body that
  // carries it. Probes still go out from the original request, which they rewrite anyway.
  const [shared, ...apart] = await Promise.all([
    checkBodyParams(
      input,
      sdk,
      requestParameters.filter((param) => !ownKeys.has(paramId(param))),
      shouldLogUnconfirmed,
      { reflectedOut, baseline: { request, response: input.response } },
    ),
    ...own.map((ownParam) =>
      checkOwnBaseline(input, sdk, { ...ownParam, request }, shouldLogUnconfirmed, reflectedOut),
    ),
  ]);
  return [...shared, ...apart.flat()];
}

function paramId(param: RequestParameter): string {
  return `${param.source}:${param.key}`;
}

// A param probed against the response its random value got, with probes sent from `request`:
// the finding says which response, since its matches index that one, not the one reported.
async function checkOwnBaseline(
  input: Exchange,
  sdk: ScanSdk,
  own: OwnBaseline & { request: HttpRequest },
  shouldLogUnconfirmed: boolean,
  reflectedOut: RequestParameter[],
): Promise<ReflectedParameter[]> {
  const { param, response, request } = own;
  const found = await checkBodyParams(input, sdk, [param], shouldLogUnconfirmed, {
    reflectedOut,
    baseline: { request, response },
  });
  const body: string = response.getBody()?.toText() || "";
  const foundAt = body.indexOf(param.value ?? "");
  const around = body
    .slice(
      Math.max(0, foundAt - EVIDENCE_RADIUS),
      foundAt + (param.value ?? "").length + EVIDENCE_RADIUS,
    )
    .replace(/\s+/g, " ");
  const evidence = `${param.key}=${String(param.value)} got a ${String(response.getCode())}: ...${around}...`;
  return found.map((param) => ({ ...param, evidence }));
}

function contentTypeBaseOf(rawContentType: string | string[] | undefined): string | undefined {
  return nonBlankHeaderValue(rawContentType)?.toLowerCase().split(";")[0];
}

/** Where checkBodyParams collects echoed params, and the exchange it probes against. */
export interface BodyParamsOptions {
  reflectedOut?: RequestParameter[];
  baseline?: Exchange;
}

// Probes `params` against the body of `baseline.response`, which carries their values, sending
// probes from `baseline.request`. `input` is where encoded-only signals are recorded.
export async function checkBodyParams(
  input: Exchange,
  sdk: ScanSdk,
  params: RequestParameter[],
  shouldLogUnconfirmed: boolean,
  options: BodyParamsOptions = {},
): Promise<ReflectedParameter[]> {
  const reflectedOut = options.reflectedOut ?? [];
  const { request, response } = options.baseline ?? input;
  const bodyText = response.getBody()?.toText() || "";
  const rawContentType = response.getHeader("Content-Type");
  const contentTypeBase = contentTypeBaseOf(rawContentType);
  const isJsonResponse = contentTypeBase === JSON_MIME;
  // Standalone JS response: the whole body is script. Classify by JS string state and
  // score as JS execution (minus the HTML-tag-escape criticals an external script can't reach).
  const isJsResponse = isJsContentType(rawContentType);
  const structured = structuredKind(rawContentType);
  const payloadGenerator = payloadGeneratorFor(bodyText, {
    isJson: isJsonResponse,
    isJs: isJsResponse,
    structured,
  });
  const endpoint = buildEndpoint(request);

  const scan: BodyScan = {
    sdk,
    input,
    request,
    bodyText,
    tags: getTags(bodyText),
    payloadGenerator,
    endpoint,
    baselineCode: response.getCode(),
    isJsResponse,
    structured,
    scriptLike: isJsResponse || isJsonResponse,
    // Analyzed for reflections but NOT rendered as HTML by the browser (e.g. Next.js RSC
    // flight payloads), so any tag-injection there is not executable -- scored conservatively.
    isNonRenderedBody: contentTypeBase === RSC_FLIGHT_MIME,
    logUnconfirmed: shouldLogUnconfirmed,
    reflectedOut,
    noCharset: lacksCharset(response, bodyText),
    loadableAsPage: loadableAsPage(request),
    extra: [],
  };
  // Params probe concurrently; the probe limiter caps how many requests are in flight.
  const results = await Promise.all(params.map((param) => checkParameter(scan, param)));
  const found = results.filter((result): result is ReflectedParameter => result !== undefined);
  return [...found.map((reflected) => withMetaBody(reflected, reflectedOut)), ...scan.extra];
}

// A meta charset value is high once other text in the body (another reflection of it, or of
// another param) can be re-read in the charset it sets.
function withMetaBody(
  reflected: ReflectedParameter,
  reflectedOut: RequestParameter[],
): ReflectedParameter {
  const hasOtherReflections =
    (reflected.reflectionCount ?? reflected.matches.length) > 1 ||
    reflectedOut.some((param) => param.key !== reflected.name);
  const context = metaWithBody(reflected.context, hasOtherReflections);
  if (context === reflected.context) {
    return reflected;
  }
  return {
    ...reflected,
    context,
    severity: classifySeverity({ confirmed: true, context, allowedChars: [], header: false }),
  };
}

async function checkParameter(
  scan: BodyScan,
  param: RequestParameter,
): Promise<ReflectedParameter | undefined> {
  const { sdk, bodyText, endpoint } = scan;
  if (!param.value) {
    return undefined;
  }
  if (errorParamsStore.get().paramErrored(endpoint, param)) {
    sdk.hooks.log(`[Reflector++] Skipping parameter "${param.key}" due to previous error tracking`);
    return undefined;
  }
  sdk.hooks.log(
    `[Reflector++] Checking parameter "${param.key}" (source: ${param.source}, value: "${param.value}")`,
  );

  // Params start together: without a turn each, every param's baseline search (several
  // scans of the body when there is no literal echo) runs in one block.
  await sdk.hooks.yieldToHost();
  const baseline = findBaselineMatches(bodyText, param.value, param.source, sdk);
  if (baseline.matches.length === 0) {
    // An encoded echo matters where the browser decodes it (HTML); in a script or JSON
    // response it is only the value passed along, usually in another URL.
    if (!scan.scriptLike) {
      detectEncodedOnly(sdk, scan.input, { ...param, value: param.value }, bodyText);
    }
    return undefined; // strict: no literal echo
  }
  // Probe markers are lowercase: where the server upper-cases the value, read probes folded.
  const probing =
    baseline.decodedBy === "upper" ? { ...scan, sdk: withLowerCasedProbes(scan.sdk) } : scan;
  const found = await probeReflection(probing, param, baseline);
  return found && baseline.decodedBy ? { ...found, serverDecodes: baseline.decodedBy } : found;
}

type StructuredKind = NonNullable<BodyScan["structured"]>;

// An XML document or an event stream: read by its own generator, not as a page.
function structuredKind(rawContentType: string | string[] | undefined): StructuredKind | undefined {
  if (isXmlContentType(rawContentType)) {
    return "xml";
  }
  if (isEventStream(rawContentType)) {
    return "sse";
  }
  return undefined;
}

function payloadGeneratorFor(
  bodyText: string,
  kind: { isJson: boolean; isJs: boolean; structured: StructuredKind | undefined },
): BodyScan["payloadGenerator"] {
  if (kind.isJson) {
    return new JsonResponseBodyPayloadGenerator(bodyText);
  }
  if (kind.isJs) {
    return new JsResponseBodyPayloadGenerator(bodyText);
  }
  if (kind.structured === "xml") {
    return new XmlResponseBodyPayloadGenerator(bodyText);
  }
  if (kind.structured === "sse") {
    return new SseResponseBodyPayloadGenerator(bodyText);
  }
  return new ResponseBodyPayloadGenerator(bodyText);
}

function bestContextOf(
  scan: BodyScan,
  contextInfo: { context: string[] },
  baselineMatches: Array<[number, number]>,
): string {
  if (scan.structured === "xml") {
    return xmlLabel(contextInfo.context);
  }
  if (scan.structured === "sse") {
    return EVENT_STREAM;
  }
  return resolveBestContext(baselineMatches, scan.bodyText, scan.tags, contextInfo);
}

type ProbeRun = Awaited<ReturnType<typeof probeOrRetry>>;
type CountProbe = Awaited<ReturnType<typeof runCountProbe>>;

// What the baseline body says about a reflecting value, before any probe is sent.
interface BaselineAnalysis {
  metaAt: ReturnType<typeof metaTagAt>;
  contextInfo: ContextInfo;
  bestContext: string;
  reflectedIn: string[];
}

// A probed param and what its probes found, passed through the stages of probeReflection.
interface ProbeOutcome {
  scan: BodyScan;
  param: ProbeRun["param"];
  baseline: BaselineMatch;
  analysis: BaselineAnalysis;
  run: ProbeRun;
  // Some probe came back, confirmed or not.
  isEchoed: boolean;
  pathCount: CountProbe;
}

// The chars that broke out, the context they broke out of, and the grade they earn.
interface Graded {
  allowedChars: string[];
  resolvedCtx: string;
  grade: ReturnType<typeof gradeConfirmed>;
}

// Probes a param whose value reflects in the baseline body. `baseline.needle` is the text that
// reflects: the value itself, or the value as the server decoded it.
async function probeReflection(
  scan: BodyScan,
  param: RequestParameter,
  baseline: BaselineMatch,
): Promise<ReflectedParameter | undefined> {
  scan.sdk.hooks.log(
    `[Reflector++] Found ${String(baseline.matches.length)} baseline reflection(s) for "${param.key}"`,
  );
  const analysis = await analyseBaseline(scan, baseline, param.source === "Header");
  // Reflected without confirming for several values in these same contexts already:
  // a rotating value (token, nonce) that is safely encoded. Not worth re-probing.
  if (reqParamsStore.get().capped(scan.endpoint, param, analysis.reflectedIn)) {
    return undefined;
  }
  const run = await probeOrRetry(
    scan,
    param,
    analysis.contextInfo,
    analysis.bestContext,
    baseline.matches.length,
  );
  const isEchoed = run.probes.confirmed || run.probes.reflected;
  const pathCount = await pathCountProbe(scan, run.param, baseline, isEchoed);
  if (pathCount.isFalse) {
    noteUnconfirmed(scan, run.param, analysis.reflectedIn, run.probes.batchFailed);
    return undefined;
  }
  // Echoed for the probes too, confirmed or not: worth the server-side template probe.
  if (isEchoed) {
    scan.reflectedOut.push(run.param);
  }
  const outcome: ProbeOutcome = {
    scan,
    param: run.param,
    baseline,
    analysis,
    run,
    isEchoed,
    pathCount: pathCount.result,
  };
  const graded = gradeOutcome(outcome);
  return (await overridingFindingOf(outcome, graded)) ?? (await reportedFinding(outcome, graded));
}

// The value's contexts in the baseline body, and the <meta> tag that holds it, if one does.
async function analyseBaseline(
  scan: BodyScan,
  baseline: BaselineMatch,
  isHeaderValue: boolean,
): Promise<BaselineAnalysis> {
  const { matches, needle } = baseline;
  // A turn of its own for the baseline analysis that follows (payload generation).
  await scan.sdk.hooks.yieldToHost();
  await scan.payloadGenerator.prepare?.(scan.sdk.hooks);
  const generated = scan.payloadGenerator.generate(scan.sdk, needle);
  const metaAt = metaTagAt(scan.bodyText, needle, matches);
  const withExtra = withExtraPayload(generated, extraProbeChars(scan, metaAt, isHeaderValue));
  const contextInfo = withHostSinks(scan, withExtra, needle);
  const bestContext = bestContextOf(scan, contextInfo, matches);
  return { metaAt, contextInfo, bestContext, reflectedIn: reflectedInOf(contextInfo, bestContext) };
}

function extraProbeChars(
  scan: BodyScan,
  metaAt: ReturnType<typeof metaTagAt>,
  isHeaderValue: boolean,
): string[] {
  return [
    // A header value cannot carry ESC (a control char), so only other sources take the escapes.
    ...(scan.noCharset && scan.loadableAsPage && !isHeaderValue ? CHARSET_ESCAPES : []),
    // In a meta CSP, ";" decides whether the value can add its own report-uri.
    ...(metaAt?.kind === "csp" ? [";"] : []),
  ];
}

// URL attributes that hold the value, for passive host control in the probe runner.
function withHostSinks(scan: BodyScan, contextInfo: GeneratedPayload, needle: string): ContextInfo {
  const hostSinks = scan.payloadGenerator.urlSinksWith?.(needle) ?? [];
  return hostSinks.length ? { ...contextInfo, hostSinks } : contextInfo;
}

function reflectedInOf(contextInfo: ContextInfo, bestContext: string): string[] {
  return contextInfo.context.length > 0 ? contextInfo.context : [bestContext];
}

// A Path segment's copies are counted with a unique marker: none, or a different status (an
// error page), means the baseline matches were the page's own words.
async function pathCountProbe(
  scan: BodyScan,
  param: ProbeRun["param"],
  baseline: BaselineMatch,
  isEchoed: boolean,
): Promise<{ result: CountProbe; isFalse: boolean }> {
  if (param.source !== "Path" || !isEchoed) {
    return { result: undefined, isFalse: false };
  }
  const { sdk, baselineCode } = scan;
  const result = await runCountProbe(sdk, scan.request, param);
  if (result && result.matches.length === 0) {
    sdk.hooks.log(
      `[Reflector++] Path segment "${param.key}" — count probe found 0 reflections, suppressing false positive (baseline had ${String(baseline.matches.length)} natural word matches)`,
    );
    return { result, isFalse: true };
  }
  if (result && result.code !== baselineCode) {
    sdk.hooks.log(
      `[Reflector++] Path segment "${param.key}" — count probe returned ${String(result.code)} (baseline ${String(baselineCode)}), suppressing error-page reflection`,
    );
    return { result, isFalse: true };
  }
  return { result, isFalse: false };
}

function gradeOutcome(outcome: ProbeOutcome): Graded {
  const { scan } = outcome;
  const { confirmed: wasConfirmed, successfulChars } = outcome.run.probes;
  const allowedChars = wasConfirmed ? Array.from(successfulChars) : [];
  const resolvedCtx = resolvedContextOf(outcome, allowedChars);
  const grade = wasConfirmed
    ? gradeConfirmed(scan, resolvedCtx, allowedChars)
    : { isConfirmed: false, severity: "info" as const };
  const { charsetEscapes: wasCharsetEscapeLive } = outcome.run.probes;
  const isCharsetNoted =
    wasCharsetEscapeLive !== undefined || (scan.noCharset && !scan.loadableAsPage);
  if (isCharsetNoted && outcome.isEchoed) {
    noteCharset(
      scan,
      outcome.param,
      outcome.baseline.matches,
      wasCharsetEscapeLive ?? false,
      resolvedCtx,
    );
  }
  return { allowedChars, resolvedCtx, grade };
}

// A value that sets an <?xml-stylesheet?> host outranks its processing-instruction position.
function resolvedContextOf(outcome: ProbeOutcome, allowedChars: string[]): string {
  const { scan, baseline } = outcome;
  const { confirmed: wasConfirmed, bestContext } = outcome.run.probes;
  if (scan.structured !== "xml" || !wasConfirmed) {
    return bestContext;
  }
  const stylesheet = stylesheetControl(scan.bodyText, baseline.needle, baseline.matches, {
    chars: allowedChars,
    scheme: pageSchemeOf(scan.request),
  });
  return stylesheet || bestContext;
}

// A value in a <meta> tag (Q22) or a gadget attribute such as target or nonce (Q21).
async function overridingFindingOf(
  outcome: ProbeOutcome,
  graded: Graded,
): Promise<ReflectedParameter | undefined> {
  const { scan } = outcome;
  if (!outcome.isEchoed || scan.sdk.scan.abortReason) {
    return undefined;
  }
  const { metaAt } = outcome.analysis;
  const override = metaAt
    ? metaOverride(outcome, graded, metaAt)
    : await attributeOverride(outcome, graded);
  if (override) {
    reqParamsStore.get().markConfirmed(scan.endpoint, outcome.param);
  }
  return override;
}

function metaOverride(
  outcome: ProbeOutcome,
  graded: Graded,
  metaAt: NonNullable<ReturnType<typeof metaTagAt>>,
): ReflectedParameter | undefined {
  const found = metaChars(metaAt, graded.allowedChars, outcome.run.probes.literalChars);
  const label = metaLabel(metaAt, found);
  return overridingFinding(outcome.param, label, outcome.baseline.matches, found, graded.grade);
}

async function attributeOverride(
  outcome: ProbeOutcome,
  graded: Graded,
): Promise<ReflectedParameter | undefined> {
  const { scan, baseline } = outcome;
  if (scan.structured || scan.scriptLike) {
    return undefined;
  }
  const attr = await probedAttributeControl(scan, outcome.param, baseline.matches);
  if (!attr) {
    return undefined;
  }
  const label = attributeControlLabel(attr);
  return overridingFinding(outcome.param, label, baseline.matches, [], graded.grade);
}

async function reportedFinding(
  outcome: ProbeOutcome,
  graded: Graded,
): Promise<ReflectedParameter | undefined> {
  if (graded.grade.isConfirmed) {
    return confirmedFinding(outcome, graded);
  }
  return (
    unverifiedJwtFinding(outcome, graded) ??
    (await callbackFinding(outcome)) ??
    unconfirmedFinding(outcome, graded)
  );
}

async function confirmedFinding(
  outcome: ProbeOutcome,
  graded: Graded,
): Promise<ReflectedParameter | undefined> {
  const { scan, baseline } = outcome;
  const { allowedChars, resolvedCtx } = graded;
  const otherContexts = otherContextsOf(outcome.analysis.contextInfo, resolvedCtx);
  const markerCount = await markerCountOf(outcome);
  const reflectionCount =
    markerCount !== undefined && markerCount !== baseline.matches.length ? markerCount : undefined;
  // An aborted scan creates no finding, so it must not dedupe the param either.
  if (scan.sdk.scan.abortReason) {
    return undefined;
  }
  // Reflection confirmed here: dedupe this param by name from now on, so
  // later values are not re-probed now that a finding exists for it.
  reqParamsStore.get().markConfirmed(scan.endpoint, outcome.param);
  return {
    name: outcome.param.key,
    matches: baseline.matches,
    ...(reflectionCount !== undefined ? { reflectionCount } : {}),
    context: resolvedCtx,
    aggressive: allowedChars.length ? allowedChars : undefined,
    source: outcome.param.source,
    value: outcome.param.value,
    confirmed: true,
    severity: graded.grade.severity,
    otherContexts,
    isJsResponse: scan.isJsResponse,
    ...unverifiedJwt(outcome.param),
    ...probeDetails(outcome.run),
  };
}

// What the probes learnt beyond the chars: forms that got through, forms refused, a JS trap,
// and the value kept in front of the probes.
function probeDetails(run: ProbeRun): Partial<ReflectedParameter> {
  const { variants, refusedForms, jsTrap } = run.probes;
  return {
    ...(variants ? { variants } : {}),
    ...(refusedForms ? { refusedForms } : {}),
    ...(jsTrap ? { jsTrap } : {}),
    ...(run.after !== undefined ? { probedAfterValue: run.after } : {}),
  };
}

// Matches stay those of the baseline body, which the snippets index; a unique marker's count
// replaces their number, since the baseline value can also occur where the param never reaches.
async function markerCountOf(outcome: ProbeOutcome): Promise<number | undefined> {
  const { scan, pathCount } = outcome;
  const isPath = outcome.param.source === "Path";
  if (isPath && pathCount) {
    return pathCount.matches.length;
  }
  const countResult =
    (isPath ? undefined : firstBatchCountOf(outcome)) ??
    (await runCountProbe(scan.sdk, scan.request, outcome.param));
  return countResult && countResult.matches.length > 0 ? countResult.matches.length : undefined;
}

// The first probe batch carries a unique leading marker, so its count stands in for a count
// probe, unless the batch changed the response status (a quote raised an error page, say).
function firstBatchCountOf(outcome: ProbeOutcome): ProbeResult["firstBatchCount"] {
  const { firstBatchCount } = outcome.run.probes;
  return firstBatchCount?.code === outcome.scan.baselineCode ? firstBatchCount : undefined;
}

// A claim changed without re-signing came back: the token's signature is not verified.
function unverifiedJwtFinding(
  outcome: ProbeOutcome,
  graded: Graded,
): ReflectedParameter | undefined {
  const { scan, baseline } = outcome;
  const isJwt = outcome.param.wrapping === "jwt";
  if (!outcome.run.probes.reflected || !isJwt || scan.sdk.scan.abortReason) {
    return undefined;
  }
  reqParamsStore.get().markConfirmed(scan.endpoint, outcome.param);
  return {
    name: outcome.param.key,
    matches: baseline.matches,
    context: graded.resolvedCtx,
    source: outcome.param.source,
    value: outcome.param.value,
    confirmed: true,
    severity: "low",
    ...unverifiedJwt(outcome.param),
  };
}

// A callback name with no breakout char: one dotted probe tells whether it is ours (Q20).
async function callbackFinding(outcome: ProbeOutcome): Promise<ReflectedParameter | undefined> {
  const { scan, baseline } = outcome;
  const { sdk } = scan;
  if (!scan.scriptLike || !inCallbackPosition(scan.bodyText, baseline.matches)) {
    return undefined;
  }
  if (sdk.scan.abortReason) {
    return undefined;
  }
  const callback = await probeCallback(sdk, scan.request, outcome.param);
  if (!callback || sdk.scan.abortReason) {
    return undefined;
  }
  reqParamsStore.get().markConfirmed(scan.endpoint, outcome.param);
  return jsonpFinding(outcome.param, baseline.matches, callback.dot);
}

function unconfirmedFinding(outcome: ProbeOutcome, graded: Graded): ReflectedParameter | undefined {
  const { scan, baseline, run } = outcome;
  noteUnconfirmed(scan, outcome.param, outcome.analysis.reflectedIn, run.probes.batchFailed);
  if (!scan.logUnconfirmed || !run.probes.reflected) {
    return undefined;
  }
  scan.sdk.hooks.log(
    `[Reflector++] Logging unconfirmed reflection for "${outcome.param.key}" (probe markers reflected, no dangerous chars confirmed)`,
  );
  return {
    name: outcome.param.key,
    matches: baseline.matches,
    context: graded.resolvedCtx,
    aggressive: undefined,
    source: outcome.param.source,
    value: outcome.param.value,
    confirmed: false,
    severity: "info",
  };
}

// Sources where a value can be kept in front of the probe: the added name or raw query has no
// value of its own, and a request header already carries its prefix when it needs one.
const PREFIXABLE = new Set([
  "URL",
  "Body",
  "Cookie",
  "Path",
  "UrlJson",
  "BodyJson",
  "BodyJsonRaw",
  "UrlB64",
  "BodyB64",
]);

// The value as text: a query, form, cookie or path value is held as sent, percent-encoded, and
// a probe's prefix is encoded again as its source needs.
function valueText(param: RequestParameter): string {
  const value = param.value ?? "";
  if (param.source === "URL" || param.source === "Body") {
    return safeDecodeURIComponent(value.replace(/\+/g, " "));
  }
  const isEncoded = param.source === "Cookie" || param.source === "Path";
  return isEncoded ? safeDecodeURIComponent(value) : value;
}

// A server that takes only values of its own shape (an email, a GUID, a search that must still
// find something) answers probes that replace the value with a fallback page: no marker comes
// back, or fewer copies than the value had. A param whose probes found nothing high is probed
// once more with its value in front of every probe, and the stronger round is kept.
async function probeOrRetry(
  scan: BodyScan,
  param: RequestParameter,
  contextInfo: ContextInfo,
  bestContext: string,
  baselineCount: number,
): Promise<{ probes: ProbeResult; param: RequestParameter; after?: string }> {
  const { sdk, request } = scan;
  const probes = await runProbes(sdk, request, param, contextInfo, bestContext);
  const shouldRetry =
    roundWantsRetry(scan, probes, baselineCount) &&
    PREFIXABLE.has(param.source) &&
    !param.valuePrefix &&
    !sdk.scan.abortReason;
  if (!shouldRetry) {
    return { probes, param };
  }
  sdk.hooks.log(
    `[Reflector++] Probing "${param.key}" again after its value ` +
      `(${probes.reflected ? "fewer copies came back" : "no marker came back"})`,
  );
  const after = valueText(param);
  const prefixed = { ...param, valuePrefix: after };
  const again = await runProbes(sdk, request, prefixed, contextInfo, bestContext);
  return rankOf(scan, again) < rankOf(scan, probes)
    ? { probes: again, param: prefixed, after }
    : { probes, param };
}

// A round found nothing high, and either no marker or fewer copies than the value came back.
function roundWantsRetry(scan: BodyScan, probes: ProbeResult, baselineCount: number): boolean {
  return (
    rankOf(scan, probes) > SEVERITY_ORDER.high &&
    !probes.batchFailed &&
    (!probes.reflected || lostCopies(probes, baselineCount))
  );
}

function lostCopies(probes: ProbeResult, baselineCount: number): boolean {
  return (probes.firstBatchCount?.matches.length ?? 0) < baselineCount;
}

// How strong a probe round is, as the finding it would make is graded (lower is stronger).
function rankOf(scan: BodyScan, probes: ProbeResult): number {
  if (!probes.confirmed) {
    return Infinity;
  }
  const grade = gradeConfirmed(scan, probes.bestContext, [...probes.successfulChars]);
  return grade.isConfirmed ? SEVERITY_ORDER[grade.severity] : Infinity;
}

// The chars a meta finding reports: a raw ";" counts in a CSP even where the attribute
// detector does not take it as a breakout.
function metaChars(
  metaTag: NonNullable<ReturnType<typeof metaTagAt>>,
  allowed: string[],
  literal?: Set<string>,
): string[] {
  return metaTag.kind === "csp" && literal?.has(SEMICOLON) && !allowed.includes(SEMICOLON)
    ? [...allowed, SEMICOLON]
    : allowed;
}

function withExtraPayload(generated: GeneratedPayload, extra: string[]): GeneratedPayload {
  if (extra.length === 0) {
    return generated;
  }
  const add = extra.filter((char) => !generated.payload.includes(char));
  return add.length ? { ...generated, payload: [...generated.payload, ...add] } : generated;
}

// A page with no declared charset (Q13): per param when its escapes came back raw, else once
// per page as a gadget.
function noteCharset(
  scan: BodyScan,
  param: RequestParameter,
  matches: Array<[number, number]>,
  hasEscapes: boolean,
  resolvedCtx: string,
): void {
  if (!hasEscapes && scan.extra.some((result) => result.context === charsetLabel(false, ""))) {
    return;
  }
  const context = charsetLabel(hasEscapes, resolvedCtx);
  scan.extra.push({
    name: param.key,
    matches,
    context,
    source: param.source,
    value: param.value,
    confirmed: true,
    severity: classifySeverity({ confirmed: true, context, allowedChars: [], header: false }),
  });
}

// A value inside a <meta> charset, referrer or CSP tag (Q22), unless the param's own finding
// is worse.
// A finding labelled by where the value sits, unless the param's own finding is more severe
// (a quote that breaks out of the tag).
// The gadget attribute the param's value sits in. A match in the baseline can be chance, a
// short value inside a static attribute ("all" in sandbox="allow-forms"), so the attribute
// counts only when a marker sent in the param lands in that same attribute.
async function probedAttributeControl(
  scan: BodyScan,
  param: RequestParameter,
  baselineMatches: Array<[number, number]>,
): Promise<string | undefined> {
  const attr = attributeControlAt(scan.bodyText, baselineMatches);
  if (!attr) {
    return undefined;
  }
  const count = await runCountProbe(scan.sdk, scan.request, param);
  if (!count || attributeControlAt(count.body, count.matches) !== attr) {
    scan.sdk.hooks.log(
      `[Reflector++] "${param.key}" matched in a ${attr} attribute the probe ` +
        `marker did not reach; not an attribute gadget`,
    );
    return undefined;
  }
  return attr;
}

function overridingFinding(
  param: RequestParameter,
  context: string,
  matches: Array<[number, number]>,
  allowedChars: string[],
  grade: { isConfirmed: boolean; severity: ReturnType<typeof classifySeverity> },
): ReflectedParameter | undefined {
  const severity = classifySeverity({ confirmed: true, context, allowedChars, header: false });
  if (grade.isConfirmed && SEVERITY_ORDER[grade.severity] < SEVERITY_ORDER[severity]) {
    return undefined;
  }
  return {
    name: param.key,
    matches,
    context,
    source: param.source,
    value: param.value,
    confirmed: true,
    severity,
    aggressive: allowedChars.length ? allowedChars : undefined,
  };
}

function unverifiedJwt(param: RequestParameter): { gadget?: "unverified-jwt" } {
  return param.wrapping === "jwt" ? { gadget: "unverified-jwt" } : {};
}

// Counts a value whose probes completed without a confirmed reflection towards the
// param's cap. Incomplete results (a failed batch, an aborted scan) do not count.
function noteUnconfirmed(
  scan: BodyScan,
  param: RequestParameter,
  reflectedIn: string[],
  hasBatchFailed: boolean,
): void {
  if (hasBatchFailed || scan.sdk.scan.abortReason) {
    return;
  }
  if (reqParamsStore.get().recordUnconfirmed(scan.endpoint, param, reflectedIn)) {
    scan.sdk.hooks.log(
      `[Reflector++] "${param.key}" on ${scan.endpoint} capped after ` +
        `${String(UNCONFIRMED_VALUE_CAP)} unconfirmed values in {${reflectedIn.join(", ")}}; ` +
        `not probing new values there until reload`,
    );
  }
}

// Severity for a probe-confirmed reflection, and whether it stays confirmed.
function gradeConfirmed(
  scan: BodyScan,
  resolvedCtx: string,
  allowedChars: string[],
): { isConfirmed: boolean; severity: ReturnType<typeof classifySeverity> } {
  const severity = correctedSeverity(
    scan,
    resolvedCtx,
    classifySeverity({
      confirmed: true,
      allowedChars,
      context: resolvedCtx,
      header: false,
      isJsResponse: scan.isJsResponse,
    }),
  );
  return { isConfirmed: !lacksBreakout(scan, resolvedCtx, severity, allowedChars), severity };
}

// Genuine reflections not executable as-is: a 3xx body (the browser follows the redirect) and
// an RSC flight body are not rendered, so cap at low; <template> content is inert until a
// script clones it, so cap tag injection there at medium.
function correctedSeverity(
  scan: BodyScan,
  resolvedCtx: string,
  severity: ReturnType<typeof classifySeverity>,
): ReturnType<typeof classifySeverity> {
  const { isNonRenderedBody, baselineCode } = scan;
  if (
    (isNonRenderedBody ||
      (baselineCode >= REDIRECT_CODES_START && baselineCode < REDIRECT_CODES_END)) &&
    severity !== "info"
  ) {
    return "low";
  }
  if (/^template html/i.test(resolvedCtx) && (severity === "high" || severity === "critical")) {
    return "medium";
  }
  return severity;
}

// An inert result (scored low, or no non-empty char survived) is unconfirmed in a context that
// needs a breakout char, and in a standalone JS response, which reflects constantly on ad
// traffic (ids, macros), unlike an inline <script>.
function lacksBreakout(
  scan: BodyScan,
  resolvedCtx: string,
  severity: ReturnType<typeof classifySeverity>,
  allowedChars: string[],
): boolean {
  const gateCanonical = toCanonical(resolvedCtx);
  const hasNoBreakoutChar = !allowedChars.some((char) => char.length > 0);
  const isInert = severity === "low" || hasNoBreakoutChar;
  if (isInert && gateCanonical && NEEDS_BREAKOUT.has(gateCanonical)) {
    return true;
  }
  return scan.isJsResponse && isInert;
}

function otherContextsOf(
  contextInfo: ContextInfo,
  resolvedCtx: string,
): Record<string, number> | undefined {
  const otherContexts: Record<string, number> = {};
  const primaryCanonical = toCanonical(resolvedCtx);
  for (const ctx of contextInfo.context) {
    const canonical = toCanonical(ctx);
    if (canonical && canonical !== primaryCanonical) {
      otherContexts[canonical] = (otherContexts[canonical] ?? 0) + 1;
    }
  }
  return Object.keys(otherContexts).length > 0 ? otherContexts : undefined;
}
