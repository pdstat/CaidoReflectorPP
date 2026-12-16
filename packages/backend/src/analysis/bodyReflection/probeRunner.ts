// Probe execution logic extracted from bodyReflection.ts for clarity and testability.
// Handles batching, stability assessment, detection, and successful character harvesting.

type SDK = any;
import { randomValue, findMatches } from "../../utils/text.js";
import { PAREN_FREE_CHARS } from "../../core/constants.js";
import { encodeForSource, mutateParamValue } from "../../utils/query.js";
import { bodyScannable, isEventStream, isXmlContentType } from "../../utils/http.js";
import { ConfigStore } from "../../stores/configStore.js";
import { allowedDetectionContextsFor, isLiteralContext } from "../../utils/contexts.js";
import { classifySeverity } from "../scoring.js";
import { CONTEXT, prettyPrintContext, toCanonical } from "../contextMap.js";
import type { EncodingVariant, JsTrap, SeverityTier, UrlSink } from "../../core/types.js";
import JsonResponseBodyPayloadGenerator from "../../payload/jsonResponseBodyPayloadGenerator.js";
import JsResponseBodyPayloadGenerator from "../../payload/jsResponseBodyPayloadGenerator.js";
import ResponseBodyPayloadGenerator from "../../payload/responseBodyPayloadGenerator.js";
import { SseResponseBodyPayloadGenerator, XmlResponseBodyPayloadGenerator } from "../../payload/xmlResponseBodyPayloadGenerator.js";
import { isJsContentType } from "../../utils/http.js";
import {
    SCHEME_VARIANT_NAMES, SCHEME_VARIANTS, urlSchemeIsJavascript,
} from "../../utils/scheme.js";
import {
    hostPositionIn, URL_CONTROL_PROBE_SUFFIX, type UrlControlPosition, urlControlLabel,
    urlControlPosition, urlControlSeverity
} from "../urlControl.js";
import {
    ANGULAR_EXPRESSION_CHARS, arrivesAs, CALL_CHARS, decodeJsString, isAngularSink, type JsSink,
    jsSinkAt, jsSinkLabel, jsSinkSeverity, literalAround
} from "../jsSink.js";
import { cstiFinding, cstiSeverity } from "../csti.js";
import { isRefererParam, refererDrops } from "../delivery.js";
import {
    alternateInjection, alternatesFor, alternateText, PARSER_UNSAFE_FORMS, SCRIPT_CLOSE_FORMS,
    takesAlternates,
} from "../transforms.js";
import { CHARSET_ESCAPES } from "../charsetMeta.js";
import { getTags } from "./context.js";
import { resolveBestContext } from "./contextResolution.js";
import { yieldToHost } from "../../utils/schedule.js";
import { isScanAborted, probeLimiter } from "../../net/probeLimiter.js";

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
    info: 0, low: 1, medium: 2, high: 3, critical: 4,
};

// HTML-family contexts where a raw tag-opening char is a live reflected XSS.
// A sealed higher-priority context (e.g. a fully-escaped JS string) picked by the
// context ladder must not mask one of these when a breakout char actually survived.
const HTML_FAMILY_CONTEXTS = new Set<string>([
    "html", "svgContext", "mathContext", "rawtextElement", "htmlComment", "htmlBaseInjection",
]);

// Tie-break order, as display labels, when several live contexts share the top severity:
// plain HTML flow text is the most direct and least ambiguous, so it is preferred over a
// looser rawtext/comment match that may have claimed the same raw "<" occurrence. An
// attribute quote breakout ranks after all of them.
const LIVE_PREFERENCE = [
    "html", "svgContext", "mathContext", "htmlBaseInjection", "rawtextElement", "htmlComment",
].map((c) => prettyPrintContext(c) ?? c);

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
    "eventHandlerAttrInQuote", "eventHandlerAttr", "srcdocHtmlInQuote", "srcdocHtml", "jsUri",
    "dataUri", "styleAttrInQuote", "styleAttr", "cssUrl",
]);
// Where the browser percent-decodes a value before running it.
const PERCENT_DECODED_CONTEXTS = new Set(["jsUri", "dataUri"]);

// Script contexts where a lone "<" only matters as the start of "</script". Many
// serializers (Marko, Next.js, serialize-javascript, PHP json_encode) escape the
// "</" sequence (or "/") while leaving a lone "<" and "/" raw, so per-char probes
// see both survive although "</script>" never can.
const SCRIPT_TAG_ESCAPE_CONTEXTS = new Set<string>([
    CONTEXT.JS, CONTEXT.JS_IN_QUOTE, CONTEXT.JS_TEMPLATE_LITERAL, CONTEXT.SCRIPT_DATA_BLOCK,
    CONTEXT.IMPORT_MAP, CONTEXT.IMPORT_MAP_STRING,
]);

function needsScriptCloseProbe(bestContext: string, chars: Set<string>): boolean {
    if (!chars.has('<')) return false;
    const canonical = toCanonical(bestContext) ?? bestContext;
    return SCRIPT_TAG_ESCAPE_CONTEXTS.has(canonical);
}


type ComboOutcome = 'breakout' | 'sealed' | 'inconclusive';

// When "\" reflects in a JS string but the enclosing quote does not, test whether
// "\"+quote bypasses the server's escaping (server escapes " to \" but not \, so
// \" -> \\" = breakout). "sealed" means the markers reflected but stayed inside the
// string; "inconclusive" (probe failed / markers absent) must not change the verdict.
async function backslashQuoteCombo(
    sdk: SDK, request: any, param: any, quote: string
): Promise<ComboOutcome> {
    const pre = randomValue(5);
    const suf = randomValue(5);
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, pre + encodeForSource(param, '\\' + quote) + suf, sdk);
    sdk.console.log(`[Reflector++] Combo probe \\${quote} for ${param.key}`);
    try {
        const probe = await sdk.requests.send(probeSpec);
        const body: string = probe.response.getBody()?.toText() || '';
        const pg = isJsContentType(probe.response.getHeader('Content-Type'))
            ? new JsResponseBodyPayloadGenerator(body)
            : new ResponseBodyPayloadGenerator(body);
        if (pg instanceof JsResponseBodyPayloadGenerator && body.includes(suf)) await pg.prepare();
        if (pg.isInScriptOutsideString(suf)) return 'breakout';
        return body.includes(pre) && body.includes(suf) ? 'sealed' : 'inconclusive';
    } catch (e) {
        sdk.console.log(`[Reflector++] Combo probe error: ${e}`);
        return 'inconclusive';
    }
}

type ScriptCloseForm = typeof SCRIPT_CLOSE_FORMS[number];
type ScriptCloseOutcome = 'live' | 'escaped' | 'inconclusive' | ScriptCloseForm;

// Sends "m0</script>m1</SCRIPT>m2</script >m3</script/>m4": the HTML parser ends a script on
// each, and an escaper that matches only "</script>" misses the others. Returns 'live', the
// first other form that got through, 'escaped', or 'inconclusive' when the probe fails or the
// markers do not reflect at all (e.g. a WAF block), so it never downgrades a finding.
async function scriptCloseOutcome(sdk: SDK, request: any, param: any): Promise<ScriptCloseOutcome> {
    const forms = ['</script>', ...SCRIPT_CLOSE_FORMS.map((f) => f.form)];
    const markers = [randomValue(5), ...forms.map(() => randomValue(5))];
    const probeSpec: any = request.toSpec();
    const value = markers[0] + forms.map((f, i) => encodeForSource(param, f) + markers[i + 1]).join('');
    mutateParamValue(probeSpec, param, value, sdk);
    sdk.console.log(`[Reflector++] Script-close combo probe for ${param.key}`);
    try {
        const probe = await sdk.requests.send(probeSpec);
        const body: string = probe.response.getBody()?.toText() || '';
        const survived = (i: number) => body.includes(markers[i]! + forms[i]! + markers[i + 1]!);
        if (survived(0)) return 'live';
        const other = SCRIPT_CLOSE_FORMS.find((_, i) => survived(i + 1));
        if (other) return other;
        return markers.every((m) => body.includes(m)) ? 'escaped' : 'inconclusive';
    } catch (e) {
        sdk.console.log(`[Reflector++] Script-close combo probe error for ${param.key}: ${e}`);
        return 'inconclusive';
    }
}

