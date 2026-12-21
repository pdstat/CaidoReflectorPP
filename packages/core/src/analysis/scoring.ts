import { CONTEXT, toCanonical } from "#analysis/contextMap";
import type { CorsExposure, SeverityTier, RedirectPosition } from "#core/types";
import { cstiSeverity } from "#analysis/csti";
import { jsSinkSeverity } from "#analysis/jsSink";
import { contentTypeSeverity } from "#analysis/contentType";
import { classifyRedirectSeverity } from "#analysis/redirectAnalysis";
import { dispositionSeverity, LINK_BREAKOUT, REPORTING_HEADERS } from "#analysis/responseHeaders";
import { charsetSeverity, metaSeverity } from "#analysis/charsetMeta";
import { sstiSeverity } from "#analysis/ssti";
import { urlControlSeverity } from "#analysis/urlControl";
import { xmlSeverity } from "#analysis/xmlSse";
import { jsonpSeverity } from "#analysis/jsonp";

export type { SeverityTier };

export interface SeverityInputs {
  confirmed: boolean;
  context: string;
  allowedChars: string[];
  header?: boolean;
  headerNames?: string[] | undefined;
  redirectPosition?: RedirectPosition | undefined;
  corsExposure?: CorsExposure | undefined;
  // The reflection is in a standalone JavaScript response (application/javascript,
  // text/javascript, ...), not inline in an HTML <script>. The browser parses it as
  // script, never as HTML, so a "</script>" tag-escape cannot break out -- those
  // critical paths are suppressed. A JS-string quote breakout is still live code
  // execution and stays critical.
  isJsResponse?: boolean | undefined;
}

// The chars, label markers and header names the rules test for: the compiler checks each
// literal against these unions.
type RuleChar =
  | '"'
  | "'"
  | "\\"
  | "`"
  | ";"
  | ","
  | "\r"
  | "\n"
  | "*"
  | "<"
  | ">"
  | "/"
  | "$"
  | "{"
  | " "
  | "="
  | "-";
type LabelMarker =
  "(')" | '(")' | "(unquoted)" | "headers only" | "(hidden link)" | "(partial)" | "(template)";
type LabelPrefix = "iframe srcdoc" | "style attribute";
type ScoredHeader =
  | "access-control-allow-origin"
  | "link"
  | "location"
  | "refresh"
  | "set-cookie"
  | "content-security-policy"
  | "content-security-policy-report-only";

function allows(chars: string[], char: RuleChar): boolean {
  return chars.includes(char);
}

function labelHas(label: string, marker: LabelMarker): boolean {
  return label.includes(marker);
}

function labelStarts(label: string, prefix: LabelPrefix): boolean {
  return label.startsWith(prefix);
}

function hasHeader(names: ReadonlySet<string>, name: ScoredHeader): boolean {
  return names.has(name);
}

const SCRIPT_CONTEXTS = new Set<string>([CONTEXT.JS, CONTEXT.JS_IN_QUOTE]);

const CSS_CONTEXTS = new Set<string>([CONTEXT.CSS, CONTEXT.CSS_IN_QUOTE]);

function enclosingQuote(context: string): string | undefined {
  if (labelHas(context, "(')")) {
    return "'";
  }
  if (labelHas(context, '(")')) {
    return '"';
  }
  return undefined;
}

function hasQuoteBreakout(chars: string[], context?: string): boolean {
  if (context) {
    const quote = enclosingQuote(context);
    if (quote) {
      return chars.includes(quote);
    }
  }
  return allows(chars, '"') || allows(chars, "'");
}

// A raw "<" escapes a JS string only via "</script>" in an inline script; in a standalone
// JS response the browser never parses HTML, so it is inert there.
function hasStringEscape(chars: string[], context?: string, isJsResponse?: boolean): boolean {
  if (hasQuoteBreakout(chars, context)) {
    return true;
  }
  if (allows(chars, "\\")) {
    return true;
  }
  if (hasTagEscape(chars) && !isJsResponse) {
    return true;
  }
  if (allows(chars, "`")) {
    const quote = context ? enclosingQuote(context) : undefined;
    if (!quote) {
      return true;
    }
  }
  return false;
}

