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

const SCRIPT_CONTEXTS = new Set<string>([CONTEXT.JS, CONTEXT.JS_IN_QUOTE]);

const CSS_CONTEXTS = new Set<string>([CONTEXT.CSS, CONTEXT.CSS_IN_QUOTE]);

function enclosingQuote(context: string): string | undefined {
  if (context.includes("(')")) {
    return "'";
  }
  if (context.includes('(")')) {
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
  return chars.includes('"') || chars.includes("'");
}

// A raw "<" escapes a JS string only via "</script>" in an inline script; in a standalone
// JS response the browser never parses HTML, so it is inert there.
function hasStringEscape(chars: string[], context?: string, isJsResponse?: boolean): boolean {
  if (hasQuoteBreakout(chars, context)) {
    return true;
  }
  if (chars.includes("\\")) {
    return true;
  }
  if (hasTagEscape(chars) && !isJsResponse) {
    return true;
  }
  if (chars.includes("`")) {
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
  return chars.includes(";") || chars.includes("\r") || chars.includes("\n");
}

function hasCSPBypassChars(chars: string[]): boolean {
  return chars.includes(";") || chars.includes("'") || chars.includes("*");
}

function hasTagEscape(chars: string[]): boolean {
  return chars.includes("<");
}

function hasScriptTagEscape(chars: string[]): boolean {
  return chars.includes("<") && chars.includes("/");
}

function hasClosingTagBreakout(chars: string[]): boolean {
  return chars.some((c) => /^<\/[a-z]+>$/i.test(c));
}

function hasExpressionHole(chars: string[]): boolean {
  return chars.includes("$") && chars.includes("{");
}

// In a srcdoc or style attribute: the enclosing quote, or a space or ">" when unquoted.
function attributeValueBreakout(context: string, chars: string[]): boolean {
  const label = context.toLowerCase();
  if (!label.startsWith("iframe srcdoc") && !label.startsWith("style attribute")) {
    return false;
  }
  if (label.includes("(unquoted)")) {
    return chars.includes(" ") || chars.includes(">");
  }
  return hasQuoteBreakout(chars, context);
}

const NAME_SEPARATORS = [" ", "/", "\t", "\n"];

// A tag/attribute name position: "=" after a separator injects a handler attribute
// ("x onfocus=alert(1) autofocus"); a value that already starts an attribute name needs
// only "=" ("onfocus=alert(1)"). A raw ">" plus "<" ends the tag and opens a new one.
function nameBreakout(chars: string[], needsSeparator: boolean): boolean {
  const separator = NAME_SEPARATORS.some((c) => chars.includes(c));
  if (chars.includes("=") && (separator || !needsSeparator)) {
    return true;
  }
  return chars.includes(">") && chars.includes("<");
}

export function classifySeverity(inp: SeverityInputs): SeverityTier {
  if (!inp.confirmed) {
    return "info";
  }

  const chars = inp.allowedChars;
  const canonical = toCanonical(inp.context) ?? inp.context;

  // Critical tier
  // A line break that reaches the body is a full response split; one that only adds
  // headers (Set-Cookie, a second Location, ...) is header injection (Q12).
  if (canonical === CONTEXT.RESPONSE_SPLITTING) {
    return inp.context.toLowerCase().includes("headers only") ? "high" : "critical";
  }
  // A javascript: URL in a link with no content needs a click on something the user can
  // hardly see: still XSS, one tier lower (docs/reflection-gap-plan.md, Q3).
  if (canonical === CONTEXT.JS_URI) {
    return inp.context.toLowerCase().includes("(hidden link)") ? "high" : "critical";
  }
  // Host, subdomain or path control of a body URL: the sink sets the tier (Q4).
  if (canonical === CONTEXT.URL_CONTROL) {
    return urlControlSeverity(inp.context);
  }
  // A script string that reaches an HTML, code or navigation sink (Q17).
  if (canonical === CONTEXT.JS_SINK) {
    return jsSinkSeverity(inp.context, chars);
  }
  // Client-side template injection, directives and library data attributes (Q6/Q21).
  if (canonical === CONTEXT.CSTI) {
    return cstiSeverity(inp.context);
  }
  // Template arithmetic evaluated by the server, or a template engine error (Q7).
  if (canonical === CONTEXT.SSTI) {
    return sstiSeverity(inp.context);
  }
  // Control of the response MIME type, charset or Content-Type parameters (Q10).
  if (canonical === CONTEXT.CONTENT_TYPE) {
    return contentTypeSeverity(inp.context);
  }
  // Content-Disposition type or filename control, by what the body carries (Q11).
  if (canonical === CONTEXT.CONTENT_DISPOSITION) {
    return dispositionSeverity(inp.context);
  }
  // ISO-2022-JP escapes on a page with no charset (Q13); a value in a <meta> tag (Q22).
  if (canonical === CONTEXT.CHARSET_SNIFFING) {
    return charsetSeverity(inp.context);
  }
  if (canonical === CONTEXT.META_TAG) {
    return metaSeverity(inp.context);
  }
  // An XML document or an event stream (Q16).
  if (canonical === CONTEXT.XML) {
    return xmlSeverity(inp.context, chars);
  }
  if (canonical === CONTEXT.EVENT_STREAM) {
    return "low";
  }
  // A JSONP callback name, medium where another origin's CSP allows the endpoint (Q20).
  if (canonical === CONTEXT.JSONP_CALLBACK) {
    return jsonpSeverity(inp.context);
  }
  // A value in target, rel, nonce, sandbox, ... cannot run script by itself (Q21).
  if (canonical === CONTEXT.ATTRIBUTE_CONTROL) {
    return "low";
  }
  const tagEscapeCritical = hasScriptTagEscape(chars) && !inp.isJsResponse;
  if (canonical === CONTEXT.JS_TEMPLATE_LITERAL) {
    if (hasExpressionHole(chars) || chars.includes("`") || tagEscapeCritical) {
      return "critical";
    }
  }
  if (SCRIPT_CONTEXTS.has(canonical)) {
    const isString = canonical === CONTEXT.JS_IN_QUOTE;
    if (isString && (hasQuoteBreakout(chars, inp.context) || tagEscapeCritical)) {
      return "critical";
    }
    if (!isString && tagEscapeCritical) {
      return "critical";
    }
  }
  if (canonical === CONTEXT.EVENT_HANDLER && chars.length > 0) {
    return "critical";
  }
  // The HTML parser ends every <script>, whatever its type, at "</script".
  if (canonical === CONTEXT.SCRIPT_DATA_BLOCK && hasScriptTagEscape(chars)) {
    return "critical";
  }
  if (
    (canonical === CONTEXT.JSON_STRING ||
      canonical === CONTEXT.JSON_STRUCTURE ||
      canonical === CONTEXT.IMPORT_MAP ||
      canonical === CONTEXT.IMPORT_MAP_STRING) &&
    hasScriptTagEscape(chars)
  ) {
    return "critical";
  }

  // High tier
  if (canonical === CONTEXT.JS_TEMPLATE_LITERAL) {
    if (chars.includes("\\")) {
      return "high";
    }
    return "low";
  }
  if (canonical === CONTEXT.JS_IN_QUOTE) {
    if (hasStringEscape(chars, inp.context, inp.isJsResponse)) {
      return "high";
    }
    return "low";
  }
  if (canonical === CONTEXT.JS) {
    return "high";
  }
  if (canonical === CONTEXT.EVENT_HANDLER) {
    return "high";
  }
  if (canonical === CONTEXT.ATTRIBUTE_IN_QUOTE && hasQuoteBreakout(chars, inp.context)) {
    return "high";
  }
  if (canonical === CONTEXT.IMPORT_MAP || canonical === CONTEXT.IMPORT_MAP_STRING) {
    return "high";
  }
  if (canonical === CONTEXT.TAG_NAME && nameBreakout(chars, true)) {
    return "high";
  }
  if (
    canonical === CONTEXT.ATTRIBUTE_NAME &&
    nameBreakout(chars, inp.context.toLowerCase().includes("(partial)"))
  ) {
    return "high";
  }
  if (canonical === CONTEXT.DATA_URI && chars.length > 0) {
    return "high";
  }
  // A templating script type renders its body as HTML: "<" and ">" inject markup (Q8).
  if (
    canonical === CONTEXT.SCRIPT_DATA_BLOCK &&
    inp.context.toLowerCase().includes("(template)") &&
    chars.includes("<") &&
    chars.includes(">")
  ) {
    return "high";
  }
  if (
    (canonical === CONTEXT.JSON_STRING || canonical === CONTEXT.JSON_STRUCTURE) &&
    hasTagEscape(chars)
  ) {
    return "high";
  }
  if (canonical === CONTEXT.HTML_BASE_INJECTION && hasTagEscape(chars)) {
    return "high";
  }
  // A srcdoc or style value is also an attribute: ending it adds a handler to the element.
  if (attributeValueBreakout(inp.context, chars)) {
    return "high";
  }
  // Closing a RAWTEXT/RCDATA element ("</title>") and opening a tag is markup injection.
  if (
    canonical === CONTEXT.RAWTEXT_ELEMENT &&
    hasClosingTagBreakout(chars) &&
    hasTagEscape(chars)
  ) {
    return "high";
  }
  // Raw "<" in a context where it can open a new tag is a working reflected XSS:
  // directly, by borrowing a downstream ">" the page already contains, or as
  // dangling-markup data exfiltration. All high regardless of whether ">" also
  // reflects. Rawtext/attribute/CSS contexts, where "<" cannot open a tag, stay
  // in the medium tier below.
  if (
    (canonical === CONTEXT.HTML ||
      canonical === CONTEXT.SVG_CONTEXT ||
      canonical === CONTEXT.MATH_CONTEXT) &&
    hasTagEscape(chars)
  ) {
    return "high";
  }
  // Inside an HTML comment "<" is inert until the comment is closed, so a working XSS
  // needs to close the comment ("-->") AND open a tag: "-", ">" and "<" must all reflect.
  if (
    canonical === CONTEXT.HTML_COMMENT &&
    chars.includes("<") &&
    chars.includes(">") &&
    chars.includes("-")
  ) {
    return "high";
  }
  // CSS that can write "</style><script>" (raw "<" and "/") is a real reflected XSS,
  // not just style injection.
  if (CSS_CONTEXTS.has(canonical) && hasScriptTagEscape(chars)) {
    return "high";
  }
  // Unquoted attribute value: a raw space injects a new attribute (e.g. onfocus= autofocus)
  // and a raw ">" breaks out of the tag entirely -- both are handler/tag-injection XSS.
  if (canonical === CONTEXT.ATTRIBUTE && (chars.includes(" ") || chars.includes(">"))) {
    return "high";
  }
  if (inp.header) {
    const names = new Set(inp.headerNames?.map((h) => h.toLowerCase()) ?? []);
    if (names.has("location") || names.has("refresh")) {
      return classifyRedirectSeverity(inp.redirectPosition, chars);
    }
    // A Set-Cookie reflection is an injection only when a real breakout char
    // survives (';' adds an attribute, CR/LF splits the header). Any other char
    // -- notably a bare "'" -- is inert in a cookie value, so it is a low-severity
    // reflection, not an injection. A cookie-sourced value echoed back into
    // Set-Cookie lands here at low, since ';' cannot pass through a cookie value.
    if (names.has("set-cookie")) {
      return hasCookieInjectionChars(chars) ? "high" : "low";
    }
    // A CSP reflection is security-relevant: a bypass char (';', space, "'", '*', ':', '/')
    // lets an attacker weaken the policy -> high; otherwise it still warrants medium.
    if (names.has("content-security-policy")) {
      return hasCSPBypassChars(chars) ? "high" : "medium";
    }
    // A reflected Access-Control-Allow-Origin lets the echoed origin read the response through
    // a victim's browser. That matters only for what the attacker cannot fetch directly: data
    // behind the browser's credentials (critical) or, unconfirmed, credentials allowed but
    // not seen, or a private-network host (medium). Otherwise it reads what anyone can.
    if (names.has("access-control-allow-origin")) {
      if (inp.corsExposure === "credentialed") {
        return "critical";
      }
      return inp.corsExposure ? "medium" : "low";
    }
    // Link: "<", ">" or "," end the link and add another (preload, stylesheet, ...).
    if (names.has("link")) {
      return LINK_BREAKOUT.some((c) => chars.includes(c)) ? "medium" : "low";
    }
    // Reporting endpoints send the page's CSP, crash and network reports to the URL (Q11).
    if (REPORTING_HEADERS.some((h) => names.has(h))) {
      return "medium";
    }
  }

  // Medium tier
  if (canonical === CONTEXT.HTML_BASE_INJECTION) {
    return "medium";
  }
  if (CSS_CONTEXTS.has(canonical)) {
    return "medium";
  }
  // Unquoted attribute without a surviving space or ">": nothing can end the value, so the
  // reflection is sealed ("=", ";", quotes and "<" are inert inside it) -> low.
  if (canonical === CONTEXT.ATTRIBUTE) {
    return "low";
  }
  if (canonical === CONTEXT.JSON_STRUCTURE) {
    return "medium";
  }
  if (canonical === CONTEXT.DATA_URI) {
    return "medium";
  }
  if (canonical === CONTEXT.DOM_CLOBBER) {
    return "medium";
  }
  // Generic (non-security) response headers: Location/Refresh/Set-Cookie/CSP/ACAO are scored
  // in their own branches above. Any other header (Timing-Allow-Origin, Nexturl,
  // Access-Control-Allow-Headers, vendor X-* headers, ...) is not an XSS or injection vector
  // on its own -- response splitting via CR/LF is handled separately as its own context -- so
  // a value echoed there is a low-severity reflection, not a medium one.
  if (inp.header) {
    return "low";
  }

  return "low";
}
