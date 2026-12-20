import type { ProbeLimiter } from "#net/probeLimiter";
import type { EngineHooks } from "#core/hooks";
// Probe execution logic extracted from bodyReflection.ts for clarity and testability.
// Handles batching, stability assessment, detection, and successful character harvesting.

import type { HttpRequest, Exchange } from "#core/http";
import { randomValue, findMatches } from "#utils/text";
import { PAREN_FREE_CHARS } from "#core/constants";
import { encodeForSource, mutateParamValue } from "#utils/query";
import { bodyScannable, isEventStream, isXmlContentType } from "#utils/http";
import { allowedDetectionContextsFor, isLiteralContext } from "#utils/contexts";
import { classifySeverity } from "#analysis/scoring";
import { CONTEXT, prettyPrintContext, toCanonical } from "#analysis/contextMap";
import type { EncodingVariant, JsTrap, RequestParameter, SeverityTier, UrlSink } from "#core/types";
import JsonResponseBodyPayloadGenerator from "#payload/jsonResponseBodyPayloadGenerator";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import {
  SseResponseBodyPayloadGenerator,
  XmlResponseBodyPayloadGenerator,
} from "#payload/xmlResponseBodyPayloadGenerator";
import { isJsContentType, nonBlankHeaderValue } from "#utils/http";
import { SCHEME_VARIANT_NAMES, SCHEME_VARIANTS, urlSchemeIsJavascript } from "#utils/scheme";
import {
  hostPositionIn,
  URL_CONTROL_PROBE_SUFFIX,
  type UrlControlPosition,
  urlControlLabel,
  urlControlPosition,
  urlControlSeverity,
} from "#analysis/urlControl";
import {
  ANGULAR_EXPRESSION_CHARS,
  arrivesAs,
  CALL_CHARS,
  decodeJsString,
  isAngularSink,
  type JsSink,
  jsSinkAt,
  jsSinkLabel,
  jsSinkSeverity,
  literalAround,
} from "#analysis/jsSink";
import { cstiFinding, cstiSeverity } from "#analysis/csti";
import { isRefererParam, refererDrops } from "#analysis/delivery";
import {
  alternateInjection,
  alternatesFor,
  alternateText,
  PARSER_UNSAFE_FORMS,
  SCRIPT_CLOSE_FORMS,
  takesAlternates,
} from "#analysis/transforms";
import { CHARSET_ESCAPES } from "#analysis/charsetMeta";
import { getTags } from "#analysis/bodyReflection/context";
import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";
import { isScanAborted, type ScanSdk } from "#core/scan";

const LESS_THAN = "<";
const CONTENT_TYPE_HEADER = "Content-Type";
const DOUBLE_QUOTE = '"';
const SINGLE_QUOTE = "'";
const BACKTICK = "`";
const BACKSLASH = "\\";
const OPEN_PAREN = "(";
const URL_HOST_LABEL = "URL Host";
const HOST_CONTROL = "host";
const JSON_MIME = "application/json";
const NESTED_STRING_TRAP = "NestedString";
const LINE_COMMENT_TRAP = "LineComment";
const SRCDOC_NESTED_ATTR_FLAG = "srcdocNestedAttr:";
const ESCAPED_OUTCOME = "escaped";
const JSON_IN_QUOTE = "jsonInQuote";

// The SDK surface the probe runner uses: logging, and probes sent through the limiter.
type ProbeSdk = Pick<ScanSdk, "hooks" | "options" | "requests" | "state">;

type HtmlPage = InstanceType<typeof ResponseBodyPayloadGenerator>;

// The generator that reads a probe response, chosen by its content type.
type Detector =
  | HtmlPage
  | InstanceType<typeof JsonResponseBodyPayloadGenerator>
  | InstanceType<typeof JsResponseBodyPayloadGenerator>
  | InstanceType<typeof XmlResponseBodyPayloadGenerator>
  | InstanceType<typeof SseResponseBodyPayloadGenerator>;

type Detections = ReturnType<Detector["detect"]>;

interface UrlSinkHit {
  url: string;
  sink: UrlSink;
}

// What the payload generator found around the baseline reflection: the chars to probe, the
// contexts they land in, and the URL attributes holding the value.
interface ProbeContextInfo {
  payload: string[];
  context: string[];
  hostSinks?: UrlSinkHit[];
}

export interface ProbeResult {
  confirmed: boolean;
  reflected: boolean;
  successfulChars: Set<string>;
  bestContext: string;
  // Reflection count of the first batch's leading marker, so a confirmed param does
  // not need a separate count probe. Absent when the first batch got no response.
  firstBatchCount?: CountProbeResult | undefined;
  // A batch got no usable response (send error, timeout, abort), so the result is
  // incomplete and must not count as a clean "tested, not confirmed".
  batchFailed: boolean;
  // Per char that got through only in another form, every such form (gap plan E8).
  variants?: Record<string, EncodingVariant[]>;
  // How many encoded forms made the server refuse the value outright.
  refusedForms?: number;
  // Set when the payload carried the ISO-2022-JP escapes (Q13): whether one came back raw.
  charsetEscapes?: boolean;
  // Every char that came back raw between its markers, in any context.
  literalChars?: Set<string>;
  // The string or comment trapping the value in the chosen handler or javascript: URL.
  jsTrap?: JsTrap;
}

// Long enough that the count marker cannot collide with existing page text.
const COUNT_MARKER_LEN = 12;
// Random text around a probed char or form, so its arrival can be found.
const AFFIX_LEN = 5;
// Each of several markers that split one probe value into parts.
const PART_MARKER_LEN = 6;
// A marker sent alone.
const MARKER_LEN = 8;

export interface CountProbeResult {
  matches: Array<[number, number]>;
  value: string;
  code: number;
  // The probe's response body, which `matches` index into.
  body: string;
}

// String-terminating characters, in priority order. An error-gated reflection
// (input echoed only inside a server error message — e.g. a MariaDB syntax error —
// triggered by a quote) truncates the response to the text AFTER the breaking char,
// so any character probed before it in the shared batch blob is invisible. Probing
// these terminators first means whichever one actually breaks the statement fires the
// error as early as possible, leaving the higher-severity chars (<, >) in the surviving
// window. For a normal reflection the whole blob echoes regardless of order, so this is
// a no-op there.
const BREAKOUT_FIRST = ["\\", "'", '"', "`"];

const SEVERITY_RANK: Record<SeverityTier, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

// HTML-family contexts where a raw tag-opening char is a live reflected XSS.
// A sealed higher-priority context (e.g. a fully-escaped JS string) picked by the
// context ladder must not mask one of these when a breakout char actually survived.
const HTML_FAMILY_CONTEXTS = new Set<string>([
  "html",
  "svgContext",
  "mathContext",
  "rawtextElement",
  "htmlComment",
  "htmlBaseInjection",
]);

// Tie-break order, as display labels, when several live contexts share the top severity:
// plain HTML flow text is the most direct and least ambiguous, so it is preferred over a
// looser rawtext/comment match that may have claimed the same raw "<" occurrence. An
// attribute quote breakout ranks after all of them.
const LIVE_PREFERENCE = [
  "html",
  "svgContext",
  "mathContext",
  "htmlBaseInjection",
  "rawtextElement",
  "htmlComment",
].map((ctx) => prettyPrintContext(ctx) ?? ctx);

// `contextLabel` must be a display label (e.g. "HTML Comment", "Script String (\")"),
// not a raw detection key -- classifySeverity reads the enclosing quote from the label,
// so prettyPrintContext must be applied to raw keys BEFORE calling this, never here
// (re-prettifying a label strips its quote and misreads an inert char as a breakout).
function severityOf(contextLabel: string, chars: Set<string>): SeverityTier {
  return classifySeverity({
    confirmed: true,
    allowedChars: Array.from(chars),
    context: contextLabel,
    header: false,
  });
}

// A quote char inside a JS string with a different delimiter cannot end it; these script
// detections are dropped for it (the char may still count in HTML/attribute contexts).
const QUOTE_CHARS = new Set(["'", '"', "`"]);
const JS_STRING_DETECTIONS = new Set(["jsInQuote", "jsInQuoteEscaped", "js", "jsTemplateLiteral"]);
// Where the browser entity-decodes a value before running it: as JS (on* attributes, a
// javascript: URL), as a document (iframe srcdoc, a data: URL) or as CSS (a style attribute).
const ENTITY_DECODED_CONTEXTS = new Set([
  "eventHandlerAttrInQuote",
  "eventHandlerAttr",
  "srcdocHtmlInQuote",
  "srcdocHtml",
  "jsUri",
  "dataUri",
  "styleAttrInQuote",
  "styleAttr",
  "cssUrl",
]);
// Where the browser percent-decodes a value before running it.
const PERCENT_DECODED_CONTEXTS = new Set(["jsUri", "dataUri"]);

// Script contexts where a lone "<" only matters as the start of "</script". Many
// serializers (Marko, Next.js, serialize-javascript, PHP json_encode) escape the
// "</" sequence (or "/") while leaving a lone "<" and "/" raw, so per-char probes
// see both survive although "</script>" never can.
const SCRIPT_TAG_ESCAPE_CONTEXTS = new Set<string>([
  CONTEXT.JS,
  CONTEXT.JS_IN_QUOTE,
  CONTEXT.JS_TEMPLATE_LITERAL,
  CONTEXT.SCRIPT_DATA_BLOCK,
  CONTEXT.IMPORT_MAP,
  CONTEXT.IMPORT_MAP_STRING,
]);

function needsScriptCloseProbe(bestContext: string, chars: Set<string>): boolean {
  if (!chars.has(LESS_THAN)) {
    return false;
  }
  const canonical = toCanonical(bestContext) ?? bestContext;
  return SCRIPT_TAG_ESCAPE_CONTEXTS.has(canonical);
}

type ComboOutcome = "breakout" | "sealed" | "inconclusive";