function hasCookieInjectionChars(chars: string[]): boolean {
  // ';' adds a cookie attribute; CR/LF splits the header. A cookie value cannot
  // carry ';' (it is the cookie delimiter), so a cookie echoed into Set-Cookie
  // never matches here -- correctly, since it is not injectable.
  return allows(chars, ";") || allows(chars, "\r") || allows(chars, "\n");
}

function hasCSPBypassChars(chars: string[]): boolean {
  return allows(chars, ";") || allows(chars, "'") || allows(chars, "*");
}

function hasTagEscape(chars: string[]): boolean {
  return allows(chars, "<");
}

function hasScriptTagEscape(chars: string[]): boolean {
  return allows(chars, "<") && allows(chars, "/");
}

function hasClosingTagBreakout(chars: string[]): boolean {
  return chars.some((char) => /^<\/[a-z]+>$/i.test(char));
}

function hasExpressionHole(chars: string[]): boolean {
  return allows(chars, "$") && allows(chars, "{");
}

// In a srcdoc or style attribute: the enclosing quote, or a space or ">" when unquoted.
function attributeValueBreakout(context: string, chars: string[]): boolean {
  const label = context.toLowerCase();
  if (!labelStarts(label, "iframe srcdoc") && !labelStarts(label, "style attribute")) {
    return false;
  }
  if (labelHas(label, "(unquoted)")) {
    return allows(chars, " ") || allows(chars, ">");
  }
  return hasQuoteBreakout(chars, context);
}

const NAME_SEPARATORS = [" ", "/", "\t", "\n"];

// A tag/attribute name position: "=" after a separator injects a handler attribute
// ("x onfocus=alert(1) autofocus"); a value that already starts an attribute name needs
// only "=" ("onfocus=alert(1)"). A raw ">" plus "<" ends the tag and opens a new one.
function nameBreakout(chars: string[], isSeparatorNeeded: boolean): boolean {
  const hasSeparator = NAME_SEPARATORS.some((char) => chars.includes(char));
  if (allows(chars, "=") && (hasSeparator || !isSeparatorNeeded)) {
    return true;
  }
  return allows(chars, ">") && allows(chars, "<");
}

type Scorer = (context: string, chars: string[]) => SeverityTier;
type Rule = (inp: SeverityInputs, canonical: string) => boolean;

function scoreResponseSplitting(context: string): SeverityTier {
  return labelHas(context.toLowerCase(), "headers only") ? "high" : "critical";
}

function scoreJsUri(context: string): SeverityTier {
  return labelHas(context.toLowerCase(), "(hidden link)") ? "high" : "critical";
}

function scoreLow(): SeverityTier {
  return "low";
}

// Contexts whose tier is decided by the context alone, with the sink or detail it names.
// Built per call, as are the rule lists: Stryker cannot switch a mutant in a module constant.
function dedicatedScorer(canonical: string): Scorer | undefined {
  const scorers = new Map<string, Scorer>([
    // A line break that reaches the body is a full response split; one that only adds
    // headers (Set-Cookie, a second Location, ...) is header injection (Q12).
    [CONTEXT.RESPONSE_SPLITTING, scoreResponseSplitting],
    // A javascript: URL in a link with no content needs a click on something the user can
    // hardly see: still XSS, one tier lower (docs/reflection-gap-plan.md, Q3).
    [CONTEXT.JS_URI, scoreJsUri],
    // Host, subdomain or path control of a body URL: the sink sets the tier (Q4).
    [CONTEXT.URL_CONTROL, urlControlSeverity],
    // A script string that reaches an HTML, code or navigation sink (Q17).
    [CONTEXT.JS_SINK, jsSinkSeverity],
    // Client-side template injection, directives and library data attributes (Q6/Q21).
    [CONTEXT.CSTI, cstiSeverity],
    // Template arithmetic evaluated by the server, or a template engine error (Q7).
    [CONTEXT.SSTI, sstiSeverity],
    // Control of the response MIME type, charset or Content-Type parameters (Q10).
    [CONTEXT.CONTENT_TYPE, contentTypeSeverity],
    // Content-Disposition type or filename control, by what the body carries (Q11).
    [CONTEXT.CONTENT_DISPOSITION, dispositionSeverity],
    // ISO-2022-JP escapes on a page with no charset (Q13); a value in a <meta> tag (Q22).
    [CONTEXT.CHARSET_SNIFFING, charsetSeverity],
    [CONTEXT.META_TAG, metaSeverity],
    // An XML document or an event stream (Q16).
    [CONTEXT.XML, xmlSeverity],
    [CONTEXT.EVENT_STREAM, scoreLow],
    // A JSONP callback name, medium where another origin's CSP allows the endpoint (Q20).
    [CONTEXT.JSONP_CALLBACK, jsonpSeverity],
    // A value in target, rel, nonce, sandbox, ... cannot run script by itself (Q21).
    [CONTEXT.ATTRIBUTE_CONTROL, scoreLow],
  ]);
  return scorers.get(canonical);
}