// Scheme targets in priority order: a value that starts an attribute running javascript: on
// load beats one needing a click, which beats a link with no content to click.
const SCHEME_TARGETS = ["auto", "click", "clickHidden"] as const;
type SchemeTarget = typeof SCHEME_TARGETS[number];

function schemeTargetOf(ctxArr: string[]): SchemeTarget | undefined {
    return SCHEME_TARGETS.find((t) => ctxArr.includes("schemeTarget:" + t));
}

// Sends each javascript: variant at position 0 of the value, one request each, and returns
// every one the browser would read as a javascript: URL in the probe response, with the
// layer that made it one: the browser when the response holds the variant as sent. When the
// plain scheme works, no other is tried. Stops at a send error: a failed probe is
// inconclusive and must not be counted as filtered.
interface SchemeHit { variant: string; layer: EncodingVariant["layer"] }

async function runSchemeLadder(sdk: SDK, request: any, param: any): Promise<SchemeHit[]> {
    const hits: SchemeHit[] = [];
    for (const variant of SCHEME_VARIANTS) {
        const marker = randomValue(8);
        const probeSpec: any = request.toSpec();
        mutateParamValue(probeSpec, param, encodeForSource(param, variant) + marker, sdk);
        sdk.console.log(`[Reflector++] Scheme probe ${JSON.stringify(variant)} for ${param.key}`);
        try {
            const probe = await sdk.requests.send(probeSpec);
            const body: string = probe.response.getBody()?.toText() || '';
            if (new ResponseBodyPayloadGenerator(body).schemeExecutesAt(marker)) {
                const layer = body.includes(variant + marker) ? "browser" : "server";
                hits.push({ variant, layer });
                if (variant === SCHEME_VARIANTS[0]) break;
            }
        } catch (e) {
            sdk.console.log(`[Reflector++] Scheme probe error for ${param.key}: ${e}`);
            break;
        }
    }
    return hits;
}

// A value that starts a URL attribute able to run javascript: is probed with the scheme
// ladder (Extended probes). A working variant makes it a JavaScript URI finding when that
// outranks what the character probes found.
async function applySchemeLadder(
    sdk: SDK, request: any, param: any, ctxArr: string[],
    state: {
        confirmed: boolean; bestContext: string; chars: Set<string>;
        schemeForms?: EncodingVariant[];
    }
): Promise<void> {
    const target = schemeTargetOf(ctxArr);
    // A request header never starts with a scheme the attacker chose: a Referer starts with
    // their http(s) origin, and a victim's browser sends no other header they pick.
    if (!target || !ConfigStore.getExtendedProbes() || param.source === 'Header') return;
    const hits = await runSchemeLadder(sdk, request, param);
    const variant = hits[0]?.variant;
    if (!variant) return;
    const label = target === "clickHidden" ? "JavaScript URI (hidden link)" : "JavaScript URI";
    const rank = SEVERITY_RANK[severityOf(label, new Set([variant]))];
    if (state.confirmed && rank <= SEVERITY_RANK[severityOf(state.bestContext, state.chars)]) return;
    sdk.console.log(`[Reflector++] ${param.key}: ${JSON.stringify(variant)} runs as javascript: (${target})`);
    state.confirmed = true;
    state.bestContext = label;
    state.chars.clear();
    state.chars.add(variant);
    const forms: EncodingVariant[] = [];
    for (const { variant: form, layer } of hits) {
        if (form === SCHEME_VARIANTS[0]) continue;
        forms.push({ form, via: SCHEME_VARIANT_NAMES[form] ?? "scheme", layer });
    }
    if (forms.length) state.schemeForms = forms;
}

// Contexts whose reflection sits in a URL the browser may load or navigate to.
const URL_SINK_CONTEXTS = ["urlAttrInQuote", "urlAttr", "srcsetUrlInQuote", "srcsetUrl", "metaRefresh"];

// Sends `//<marker>.invalid/?` once and returns the strongest URL control it shows in the
// probe response (host beats subdomain/path, then the sink's tier). A send error, or a
// marker that lands only in a query or fragment, gives undefined.
async function runUrlControlProbe(sdk: SDK, request: any, param: any): Promise<string | undefined> {
    const marker = randomValue(8);
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, encodeForSource(param, "//" + marker + URL_CONTROL_PROBE_SUFFIX), sdk);
    sdk.console.log(`[Reflector++] URL host probe for ${param.key}`);
    let body: string;
    try {
        const probe = await sdk.requests.send(probeSpec);
        body = probe.response.getBody()?.toText() || '';
    } catch (e) {
        sdk.console.log(`[Reflector++] URL host probe error for ${param.key}: ${e}`);
        return undefined;
    }
    const found: Array<{ position: UrlControlPosition; sink: UrlSink }> = [];
    for (const { url, sink } of new ResponseBodyPayloadGenerator(body).urlSinksWith(marker)) {
        const position = urlControlPosition(url, marker);
        if (position) found.push({ position, sink });
    }
    return bestUrlLabel(found);
}

// The highest scoring position, host first on a tie.
function bestUrlLabel(found: Array<{ position: UrlControlPosition; sink: UrlSink }>): string | undefined {
    let best: { label: string; rank: number } | undefined;
    for (const { position, sink } of found) {
        const label = urlControlLabel(position, sink);
        const rank = SEVERITY_RANK[urlControlSeverity(label)] * 2 + (position === "host" ? 1 : 0);
        if (!best || rank > best.rank) best = { label, rank };
    }
    return best?.label;
}

// Host control in the middle of a URL, with no request (Q4): the baseline has the value in
// the authority of a URL attribute ("//VALUE/app.js", "https://VALUE.cdn.example/"), and the
// first probe's leading marker came back in the authority of the same kind of sink. The
// whole host is host control; part of it scores as a subdomain.
function passiveUrlHost(param: any, contextInfo: any, firstProbe: any, marker: string | undefined): string | undefined {
    const baseline: Array<{ url: string; sink: UrlSink }> = contextInfo?.hostSinks ?? [];
    if (baseline.length === 0 || !firstProbe || !marker) return undefined;
    const body = firstProbe.response.getBody()?.toText() || '';
    const probed = new Set(htmlPageOf(firstProbe.response, body).urlSinksWith(marker)
        .filter(({ url }) => hostPositionIn(url, marker)).map(({ sink }) => sink));
    const found: Array<{ position: UrlControlPosition; sink: UrlSink }> = [];
    for (const { url, sink } of baseline) {
        const position = hostPositionIn(url, param.value);
        if (position && probed.has(sink)) found.push({ position, sink });
    }
    return bestUrlLabel(found);
}

