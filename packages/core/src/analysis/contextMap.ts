// Canonical context mapping and helpers centralizing normalization logic.
// This reduces duplication across scoring, reporting, and detection layers.

import { CONTENT_TYPE_LABEL } from "#analysis/contentType";
import { CSTI_LABEL } from "#analysis/csti";
import { DISPOSITION_LABEL } from "#analysis/responseHeaders";
import { CHARSET_LABEL, META_LABEL } from "#analysis/charsetMeta";
import { SSTI_LABEL } from "#analysis/ssti";
import { EVENT_STREAM_LABEL, XML_LABEL } from "#analysis/xmlSse";
import { JSONP_LABEL } from "#analysis/jsonp";
import { ATTRIBUTE_CONTROL_LABEL } from "#analysis/attributeControl";

export type CanonicalContext =
  | "js"
  | "jsInQuote"
  | "jsTemplateLiteral"
  | "jsUri"
  | "dataUri"
  | "css"
  | "cssInQuote"
  | "jsonString"
  | "jsonStructure"
  | "eventHandler"
  | "eventHandlerEscaped"
  | "attribute"
  | "attributeInQuote"
  | "attributeEscaped"
  | "html"
  | "htmlComment"
  | "htmlBaseInjection"
  | "rawtextElement"
  | "svgContext"
  | "mathContext"
  | "domClobber"
  | "importMap"
  | "importMapString"
  | "jsonEscaped"
  | "scriptDataBlock"
  | "tagName"
  | "attributeName"
  | "urlControl"
  | "jsSink"
  | "csti"
  | "ssti"
  | "contentType"
  | "contentDisposition"
  | "responseHeader"
  | "responseSplitting"
  | "charsetSniffing"
  | "metaTag"
  | "xml"
  | "eventStream"
  | "jsonpCallback"
  | "attributeControl";

// Centralized constant references to avoid string literal drift across modules.
export const CONTEXT = Object.freeze({
  JS: "js",
  JS_IN_QUOTE: "jsInQuote",
  JS_TEMPLATE_LITERAL: "jsTemplateLiteral",
  JS_URI: "jsUri",
  DATA_URI: "dataUri",
  CSS: "css",
  CSS_IN_QUOTE: "cssInQuote",
  EVENT_HANDLER: "eventHandler",
  EVENT_HANDLER_ESCAPED: "eventHandlerEscaped",
  ATTRIBUTE: "attribute",
  ATTRIBUTE_IN_QUOTE: "attributeInQuote",
  ATTRIBUTE_ESCAPED: "attributeEscaped",
  HTML: "html",
  HTML_COMMENT: "htmlComment",
  HTML_BASE_INJECTION: "htmlBaseInjection",
  RAWTEXT_ELEMENT: "rawtextElement",
  SVG_CONTEXT: "svgContext",
  MATH_CONTEXT: "mathContext",
  DOM_CLOBBER: "domClobber",
  IMPORT_MAP: "importMap",
  IMPORT_MAP_STRING: "importMapString",
  JSON_STRING: "jsonString",
  JSON_STRUCTURE: "jsonStructure",
  JSON_ESCAPED: "jsonEscaped",
  SCRIPT_DATA_BLOCK: "scriptDataBlock",
  TAG_NAME: "tagName",
  ATTRIBUTE_NAME: "attributeName",
  URL_CONTROL: "urlControl",
  JS_SINK: "jsSink",
  CSTI: "csti",
  SSTI: "ssti",
  CONTENT_TYPE: "contentType",
  XML: "xml",
  EVENT_STREAM: "eventStream",
  JSONP_CALLBACK: "jsonpCallback",
  ATTRIBUTE_CONTROL: "attributeControl",
  CONTENT_DISPOSITION: "contentDisposition",
  CHARSET_SNIFFING: "charsetSniffing",
  META_TAG: "metaTag",
  RESPONSE_HEADER: "responseHeader",
  RESPONSE_SPLITTING: "responseSplitting",
});