function isOneOf(canonical: string, contexts: string[]): boolean {
  return contexts.includes(canonical);
}

// "</script>" ends an inline script; a standalone JavaScript response has no HTML to end.
function tagEscapeCritical(inp: SeverityInputs): boolean {
  return hasScriptTagEscape(inp.allowedChars) && !inp.isJsResponse;
}

function templateLiteralBreakout(inp: SeverityInputs, canonical: string): boolean {
  const chars = inp.allowedChars;
  if (canonical !== CONTEXT.JS_TEMPLATE_LITERAL) {
    return false;
  }
  return hasExpressionHole(chars) || allows(chars, "`") || tagEscapeCritical(inp);
}

function scriptBreakout(inp: SeverityInputs, canonical: string): boolean {
  if (!SCRIPT_CONTEXTS.has(canonical)) {
    return false;
  }
  const isString = canonical === CONTEXT.JS_IN_QUOTE;
  return tagEscapeCritical(inp) || (isString && hasQuoteBreakout(inp.allowedChars, inp.context));
}

function eventHandlerInjection(inp: SeverityInputs, canonical: string): boolean {
  return canonical === CONTEXT.EVENT_HANDLER && inp.allowedChars.length > 0;
}

// The HTML parser ends every <script>, whatever its type, at "</script".
function scriptBlockEscape(inp: SeverityInputs, canonical: string): boolean {
  const isScriptBlock = isOneOf(canonical, [
    CONTEXT.SCRIPT_DATA_BLOCK,
    CONTEXT.JSON_STRING,
    CONTEXT.JSON_STRUCTURE,
    CONTEXT.IMPORT_MAP,
    CONTEXT.IMPORT_MAP_STRING,
  ]);
  return isScriptBlock && hasScriptTagEscape(inp.allowedChars);
}

function criticalRules(): Rule[] {
  return [templateLiteralBreakout, scriptBreakout, eventHandlerInjection, scriptBlockEscape];
}

// Script contexts that did not break out: an escape that survives is still high.
function scriptSeverity(inp: SeverityInputs, canonical: string): SeverityTier | undefined {
  const chars = inp.allowedChars;
  if (canonical === CONTEXT.JS_TEMPLATE_LITERAL) {
    return allows(chars, "\\") ? "high" : "low";
  }
  if (canonical === CONTEXT.JS_IN_QUOTE) {
    return hasStringEscape(chars, inp.context, inp.isJsResponse) ? "high" : "low";
  }
  if (canonical === CONTEXT.JS || canonical === CONTEXT.EVENT_HANDLER) {
    return "high";
  }
  return undefined;
}

function quotedAttributeBreakout(inp: SeverityInputs, canonical: string): boolean {
  return (
    canonical === CONTEXT.ATTRIBUTE_IN_QUOTE && hasQuoteBreakout(inp.allowedChars, inp.context)
  );
}

function importMapReflection(_inp: SeverityInputs, canonical: string): boolean {
  return isOneOf(canonical, [CONTEXT.IMPORT_MAP, CONTEXT.IMPORT_MAP_STRING]);
}

function tagNameBreakout(inp: SeverityInputs, canonical: string): boolean {
  return canonical === CONTEXT.TAG_NAME && nameBreakout(inp.allowedChars, true);
}