// A value inside a URL attribute is checked for host control (Q4): passively in the middle
// of a URL, and with Extended probes by a `//marker.invalid/?` probe. A confirmed host,
// subdomain or path position becomes the finding when it outranks the character probes,
// or ties with them at low: a sealed URL attribute alone would be unconfirmed.
async function applyUrlControl(
    sdk: SDK, request: any, param: any, ctxArr: string[],
    state: { confirmed: boolean; bestContext: string; chars: Set<string>; urlHost: string | undefined }
): Promise<void> {
    if (!URL_SINK_CONTEXTS.some((c) => ctxArr.includes(c))) return;
    const probed = ConfigStore.getExtendedProbes() ? await runUrlControlProbe(sdk, request, param) : undefined;
    const rankOf = (l: string) => SEVERITY_RANK[urlControlSeverity(l)] * 2 + (l.startsWith("URL Host") ? 1 : 0);
    const label = [probed, state.urlHost].filter((l): l is string => !!l)
        .sort((a, b) => rankOf(b) - rankOf(a))[0];
    if (!label) return;
    const rank = SEVERITY_RANK[urlControlSeverity(label)];
    const current = SEVERITY_RANK[severityOf(state.bestContext, state.chars)];
    if (state.confirmed && (rank < current || (rank === current && current > SEVERITY_RANK.low))) return;
    sdk.console.log(`[Reflector++] ${param.key}: ${label}`);
    state.confirmed = true;
    state.bestContext = label;
    if (label === probed && label.startsWith("URL Host")) {
        state.chars.clear();
        state.chars.add("//");
    }
}

const JS_STRING_CONTEXTS = ["jsInQuote", "jsTemplateLiteral"];

// Script source of a probe response: the whole body of a JS response, else its inline
// executable scripts.
function scriptsOf(probe: any): string[] {
    const body: string = probe.response.getBody()?.toText() || '';
    if (isJsContentType(probe.response.getHeader('Content-Type'))) return [body];
    return new ResponseBodyPayloadGenerator(body).executableScriptTexts();
}

// Sends `value` once and returns each script that carries `marker`, with the marker's index.
async function scriptsWith(
    sdk: SDK, request: any, param: any, value: string, marker: string
): Promise<Array<{ script: string; index: number }> | undefined> {
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, encodeForSource(param, value), sdk);
    try {
        const probe = await sdk.requests.send(probeSpec);
        return scriptsOf(probe)
            .map((script) => ({ script, index: script.indexOf(marker) }))
            .filter((s) => s.index >= 0);
    } catch (e) {
        sdk.console.log(`[Reflector++] Script sink probe error for ${param.key}: ${e}`);
        return undefined;
    }
}

// Text between two markers of a probe, e.g. how "<" came back: "<", a JS escape or "&lt;".
function between(text: string, a: string, b: string): string | undefined {
    const i = text.indexOf(a);
    const j = i < 0 ? -1 : text.indexOf(b, i + a.length);
    return j < 0 ? undefined : text.slice(i + a.length, j);
}

// Sends pre<mid'mid2"suf once: finds the sink the string feeds and how "<", "'" and '"'
// come back in the script (literal or as a JS escape).
async function runSinkProbe(
    sdk: SDK, request: any, param: any
): Promise<{ sink: JsSink; returned: string[] } | undefined> {
    const [pre, mid, mid2, suf] = [randomValue(6), randomValue(6), randomValue(6), randomValue(6)];
    sdk.console.log(`[Reflector++] Script sink probe for ${param.key}`);
    const found = await scriptsWith(sdk, request, param, `${pre}<${mid}'${mid2}"${suf}`, pre);
    for (const { script, index } of found ?? []) {
        const sink = jsSinkAt(script, index);
        if (!sink) continue;
        const rest = script.slice(index);
        const returned = [between(rest, pre, mid), between(rest, mid, mid2), between(rest, mid2, suf)];
        return { sink, returned: returned.filter((r): r is string => r !== undefined && r !== "") };
    }
    return undefined;
}

// For a URL sink the value starts: the first javascript: variant the runtime string starts
// with, else "host" when //<marker>.invalid/? sets the navigation host.
async function runJsUrlProbes(sdk: SDK, request: any, param: any): Promise<string | undefined> {
    for (const variant of SCHEME_VARIANTS) {
        const marker = randomValue(8);
        const found = await scriptsWith(sdk, request, param, variant + marker, marker);
        if (!found) return undefined;
        const hit = found.some(({ script, index }) => {
            const lit = literalAround(script, index);
            return lit !== undefined && urlSchemeIsJavascript(decodeJsString(lit.before));
        });
        if (hit) return variant;
    }
    const marker = randomValue(8);
    const found = await scriptsWith(sdk, request, param, "//" + marker + URL_CONTROL_PROBE_SUFFIX, marker);
    const host = (found ?? []).some(({ script, index }) => {
        const lit = literalAround(script, index);
        return lit !== undefined && urlControlPosition(decodeJsString(lit.whole), marker) === "host";
    });
    return host ? "host" : undefined;
}

// Sends pre.mid[mid2]suf once: which of ".", "[" and "]" arrive in the script, literal or as a
// JS escape. The character probes do not try them; an AngularJS expression needs them.
async function runAccessProbe(sdk: SDK, request: any, param: any): Promise<string[]> {
    const [pre, mid, mid2, suf] = [randomValue(6), randomValue(6), randomValue(6), randomValue(6)];
    sdk.console.log(`[Reflector++] AngularJS expression probe for ${param.key}`);
    const found = await scriptsWith(sdk, request, param, `${pre}.${mid}[${mid2}]${suf}`, pre);
    const first = found?.[0];
    if (!first) return [];
    const rest = first.script.slice(first.index);
    const returned = [between(rest, pre, mid), between(rest, mid, mid2), between(rest, mid2, suf)];
    return returned.filter((r): r is string => r !== undefined && r !== "");
}

// The chars an AngularJS expression sink is scored on: call parens and braces from the
// character probes, property-access chars from their own probe.
async function angularSinkChars(
    sdk: SDK, request: any, param: any, literal: Set<string>
): Promise<string[]> {
    const access = await runAccessProbe(sdk, request, param);
    const wanted = ["(", ")", "{", "}"].filter((c) => literal.has(c));
    const arrived = access.filter((r) => ANGULAR_EXPRESSION_CHARS.some((c) => arrivesAs([r], c)));
    return [...wanted, ...arrived];
}

// The finding label and evidence for a script string that reaches a sink (Q17).
async function jsSinkFinding(
    sdk: SDK, request: any, param: any, sink: JsSink, returned: string[], literal: Set<string>
): Promise<{ label: string; chars: string[] }> {
    const quote = sink.quote;
    const quotes = quote ? returned.filter((r) => arrivesAs([r], quote)) : [];
    if (sink.kind === "html") {
        return { label: jsSinkLabel(sink), chars: [...returned.filter((r) => arrivesAs([r], "<")), ...quotes] };
    }
    if (sink.kind === "code" && isAngularSink(sink.name)) {
        const chars = await angularSinkChars(sdk, request, param, literal);
        return { label: jsSinkLabel(sink), chars: [...quotes, ...chars] };
    }
    if (sink.kind === "code") {
        return { label: jsSinkLabel(sink), chars: [...quotes, ...CALL_CHARS.filter((c) => literal.has(c))] };
    }
    const url = sink.atStart ? await runJsUrlProbes(sdk, request, param) : undefined;
    if (url === "host") return { label: jsSinkLabel(sink, { host: true }), chars: ["//"] };
    return { label: jsSinkLabel(sink), chars: url ? [url] : [] };
}

// A script string (Extended probes) is checked for the sink it feeds. A sink result becomes
// the finding when it outranks the character probes, or ties with them at low: an inert
// string that reaches a sink is still worth a gadget.
async function applyJsSink(
    sdk: SDK, request: any, param: any, ctxArr: string[],
    state: { confirmed: boolean; bestContext: string; chars: Set<string> }
): Promise<void> {
    if (!ConfigStore.getExtendedProbes() || !JS_STRING_CONTEXTS.some((c) => ctxArr.includes(c))) return;
    const probed = await runSinkProbe(sdk, request, param);
    if (!probed) return;
    const { label, chars } = await jsSinkFinding(sdk, request, param, probed.sink, probed.returned, state.chars);
    const rank = SEVERITY_RANK[jsSinkSeverity(label, chars)];
    const current = SEVERITY_RANK[severityOf(state.bestContext, state.chars)];
    if (state.confirmed && (rank < current || (rank === current && current > SEVERITY_RANK.low))) return;
    sdk.console.log(`[Reflector++] ${param.key}: ${label}`);
    state.confirmed = true;
    state.bestContext = label;
    state.chars.clear();
    for (const c of chars) state.chars.add(c);
}