// Alias (input) -> canonical context mapping.
// Includes output strings from contextResolution.ts (e.g. 'Script String (")')
const ALIASES: Record<string, CanonicalContext> = {
  script: "js",
  "script string": "jsInQuote",
  'script string (")': "jsInQuote",
  "script string (')": "jsInQuote",
  style: "css",
  "style string": "cssInQuote",
  'style string (")': "cssInQuote",
  "style string (')": "cssInQuote",
  "response header": "responseHeader",
  'tag attribute (") value': "attributeInQuote",
  "tag attribute (') value": "attributeInQuote",
  "tag attribute (quoted) value": "attributeInQuote",
  "tag attribute (unquoted) value": "attribute",
  "tag attribute (encoded)": "attributeEscaped",
  "event handler attribute (encoded)": "eventHandlerEscaped",
  "script (json block, \\uxxxx)": "jsonEscaped",
  "event handler attribute": "eventHandler",
  "event handler attribute (quoted)": "eventHandler",
  "event handler attribute (unquoted)": "eventHandler",
  "url attribute (quoted)": "attributeInQuote",
  'url attribute (")': "attributeInQuote",
  "url attribute (')": "attributeInQuote",
  "url attribute (unquoted)": "attribute",
  "css url()": "css",
  "style attribute (quoted)": "cssInQuote",
  'style attribute (")': "cssInQuote",
  "style attribute (')": "cssInQuote",
  "style attribute (unquoted)": "css",
  "srcset attribute (quoted)": "attributeInQuote",
  'srcset attribute (")': "attributeInQuote",
  "srcset attribute (')": "attributeInQuote",
  "srcset attribute (unquoted)": "attribute",
  "meta refresh url": "attributeInQuote",
  'meta refresh url (")': "attributeInQuote",
  "meta refresh url (')": "attributeInQuote",
  "iframe srcdoc (quoted)": "html",
  'iframe srcdoc (")': "html",
  "iframe srcdoc (')": "html",
  "iframe srcdoc (unquoted)": "html",
  'iframe srcdoc nested attribute (")': "html",
  "iframe srcdoc nested attribute (')": "html",
  "template html": "html",
  "json script block (string)": "jsonString",
  "json script block": "jsonStructure",
  html: "html",
  "html comment": "htmlComment",
  "json string": "jsonString",
  "json structure": "jsonStructure",

  // New context aliases
  "rawtext element": "rawtextElement",
  "rawtext/rcdata element": "rawtextElement",
  "javascript uri": "jsUri",
  "javascript: uri": "jsUri",
  "javascript uri (hidden link)": "jsUri",
  "data uri": "dataUri",
  "data: uri": "dataUri",
  "svg context": "svgContext",
  svg: "svgContext",
  "math context": "mathContext",
  "mathml context": "mathContext",
  math: "mathContext",
  "js template literal": "jsTemplateLiteral",
  "template literal": "jsTemplateLiteral",
  "html base injection": "htmlBaseInjection",
  "html (base tag injection)": "htmlBaseInjection",
  "base injection": "htmlBaseInjection",
  "dom clobbering": "domClobber",
  "dom clobbering (id/name)": "domClobber",
  "import map": "importMap",
  "import map string": "importMapString",
  "response splitting": "responseSplitting",
  "response splitting (crlf)": "responseSplitting",
  "response splitting (crlf, headers only)": "responseSplitting",
  "response splitting (crlf, content-type override)": "responseSplitting",
  "script data block": "scriptDataBlock",
  "script data block (template)": "scriptDataBlock",
  "tag name": "tagName",
  "attribute name": "attributeName",
  "attribute name (partial)": "attributeName",

  // Internal names from payload generator (appear in otherContexts)
  eventhandlerattrinquote: "eventHandler",
  eventhandlerattr: "eventHandler",
  srcseturl: "attribute",
  srcseturlinquote: "attributeInQuote",
  urlattr: "attribute",
  urlattrinquote: "attributeInQuote",
  cssurl: "css",
  styleattr: "css",
  styleattrinquote: "cssInQuote",
  metarefresh: "attributeInQuote",
  srcdochtmlinquote: "html",
  srcdochtml: "html",
  templatehtml: "html",
  jsoninquote: "jsonString",
  json: "jsonStructure",
  rawtextelement: "rawtextElement",
  jsuri: "jsUri",
  datauri: "dataUri",
  jstemplateliteral: "jsTemplateLiteral",
  svgcontext: "svgContext",
  mathcontext: "mathContext",
  htmlbaseinjection: "htmlBaseInjection",
  domclobber: "domClobber",
  importmap: "importMap",
  importmapstring: "importMapString",
  responsesplitting: "responseSplitting",
  scriptdatablock: "scriptDataBlock",
  scriptdatablocktemplate: "scriptDataBlock",
  tagname: "tagName",
  attributename: "attributeName",
};