function attributeNameBreakout(inp: SeverityInputs, canonical: string): boolean {
  const isPartial = labelHas(inp.context.toLowerCase(), "(partial)");
  return canonical === CONTEXT.ATTRIBUTE_NAME && nameBreakout(inp.allowedChars, isPartial);
}

function dataUriInjection(inp: SeverityInputs, canonical: string): boolean {
  return canonical === CONTEXT.DATA_URI && inp.allowedChars.length > 0;
}

// A templating script type renders its body as HTML: "<" and ">" inject markup (Q8).
function templateBlockMarkup(inp: SeverityInputs, canonical: string): boolean {
  const chars = inp.allowedChars;
  const isTemplate =
    canonical === CONTEXT.SCRIPT_DATA_BLOCK && labelHas(inp.context.toLowerCase(), "(template)");
  return isTemplate && allows(chars, "<") && allows(chars, ">");
}

function jsonTagEscape(inp: SeverityInputs, canonical: string): boolean {
  return (
    isOneOf(canonical, [CONTEXT.JSON_STRING, CONTEXT.JSON_STRUCTURE]) &&
    hasTagEscape(inp.allowedChars)
  );
}

function baseTagEscape(inp: SeverityInputs, canonical: string): boolean {
  return canonical === CONTEXT.HTML_BASE_INJECTION && hasTagEscape(inp.allowedChars);
}

// A srcdoc or style value is also an attribute: ending it adds a handler to the element.
function attributeValueEnd(inp: SeverityInputs): boolean {
  return attributeValueBreakout(inp.context, inp.allowedChars);
}

// Closing a RAWTEXT/RCDATA element ("</title>") and opening a tag is markup injection.
function rawtextBreakout(inp: SeverityInputs, canonical: string): boolean {
  const chars = inp.allowedChars;
  return (
    canonical === CONTEXT.RAWTEXT_ELEMENT && hasClosingTagBreakout(chars) && hasTagEscape(chars)
  );
}

// Where "<" opens a tag it is XSS on its own: with its own ">", a ">" already on the
// page, or as dangling markup. Rawtext, attribute and CSS contexts are scored elsewhere.
function markupTagOpen(inp: SeverityInputs, canonical: string): boolean {
  const contexts = [CONTEXT.HTML, CONTEXT.SVG_CONTEXT, CONTEXT.MATH_CONTEXT];
  return isOneOf(canonical, contexts) && hasTagEscape(inp.allowedChars);
}

// Inside an HTML comment "<" is inert until the comment is closed, so a working XSS
// needs to close the comment ("-->") AND open a tag: "-", ">" and "<" must all reflect.
function commentBreakout(inp: SeverityInputs, canonical: string): boolean {
  const chars = inp.allowedChars;
  const canCloseComment = allows(chars, ">") && allows(chars, "-");
  return canonical === CONTEXT.HTML_COMMENT && canCloseComment && allows(chars, "<");
}

// CSS that can write "</style><script>" (raw "<" and "/") is a real reflected XSS,
// not just style injection.
function styleBreakout(inp: SeverityInputs, canonical: string): boolean {
  return CSS_CONTEXTS.has(canonical) && hasScriptTagEscape(inp.allowedChars);
}

// Unquoted attribute value: a raw space injects a new attribute (e.g. onfocus= autofocus)
// and a raw ">" breaks out of the tag entirely -- both are handler/tag-injection XSS.
function unquotedAttributeBreakout(inp: SeverityInputs, canonical: string): boolean {
  const chars = inp.allowedChars;
  return canonical === CONTEXT.ATTRIBUTE && (allows(chars, " ") || allows(chars, ">"));
}

function highRules(): Rule[] {
  return [
    quotedAttributeBreakout,
    importMapReflection,
    tagNameBreakout,
    attributeNameBreakout,
    dataUriInjection,
    templateBlockMarkup,
    jsonTagEscape,
    baseTagEscape,
    attributeValueEnd,
    rawtextBreakout,
    markupTagOpen,
    commentBreakout,
    styleBreakout,
    unquotedAttributeBreakout,
  ];
}