// When "\" reflects in a JS string but the enclosing quote does not, test whether
// "\"+quote bypasses the server's escaping (server escapes " to \" but not \, so
// \" -> \\" = breakout). "sealed" means the markers reflected but stayed inside the
// string; "inconclusive" (probe failed / markers absent) must not change the verdict.
async function backslashQuoteCombo(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  quote: string,
): Promise<ComboOutcome> {
  const pre = randomValue(sdk.hooks, AFFIX_LEN);
  const suf = randomValue(sdk.hooks, AFFIX_LEN);
  const probeSpec = request.toSpec();
  mutateParamValue(probeSpec, param, pre + encodeForSource(param, "\\" + quote) + suf, sdk);
  sdk.hooks.log(`[Reflector++] Combo probe \\${quote} for ${param.key}`);
  try {
    const probe = await sdk.requests.send(probeSpec);
    const body: string = probe.response.getBody()?.toText() || "";
    const generator = isJsContentType(probe.response.getHeader(CONTENT_TYPE_HEADER))
      ? new JsResponseBodyPayloadGenerator(body)
      : new ResponseBodyPayloadGenerator(body);
    if (generator instanceof JsResponseBodyPayloadGenerator && body.includes(suf)) {
      await generator.prepare(sdk.hooks);
    }
    return comboVerdict(generator, body, pre, suf);
  } catch (error) {
    sdk.hooks.log(`[Reflector++] Combo probe error: ${String(error)}`);
    return "inconclusive";
  }
}

function comboVerdict(
  generator: InstanceType<
    typeof ResponseBodyPayloadGenerator | typeof JsResponseBodyPayloadGenerator
  >,
  body: string,
  pre: string,
  suf: string,
): ComboOutcome {
  if (generator.isInScriptOutsideString(suf)) {
    return "breakout";
  }
  return body.includes(pre) && body.includes(suf) ? "sealed" : "inconclusive";
}

type ScriptCloseForm = (typeof SCRIPT_CLOSE_FORMS)[number];
type ScriptCloseOutcome = "live" | "escaped" | "inconclusive" | ScriptCloseForm;