// Accept set for direct canonical names (lowercase form)
const CANONICAL_SET = new Set<CanonicalContext>([
  "js",
  "jsInQuote",
  "jsTemplateLiteral",
  "jsUri",
  "dataUri",
  "css",
  "cssInQuote",
  "eventHandler",
  "eventHandlerEscaped",
  "attribute",
  "attributeInQuote",
  "attributeEscaped",
  "html",
  "htmlComment",
  "htmlBaseInjection",
  "rawtextElement",
  "svgContext",
  "mathContext",
  "domClobber",
  "importMap",
  "importMapString",
  "jsonEscaped",
  "responseHeader",
  "responseSplitting",
  "jsonString",
  "jsonStructure",
  "scriptDataBlock",
  "tagName",
  "attributeName",
  "urlControl",
  "jsSink",
  "csti",
  "ssti",
  "contentType",
  "contentDisposition",
  "charsetSniffing",
  "metaTag",
  "xml",
  "eventStream",
  "jsonpCallback",
  "attributeControl",
]);

// "URL Host Control (script source)" and its subdomain/path forms (analysis/urlControl.ts).
const URL_CONTROL_LABEL = /^url (?:host|subdomain|path) control \(.+\)$/;
// "Script String into HTML Sink (innerHTML)" and its code/URL forms (analysis/jsSink.ts).
const JS_SINK_LABEL = /^script string into (?:html|code|url) sink(?:, host)? \(.+\)$/;

function markupLabelFamily(norm: string): CanonicalContext | undefined {
  if (URL_CONTROL_LABEL.test(norm)) {
    return "urlControl";
  }
  if (JS_SINK_LABEL.test(norm)) {
    return "jsSink";
  }
  if (CSTI_LABEL.test(norm)) {
    return "csti";
  }
  if (SSTI_LABEL.test(norm)) {
    return "ssti";
  }
  if (CONTENT_TYPE_LABEL.test(norm)) {
    return "contentType";
  }
  if (DISPOSITION_LABEL.test(norm)) {
    return "contentDisposition";
  }
  return undefined;
}

function documentLabelFamily(norm: string): CanonicalContext | undefined {
  if (CHARSET_LABEL.test(norm)) {
    return "charsetSniffing";
  }
  if (META_LABEL.test(norm)) {
    return "metaTag";
  }
  if (XML_LABEL.test(norm)) {
    return "xml";
  }
  if (EVENT_STREAM_LABEL.test(norm)) {
    return "eventStream";
  }
  if (JSONP_LABEL.test(norm)) {
    return "jsonpCallback";
  }
  if (ATTRIBUTE_CONTROL_LABEL.test(norm)) {
    return "attributeControl";
  }
  return undefined;
}

// Drops the decoration words "value" and "(quoted)", then matches a canonical name in any case.
function simplifiedCanonical(norm: string): CanonicalContext | undefined {
  const simplified = norm.replace(/(?<!\s)\s+value$/, "").replace(/(?<!\s)\s*\(quoted\)/, "");
  for (const canonical of CANONICAL_SET) {
    if (canonical.toLowerCase() === simplified) {
      return canonical;
    }
  }
  return undefined;
}