// Contexts where a framework may read the value as a template: HTML text, attribute
// values and non-JS script blocks.
const TEMPLATE_CONTEXTS = ["html", "attributeInQuote", "attribute", "scriptDataBlock"];

// Contexts the breakout gate unconfirms when nothing breaks out of them.
const SEALED_WITHOUT_BREAKOUT = new Set<string>([CONTEXT.HTML, CONTEXT.ATTRIBUTE, CONTEXT.ATTRIBUTE_IN_QUOTE]);

// Sends p{{a}}b(c<%s once (Q6/Q8/Q21): where it lands, whether "{{ }}", "(", "<" and "<%"
// arrive there, and which framework would read it decide the finding. It replaces the
// character-probe result when it ranks higher, or ties with it at low where that result
// would otherwise be unconfirmed (sealed HTML text or attribute value). The probe can land
// on another occurrence than the character probes, so it never displaces a finding there.
async function applyCsti(
    sdk: SDK, request: any, param: any, ctxArr: string[],
    state: { confirmed: boolean; bestContext: string; chars: Set<string> }
): Promise<void> {
    if (!TEMPLATE_CONTEXTS.some((c) => ctxArr.includes(c))) return;
    const m = { p: randomValue(6), a: randomValue(6), b: randomValue(6), c: randomValue(6), s: randomValue(6) };
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, encodeForSource(param, `${m.p}{{${m.a}}}${m.b}(${m.c}<%${m.s}`), sdk);
    sdk.console.log(`[Reflector++] Template probe for ${param.key}`);
    let body: string;
    try {
        const probe = await sdk.requests.send(probeSpec);
        body = probe.response.getBody()?.toText() || '';
    } catch (e) {
        sdk.console.log(`[Reflector++] Template probe error for ${param.key}: ${e}`);
        return;
    }
    const page = new ResponseBodyPayloadGenerator(body);
    const found = cstiFinding(page.templateProbeHits(m), page.pageLibraries());
    if (!found) return;
    const rank = SEVERITY_RANK[cstiSeverity(found.label)];
    const current = SEVERITY_RANK[severityOf(state.bestContext, state.chars)];
    const sealed = SEALED_WITHOUT_BREAKOUT.has(toCanonical(state.bestContext) ?? "");
    if (state.confirmed && (rank < current || (rank === current && !(current === SEVERITY_RANK.low && sealed)))) return;
    sdk.console.log(`[Reflector++] ${param.key}: ${found.label}`);
    state.confirmed = true;
    state.bestContext = found.label;
    state.chars.clear();
    for (const c of found.chars) state.chars.add(c);
}

export function orderPayloadBreakoutFirst(payload: string[]): string[] {
    return [...payload].sort((a, b) => {
        const ia = BREAKOUT_FIRST.indexOf(a);
        const ib = BREAKOUT_FIRST.indexOf(b);
        if (ia === ib) return 0; // both absent (-1) or same char: preserve order (stable)
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
    });
}

const BATCH = 8;

// `wire` replaces the char as sent (a transformation alternate, `via`); the response is still
// searched for the char itself.
interface Marker { ch: string; pre: string; suf: string; wire?: string; via?: string }

interface SentBatch {
    i: number;
    markers: Marker[];
    outcome: Promise<{ probe: any } | { error: unknown }>;
}

// Sends one probe per batch of up to BATCH chars, each char wrapped in random markers.
// Outcomes are pre-settled so a rejection is never unhandled while earlier batches are
// still being analysed.
function buildBatches(sdk: SDK, request: any, param: any, orderedPayload: string[]): SentBatch[] {
    return sendMarkerBatches(sdk, request, param, orderedPayload.map((ch, j) => ({
        ch,
        pre: randomValue(j === 0 ? COUNT_MARKER_LEN : 5),
        suf: randomValue(5),
    })));
}