// Sends "m0</script>m1</SCRIPT>m2</script >m3</script/>m4": the HTML parser ends a script on
// each, and an escaper that matches only "</script>" misses the others. Returns 'live', the
// first other form that got through, 'escaped', or 'inconclusive' when the probe fails or the
// markers do not reflect at all (e.g. a WAF block), so it never downgrades a finding.
async function scriptCloseOutcome(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<ScriptCloseOutcome> {
  const forms = ["</script>", ...SCRIPT_CLOSE_FORMS.map((entry) => entry.form)];
  const markers = [
    randomValue(sdk.hooks, AFFIX_LEN),
    ...forms.map(() => randomValue(sdk.hooks, AFFIX_LEN)),
  ];
  const probeSpec = request.toSpec();
  const value =
    String(markers[0]) +
    forms.map((form, i) => encodeForSource(param, form) + String(markers[i + 1])).join("");
  mutateParamValue(probeSpec, param, value, sdk);
  sdk.hooks.log(`[Reflector++] Script-close combo probe for ${param.key}`);
  try {
    const probe = await sdk.requests.send(probeSpec);
    const body: string = probe.response.getBody()?.toText() || "";
    function survived(i: number) {
      return body.includes(`${markers[i] ?? ""}${forms[i] ?? ""}${markers[i + 1] ?? ""}`);
    }
    if (survived(0)) {
      return "live";
    }
    const other = SCRIPT_CLOSE_FORMS.find((form, i) => survived(i + 1));
    if (other) {
      return other;
    }
    return markers.every((marker) => body.includes(marker)) ? "escaped" : "inconclusive";
  } catch (error) {
    sdk.hooks.log(
      `[Reflector++] Script-close combo probe error for ${param.key}: ${String(error)}`,
    );
    return "inconclusive";
  }
}

// Scheme targets in priority order: a value that starts an attribute running javascript: on
// load beats one needing a click, which beats a link with no content to click.
const SCHEME_TARGETS = ["auto", "click", "clickHidden"] as const;

// The plain scheme, the variant a scheme finding's other working forms are reported under.
const PLAIN_SCHEME = SCHEME_VARIANTS[0] ?? "javascript:";
type SchemeTarget = (typeof SCHEME_TARGETS)[number];

function schemeTargetOf(ctxArr: string[]): SchemeTarget | undefined {
  return SCHEME_TARGETS.find((target) => ctxArr.includes("schemeTarget:" + target));
}

// Sends each javascript: variant at position 0 of the value, one request each, and returns
// every one the browser would read as a javascript: URL in the probe response, with the
// layer that made it one: the browser when the response holds the variant as sent. When the
// plain scheme works, no other is tried. Stops at a send error: a failed probe is
// inconclusive and must not be counted as filtered.
interface SchemeHit {
  variant: string;
  layer: EncodingVariant["layer"];
}

async function runSchemeLadder(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<SchemeHit[]> {
  const hits: SchemeHit[] = [];
  for (const variant of SCHEME_VARIANTS) {
    const marker = randomValue(sdk.hooks, MARKER_LEN);
    const probeSpec = request.toSpec();
    mutateParamValue(probeSpec, param, encodeForSource(param, variant) + marker, sdk);
    sdk.hooks.log(`[Reflector++] Scheme probe ${JSON.stringify(variant)} for ${param.key}`);
    try {
      const probe = await sdk.requests.send(probeSpec);
      const body: string = probe.response.getBody()?.toText() || "";
      if (new ResponseBodyPayloadGenerator(body).schemeExecutesAt(marker)) {
        const layer = body.includes(variant + marker) ? "browser" : "server";
        hits.push({ variant, layer });
        if (variant === SCHEME_VARIANTS[0]) {
          break;
        }
      }
    } catch (error) {
      sdk.hooks.log(`[Reflector++] Scheme probe error for ${param.key}: ${String(error)}`);
      break;
    }
  }
  return hits;
}

// A value that starts a URL attribute able to run javascript: is probed with the scheme
// ladder (Extended probes). A working variant makes it a JavaScript URI finding when that
// outranks what the character probes found.
async function applySchemeLadder(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  ctxArr: string[],
  state: {
    confirmed: boolean;
    bestContext: string;
    chars: Set<string>;
    schemeForms?: EncodingVariant[];
  },
): Promise<void> {
  const target = schemeTargetOf(ctxArr);
  // A request header never starts with a scheme the attacker chose: a Referer starts with
  // their http(s) origin, and a victim's browser sends no other header they pick.
  if (!target || !sdk.options.extendedProbes || param.source === "Header") {
    return;
  }
  const hits = await runSchemeLadder(sdk, request, param);
  const variant = hits[0]?.variant;
  if (!variant) {
    return;
  }
  const label = schemeLabel(target);
  const rank = SEVERITY_RANK[severityOf(label, new Set([variant]))];
  if (state.confirmed && rank <= SEVERITY_RANK[severityOf(state.bestContext, state.chars)]) {
    return;
  }
  sdk.hooks.log(
    `[Reflector++] ${param.key}: ${JSON.stringify(variant)} runs as javascript: (${target})`,
  );
  adoptFinding(state, label, [variant]);
  noteSchemeForms(state, hits);
}

function schemeLabel(target: SchemeTarget): string {
  return target === "clickHidden" ? "JavaScript URI (hidden link)" : "JavaScript URI";
}

// Every working variant but the plain scheme, as the forms the finding reports.
function noteSchemeForms(state: { schemeForms?: EncodingVariant[] }, hits: SchemeHit[]): void {
  const forms: EncodingVariant[] = [];
  for (const { variant: form, layer } of hits) {
    if (form === SCHEME_VARIANTS[0]) {
      continue;
    }
    forms.push({ form, via: SCHEME_VARIANT_NAMES[form] ?? "scheme", layer });
  }
  if (forms.length) {
    state.schemeForms = forms;
  }
}

// A follow-up probe's result becomes the finding, with its chars.
function adoptFinding(state: Verdict, label: string, chars: Iterable<string>): void {
  state.confirmed = true;
  state.bestContext = label;
  state.chars.clear();
  for (const char of chars) {
    state.chars.add(char);
  }
}

// The finding stays when a follow-up result ranks below it, or ties with it above low.
function keepsFinding(state: Verdict, rank: number): boolean {
  const current = SEVERITY_RANK[severityOf(state.bestContext, state.chars)];
  return state.confirmed && (rank < current || (rank === current && current > SEVERITY_RANK.low));
}

// Contexts whose reflection sits in a URL the browser may load or navigate to.
const URL_SINK_CONTEXTS = [
  "urlAttrInQuote",
  "urlAttr",
  "srcsetUrlInQuote",
  "srcsetUrl",
  "metaRefresh",
];

// Sends `//<marker>.invalid/?` once and returns the strongest URL control it shows in the
// probe response (host beats subdomain/path, then the sink's tier). A send error, or a
// marker that lands only in a query or fragment, gives undefined.
async function runUrlControlProbe(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<string | undefined> {
  const marker = randomValue(sdk.hooks, MARKER_LEN);
  const probeSpec = request.toSpec();
  mutateParamValue(
    probeSpec,
    param,
    encodeForSource(param, "//" + marker + URL_CONTROL_PROBE_SUFFIX),
    sdk,
  );
  sdk.hooks.log(`[Reflector++] URL host probe for ${param.key}`);
  let body: string;
  try {
    const probe = await sdk.requests.send(probeSpec);
    body = probe.response.getBody()?.toText() || "";
  } catch (error) {
    sdk.hooks.log(`[Reflector++] URL host probe error for ${param.key}: ${String(error)}`);
    return undefined;
  }
  const found: Array<{ position: UrlControlPosition; sink: UrlSink }> = [];
  for (const { url, sink } of new ResponseBodyPayloadGenerator(body).urlSinksWith(marker)) {
    const position = urlControlPosition(url, marker);
    if (position) {
      found.push({ position, sink });
    }
  }
  return bestUrlLabel(found);
}

// The highest scoring position, host first on a tie.
function bestUrlLabel(
  found: Array<{ position: UrlControlPosition; sink: UrlSink }>,
): string | undefined {
  let best: { label: string; rank: number } | undefined;
  for (const { position, sink } of found) {
    const label = urlControlLabel(position, sink);
    const rank = SEVERITY_RANK[urlControlSeverity(label)] * 2 + (position === "host" ? 1 : 0);
    if (!best || rank > best.rank) {
      best = { label, rank };
    }
  }
  return best?.label;
}

// Host control in the middle of a URL, with no request (Q4): the baseline has the value in
// the authority of a URL attribute ("//VALUE/app.js", "https://VALUE.cdn.example/"), and the
// first probe's leading marker came back in the authority of the same kind of sink. The
// whole host is host control; part of it scores as a subdomain.
function passiveUrlHost(
  param: RequestParameter,
  contextInfo: ProbeContextInfo,
  firstProbe: Exchange | undefined,
  marker: string | undefined,
): string | undefined {
  const baseline = contextInfo.hostSinks ?? [];
  if (baseline.length === 0 || !firstProbe || !marker) {
    return undefined;
  }
  const body = firstProbe.response.getBody()?.toText() || "";
  const probed = new Set(
    htmlPageOf(firstProbe.response, body)
      .urlSinksWith(marker)
      .filter(({ url }) => hostPositionIn(url, marker))
      .map(({ sink }) => sink),
  );
  return bestUrlLabel(hostControlIn(baseline, param.value ?? "", probed));
}

// The baseline URLs holding `value` in their authority, in a kind of sink the probe reached.
function hostControlIn(
  baseline: UrlSinkHit[],
  value: string,
  probed: Set<UrlSink>,
): Array<{ position: UrlControlPosition; sink: UrlSink }> {
  const found: Array<{ position: UrlControlPosition; sink: UrlSink }> = [];
  for (const { url, sink } of baseline) {
    const position = hostPositionIn(url, value);
    if (position && probed.has(sink)) {
      found.push({ position, sink });
    }
  }
  return found;
}

// A value inside a URL attribute is checked for host control (Q4): passively in the middle
// of a URL, and with Extended probes by a `//marker.invalid/?` probe. A confirmed host,
// subdomain or path position becomes the finding when it outranks the character probes,
// or ties with them at low: a sealed URL attribute alone would be unconfirmed.
async function applyUrlControl(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  ctxArr: string[],
  state: {
    confirmed: boolean;
    bestContext: string;
    chars: Set<string>;
    urlHost: string | undefined;
  },
): Promise<void> {
  if (!URL_SINK_CONTEXTS.some((ctx) => ctxArr.includes(ctx))) {
    return;
  }
  const probed = sdk.options.extendedProbes
    ? await runUrlControlProbe(sdk, request, param)
    : undefined;
  function rankOf(label: string) {
    return (
      SEVERITY_RANK[urlControlSeverity(label)] * 2 + (label.startsWith(URL_HOST_LABEL) ? 1 : 0)
    );
  }
  const label = [probed, state.urlHost]
    .filter((label): label is string => !!label)
    .sort((left, right) => rankOf(right) - rankOf(left))[0];
  if (!label) {
    return;
  }
  if (keepsFinding(state, SEVERITY_RANK[urlControlSeverity(label)])) {
    return;
  }
  sdk.hooks.log(`[Reflector++] ${param.key}: ${label}`);
  state.confirmed = true;
  state.bestContext = label;
  if (label === probed && label.startsWith(URL_HOST_LABEL)) {
    state.chars.clear();
    state.chars.add("//");
  }
}

const JS_STRING_CONTEXTS = ["jsInQuote", "jsTemplateLiteral"];

// Script source of a probe response: the whole body of a JS response, else its inline
// executable scripts.
function scriptsOf(probe: Exchange): string[] {
  const body: string = probe.response.getBody()?.toText() || "";
  if (isJsContentType(probe.response.getHeader(CONTENT_TYPE_HEADER))) {
    return [body];
  }
  return new ResponseBodyPayloadGenerator(body).executableScriptTexts();
}

// Sends `value` once and returns each script that carries `marker`, with the marker's index.
async function scriptsWith(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  value: string,
  marker: string,
): Promise<Array<{ script: string; index: number }> | undefined> {
  const probeSpec = request.toSpec();
  mutateParamValue(probeSpec, param, encodeForSource(param, value), sdk);
  try {
    const probe = await sdk.requests.send(probeSpec);
    return scriptsOf(probe)
      .map((script) => ({ script, index: script.indexOf(marker) }))
      .filter((hit) => hit.index >= 0);
  } catch (error) {
    sdk.hooks.log(`[Reflector++] Script sink probe error for ${param.key}: ${String(error)}`);
    return undefined;
  }
}

// Text between two markers of a probe, e.g. how "<" came back: "<", a JS escape or "&lt;".
function between(text: string, startMarker: string, endMarker: string): string | undefined {
  const i = text.indexOf(startMarker);
  const j = i < 0 ? -1 : text.indexOf(endMarker, i + startMarker.length);
  return j < 0 ? undefined : text.slice(i + startMarker.length, j);
}

// The pre, mid, mid2 and suf markers of a one-request script probe.
function fourPartMarkers(hooks: EngineHooks): [string, string, string, string] {
  return [
    randomValue(hooks, PART_MARKER_LEN),
    randomValue(hooks, PART_MARKER_LEN),
    randomValue(hooks, PART_MARKER_LEN),
    randomValue(hooks, PART_MARKER_LEN),
  ];
}

// Sends pre<mid'mid2"suf once: finds the sink the string feeds and how "<", "'" and '"'
// come back in the script (literal or as a JS escape).
async function runSinkProbe(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<{ sink: JsSink; returned: string[] } | undefined> {
  const [pre, mid, mid2, suf] = fourPartMarkers(sdk.hooks);
  sdk.hooks.log(`[Reflector++] Script sink probe for ${param.key}`);
  const found = await scriptsWith(sdk, request, param, `${pre}<${mid}'${mid2}"${suf}`, pre);
  for (const { script, index } of found ?? []) {
    const sink = jsSinkAt(script, index);
    if (!sink) {
      continue;
    }
    const rest = script.slice(index);
    const returned = [between(rest, pre, mid), between(rest, mid, mid2), between(rest, mid2, suf)];
    return {
      sink,
      returned: returned.filter((form): form is string => form !== undefined && form.length > 0),
    };
  }
  return undefined;
}

// For a URL sink the value starts: the first javascript: variant the runtime string starts
// with, else "host" when //<marker>.invalid/? sets the navigation host.
async function runJsUrlProbes(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<string | undefined> {
  for (const variant of SCHEME_VARIANTS) {
    const marker = randomValue(sdk.hooks, MARKER_LEN);
    const found = await scriptsWith(sdk, request, param, variant + marker, marker);
    if (!found) {
      return undefined;
    }
    const isHit = found.some(({ script, index }) => {
      const lit = literalAround(script, index);
      return lit !== undefined && urlSchemeIsJavascript(decodeJsString(lit.before));
    });
    if (isHit) {
      return variant;
    }
  }
  const marker = randomValue(sdk.hooks, MARKER_LEN);
  const found = await scriptsWith(
    sdk,
    request,
    param,
    "//" + marker + URL_CONTROL_PROBE_SUFFIX,
    marker,
  );
  const hasHost = (found ?? []).some(({ script, index }) => {
    const lit = literalAround(script, index);
    return lit !== undefined && urlControlPosition(decodeJsString(lit.whole), marker) === "host";
  });
  return hasHost ? "host" : undefined;
}

// Sends pre.mid[mid2]suf once: which of ".", "[" and "]" arrive in the script, literal or as a
// JS escape. The character probes do not try them; an AngularJS expression needs them.
async function runAccessProbe(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<string[]> {
  const [pre, mid, mid2, suf] = fourPartMarkers(sdk.hooks);
  sdk.hooks.log(`[Reflector++] AngularJS expression probe for ${param.key}`);
  const found = await scriptsWith(sdk, request, param, `${pre}.${mid}[${mid2}]${suf}`, pre);
  const first = found?.[0];
  if (!first) {
    return [];
  }
  const rest = first.script.slice(first.index);
  const returned = [between(rest, pre, mid), between(rest, mid, mid2), between(rest, mid2, suf)];
  return returned.filter((form): form is string => form !== undefined && form.length > 0);
}

// The chars an AngularJS expression sink is scored on: call parens and braces from the
// character probes, property-access chars from their own probe.
async function angularSinkChars(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  literal: Set<string>,
): Promise<string[]> {
  const access = await runAccessProbe(sdk, request, param);
  const wanted = ["(", ")", "{", "}"].filter((char) => literal.has(char));
  const arrived = access.filter((form) =>
    ANGULAR_EXPRESSION_CHARS.some((char) => arrivesAs([form], char)),
  );
  return [...wanted, ...arrived];
}

// The finding label and evidence for a script string that reaches a sink (Q17).
async function jsSinkFinding(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  probed: { sink: JsSink; returned: string[] },
  literal: Set<string>,
): Promise<{ label: string; chars: string[] }> {
  const { sink, returned } = probed;
  const quotes = quotesBack(returned, sink.quote);
  if (sink.kind === "html") {
    return {
      label: jsSinkLabel(sink),
      chars: [...returned.filter((form) => arrivesAs([form], "<")), ...quotes],
    };
  }
  if (sink.kind === "code" && isAngularSink(sink.name)) {
    const chars = await angularSinkChars(sdk, request, param, literal);
    return { label: jsSinkLabel(sink), chars: [...quotes, ...chars] };
  }
  if (sink.kind === "code") {
    return {
      label: jsSinkLabel(sink),
      chars: [...quotes, ...CALL_CHARS.filter((char) => literal.has(char))],
    };
  }
  const url = sink.atStart ? await runJsUrlProbes(sdk, request, param) : undefined;
  if (url === HOST_CONTROL) {
    return { label: jsSinkLabel(sink, { host: true }), chars: ["//"] };
  }
  return { label: jsSinkLabel(sink), chars: url ? [url] : [] };
}

// The returned chars that arrive as the sink string's own quote.
function quotesBack(returned: string[], quote: JsSink["quote"]): string[] {
  return quote ? returned.filter((form) => arrivesAs([form], quote)) : [];
}

// A script string (Extended probes) is checked for the sink it feeds. A sink result becomes
// the finding when it outranks the character probes, or ties with them at low: an inert
// string that reaches a sink is still worth a gadget.
async function applyJsSink(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  ctxArr: string[],
  state: { confirmed: boolean; bestContext: string; chars: Set<string> },
): Promise<void> {
  if (!sdk.options.extendedProbes || !JS_STRING_CONTEXTS.some((ctx) => ctxArr.includes(ctx))) {
    return;
  }
  const probed = await runSinkProbe(sdk, request, param);
  if (!probed) {
    return;
  }
  const { label, chars } = await jsSinkFinding(sdk, request, param, probed, state.chars);
  if (keepsFinding(state, SEVERITY_RANK[jsSinkSeverity(label, chars)])) {
    return;
  }
  sdk.hooks.log(`[Reflector++] ${param.key}: ${label}`);
  adoptFinding(state, label, chars);
}

// Contexts where a framework may read the value as a template: HTML text, attribute
// values and non-JS script blocks.
const TEMPLATE_CONTEXTS = ["html", "attributeInQuote", "attribute", "scriptDataBlock"];

// Contexts the breakout gate unconfirms when nothing breaks out of them.
const SEALED_WITHOUT_BREAKOUT = new Set<string>([
  CONTEXT.HTML,
  CONTEXT.ATTRIBUTE,
  CONTEXT.ATTRIBUTE_IN_QUOTE,
]);

// Sends p{{a}}b(c<%s once (Q6/Q8/Q21): where it lands, whether "{{ }}", "(", "<" and "<%"
// arrive there, and which framework would read it decide the finding. It replaces the
// character-probe result when it ranks higher, or ties with it at low where that result
// would otherwise be unconfirmed (sealed HTML text or attribute value). The probe can land
// on another occurrence than the character probes, so it never displaces a finding there.
async function applyCsti(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  ctxArr: string[],
  state: { confirmed: boolean; bestContext: string; chars: Set<string> },
): Promise<void> {
  if (!TEMPLATE_CONTEXTS.some((ctx) => ctxArr.includes(ctx))) {
    return;
  }
  const marks = {
    p: randomValue(sdk.hooks, PART_MARKER_LEN),
    a: randomValue(sdk.hooks, PART_MARKER_LEN),
    b: randomValue(sdk.hooks, PART_MARKER_LEN),
    c: randomValue(sdk.hooks, PART_MARKER_LEN),
    s: randomValue(sdk.hooks, PART_MARKER_LEN),
  };
  const probeSpec = request.toSpec();
  mutateParamValue(
    probeSpec,
    param,
    encodeForSource(param, `${marks.p}{{${marks.a}}}${marks.b}(${marks.c}<%${marks.s}`),
    sdk,
  );
  sdk.hooks.log(`[Reflector++] Template probe for ${param.key}`);
  let body: string;
  try {
    const probe = await sdk.requests.send(probeSpec);
    body = probe.response.getBody()?.toText() || "";
  } catch (error) {
    sdk.hooks.log(`[Reflector++] Template probe error for ${param.key}: ${String(error)}`);
    return;
  }
  const page = new ResponseBodyPayloadGenerator(body);
  const found = cstiFinding(page.templateProbeHits(marks), page.pageLibraries());
  if (!found) {
    return;
  }
  if (keepsOverTemplate(state, SEVERITY_RANK[cstiSeverity(found.label)])) {
    return;
  }
  sdk.hooks.log(`[Reflector++] ${param.key}: ${found.label}`);
  adoptFinding(state, found.label, found.chars);
}

// As keepsFinding, but a tie at low goes to the template result where the finding would
// otherwise be unconfirmed (sealed HTML text or attribute value).
function keepsOverTemplate(state: Verdict, rank: number): boolean {
  const current = SEVERITY_RANK[severityOf(state.bestContext, state.chars)];
  const isSealed = SEALED_WITHOUT_BREAKOUT.has(toCanonical(state.bestContext) ?? "");
  return (
    state.confirmed &&
    (rank < current || (rank === current && !(current === SEVERITY_RANK.low && isSealed)))
  );
}

export function orderPayloadBreakoutFirst(payload: string[]): string[] {
  return [...payload].sort((left, right) => {
    const leftIndex = BREAKOUT_FIRST.indexOf(left);
    const rightIndex = BREAKOUT_FIRST.indexOf(right);
    if (leftIndex === rightIndex) {
      return 0;
    } // both absent (-1) or same char: preserve order (stable)
    if (leftIndex === -1) {
      return 1;
    }
    if (rightIndex === -1) {
      return -1;
    }
    return leftIndex - rightIndex;
  });
}

const BATCH = 8;

// `wire` replaces the char as sent (a transformation alternate, `via`); the response is still
// searched for the char itself.
interface Marker {
  ch: string;
  pre: string;
  suf: string;
  wire?: string;
  via?: string;
}

// A marker carrying one form of its char from the transformation catalogue.
interface AlternateMarker extends Marker {
  wire: string;
  via: string;
}

interface SentBatch {
  i: number;
  markers: Marker[];
  outcome: Promise<{ probe: Exchange } | { error: unknown }>;
}

// Sends one probe per batch of up to BATCH chars, each char wrapped in random markers.
// Outcomes are pre-settled so a rejection is never unhandled while earlier batches are
// still being analysed.
function buildBatches(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  orderedPayload: string[],
): SentBatch[] {
  return sendMarkerBatches(
    sdk,
    request,
    param,
    orderedPayload.map((char, j) => ({
      ch: char,
      pre: randomValue(sdk.hooks, j === 0 ? COUNT_MARKER_LEN : AFFIX_LEN),
      suf: randomValue(sdk.hooks, AFFIX_LEN),
    })),
  );
}

function sendMarkerBatches(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  all: Marker[],
  size = BATCH,
): SentBatch[] {
  const out: SentBatch[] = [];
  for (let i = 0; i < all.length; i += size) {
    const markers = all.slice(i, i + size);
    const batch = markers.map((marker) =>
      marker.via ? `${marker.ch} (${marker.via})` : marker.ch,
    );
    const injected = markers
      .map((marker) => marker.pre + (marker.wire ?? encodeForSource(param, marker.ch)) + marker.suf)
      .join("");
    const probeSpec = request.toSpec();
    mutateParamValue(probeSpec, param, injected, sdk);
    sdk.hooks.log(`[Reflector++] Probing ${param.key} with batch [${batch.join(", ")}]`);
    const outcome = sdk.requests.send(probeSpec).then(
      (probe) => ({ probe }),
      (error: unknown) => ({ error }),
    );
    out.push({ i, markers, outcome });
  }
  return out;
}

// Sends one group of markers as a single request.
function sendGroup(target: ProbeTarget, group: Marker[]): SentBatch {
  const [batch] = sendMarkerBatches(target.sdk, target.request, target.param, group, group.length);
  if (!batch) {
    throw new Error("sendGroup: an empty marker group sends no request");
  }
  return batch;
}

interface ProbeState {
  successfulChars: Set<string>;
  // Breakout chars seen live in an HTML-family context or as an attribute's enclosing
  // quote, keyed by that context's display label. Used after probing to escalate past a
  // sealed context the ladder chose first.
  liveElsewhere: Map<string, Set<string>>;
  confirmed: boolean;
  reflected: boolean;
  bestContext: string;
  // Every char whose markers came back around it raw, in any context.
  literalChars: Set<string>;
  // Whether a marker came back in a context bestContext takes, and the chars of those that
  // came back only elsewhere, keyed by detection context. A short value ("test") can match
  // the page where the param never reaches; bestContext, chosen from those matches, is
  // then unproven (see landedContext).
  inChosen: boolean;
  landed: Map<string, Set<string>>;
}

// The detector reading a probe response, built once per response.
const detectors = new WeakMap<object, Detector>();

function detectorFor(probe: Exchange): Detector {
  let detector = detectors.get(probe.response);
  if (!detector) {
    detector = newDetector(probe);
    detectors.set(probe.response, detector);
  }
  return detector;
}

function newDetector(probe: Exchange): Detector {
  const ctHeader = probe.response.getHeader(CONTENT_TYPE_HEADER);
  const probeBody = probe.response.getBody()?.toText() || "";
  const normalizedContentType = nonBlankHeaderValue(ctHeader) ?? "";
  const contentType = normalizedContentType.toLowerCase();
  if (contentType.startsWith(JSON_MIME)) {
    return new JsonResponseBodyPayloadGenerator(probeBody);
  }
  if (isJsContentType(contentType)) {
    return new JsResponseBodyPayloadGenerator(probeBody);
  }
  if (isXmlContentType(contentType)) {
    return new XmlResponseBodyPayloadGenerator(probeBody);
  }
  if (isEventStream(contentType)) {
    return new SseResponseBodyPayloadGenerator(probeBody);
  }
  return htmlPageOf(probe.response, probeBody);
}

// Parsed HTML of each probe response, so the character analysis and the passive URL host
// check read one parse: a large page takes hundreds of milliseconds to parse in QuickJS.
const htmlPages = new WeakMap<object, HtmlPage>();

function htmlPageOf(response: object, body: string): HtmlPage {
  let page = htmlPages.get(response);
  if (!page) {
    page = new ResponseBodyPayloadGenerator(body);
    htmlPages.set(response, page);
  }
  return page;
}

// Waits for a turn of its own to build the probe's detector (a full HTML parse on a page),
// then for another before the analysis, so neither holds the runtime with the other. A
// script detector lexes over turns of its own, when the batch's first marker came back.
async function readyToAnalyse(probe: Exchange, markers: Marker[], sdk: ProbeSdk): Promise<void> {
  await sdk.hooks.yieldToHost();
  if (
    !bodyScannable(
      probe.response.getHeader(CONTENT_TYPE_HEADER),
      probe.response.getHeader("X-Content-Type-Options"),
      sdk.options,
    )
  ) {
    return;
  }
  const detector = detectorFor(probe);
  await sdk.hooks.yieldToHost();
  if (!("prepare" in detector) || !markers[0]) {
    return;
  }
  const body: string = probe.response.getBody()?.toText() || "";
  if (body.includes(markers[0].pre)) {
    await detector.prepare(sdk.hooks);
  }
}

// A char that arrived only encoded is live only where the browser decodes it before running
// it. An HTML entity ("&#039;"): an on* handler, a javascript: or data: URL, srcdoc, or a
// <script> in <svg>. A percent escape ("%27"): a javascript: or data: URL.
function liveEncodedDetections(
  sdk: ProbeSdk,
  detectPg: Detector,
  contextInfo: ProbeContextInfo,
  marker: Marker,
  body: string,
): Detections {
  const hasEntity = body.includes(marker.pre + "&");
  const hasPercent = body.includes(marker.pre + "%");
  if (!hasEntity && !hasPercent) {
    return [];
  }
  const out = detectPg
    .detect(
      { hooks: sdk.hooks },
      { context: contextInfo.context },
      marker.pre,
      marker.ch,
      marker.suf,
    )
    .filter(
      (detection) =>
        (hasEntity && ENTITY_DECODED_CONTEXTS.has(detection.context)) ||
        (hasPercent && PERCENT_DECODED_CONTEXTS.has(detection.context)),
    );
  const svgScript =
    hasEntity && "svgScriptContextOf" in detectPg
      ? detectPg.svgScriptContextOf(marker.pre + marker.ch + marker.suf)
      : undefined;
  if (svgScript) {
    out.push({ char: marker.ch, context: svgScript });
  }
  return out;
}

// Reads one probe response into `state`. Returns the markers whose char arrived literal in
// an accepted or HTML-family context.
// A marker that came back live, and whether the response held its char raw ("server") or the
// form as sent, decoded where it landed ("browser").
interface Hit {
  marker: Marker;
  layer: EncodingVariant["layer"];
}

// The browser decoded a form only when the response holds it as it was sent. A server that
// decoded the form and wrote its own encoding back (%u003B in, %3b out) did the decoding,
// though the browser then decodes that encoding.
function hitLayer(body: string, marker: Marker, isFoundDecoded: boolean): EncodingVariant["layer"] {
  if (isFoundDecoded) {
    return "server";
  }
  if (!marker.via) {
    return "browser";
  }
  const form = alternateText(marker.ch, marker.via);
  return form !== undefined && body.includes(marker.pre + form) ? "browser" : "server";
}

// What the probe responses of a param are read against, and the state they update.
interface ProbeReader {
  sdk: ProbeSdk;
  param: RequestParameter;
  contextInfo: ProbeContextInfo;
  state: ProbeState;
}

// A param's probing once its context is settled: where follow-up probes go, and how read.
interface ProbeRun extends ProbeReader {
  request: HttpRequest;
}

// What one probe response is read with, shared by the per-marker steps.
interface MarkerScan extends ProbeReader {
  detectPg: Detector;
  probeBody: string;
  probeStart: string;
  isSealedInString: boolean;
}

// How a marker came back: the detections of its encoded forms when only those arrived.
interface MarkerReading {
  encodedDetections: Detections | undefined;
  wasFoundDecoded: boolean;
}

// The prefix of a batch's first marker, which every char of the batch follows.
function batchStart(markers: Marker[]): string {
  return markers[0]?.pre ?? "";
}

// The probe's detector, told where the batch's chars start (an HTML page reads it).
function detectorStartingAt(probe: Exchange, probeStart: string): Detector {
  const detectPg = detectorFor(probe);
  if (detectPg instanceof ResponseBodyPayloadGenerator) {
    detectPg.probeStart = probeStart;
  }
  return detectPg;
}

// A JSON-structure value whose batch landed inside a JSON string (an error message that
// quotes it): its chars are string content there, not structure. Checked at the batch
// start, since a raw '"' earlier in the batch puts later markers inside a string.
function landedInJsonString(state: ProbeState, detectPg: Detector, probeStart: string): boolean {
  return (
    /^json structure$/i.test(state.bestContext) &&
    "isOnlyInsideString" in detectPg &&
    detectPg.isOnlyInsideString(probeStart)
  );
}

function analyseProbe(reader: ProbeReader, markers: Marker[], probe: Exchange): Hit[] {
  const ctHeader = probe.response.getHeader(CONTENT_TYPE_HEADER);
  const nosniffHeader = probe.response.getHeader("X-Content-Type-Options");
  if (!bodyScannable(ctHeader, nosniffHeader, reader.sdk.options)) {
    reader.sdk.hooks.log("[Reflector++] Probe response content-type gating failed, skipping batch");
    return [];
  }
  const probeBody: string = probe.response.getBody()?.toText() || "";
  const probeStart = batchStart(markers);
  const detectPg = detectorStartingAt(probe, probeStart);
  const isSealedInString = landedInJsonString(reader.state, detectPg, probeStart);
  if (isSealedInString) {
    reader.sdk.hooks.log(`[Reflector++] ${reader.param.key} probe landed inside a JSON string`);
  }
  const scan: MarkerScan = {
    ...reader,
    detectPg,
    probeBody,
    probeStart,
    isSealedInString,
  };
  const hits: Hit[] = [];
  for (const marker of markers) {
    const hit = analyseMarker(scan, marker);
    if (hit) {
      hits.push(hit);
    }
  }
  return hits;
}

function analyseMarker(scan: MarkerScan, marker: Marker): Hit | undefined {
  const reading = readMarker(scan, marker);
  if (!reading) {
    return undefined;
  }
  const detections = markerDetections(scan, marker, reading.encodedDetections);
  if (detections.length === 0) {
    return undefined;
  }
  return recordHit(scan, marker, detections, reading.wasFoundDecoded);
}

// Notes whether the marker came back at all, and raw. Undefined when it did not, or when its
// char is one that confirms nothing by itself.
function readMarker(scan: MarkerScan, marker: Marker): MarkerReading | undefined {
  const { state, probeBody } = scan;
  // Both needles start with the marker's random prefix: when it is absent, one scan
  // of the body settles both (a scan of a large script is tens of ms in QuickJS).
  if (!probeBody.includes(marker.pre)) {
    return undefined;
  }
  const encodedNeedle = marker.pre + encodeURIComponent(marker.ch) + marker.suf;
  const decodedNeedle = marker.pre + marker.ch + marker.suf;
  const isFoundEncoded = probeBody.includes(encodedNeedle);
  const isFoundDecoded = probeBody.includes(decodedNeedle);
  let encodedDetections: Detections | undefined;
  if (!isFoundDecoded) {
    encodedDetections = liveEncodedDetections(
      scan.sdk,
      scan.detectPg,
      scan.contextInfo,
      marker,
      probeBody,
    );
    if (encodedDetections.length === 0) {
      if (!isFoundEncoded) {
        return undefined;
      }
      encodedDetections = undefined;
    }
  }
  state.reflected = true;
  if (isFoundDecoded) {
    state.literalChars.add(marker.ch);
  }
  // Only whether an escape arrives matters (Q13); it confirms nothing by itself.
  if (CHARSET_ESCAPES.includes(marker.ch) || scan.isSealedInString) {
    return undefined;
  }
  return { encodedDetections, wasFoundDecoded: isFoundDecoded };
}

function markerDetections(
  scan: MarkerScan,
  marker: Marker,
  encodedDetections: Detections | undefined,
): Detections {
  let detections: Detections =
    encodedDetections ??
    scan.detectPg.detect(
      { hooks: scan.sdk.hooks },
      { context: scan.contextInfo.context },
      marker.pre,
      marker.ch,
      marker.suf,
    );
  if (
    QUOTE_CHARS.has(marker.ch) &&
    "isQuoteInertInScript" in scan.detectPg &&
    scan.detectPg.isQuoteInertInScript(scan.probeStart, marker.pre, marker.ch, marker.suf)
  ) {
    scan.sdk.hooks.log(
      `[Reflector++] "${marker.ch}" for ${scan.param.key} sits in a foreign-quote JS string; inert`,
    );
    detections = detections.filter((detection) => !JS_STRING_DETECTIONS.has(detection.context));
  }
  return detections;
}

// Records the marker's detections in the state. A hit when its char arrived literal in an
// accepted or HTML-family context, or ends an attribute value.
function recordHit(
  scan: MarkerScan,
  marker: Marker,
  detections: Detections,
  wasFoundDecoded: boolean,
): Hit | undefined {
  const { state } = scan;
  state.confirmed = true;
  const acceptedCtx = allowedDetectionContextsFor(state.bestContext);
  noteLanding(state, detections, acceptedCtx, marker.ch);
  const isLiteralInContext = detections.some(
    (detection) =>
      isLiteralContext(detection.context) &&
      (acceptedCtx.size === 0 || acceptedCtx.has(detection.context)),
  );
  let isHit = isLiteralInContext;
  if (isLiteralInContext) {
    state.successfulChars.add(marker.ch);
  }
  for (const detection of detections) {
    if (isLiteralContext(detection.context) && HTML_FAMILY_CONTEXTS.has(detection.context)) {
      addLive(state, prettyPrintContext(detection.context) ?? detection.context, marker.ch);
      isHit = true;
    }
  }
  const attrLabel = attributeQuoteBreakout(scan.detectPg, detections, acceptedCtx, marker);
  if (attrLabel) {
    addLive(state, attrLabel, marker.ch);
    isHit = true;
  }
  const hit = isHit
    ? { marker, layer: hitLayer(scan.probeBody, marker, wasFoundDecoded) }
    : undefined;
  preferLiteralContext(state, detections);
  return hit;
}

function preferLiteralContext(state: ProbeState, detections: Detections): void {
  if (/^html$/i.test(state.bestContext) || /^body$/i.test(state.bestContext)) {
    const preferred = detections.find((detection) => isLiteralContext(detection.context));
    if (preferred) {
      state.bestContext = preferred.context;
    }
  }
}

// JS run from an attribute (an on* handler, a javascript: URL) where the value is trapped,
// flagged by the generator as <kind>NestedString:<delim><attrBreaker> or
// <kind>LineComment:<attrBreaker>. Only the string's delimiter (in a comment, a line break)
// gets out; the attribute's breaker (its quote, or a space when unquoted) ends the whole
// attribute. The code-position chars, a bare "\\" and the other quote are trapped. A raw "&"
// is never trapped: the browser decodes "&#39" to a quote and "&#10" to a line break (in a
// javascript: URL, "&#37;0A"). Drops the trapped survivors; false when nothing
// exploitable remains.
const JS_TRAPPED_CHARS = [";", "(", ")", " ", "\\", '"', "'", "//"];
const JS_TRAP = /^(?:eventHandler|jsUri)(NestedString|LineComment):(.*)$/s;

function jsTrapLeavesExploitable(ctxArr: string[], successfulChars: Set<string>): boolean {
  let isGated = false;
  for (const ctx of ctxArr) {
    const trap = jsTrapFlag(ctx);
    if (!trap || (trap.escape !== undefined && successfulChars.has(trap.escape))) {
      continue;
    }
    for (const trapped of JS_TRAPPED_CHARS) {
      if (trapped !== trap.attrBreaker) {
        successfulChars.delete(trapped);
      }
    }
    isGated = true;
  }
  return !isGated || [...successfulChars].some((char) => char.length > 0);
}

// The char that frees the value from a trap flag, and the attribute's breaker.
function jsTrapFlag(
  flag: string,
): { escape: string | undefined; attrBreaker: string | undefined } | undefined {
  const trap = parseTrap(flag);
  if (!trap) {
    return undefined;
  }
  const isInString = trap.kind === NESTED_STRING_TRAP;
  const escape = isInString ? trap.rest[0] : "\n";
  const attrBreaker = isInString ? trap.rest[1] : trap.rest[0];
  return { escape, attrBreaker };
}

// A trap flag's kind (NestedString or LineComment) and the text after its colon.
function parseTrap(flag: string): { kind: string; rest: string } | undefined {
  const trap = typeof flag === "string" ? JS_TRAP.exec(flag) : null;
  if (!trap) {
    return undefined;
  }
  return { kind: trap[1] ?? "", rest: trap[2] ?? "" };
}

// The trap the generator flagged for the chosen context's kind (handler or javascript: URL).
function jsTrapOf(ctxArr: string[], bestContext: string): JsTrap | undefined {
  const kind = jsTrapKindOf(bestContext);
  if (kind === undefined) {
    return undefined;
  }
  for (const ctx of ctxArr) {
    const trap = jsTrapOfFlag(ctx, kind);
    if (trap) {
      return trap;
    }
  }
  return undefined;
}

function jsTrapKindOf(bestContext: string): "jsUri" | "eventHandler" | undefined {
  const canonical = toCanonical(bestContext);
  if (canonical === CONTEXT.JS_URI) {
    return "jsUri";
  }
  if (canonical === CONTEXT.EVENT_HANDLER) {
    return "eventHandler";
  }
  return undefined;
}

function jsTrapOfFlag(flag: string, kind: "jsUri" | "eventHandler"): JsTrap | undefined {
  const trap = parseTrap(flag);
  if (!trap || !flag.startsWith(kind)) {
    return undefined;
  }
  if (trap.kind === LINE_COMMENT_TRAP) {
    return "comment";
  }
  const delim = trap.rest[0];
  if (delim === SINGLE_QUOTE || delim === DOUBLE_QUOTE || delim === BACKTICK) {
    return delim;
  }
  return undefined;
}

// Sends one value with each PAREN_FREE_CHARS char between markers: the chars that arrive in
// the JS of a handler or javascript: URL holding it, as the browser runs that JS.
async function runParenFreeProbe(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<string[]> {
  const first = randomValue(sdk.hooks, PART_MARKER_LEN);
  const marks = [first, ...PAREN_FREE_CHARS.map(() => randomValue(sdk.hooks, PART_MARKER_LEN))];
  const value = first + PAREN_FREE_CHARS.map((char, i) => char + (marks[i + 1] ?? "")).join("");
  const probeSpec = request.toSpec();
  mutateParamValue(probeSpec, param, encodeForSource(param, value), sdk);
  sdk.hooks.log(`[Reflector++] Paren-free call probe for ${param.key}`);
  try {
    const probe = await sdk.requests.send(probeSpec);
    const body: string = probe.response.getBody()?.toText() || "";
    const src = new ResponseBodyPayloadGenerator(body).attributeJsSources(first)[0];
    if (!src) {
      return [];
    }
    return PAREN_FREE_CHARS.filter(
      (char, i) => between(src, marks[i] ?? "", marks[i + 1] ?? "") === char,
    );
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] Paren-free call probe error for ${param.key}: ${String(error)}`);
    return [];
  }
}

// A value trapped in a handler or javascript: URL whose trap breaks but whose call parens
// are blocked: probe what a call without parens needs, and record the trap for reporting.
async function applyJsTrap(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  ctxArr: string[],
  state: { confirmed: boolean; bestContext: string; chars: Set<string> },
): Promise<JsTrap | undefined> {
  const trap = state.confirmed ? jsTrapOf(ctxArr, state.bestContext) : undefined;
  if (!trap) {
    return undefined;
  }
  const escape = trap === "comment" ? "\n" : trap;
  if (state.chars.has(escape) && !state.chars.has(OPEN_PAREN)) {
    for (const char of await runParenFreeProbe(sdk, request, param)) {
      state.chars.add(char);
    }
  }
  return trap;
}

// A srcdoc value in a quoted attribute of the frame's document (flagged by the generator as
// srcdocNestedAttr:<quote>): when that quote got through, it ends the inner attribute, an
// attribute breakout in the frame even where the srcdoc attribute itself holds.
function srcdocNestedLabel(
  ctxArr: string[],
  bestContext: string,
  successfulChars: Set<string>,
): string {
  if (!/^iframe srcdoc/i.test(bestContext)) {
    return bestContext;
  }
  const flag = ctxArr.find(
    (ctx) => typeof ctx === "string" && ctx.startsWith(SRCDOC_NESTED_ATTR_FLAG),
  );
  const quote = flag?.slice("srcdocNestedAttr:".length);
  if (!quote || !successfulChars.has(quote)) {
    return bestContext;
  }
  return `Iframe Srcdoc nested attribute (${quote})`;
}

function addLive(state: ProbeState, label: string, char: string): void {
  addTo(state.liveElsewhere, label, char);
}

function addTo(byLabel: Map<string, Set<string>>, label: string, char: string): void {
  let chars = byLabel.get(label);
  if (!chars) {
    chars = new Set<string>();
    byLabel.set(label, chars);
  }
  chars.add(char);
}

// Where a marker's literal detections came back: in a context bestContext takes, or only
// elsewhere (recorded with the char).
function noteLanding(
  state: ProbeState,
  detections: Detections,
  acceptedCtx: Set<string>,
  char: string,
): void {
  for (const detection of detections) {
    if (!isLiteralContext(detection.context)) {
      continue;
    }
    if (acceptedCtx.size === 0 || acceptedCtx.has(detection.context)) {
      state.inChosen = true;
    } else {
      addTo(state.landed, detection.context, char);
    }
  }
}

// The context the markers came back in, when none came back in the one chosen from the
// baseline: that choice matched the value where the param never reaches. Read as the
// baseline's is, around a marker of letters alone (the batches' test chars mangle the
// markup around theirs): its label, and the contexts the generator finds there.
async function landedContext(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  state: ProbeState,
): Promise<{ label: string; context: string[] } | undefined> {
  if (!landedOnlyElsewhere(state)) {
    return undefined;
  }
  const marker = randomValue(sdk.hooks, COUNT_MARKER_LEN);
  const spec = request.toSpec();
  mutateParamValue(spec, param, marker, sdk);
  let probe: Exchange;
  try {
    probe = await sdk.requests.send(spec);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] Context probe for ${param.key} failed: ${String(error)}`);
    return undefined;
  }
  return landedAt(sdk, probe, marker);
}

// The label and contexts the generator reads around `marker` in a probe response.
function landedAt(
  sdk: ProbeSdk,
  probe: Exchange,
  marker: string,
): { label: string; context: string[] } | undefined {
  const body = probe.response.getBody()?.toText() || "";
  const matches = findMatches(body, marker, true, sdk);
  if (matches.length === 0) {
    return undefined;
  }
  const info = detectorFor(probe).generate(sdk, marker);
  const label = resolveBestContext(matches, body, getTags(body), info);
  return { label, context: info.context };
}

function landedOnlyElsewhere(state: ProbeState): boolean {
  return state.confirmed && !state.inChosen && state.landed.size > 0;
}

// The probe state before any batch was read, with `bestContext` chosen.
function freshState(bestContext: string): ProbeState {
  return {
    successfulChars: new Set<string>(),
    liveElsewhere: new Map(),
    confirmed: false,
    reflected: false,
    bestContext,
    literalChars: new Set(),
    inChosen: false,
    landed: new Map(),
  };
}

// When the markers came back only outside the context chosen from the baseline, reads the
// batches again from a fresh state in the context they did come back in. The contextInfo
// to probe on with: the one given, or with that context's contexts.
async function relocate(
  target: ProbeTarget,
  contextInfo: ProbeContextInfo,
  probed: { state: ProbeState; batches: SentBatch[] },
): Promise<ProbeContextInfo> {
  const { state, batches } = probed;
  const landed = await landedContext(target.sdk, target.request, target.param, state);
  if (!landed) {
    return contextInfo;
  }
  target.sdk.hooks.log(
    `[Reflector++] ${target.param.key} markers came back only in ${landed.label}, ` +
      `not in ${state.bestContext} (a baseline match where the param never reaches)`,
  );
  Object.assign(state, freshState(landed.label));
  const relocated = { ...contextInfo, context: landed.context };
  const reader = { ...target, contextInfo: relocated, state };
  for (const { markers, outcome } of batches) {
    const settled = await outcome;
    if ("error" in settled) {
      continue;
    }
    analyseProbe(reader, markers, settled.probe);
  }
  return relocated;
}

// The label of an attribute breakout the chosen context does not take (a sealed script
// string elsewhere on the page): the quote ended an attribute value, which therefore ends
// with the marker's prefix. The quoted-attribute detection alone accepts a marker anywhere.
function attributeQuoteBreakout(
  detectPg: Detector,
  detections: Detections,
  acceptedCtx: Set<string>,
  marker: Marker,
): string | undefined {
  if (acceptedCtx.size === 0 || acceptedCtx.has(CONTEXT.ATTRIBUTE_IN_QUOTE)) {
    return undefined;
  }
  if (!detections.some((detection) => detection.context === CONTEXT.ATTRIBUTE_IN_QUOTE)) {
    return undefined;
  }
  if (!("quoteEndingAttrAt" in detectPg)) {
    return undefined;
  }
  if (detectPg.quoteEndingAttrAt(marker.pre) !== marker.ch) {
    return undefined;
  }
  return `Tag Attribute (${marker.ch}) Value`;
}

// Whether an ISO-2022-JP escape sent in the normal batch came back raw; undefined when none
// was sent.
function takeCharsetEscapes(state: ProbeState, payload: string[]): boolean | undefined {
  if (!CHARSET_ESCAPES.some((escape) => payload.includes(escape))) {
    return undefined;
  }
  return CHARSET_ESCAPES.some((escape) => state.literalChars.has(escape));
}

function markersIn(probe: Exchange, markers: Marker[]): boolean {
  const body = probe.response.getBody()?.toText() || "";
  return markers.some((marker) => body.includes(marker.pre));
}

const BISECT_SINGLES = 3;

// A group of a refused request re-sent: halves, or one form at a time once three or fewer.
function bisected(group: Marker[]): Marker[][] {
  if (group.length <= BISECT_SINGLES) {
    return group.map((marker) => [marker]);
  }
  const half = Math.ceil(group.length / 2);
  return [group.slice(0, half), group.slice(half)];
}

// A request none of whose markers came back, while a plain marker does: one of its chars or
// forms makes the server refuse the value (a filter's error page), hiding the rest. It is split
// in half and re-sent until groups of three or fewer go one at a time (gap plan E4). Returns
// the markers that came back live, and those refused on their own.
async function bisectBlocked(
  run: ProbeRun,
  blocked: Marker[][],
): Promise<{ live: Hit[]; refused: Marker[] }> {
  const live: Hit[] = [];
  const refused: Marker[] = [];
  const plain: Marker = { ch: "", pre: randomValue(run.sdk.hooks, MARKER_LEN), suf: "" };
  const settled = await sendGroup(run, [plain]).outcome;
  if ("error" in settled || !markersIn(settled.probe, [plain])) {
    return { live, refused };
  }
  run.sdk.hooks.log(
    `[Reflector++] ${run.param.key}: a request was refused; splitting it to find what passes`,
  );
  let pending = blocked.filter((group) => group.length > 1);
  refused.push(...blocked.filter((group) => group.length === 1).flat());
  while (pending.length) {
    const sent = pending.flatMap(bisected).map((group) => sendGroup(run, group));
    pending = [];
    for (const { markers, outcome } of sent) {
      const one = await outcome;
      if ("error" in one) {
        continue;
      }
      await readyToAnalyse(one.probe, markers, run.sdk);
      live.push(...analyseProbe(run, markers, one.probe));
      if (markersIn(one.probe, markers)) {
        continue;
      }
      if (markers.length > 1) {
        pending.push(markers);
      } else {
        refused.push(...markers);
      }
    }
  }
  return { live, refused };
}

// The chars that free a value the generator flagged as trapped: a JS string's delimiter, a
// line break in a // comment, the quote of a srcdoc's inner attribute.
function trapEscapes(ctxArr: string[]): Set<string> {
  const out = new Set<string>();
  for (const ctx of ctxArr) {
    if (typeof ctx !== "string") {
      continue;
    }
    const nested = /^(?:(?:eventHandler|jsUri)NestedString|srcdocNestedAttr):(.)/s.exec(ctx);
    if (nested?.[1] !== undefined) {
      out.add(nested[1]);
    }
    if (/^(?:eventHandler|jsUri)LineComment:/.test(ctx)) {
      out.add("\n");
    }
  }
  return out;
}

// The chars the sweep tries. On a backlogged domain only those that can change the outcome:
// one that would raise the severity, or one that frees a trapped value. The rest only add
// forms to the inventory, and would delay the scans queued behind this one.
function sweepChars(
  limiter: ProbeLimiter,
  request: HttpRequest,
  contextInfo: ProbeContextInfo,
  state: ProbeState,
  payload: string[],
): string[] {
  if (!limiter.isBacklogged(request.getHost())) {
    return payload;
  }
  const escapes = trapEscapes(contextInfo.context);
  const base = SEVERITY_RANK[severityOf(state.bestContext, state.successfulChars)];
  return payload.filter(
    (char) =>
      escapes.has(char) ||
      SEVERITY_RANK[severityOf(state.bestContext, new Set([...state.successfulChars, char]))] >
        base,
  );
}

// Every form of every probed char that did not arrive live (gap plan E5). An unterminated form
// is followed by "-", so the next marker's letters and digits cannot extend it.
function alternateMarkers(
  param: RequestParameter,
  state: ProbeState,
  payload: string[],
  hooks: EngineHooks,
): AlternateMarker[] {
  return payload
    .filter((char) => !state.successfulChars.has(char))
    .flatMap((char) =>
      alternatesFor(char).flatMap((alternate) => {
        const wire = alternateInjection(param, alternate);
        if (wire === undefined) {
          return [];
        }
        const suf = (alternate.unterminated ? "-" : "") + randomValue(hooks, AFFIX_LEN);
        return [{ ch: char, pre: randomValue(hooks, AFFIX_LEN), suf, wire, via: alternate.via }];
      }),
    );
}

// Three requests (gap plan E3): the forms every parser takes, then each form a strict parser
// rejects, alone, so it cannot spoil the value the others ride in.
function alternateRequests(markers: AlternateMarker[]): Marker[][] {
  const unsafe = new Set<string>(PARSER_UNSAFE_FORMS);
  const groups: Marker[][] = [markers.filter((marker) => !unsafe.has(marker.via))];
  for (const form of PARSER_UNSAFE_FORMS) {
    groups.push(markers.filter((marker) => marker.via === form));
  }
  return groups.filter((group) => group.length > 0);
}

interface AlternatesOutcome {
  variants: Record<string, EncodingVariant[]>;
  refused: number;
}

// Second pass (Q14, E2-E5): each char that did not arrive live, in every form of the
// catalogue. Returns, per char that got through, every form that did in catalogue order, and
// how many forms the server refused.
async function runAlternates(
  run: ProbeRun,
  payload: string[],
): Promise<AlternatesOutcome | undefined> {
  if (!sweepsAlternates(run)) {
    return undefined;
  }
  const limiter = run.sdk.state.limiter;
  const chars = sweepChars(limiter, run.request, run.contextInfo, run.state, payload);
  if (chars.length < payload.length) {
    run.sdk.hooks.log(
      `[Reflector++] ${run.param.key}: domain backlogged; sweeping only [${chars.join(", ")}]`,
    );
  }
  const markers = alternateMarkers(run.param, run.state, chars, run.sdk.hooks);
  const live = new Map<Marker, Hit["layer"]>();
  const blocked: Marker[][] = [];
  const sent = alternateRequests(markers).map((group) => sendGroup(run, group));
  for (const { markers: batch, outcome } of sent) {
    const settled = await outcome;
    if ("error" in settled) {
      run.sdk.hooks.log(
        `[Reflector++] Alternate probe error for ${run.param.key}: ${String(settled.error)}`,
      );
      continue;
    }
    await readyToAnalyse(settled.probe, batch, run.sdk);
    noteLive(live, analyseProbe(run, batch, settled.probe));
    if (!markersIn(settled.probe, batch)) {
      blocked.push(batch);
    }
  }
  const split = blocked.length ? await bisectBlocked(run, blocked) : { live: [], refused: [] };
  noteLive(live, split.live);
  const variants = liveVariants(markers, live);
  if (Object.keys(variants).length) {
    run.sdk.hooks.log(`[Reflector++] ${run.param.key} lets through ${JSON.stringify(variants)}`);
  }
  return { variants, refused: split.refused.length };
}

function sweepsAlternates(run: ProbeRun): boolean {
  return run.state.reflected && run.sdk.options.extendedProbes && takesAlternates(run.param);
}

function noteLive(live: Map<Marker, Hit["layer"]>, hits: Hit[]): void {
  for (const hit of hits) {
    live.set(hit.marker, hit.layer);
  }
}

// Per char, every form of it that came back live, in catalogue order.
function liveVariants(
  markers: AlternateMarker[],
  live: Map<Marker, Hit["layer"]>,
): Record<string, EncodingVariant[]> {
  const variants: Record<string, EncodingVariant[]> = {};
  for (const marker of markers) {
    const layer = live.get(marker);
    if (!layer) {
      continue;
    }
    const form = alternateText(marker.ch, marker.via) ?? marker.wire;
    const entries = variants[marker.ch] ?? [];
    entries.push({ form, via: marker.via, layer });
    variants[marker.ch] = entries;
  }
  return variants;
}

// Escalate to a live context when the ladder chose a sealed one. Report the worst breakout
// that actually works: a tag-opening char that survived in HTML text (or SVG/MathML/
// rawtext/comment), or a quote that ends an attribute value, switches the finding to that
// context when it scores higher, so a sealed JS string does not mask live XSS. A tie keeps
// the chosen context: an HTML-text detection is loose and may be a "<" inside an attribute.
function escalateToLive(
  chosen: string,
  chosenChars: Set<string>,
  live: Map<string, Set<string>>,
): { label: string; chars: Set<string> } | undefined {
  const chosenRank = SEVERITY_RANK[severityOf(chosen, chosenChars)];
  let best: { label: string; chars: Set<string>; rank: number; pref: number } | undefined;
  for (const [label, chars] of live) {
    const rank = SEVERITY_RANK[severityOf(label, chars)];
    if (rank <= chosenRank) {
      continue;
    }
    const pref = livePreferenceOf(label);
    if (!best || rank > best.rank || (rank === best.rank && pref < best.pref)) {
      best = { label, chars, rank, pref };
    }
  }
  return best && { label: best.label, chars: best.chars };
}

// Unlisted labels rank after every listed one.
function livePreferenceOf(label: string): number {
  const known = LIVE_PREFERENCE.indexOf(label);
  return known === -1 ? LIVE_PREFERENCE.length : known;
}

// The request a param is probed on, as sent for every follow-up probe.
interface ProbeTarget {
  sdk: ProbeSdk;
  request: HttpRequest;
  param: RequestParameter;
}

// What reading the batches in order found besides the state.
interface BatchReadout {
  firstBatchCount: CountProbeResult | undefined;
  firstProbe: Exchange | undefined;
  hasBatchFailed: boolean;
  blocked: Marker[][];
}

// The finding as the follow-up probes narrow it.
interface Verdict {
  confirmed: boolean;
  bestContext: string;
  chars: Set<string>;
}

// All batches are sent at once (the probe limiter caps how many are in flight), then
// their responses are analysed in batch order so the result does not depend on which
// response arrives first.
async function readBatches(
  target: ProbeTarget,
  contextInfo: ProbeContextInfo,
  state: ProbeState,
  batches: SentBatch[],
): Promise<BatchReadout> {
  const reader = { ...target, contextInfo, state };
  const readout: BatchReadout = {
    firstBatchCount: undefined,
    firstProbe: undefined,
    hasBatchFailed: false,
    blocked: [],
  };
  for (const { i, markers, outcome } of batches) {
    try {
      const settled = await outcome;
      if ("error" in settled) {
        throw settled.error;
      }
      await readyToAnalyse(settled.probe, markers, target.sdk);
      if (i === 0 && markers[0]) {
        readout.firstBatchCount = countMarker(settled.probe, markers[0].pre, target.sdk);
        readout.firstProbe = settled.probe;
      }
      analyseProbe(reader, markers, settled.probe);
      if (markers.length > 1 && !markersIn(settled.probe, markers)) {
        readout.blocked.push(markers);
      }
    } catch (error) {
      readout.hasBatchFailed = true;
      target.sdk.hooks.log(`[Reflector++] Probe error for ${target.param.key}: ${String(error)}`);
    }
  }
  return readout;
}

// A "\" only matters in a quoted JS string if it defeats the quote escaping. Test
// that directly; when the markers reflect but stay sealed, the "\" seen by the
// per-char probe was an escaped (e.g. nested-serialized) copy, not a live one.
async function checkBackslashCombo(target: ProbeTarget, verdict: Verdict): Promise<void> {
  const successfulChars = verdict.chars;
  const enclosingQuote = /\((['"])\)$/.exec(verdict.bestContext)?.[1];
  if (
    verdict.confirmed &&
    enclosingQuote &&
    successfulChars.has(BACKSLASH) &&
    !successfulChars.has(enclosingQuote)
  ) {
    const outcome = await backslashQuoteCombo(
      target.sdk,
      target.request,
      target.param,
      enclosingQuote,
    );
    if (outcome === "breakout") {
      successfulChars.add(enclosingQuote);
    }
    if (outcome === "sealed") {
      successfulChars.delete("\\");
    }
    target.sdk.hooks.log(
      `[Reflector++] Combo \\${enclosingQuote} for ${target.param.key}: ${outcome}`,
    );
  }
}

async function checkScriptClose(
  target: ProbeTarget,
  verdict: Verdict,
  variants: Record<string, EncodingVariant[]>,
): Promise<void> {
  const { bestContext, chars: successfulChars } = verdict;
  const scriptClose =
    verdict.confirmed && needsScriptCloseProbe(bestContext, successfulChars)
      ? await scriptCloseOutcome(target.sdk, target.request, target.param)
      : undefined;
  if (scriptClose === ESCAPED_OUTCOME) {
    // A templating script type renders its body as HTML, where a lone "<" still injects
    // markup: there the escaped "</" only rules out the "</script>" breakout.
    const isTemplate = /\(template\)/i.test(bestContext);
    const dropped = isTemplate ? "/" : "<";
    target.sdk.hooks.log(
      `[Reflector++] "</script>" escaped for ${target.param.key}; dropping "${dropped}"`,
    );
    successfulChars.delete(dropped);
  }
  if (typeof scriptClose === "object") {
    target.sdk.hooks.log(
      `[Reflector++] Only "${scriptClose.form}" breaks out for ${target.param.key}`,
    );
    const close: EncodingVariant = {
      form: scriptClose.form,
      via: scriptClose.via,
      layer: "server",
    };
    variants["<"] = [...(variants["<"] ?? []), close];
  }
}

// In JSON string contexts where quote breakout is impossible (" and \ both escaped),
// structural chars (, } ] :) are trapped and not exploitable.
function jsonStringSealed(ctxArr: string[], successfulChars: Set<string>): boolean {
  const jsonStrCtxs = new Set(["jsonString", "jsonInQuote"]);
  const jsonStructCtxs = new Set(["jsonStructure", "json"]);
  const hasJsonStr = ctxArr.some((ctx: string) => jsonStrCtxs.has(ctx));
  const hasJsonStruct = ctxArr.some((ctx: string) => jsonStructCtxs.has(ctx));
  if (!hasJsonStr || hasJsonStruct) {
    return false;
  }
  const isQuoteBreakable = successfulChars.has(DOUBLE_QUOTE) || successfulChars.has(BACKSLASH);
  const isScriptBreakable = ctxArr.includes(JSON_IN_QUOTE) && successfulChars.has(LESS_THAN);
  return !isQuoteBreakable && !isScriptBreakable;
}

function dropSealedJsonChars(ctxArr: string[], verdict: Verdict): void {
  const successfulChars = verdict.chars;
  if (!jsonStringSealed(ctxArr, successfulChars)) {
    return;
  }
  for (const structChar of [",", "}", "]", ":", "/"]) {
    successfulChars.delete(structChar);
  }
  const hasExploitable = [...successfulChars].some((char) => char.length > 0);
  if (!hasExploitable) {
    verdict.confirmed = false;
  }
}

function narrowJsContext(ctxArr: string[], verdict: Verdict): void {
  if (verdict.confirmed && !jsTrapLeavesExploitable(ctxArr, verdict.chars)) {
    verdict.confirmed = false;
  }
  if (verdict.confirmed) {
    verdict.bestContext = srcdocNestedLabel(ctxArr, verdict.bestContext, verdict.chars);
  }
}

// A Referer carries only what a browser leaves raw in a URL: drop the rest before any
// context is chosen, so a quote that never arrives cannot outrank what does (host control).
function dropRefererChars(
  param: Parameters<typeof isRefererParam>[0],
  verdict: Verdict,
  liveElsewhere: Map<string, Set<string>>,
): void {
  if (!isRefererParam(param)) {
    return;
  }
  for (const set of [verdict.chars, ...liveElsewhere.values()]) {
    for (const char of [...set]) {
      if (refererDrops(char)) {
        set.delete(char);
      }
    }
  }
  if (verdict.chars.size === 0) {
    verdict.confirmed = false;
  }
}

function escalateVerdict(verdict: Verdict, liveElsewhere: Map<string, Set<string>>): void {
  if (!verdict.confirmed) {
    return;
  }
  const escalated = escalateToLive(verdict.bestContext, verdict.chars, liveElsewhere);
  if (escalated) {
    verdict.bestContext = escalated.label;
    verdict.chars.clear();
    for (const char of escalated.chars) {
      verdict.chars.add(char);
    }
  }
}

export async function runProbes(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
  contextInfo: ProbeContextInfo | undefined,
  initialBestContext: string,
): Promise<ProbeResult> {
  const state = freshState(initialBestContext);
  if (!contextInfo || contextInfo.payload.length === 0) {
    return {
      confirmed: false,
      reflected: false,
      successfulChars: state.successfulChars,
      bestContext: initialBestContext,
      batchFailed: false,
    };
  }
  const target = { sdk, request, param };
  const orderedPayload = orderPayloadBreakoutFirst(contextInfo.payload);
  const batches = buildBatches(sdk, request, param, orderedPayload);
  const readout = await readBatches(target, contextInfo, state, batches);
  contextInfo = await relocate(target, contextInfo, { state, batches });
  const run = { ...target, contextInfo, state };
  const { successfulChars, liveElsewhere } = state;
  if (readout.blocked.length) {
    await bisectBlocked(run, readout.blocked);
  }
  const wasCharsetEscapeLive = takeCharsetEscapes(state, orderedPayload);
  const breakoutPayload = orderedPayload.filter((char) => !CHARSET_ESCAPES.includes(char));
  const alternates = readout.hasBatchFailed ? undefined : await runAlternates(run, breakoutPayload);
  const variants = alternateVariantsOf(alternates);
  const verdict: Verdict = {
    confirmed: state.confirmed,
    bestContext: state.bestContext,
    chars: successfulChars,
  };
  const { reflected: wasReflected } = state;
  await checkBackslashCombo(target, verdict);
  await checkScriptClose(target, verdict, variants);
  const ctxArr = contextInfo.context;
  dropSealedJsonChars(ctxArr, verdict);
  narrowJsContext(ctxArr, verdict);
  dropRefererChars(param, verdict, liveElsewhere);
  escalateVerdict(verdict, liveElsewhere);
  const urlHost = passiveUrlHost(param, contextInfo, readout.firstProbe, firstMarkerOf(batches));
  const scheme: Verdict & { urlHost: typeof urlHost; schemeForms?: EncodingVariant[] } = {
    ...verdict,
    urlHost,
  };
  await applySchemeLadder(sdk, request, param, ctxArr, scheme);
  await applyUrlControl(sdk, request, param, ctxArr, scheme);
  await applyJsSink(sdk, request, param, ctxArr, scheme);
  await applyCsti(sdk, request, param, ctxArr, scheme);
  const jsTrap = await applyJsTrap(sdk, request, param, ctxArr, scheme);
  return probeResult({
    reflected: wasReflected,
    successfulChars,
    literalChars: state.literalChars,
    scheme,
    readout,
    variants,
    alternates,
    charsetEscapes: wasCharsetEscapeLive,
    jsTrap,
  });
}

// A copy, which the script-close check may add to.
function alternateVariantsOf(
  alternates: AlternatesOutcome | undefined,
): Record<string, EncodingVariant[]> {
  return { ...alternates?.variants };
}

function firstMarkerOf(batches: SentBatch[]): string | undefined {
  return batches[0]?.markers[0]?.pre;
}

// What runProbes found, as probeResult assembles it.
interface ProbeFindings {
  reflected: boolean;
  successfulChars: Set<string>;
  literalChars: Set<string>;
  scheme: Verdict & { schemeForms?: EncodingVariant[] };
  readout: BatchReadout;
  variants: Record<string, EncodingVariant[]>;
  alternates: AlternatesOutcome | undefined;
  charsetEscapes: boolean | undefined;
  jsTrap: JsTrap | undefined;
}

function probeResult(found: ProbeFindings): ProbeResult {
  const { successfulChars, scheme, readout, alternates, jsTrap } = found;
  const kept = Object.entries(found.variants).filter(([char]) => successfulChars.has(char));
  if (scheme.schemeForms) {
    kept.push([PLAIN_SCHEME, scheme.schemeForms]);
  }
  return {
    confirmed: scheme.confirmed,
    reflected: found.reflected,
    successfulChars,
    bestContext: scheme.bestContext,
    firstBatchCount: readout.firstBatchCount,
    batchFailed: readout.hasBatchFailed,
    literalChars: found.literalChars,
    ...(kept.length ? { variants: Object.fromEntries(kept) } : {}),
    ...(alternates?.refused ? { refusedForms: alternates.refused } : {}),
    ...(found.charsetEscapes !== undefined ? { charsetEscapes: found.charsetEscapes } : {}),
    ...(jsTrap ? { jsTrap } : {}),
  };
}

function countMarker(probe: Exchange, marker: string, sdk: ProbeSdk): CountProbeResult {
  const body = probe.response.getBody()?.toText() || "";
  const matches = findMatches(body, marker, true, sdk);
  return { matches, value: marker, code: probe.response.getCode(), body };
}

export async function runCountProbe(
  sdk: ProbeSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<CountProbeResult | undefined> {
  const marker = randomValue(sdk.hooks, COUNT_MARKER_LEN);
  const probeSpec = request.toSpec();
  mutateParamValue(probeSpec, param, marker, sdk);
  sdk.hooks.log(`[Reflector++] Count probe for "${param.key}" with marker ${marker}`);
  try {
    const probe = await sdk.requests.send(probeSpec);
    const result = countMarker(probe, marker, sdk);
    sdk.hooks.log(`[Reflector++] Count probe found ${String(result.matches.length)} reflection(s)`);
    return result;
  } catch (error) {
    sdk.hooks.log(`[Reflector++] Count probe error for ${param.key}: ${String(error)}`);
    return undefined;
  }
}