// An echoed origin reads the response through a victim's browser: critical for data behind
// their credentials, medium for credentials allowed but unseen or a private-network host,
// otherwise low, since it reads only what anyone can fetch.
function corsSeverity(exposure: CorsExposure | undefined): SeverityTier {
  if (exposure === "credentialed") {
    return "critical";
  }
  return exposure ? "medium" : "low";
}

function policyHeaderSeverity(
  inp: SeverityInputs,
  names: ReadonlySet<string>,
): SeverityTier | undefined {
  if (hasHeader(names, "access-control-allow-origin")) {
    return corsSeverity(inp.corsExposure);
  }
  // Link: "<", ">" or "," end the link and add another (preload, stylesheet, ...).
  if (hasHeader(names, "link")) {
    return LINK_BREAKOUT.some((char) => inp.allowedChars.includes(char)) ? "medium" : "low";
  }
  // Reporting endpoints send the page's CSP, crash and network reports to the URL (Q11).
  if (REPORTING_HEADERS.some((header) => names.has(header))) {
    return "medium";
  }
  // A report-only policy blocks nothing, but ";" or "," adds 'report-sample' and a report
  // URL: the first 40 chars of every inline script and handler (CSRF tokens) are sent there.
  // Without them the reflection is a gadget.
  if (hasHeader(names, "content-security-policy-report-only")) {
    return allows(inp.allowedChars, ";") || allows(inp.allowedChars, ",") ? "medium" : undefined;
  }
  return undefined;
}

function injectionHeaderSeverity(
  inp: SeverityInputs,
  names: ReadonlySet<string>,
): SeverityTier | undefined {
  const chars = inp.allowedChars;
  if (hasHeader(names, "location") || hasHeader(names, "refresh")) {
    return classifyRedirectSeverity(inp.redirectPosition, chars);
  }
  // In Set-Cookie only ";" (a new attribute) or CR/LF (a split header) inject: any other
  // char, a bare "'" included, is inert in a cookie value, as is an echoed cookie.
  if (hasHeader(names, "set-cookie")) {
    return hasCookieInjectionChars(chars) ? "high" : "low";
  }
  // A CSP reflection is security-relevant: a bypass char (';', space, "'", '*', ':', '/')
  // lets an attacker weaken the policy -> high; otherwise it still warrants medium.
  if (hasHeader(names, "content-security-policy")) {
    return hasCSPBypassChars(chars) ? "high" : "medium";
  }
  return undefined;
}

function headerSeverity(inp: SeverityInputs): SeverityTier | undefined {
  if (!inp.header) {
    return undefined;
  }
  const names = new Set(inp.headerNames?.map((name) => name.toLowerCase()) ?? []);
  return injectionHeaderSeverity(inp, names) ?? policyHeaderSeverity(inp, names);
}

function anyRule(rules: Rule[], inp: SeverityInputs, canonical: string): boolean {
  return rules.some((rule) => rule(inp, canonical));
}

// An unquoted attribute with no space or ">" is sealed, and a generic response header
// (Timing-Allow-Origin, vendor X-* headers, ...) injects nothing by itself: both are low.
function remainingSeverity(canonical: string): SeverityTier {
  const medium = [
    CONTEXT.HTML_BASE_INJECTION,
    CONTEXT.CSS,
    CONTEXT.CSS_IN_QUOTE,
    CONTEXT.JSON_STRUCTURE,
    CONTEXT.DATA_URI,
    CONTEXT.DOM_CLOBBER,
  ];
  return isOneOf(canonical, medium) ? "medium" : "low";
}

export function classifySeverity(inp: SeverityInputs): SeverityTier {
  if (!inp.confirmed) {
    return "info";
  }
  const canonical = toCanonical(inp.context) ?? inp.context;
  const dedicated = dedicatedScorer(canonical);
  if (dedicated) {
    return dedicated(inp.context, inp.allowedChars);
  }
  if (anyRule(criticalRules(), inp, canonical)) {
    return "critical";
  }
  const script = scriptSeverity(inp, canonical);
  if (script) {
    return script;
  }
  if (anyRule(highRules(), inp, canonical)) {
    return "high";
  }
  return headerSeverity(inp) ?? remainingSeverity(canonical);
}