/** @public param-repeater's scripts/reflector-parity imports this. */
export function toCanonical(raw?: string): CanonicalContext | undefined {
  if (!raw) {
    return undefined;
  }
  const norm = raw.trim().toLowerCase();
  if (Object.hasOwn(ALIASES, norm)) {
    return ALIASES[norm];
  }
  return markupLabelFamily(norm) ?? documentLabelFamily(norm) ?? simplifiedCanonical(norm);
}

function fixedLabel(canonical: string): string | undefined {
  const labels = new Map<string, string>([
    ["js", "Script"],
    ["jsInQuote", "Script String"],
    ["jsTemplateLiteral", "JS Template Literal"],
    ["dataUri", "Data URI"],
    ["css", "Style"],
    ["cssInQuote", "Style String"],
    ["eventHandler", "Event Handler Attribute"],
    ["eventHandlerEscaped", "Event Handler Attribute (encoded)"],
    ["attribute", "Tag Attribute (unquoted) Value"],
    ["attributeInQuote", "Tag Attribute (quoted) Value"],
    ["attributeEscaped", "Tag Attribute (encoded)"],
    ["jsonEscaped", "Script (JSON block, \\uXXXX)"],
    ["jsonString", "JSON String"],
    ["jsonStructure", "JSON Structure"],
    ["html", "HTML"],
    ["htmlComment", "HTML Comment"],
    ["htmlBaseInjection", "HTML (Base Tag Injection)"],
    ["rawtextElement", "RAWTEXT/RCDATA Element"],
    ["svgContext", "SVG Context"],
    ["mathContext", "MathML Context"],
    ["domClobber", "DOM Clobbering (id/name)"],
    ["importMap", "Import Map"],
    ["importMapString", "Import Map String"],
    ["responseHeader", "Response Header"],
    ["tagName", "Tag Name"],
  ]);
  return labels.get(canonical);
}

export const CONTENT_TYPE_OVERRIDE_LABEL = "Response Splitting (CRLF, Content-Type override)";
const CONTENT_TYPE_OVERRIDE_MARK = "content-type override";

// A context whose label carries a marker: [marker, label with it, label without it].
function markedLabel(canonical: string, lower: string): string | undefined {
  if (canonical === CONTEXT.RESPONSE_SPLITTING && lower.includes(CONTENT_TYPE_OVERRIDE_MARK)) {
    return CONTENT_TYPE_OVERRIDE_LABEL;
  }
  const variants = new Map<string, [string, string, string]>([
    ["jsUri", ["(hidden link)", "JavaScript URI (hidden link)", "JavaScript URI"]],
    [
      "responseSplitting",
      ["headers only", "Response Splitting (CRLF, headers only)", "Response Splitting (CRLF)"],
    ],
    ["scriptDataBlock", ["(template)", "Script Data Block (template)", "Script Data Block"]],
    ["attributeName", ["(partial)", "Attribute Name (partial)", "Attribute Name"]],
  ]);
  const variant = variants.get(canonical);
  if (!variant) {
    return undefined;
  }
  const [marker, marked, plain] = variant;
  return lower.includes(marker) ? marked : plain;
}

// Contexts whose label is built where it is found, so the report shows it as it came.
function isLabelFamily(canonical: string): boolean {
  const families = new Set<string>([
    "urlControl",
    "jsSink",
    "csti",
    "ssti",
    "contentType",
    "contentDisposition",
    "charsetSniffing",
    "metaTag",
    "xml",
    "eventStream",
    "jsonpCallback",
    "attributeControl",
  ]);
  return families.has(canonical);
}

const HTML_COMMENT_ALIAS = "htmlcomment";

// Human readable label (used in reporting)
export function prettyPrintContext(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === HTML_COMMENT_ALIAS) {
    return "HTML Comment";
  }
  const canonical = toCanonical(raw) ?? raw; // fallback to raw
  return (
    fixedLabel(canonical) ??
    markedLabel(canonical, lower) ??
    (isLabelFamily(canonical) ? raw.trim() : canonical)
  );
}