function sendMarkerBatches(sdk: SDK, request: any, param: any, all: Marker[], size = BATCH): SentBatch[] {
    const out: SentBatch[] = [];
    for (let i = 0; i < all.length; i += size) {
        const markers = all.slice(i, i + size);
        const batch = markers.map((m) => m.via ? `${m.ch} (${m.via})` : m.ch);
        const injected = markers.map((m) => m.pre + (m.wire ?? encodeForSource(param, m.ch)) + m.suf).join("");
        const probeSpec: any = request.toSpec();
        mutateParamValue(probeSpec, param, injected, sdk as any);
        sdk.console.log(`[Reflector++] Probing ${param.key} with batch [${batch.join(', ')}]`);
        const outcome = (sdk as any).requests.send(probeSpec).then(
            (probe: any) => ({ probe }),
            (error: unknown) => ({ error }),
        );
        out.push({ i, markers, outcome });
    }
    return out;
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
const detectors = new WeakMap<object, any>();

function detectorFor(probe: any): any {
    let detector = detectors.get(probe.response);
    if (!detector) {
        detector = newDetector(probe);
        detectors.set(probe.response, detector);
    }
    return detector;
}

function newDetector(probe: any): any {
    const ctHeader = probe.response.getHeader('Content-Type');
    const probeBody = probe.response.getBody()?.toText() || '';
    const normalizedContentType = Array.isArray(ctHeader)
        ? ctHeader.find((value) => value && value.trim() !== "")
        : typeof ctHeader === "string" && ctHeader.trim() !== "" ? ctHeader : "";
    const contentType = normalizedContentType.toLowerCase();
    if (contentType.startsWith("application/json")) return new JsonResponseBodyPayloadGenerator(probeBody);
    if (isJsContentType(contentType)) return new JsResponseBodyPayloadGenerator(probeBody);
    if (isXmlContentType(contentType)) return new XmlResponseBodyPayloadGenerator(probeBody);
    if (isEventStream(contentType)) return new SseResponseBodyPayloadGenerator(probeBody);
    return htmlPageOf(probe.response, probeBody);
}

// Parsed HTML of each probe response, so the character analysis and the passive URL host
// check read one parse: a large page takes hundreds of milliseconds to parse in QuickJS.
const htmlPages = new WeakMap<object, InstanceType<typeof ResponseBodyPayloadGenerator>>();

function htmlPageOf(response: object, body: string): InstanceType<typeof ResponseBodyPayloadGenerator> {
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
async function readyToAnalyse(probe: any, markers: Marker[]): Promise<void> {
    await yieldToHost();
    if (!bodyScannable(probe.response.getHeader('Content-Type'), probe.response.getHeader('X-Content-Type-Options'))) return;
    const detector = detectorFor(probe);
    await yieldToHost();
    if (typeof detector.prepare !== 'function' || !markers[0]) return;
    const body: string = probe.response.getBody()?.toText() || '';
    if (body.includes(markers[0].pre)) await detector.prepare();
}

// A char that arrived only encoded is live only where the browser decodes it before running
// it. An HTML entity ("&#039;"): an on* handler, a javascript: or data: URL, srcdoc, or a
// <script> in <svg>. A percent escape ("%27"): a javascript: or data: URL.
function liveEncodedDetections(sdk: SDK, detectPg: any, contextInfo: any, m: Marker, body: string): any[] {
    const entity = body.includes(m.pre + '&');
    const percent = body.includes(m.pre + '%');
    if (!entity && !percent) return [];
    const out = detectPg.detect({ console: (sdk as any).console }, { context: contextInfo.context }, m.pre, m.ch, m.suf)
        .filter((d: any) => (entity && ENTITY_DECODED_CONTEXTS.has(d.context))
            || (percent && PERCENT_DECODED_CONTEXTS.has(d.context)));
    const svgScript = entity && typeof detectPg.svgScriptContextOf === 'function'
        ? detectPg.svgScriptContextOf(m.pre + m.ch + m.suf) : undefined;
    if (svgScript) out.push({ char: m.ch, context: svgScript });
    return out;
}

// Reads one probe response into `state`. Returns the markers whose char arrived literal in
// an accepted or HTML-family context.
// A marker that came back live, and whether the response held its char raw ("server") or the
// form as sent, decoded where it landed ("browser").
interface Hit { marker: Marker; layer: EncodingVariant["layer"] }

// The browser decoded a form only when the response holds it as it was sent. A server that
// decoded the form and wrote its own encoding back (%u003B in, %3b out) did the decoding,
// though the browser then decodes that encoding.
function hitLayer(body: string, m: Marker, foundDecoded: boolean): EncodingVariant["layer"] {
    if (foundDecoded) return "server";
    if (!m.via) return "browser";
    const form = alternateText(m.ch, m.via);
    return form !== undefined && body.includes(m.pre + form) ? "browser" : "server";
}

function analyseProbe(
    sdk: SDK, param: any, contextInfo: any, state: ProbeState, markers: Marker[], probe: any
): Hit[] {
    const ctHeader = probe.response.getHeader('Content-Type');
    const nosniffHeader = probe.response.getHeader('X-Content-Type-Options');
    if (!bodyScannable(ctHeader, nosniffHeader)) {
        sdk.console.log('[Reflector++] Probe response content-type gating failed, skipping batch');
        return [];
    }
    const probeBody = probe.response.getBody()?.toText() || '';
    const detectPg = detectorFor(probe);
    detectPg.probeStart = markers[0]!.pre;
    // A JSON-structure value whose batch landed inside a JSON string (an error message that
    // quotes it): its chars are string content there, not structure. Checked at the batch
    // start, since a raw '"' earlier in the batch puts later markers inside a string.
    const sealedInString = /^json structure$/i.test(state.bestContext)
        && typeof detectPg.isOnlyInsideString === 'function'
        && detectPg.isOnlyInsideString(markers[0]!.pre);
    if (sealedInString) {
        sdk.console.log(`[Reflector++] ${param.key} probe landed inside a JSON string`);
    }
    const hits: Hit[] = [];
    for (const m of markers) {
        // Both needles start with the marker's random prefix: when it is absent, one scan
        // of the body settles both (a scan of a large script is tens of ms in QuickJS).
        if (!probeBody.includes(m.pre)) continue;
        const encodedNeedle = m.pre + encodeURIComponent(m.ch) + m.suf;
        const decodedNeedle = m.pre + m.ch + m.suf;
        const foundEncoded = probeBody.includes(encodedNeedle);
        const foundDecoded = probeBody.includes(decodedNeedle);
        let encodedDetections: any[] | undefined;
        if (!foundDecoded) {
            encodedDetections = liveEncodedDetections(sdk, detectPg, contextInfo, m, probeBody);
            if (encodedDetections.length === 0) {
                if (!foundEncoded) continue;
                encodedDetections = undefined;
            }
        }
        state.reflected = true;
        if (foundDecoded) state.literalChars.add(m.ch);
        // Only whether an escape arrives matters (Q13); it confirms nothing by itself.
        if (CHARSET_ESCAPES.includes(m.ch) || sealedInString) continue;
        let detections = encodedDetections
            ?? detectPg.detect({ console: (sdk as any).console }, { context: contextInfo.context }, m.pre, m.ch, m.suf);
        if (QUOTE_CHARS.has(m.ch) && typeof detectPg.isQuoteInertInScript === 'function'
            && detectPg.isQuoteInertInScript(markers[0]!.pre, m.pre, m.ch, m.suf)) {
            sdk.console.log(`[Reflector++] "${m.ch}" for ${param.key} sits in a foreign-quote JS string; inert`);
            detections = detections.filter((d: any) => !JS_STRING_DETECTIONS.has(d.context));
        }
        if (detections.length === 0) continue;
        state.confirmed = true;
        const acceptedCtx = allowedDetectionContextsFor(state.bestContext);
        noteLanding(state, detections, acceptedCtx, m.ch);
        const literalInContext = detections.some((d: any) => isLiteralContext(d.context) && (acceptedCtx.size === 0 || acceptedCtx.has(d.context)));
        let hit = literalInContext;
        if (literalInContext) state.successfulChars.add(m.ch);
        for (const d of detections) {
            if (isLiteralContext(d.context) && HTML_FAMILY_CONTEXTS.has(d.context)) {
                addLive(state, prettyPrintContext(d.context) ?? d.context, m.ch);
                hit = true;
            }
        }
        const attrLabel = attributeQuoteBreakout(detectPg, detections, acceptedCtx, m);
        if (attrLabel) {
            addLive(state, attrLabel, m.ch);
            hit = true;
        }
        if (hit) hits.push({ marker: m, layer: hitLayer(probeBody, m, foundDecoded) });
        if (/^html$/i.test(state.bestContext) || /^body$/i.test(state.bestContext)) {
            const preferred = detections.find((d: any) => isLiteralContext(d.context));
            if (preferred) state.bestContext = preferred.context;
        }
    }
    return hits;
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
    let gated = false;
    for (const c of ctxArr) {
        const trap = typeof c === "string" ? JS_TRAP.exec(c) : null;
        if (!trap) continue;
        const inString = trap[1] === "NestedString";
        const escape = inString ? trap[2]![0]! : "\n";
        const attrBreaker = inString ? trap[2]![1] : trap[2]![0];
        if (successfulChars.has(escape)) continue;
        for (const sc of JS_TRAPPED_CHARS) {
            if (sc !== attrBreaker) successfulChars.delete(sc);
        }
        gated = true;
    }
    return !gated || [...successfulChars].some(c => c !== "");
}

// The trap the generator flagged for the chosen context's kind (handler or javascript: URL).
function jsTrapOf(ctxArr: string[], bestContext: string): JsTrap | undefined {
    const canonical = toCanonical(bestContext);
    const kind = canonical === CONTEXT.JS_URI ? "jsUri"
        : canonical === CONTEXT.EVENT_HANDLER ? "eventHandler" : undefined;
    if (!kind) return undefined;
    for (const c of ctxArr) {
        const trap = typeof c === "string" ? JS_TRAP.exec(c) : null;
        if (!trap || !c.startsWith(kind)) continue;
        if (trap[1] === "LineComment") return "comment";
        const delim = trap[2]![0];
        if (delim === "'" || delim === '"' || delim === "`") return delim;
    }
    return undefined;
}

// Sends one value with each PAREN_FREE_CHARS char between markers: the chars that arrive in
// the JS of a handler or javascript: URL holding it, as the browser runs that JS.
async function runParenFreeProbe(sdk: SDK, request: any, param: any): Promise<string[]> {
    const marks = PAREN_FREE_CHARS.map(() => randomValue(6));
    marks.push(randomValue(6));
    const value = marks[0] + PAREN_FREE_CHARS.map((c, i) => c + marks[i + 1]).join("");
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, encodeForSource(param, value), sdk);
    sdk.console.log(`[Reflector++] Paren-free call probe for ${param.key}`);
    try {
        const probe = await sdk.requests.send(probeSpec);
        const body: string = probe.response.getBody()?.toText() || '';
        const src = new ResponseBodyPayloadGenerator(body).attributeJsSources(marks[0]!)[0];
        if (!src) return [];
        return PAREN_FREE_CHARS.filter((c, i) => between(src, marks[i]!, marks[i + 1]!) === c);
    } catch (e) {
        if (isScanAborted(e)) throw e;
        sdk.console.log(`[Reflector++] Paren-free call probe error for ${param.key}: ${e}`);
        return [];
    }
}

// A value trapped in a handler or javascript: URL whose trap breaks but whose call parens
// are blocked: probe what a call without parens needs, and record the trap for reporting.
async function applyJsTrap(
    sdk: SDK, request: any, param: any, ctxArr: string[],
    state: { confirmed: boolean; bestContext: string; chars: Set<string> }
): Promise<JsTrap | undefined> {
    const trap = state.confirmed ? jsTrapOf(ctxArr, state.bestContext) : undefined;
    if (!trap) return undefined;
    const escape = trap === "comment" ? "\n" : trap;
    if (state.chars.has(escape) && !state.chars.has("(")) {
        for (const c of await runParenFreeProbe(sdk, request, param)) state.chars.add(c);
    }
    return trap;
}

// A srcdoc value in a quoted attribute of the frame's document (flagged by the generator as
// srcdocNestedAttr:<quote>): when that quote got through, it ends the inner attribute, an
// attribute breakout in the frame even where the srcdoc attribute itself holds.
function srcdocNestedLabel(ctxArr: string[], bestContext: string, successfulChars: Set<string>): string {
    if (!/^iframe srcdoc/i.test(bestContext)) return bestContext;
    const flag = ctxArr.find((c) => typeof c === "string" && c.startsWith("srcdocNestedAttr:"));
    const quote = flag?.slice("srcdocNestedAttr:".length);
    if (!quote || !successfulChars.has(quote)) return bestContext;
    return `Iframe Srcdoc nested attribute (${quote})`;
}

function addLive(state: ProbeState, label: string, ch: string): void {
    addTo(state.liveElsewhere, label, ch);
}

function addTo(byLabel: Map<string, Set<string>>, label: string, ch: string): void {
    let chars = byLabel.get(label);
    if (!chars) { chars = new Set<string>(); byLabel.set(label, chars); }
    chars.add(ch);
}

// Where a marker's literal detections came back: in a context bestContext takes, or only
// elsewhere (recorded with the char).
function noteLanding(
    state: ProbeState, detections: any[], acceptedCtx: Set<string>, ch: string
): void {
    for (const d of detections) {
        if (!isLiteralContext(d.context)) continue;
        if (acceptedCtx.size === 0 || acceptedCtx.has(d.context)) state.inChosen = true;
        else addTo(state.landed, d.context, ch);
    }
}

// The context the markers came back in, when none came back in the one chosen from the
// baseline: that choice matched the value where the param never reaches. Read as the
// baseline's is, around a marker of letters alone (the batches' test chars mangle the
// markup around theirs): its label, and the contexts the generator finds there.
async function landedContext(
    sdk: SDK, request: any, param: any, state: ProbeState
): Promise<{ label: string; context: string[] } | undefined> {
    if (!state.confirmed || state.inChosen || state.landed.size === 0) return undefined;
    const marker = randomValue(COUNT_MARKER_LEN);
    const spec: any = request.toSpec();
    mutateParamValue(spec, param, marker, sdk as any);
    let probe: any;
    try {
        probe = await (sdk as any).requests.send(spec);
    } catch (e) {
        if (isScanAborted(e)) throw e;
        sdk.console.log(`[Reflector++] Context probe for ${param.key} failed: ${e}`);
        return undefined;
    }
    const body = probe.response.getBody()?.toText() || '';
    const matches = findMatches(body, marker, true, sdk);
    if (matches.length === 0) return undefined;
    const info = detectorFor(probe).generate?.(sdk, marker);
    const label = resolveBestContext(matches, body, getTags(body), info);
    return { label, context: info?.context ?? [] };
}

// The probe state before any batch was read, with `bestContext` chosen.
function freshState(bestContext: string): ProbeState {
    return {
        successfulChars: new Set<string>(), liveElsewhere: new Map(),
        confirmed: false, reflected: false, bestContext, literalChars: new Set(),
        inChosen: false, landed: new Map(),
    };
}

// When the markers came back only outside the context chosen from the baseline, reads the
// batches again from a fresh state in the context they did come back in. The contextInfo
// to probe on with: the one given, or with that context's contexts.
async function relocate(
    sdk: SDK, request: any, param: any, contextInfo: any,
    probed: { state: ProbeState; batches: SentBatch[] },
): Promise<any> {
    const { state, batches } = probed;
    const landed = await landedContext(sdk, request, param, state);
    if (!landed) return contextInfo;
    sdk.console.log(`[Reflector++] ${param.key} markers came back only in ${landed.label}, `
        + `not in ${state.bestContext} (a baseline match where the param never reaches)`);
    Object.assign(state, freshState(landed.label));
    const relocated = { ...contextInfo, context: landed.context };
    for (const { markers, outcome } of batches) {
        const settled = await outcome;
        if ('error' in settled) continue;
        analyseProbe(sdk, param, relocated, state, markers, settled.probe);
    }
    return relocated;
}

// The label of an attribute breakout the chosen context does not take (a sealed script
// string elsewhere on the page): the quote ended an attribute value, which therefore ends
// with the marker's prefix. The quoted-attribute detection alone accepts a marker anywhere.
function attributeQuoteBreakout(
    detectPg: any, detections: any[], acceptedCtx: Set<string>, m: Marker
): string | undefined {
    if (acceptedCtx.size === 0 || acceptedCtx.has(CONTEXT.ATTRIBUTE_IN_QUOTE)) return undefined;
    if (!detections.some((d: any) => d.context === CONTEXT.ATTRIBUTE_IN_QUOTE)) return undefined;
    if (typeof detectPg.quoteEndingAttrAt !== 'function') return undefined;
    if (detectPg.quoteEndingAttrAt(m.pre) !== m.ch) return undefined;
    return `Tag Attribute (${m.ch}) Value`;
}

// Whether an ISO-2022-JP escape sent in the normal batch came back raw; undefined when none
// was sent.
function takeCharsetEscapes(state: ProbeState, payload: string[]): boolean | undefined {
    if (!CHARSET_ESCAPES.some((e) => payload.includes(e))) return undefined;
    return CHARSET_ESCAPES.some((e) => state.literalChars.has(e));
}

const markersIn = (probe: any, markers: Marker[]): boolean => {
    const body = probe.response.getBody()?.toText() || '';
    return markers.some((m) => body.includes(m.pre));
};

const BISECT_SINGLES = 3;

// A group of a refused request re-sent: halves, or one form at a time once three or fewer.
const bisected = (group: Marker[]): Marker[][] => {
    if (group.length <= BISECT_SINGLES) return group.map((m) => [m]);
    const half = Math.ceil(group.length / 2);
    return [group.slice(0, half), group.slice(half)];
};

// A request none of whose markers came back, while a plain marker does: one of its chars or
// forms makes the server refuse the value (a filter's error page), hiding the rest. It is split
// in half and re-sent until groups of three or fewer go one at a time (gap plan E4). Returns
// the markers that came back live, and those refused on their own.
async function bisectBlocked(
    sdk: SDK, request: any, param: any, contextInfo: any, state: ProbeState, blocked: Marker[][]
): Promise<{ live: Hit[]; refused: Marker[] }> {
    const live: Hit[] = [];
    const refused: Marker[] = [];
    const plain: Marker = { ch: '', pre: randomValue(8), suf: '' };
    const [check] = sendMarkerBatches(sdk, request, param, [plain]);
    const settled = await check!.outcome;
    if ('error' in settled || !markersIn(settled.probe, [plain])) return { live, refused };
    sdk.console.log(`[Reflector++] ${param.key}: a request was refused; splitting it to find what passes`);
    let pending = blocked.filter((g) => g.length > 1);
    refused.push(...blocked.filter((g) => g.length === 1).flat());
    while (pending.length) {
        const sent = pending.flatMap(bisected).map((g) => sendMarkerBatches(sdk, request, param, g, g.length)[0]!);
        pending = [];
        for (const { markers, outcome } of sent) {
            const one = await outcome;
            if ('error' in one) continue;
            await readyToAnalyse(one.probe, markers);
            live.push(...analyseProbe(sdk, param, contextInfo, state, markers, one.probe));
            if (markersIn(one.probe, markers)) continue;
            if (markers.length > 1) pending.push(markers);
            else refused.push(markers[0]!);
        }
    }
    return { live, refused };
}

// The chars that free a value the generator flagged as trapped: a JS string's delimiter, a
// line break in a // comment, the quote of a srcdoc's inner attribute.
function trapEscapes(ctxArr: string[]): Set<string> {
    const out = new Set<string>();
    for (const c of ctxArr) {
        if (typeof c !== "string") continue;
        const nested = /^(?:(?:eventHandler|jsUri)NestedString|srcdocNestedAttr):(.)/s.exec(c);
        if (nested) out.add(nested[1]!);
        if (/^(?:eventHandler|jsUri)LineComment:/.test(c)) out.add("\n");
    }
    return out;
}

// The chars the sweep tries. On a backlogged domain only those that can change the outcome:
// one that would raise the severity, or one that frees a trapped value. The rest only add
// forms to the inventory, and would delay the scans queued behind this one.
function sweepChars(request: any, contextInfo: any, state: ProbeState, payload: string[]): string[] {
    if (!probeLimiter.isBacklogged(String(request.getHost?.() ?? ""))) return payload;
    const escapes = trapEscapes(contextInfo.context ?? []);
    const base = SEVERITY_RANK[severityOf(state.bestContext, state.successfulChars)];
    return payload.filter((c) => escapes.has(c)
        || SEVERITY_RANK[severityOf(state.bestContext, new Set([...state.successfulChars, c]))] > base);
}

// Every form of every probed char that did not arrive live (gap plan E5). An unterminated form
// is followed by "-", so the next marker's letters and digits cannot extend it.
function alternateMarkers(param: any, state: ProbeState, payload: string[]): Marker[] {
    return payload.filter((ch) => !state.successfulChars.has(ch)).flatMap((ch) =>
        alternatesFor(ch).flatMap((a) => {
            const wire = alternateInjection(param, a);
            if (wire === undefined) return [];
            const suf = (a.unterminated ? "-" : "") + randomValue(5);
            return [{ ch, pre: randomValue(5), suf, wire, via: a.via }];
        }));
}

// Three requests (gap plan E3): the forms every parser takes, then each form a strict parser
// rejects, alone, so it cannot spoil the value the others ride in.
function alternateRequests(markers: Marker[]): Marker[][] {
    const unsafe = new Set<string>(PARSER_UNSAFE_FORMS);
    const groups = [markers.filter((m) => !unsafe.has(m.via!))];
    for (const form of PARSER_UNSAFE_FORMS) groups.push(markers.filter((m) => m.via === form));
    return groups.filter((g) => g.length > 0);
}

interface AlternatesOutcome { variants: Record<string, EncodingVariant[]>; refused: number }

// Second pass (Q14, E2-E5): each char that did not arrive live, in every form of the
// catalogue. Returns, per char that got through, every form that did in catalogue order, and
// how many forms the server refused.
async function runAlternates(
    sdk: SDK, request: any, param: any, contextInfo: any, state: ProbeState, payload: string[]
): Promise<AlternatesOutcome | undefined> {
    if (!state.reflected || !ConfigStore.getExtendedProbes() || !takesAlternates(param)) return undefined;
    const chars = sweepChars(request, contextInfo, state, payload);
    if (chars.length < payload.length) {
        sdk.console.log(`[Reflector++] ${param.key}: domain backlogged; sweeping only [${chars.join(", ")}]`);
    }
    const markers = alternateMarkers(param, state, chars);
    const live = new Map<Marker, Hit["layer"]>();
    const blocked: Marker[][] = [];
    const sent = alternateRequests(markers).map((g) => sendMarkerBatches(sdk, request, param, g, g.length)[0]!);
    for (const { markers: batch, outcome } of sent) {
        const settled = await outcome;
        if ('error' in settled) {
            sdk.console.log(`[Reflector++] Alternate probe error for ${param.key}: ${settled.error}`);
            continue;
        }
        await readyToAnalyse(settled.probe, batch);
        const hits = analyseProbe(sdk, param, contextInfo, state, batch, settled.probe);
        for (const h of hits) live.set(h.marker, h.layer);
        if (!markersIn(settled.probe, batch)) blocked.push(batch);
    }
    const split = blocked.length
        ? await bisectBlocked(sdk, request, param, contextInfo, state, blocked)
        : { live: [], refused: [] };
    for (const h of split.live) live.set(h.marker, h.layer);
    const variants: Record<string, EncodingVariant[]> = {};
    for (const m of markers) {
        const layer = live.get(m);
        if (!layer) continue;
        const form = alternateText(m.ch, m.via!) ?? m.wire!;
        (variants[m.ch] ??= []).push({ form, via: m.via!, layer });
    }
    if (Object.keys(variants).length) {
        sdk.console.log(`[Reflector++] ${param.key} lets through ${JSON.stringify(variants)}`);
    }
    return { variants, refused: split.refused.length };
}

// Escalate to a live context when the ladder chose a sealed one. Report the worst breakout
// that actually works: a tag-opening char that survived in HTML text (or SVG/MathML/
// rawtext/comment), or a quote that ends an attribute value, switches the finding to that
// context when it scores higher, so a sealed JS string does not mask live XSS. A tie keeps
// the chosen context: an HTML-text detection is loose and may be a "<" inside an attribute.
function escalateToLive(
    chosen: string, chosenChars: Set<string>, live: Map<string, Set<string>>
): { label: string; chars: Set<string> } | undefined {
    const chosenRank = SEVERITY_RANK[severityOf(chosen, chosenChars)];
    let best: { label: string; chars: Set<string>; rank: number; pref: number } | undefined;
    for (const [label, chars] of live) {
        const rank = SEVERITY_RANK[severityOf(label, chars)];
        if (rank <= chosenRank) continue;
        const known = LIVE_PREFERENCE.indexOf(label);
        const pref = known === -1 ? LIVE_PREFERENCE.length : known;
        if (!best || rank > best.rank || (rank === best.rank && pref < best.pref)) {
            best = { label, chars, rank, pref };
        }
    }
    return best && { label: best.label, chars: best.chars };
}

export async function runProbes(
    sdk: SDK,
    request: any,
    param: any,
    contextInfo: any,
    initialBestContext: string
): Promise<ProbeResult> {
    const state = freshState(initialBestContext);
    let firstBatchCount: CountProbeResult | undefined;
    let firstProbe: any;
    let batchFailed = false;
    const blocked: Marker[][] = [];
    if (!contextInfo || !Array.isArray(contextInfo.payload) || contextInfo.payload.length === 0) {
        return {
            confirmed: false, reflected: false, successfulChars: state.successfulChars,
            bestContext: initialBestContext, batchFailed: false,
        };
    }
    const orderedPayload = orderPayloadBreakoutFirst(contextInfo.payload);
    // All batches are sent at once (the probe limiter caps how many are in flight), then
    // their responses are analysed in batch order so the result does not depend on which
    // response arrives first.
    const batches = buildBatches(sdk, request, param, orderedPayload);
    for (const { i, markers, outcome } of batches) {
        try {
            const settled = await outcome;
            if ('error' in settled) throw settled.error;
            await readyToAnalyse(settled.probe, markers);
            if (i === 0) {
                firstBatchCount = countMarker(settled.probe, markers[0]!.pre, sdk);
                firstProbe = settled.probe;
            }
            analyseProbe(sdk, param, contextInfo, state, markers, settled.probe);
            if (markers.length > 1 && !markersIn(settled.probe, markers)) blocked.push(markers);
        } catch (e) {
            batchFailed = true;
            (sdk as any).console.log(`[Reflector++] Probe error for ${param.key}: ${e}`);
        }
    }
    contextInfo = await relocate(sdk, request, param, contextInfo, { state, batches });
    const { successfulChars, liveElsewhere } = state;
    if (blocked.length) await bisectBlocked(sdk, request, param, contextInfo, state, blocked);
    const charsetEscapes = takeCharsetEscapes(state, orderedPayload);
    const breakoutPayload = orderedPayload.filter((c) => !CHARSET_ESCAPES.includes(c));
    const alternates = batchFailed ? undefined
        : await runAlternates(sdk, request, param, contextInfo, state, breakoutPayload);
    const variants: Record<string, EncodingVariant[]> = { ...alternates?.variants };
    let { confirmed, bestContext } = state;
    const { reflected } = state;
    // A "\" only matters in a quoted JS string if it defeats the quote escaping. Test
    // that directly; when the markers reflect but stay sealed, the "\" seen by the
    // per-char probe was an escaped (e.g. nested-serialized) copy, not a live one.
    const enclosingQuote = bestContext.match(/\((['"])\)$/)?.[1];
    if (confirmed && enclosingQuote && successfulChars.has('\\')
        && !successfulChars.has(enclosingQuote)) {
        const outcome = await backslashQuoteCombo(sdk, request, param, enclosingQuote);
        if (outcome === 'breakout') successfulChars.add(enclosingQuote);
        if (outcome === 'sealed') successfulChars.delete('\\');
        sdk.console.log(`[Reflector++] Combo \\${enclosingQuote} for ${param.key}: ${outcome}`);
    }
    const scriptClose = confirmed && needsScriptCloseProbe(bestContext, successfulChars)
        ? await scriptCloseOutcome(sdk, request, param) : undefined;
    if (scriptClose === 'escaped') {
        // A templating script type renders its body as HTML, where a lone "<" still injects
        // markup: there the escaped "</" only rules out the "</script>" breakout.
        const template = /\(template\)/i.test(bestContext);
        const dropped = template ? '/' : '<';
        sdk.console.log(`[Reflector++] "</script>" escaped for ${param.key}; dropping "${dropped}"`);
        successfulChars.delete(dropped);
    }
    if (typeof scriptClose === 'object') {
        sdk.console.log(`[Reflector++] Only "${scriptClose.form}" breaks out for ${param.key}`);
        const close: EncodingVariant = { form: scriptClose.form, via: scriptClose.via, layer: "server" };
        variants['<'] = [...(variants['<'] ?? []), close];
    }
    // Post-processing: In JSON string contexts where quote breakout
    // is impossible (" and \ both escaped), structural chars (, } ] :)
    // are trapped and not exploitable. Remove them.
    const ctxArr: string[] = contextInfo?.context ?? [];
    const jsonStrCtxs = new Set(["jsonString", "jsonInQuote"]);
    const jsonStructCtxs = new Set(["jsonStructure", "json"]);
    const hasJsonStr = ctxArr.some((c: string) => jsonStrCtxs.has(c));
    const hasJsonStruct = ctxArr.some((c: string) => jsonStructCtxs.has(c));
    if (hasJsonStr && !hasJsonStruct) {
        const quoteBreakable = successfulChars.has('"') || successfulChars.has("\\");
        const scriptBreakable = ctxArr.includes("jsonInQuote") && successfulChars.has("<");
        if (!quoteBreakable && !scriptBreakable) {
            for (const sc of [",", "}", "]", ":", "/"]) successfulChars.delete(sc);
            const hasExploitable = [...successfulChars].some(c => c !== "");
            if (!hasExploitable) confirmed = false;
        }
    }
    if (confirmed && !jsTrapLeavesExploitable(ctxArr, successfulChars)) confirmed = false;
    if (confirmed) bestContext = srcdocNestedLabel(ctxArr, bestContext, successfulChars);
    // A Referer carries only what a browser leaves raw in a URL: drop the rest before any
    // context is chosen, so a quote that never arrives cannot outrank what does (host control).
    if (isRefererParam(param)) {
        for (const set of [successfulChars, ...liveElsewhere.values()]) {
            for (const c of [...set]) if (refererDrops(c)) set.delete(c);
        }
        if (successfulChars.size === 0) confirmed = false;
    }
    if (confirmed) {
        const escalated = escalateToLive(bestContext, successfulChars, liveElsewhere);
        if (escalated) {
            bestContext = escalated.label;
            successfulChars.clear();
            for (const c of escalated.chars) successfulChars.add(c);
        }
    }
    const urlHost = passiveUrlHost(param, contextInfo, firstProbe, batches[0]?.markers[0]?.pre);
    const scheme: {
        confirmed: boolean; bestContext: string; chars: Set<string>;
        urlHost: typeof urlHost; schemeForms?: EncodingVariant[];
    } = { confirmed, bestContext, chars: successfulChars, urlHost };
    await applySchemeLadder(sdk, request, param, ctxArr, scheme);
    await applyUrlControl(sdk, request, param, ctxArr, scheme);
    await applyJsSink(sdk, request, param, ctxArr, scheme);
    await applyCsti(sdk, request, param, ctxArr, scheme);
    const jsTrap = await applyJsTrap(sdk, request, param, ctxArr, scheme);
    confirmed = scheme.confirmed;
    bestContext = scheme.bestContext;
    const kept = Object.entries(variants).filter(([c]) => successfulChars.has(c));
    if (scheme.schemeForms) kept.push([SCHEME_VARIANTS[0]!, scheme.schemeForms]);
    return {
        confirmed, reflected, successfulChars, bestContext, firstBatchCount, batchFailed,
        literalChars: state.literalChars,
        ...(kept.length ? { variants: Object.fromEntries(kept) } : {}),
        ...(alternates?.refused ? { refusedForms: alternates.refused } : {}),
        ...(charsetEscapes !== undefined ? { charsetEscapes } : {}),
        ...(jsTrap ? { jsTrap } : {}),
    };
}

function countMarker(probe: any, marker: string, sdk: SDK): CountProbeResult {
    const body = probe.response.getBody()?.toText() || '';
    const matches = findMatches(body, marker, true, sdk);
    return { matches, value: marker, code: probe.response.getCode?.() ?? 0, body };
}

export async function runCountProbe(
    sdk: SDK,
    request: any,
    param: any
): Promise<CountProbeResult | undefined> {
    const marker = randomValue(COUNT_MARKER_LEN);
    const probeSpec: any = request.toSpec();
    mutateParamValue(probeSpec, param, marker, sdk as any);
    sdk.console.log(
        `[Reflector++] Count probe for "${param.key}" with marker ${marker}`
    );
    try {
        const probe = await (sdk as any).requests.send(probeSpec);
        const result = countMarker(probe, marker, sdk);
        sdk.console.log(
            `[Reflector++] Count probe found ${result.matches.length} reflection(s)`
        );
        return result;
    } catch (e) {
        (sdk as any).console.log(
            `[Reflector++] Count probe error for ${param.key}: ${e}`
        );
        return undefined;
    }
}
