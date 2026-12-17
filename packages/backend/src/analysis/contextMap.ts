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
  JS: "js" as CanonicalContext,
  JS_IN_QUOTE: "jsInQuote" as CanonicalContext,
  JS_TEMPLATE_LITERAL: "jsTemplateLiteral" as CanonicalContext,
  JS_URI: "jsUri" as CanonicalContext,
  DATA_URI: "dataUri" as CanonicalContext,
  CSS: "css" as CanonicalContext,
  CSS_IN_QUOTE: "cssInQuote" as CanonicalContext,
  EVENT_HANDLER: "eventHandler" as CanonicalContext,
  EVENT_HANDLER_ESCAPED: "eventHandlerEscaped" as CanonicalContext,
  ATTRIBUTE: "attribute" as CanonicalContext,
  ATTRIBUTE_IN_QUOTE: "attributeInQuote" as CanonicalContext,
  ATTRIBUTE_ESCAPED: "attributeEscaped" as CanonicalContext,
  HTML: "html" as CanonicalContext,
  HTML_COMMENT: "htmlComment" as CanonicalContext,
  HTML_BASE_INJECTION: "htmlBaseInjection" as CanonicalContext,
  RAWTEXT_ELEMENT: "rawtextElement" as CanonicalContext,
  SVG_CONTEXT: "svgContext" as CanonicalContext,
  MATH_CONTEXT: "mathContext" as CanonicalContext,
  DOM_CLOBBER: "domClobber" as CanonicalContext,
  IMPORT_MAP: "importMap" as CanonicalContext,
  IMPORT_MAP_STRING: "importMapString" as CanonicalContext,
  JSON_STRING: "jsonString" as CanonicalContext,
  JSON_STRUCTURE: "jsonStructure" as CanonicalContext,
  JSON_ESCAPED: "jsonEscaped" as CanonicalContext,
  SCRIPT_DATA_BLOCK: "scriptDataBlock" as CanonicalContext,
  TAG_NAME: "tagName" as CanonicalContext,
  ATTRIBUTE_NAME: "attributeName" as CanonicalContext,
  URL_CONTROL: "urlControl" as CanonicalContext,
  JS_SINK: "jsSink" as CanonicalContext,
  CSTI: "csti" as CanonicalContext,
  SSTI: "ssti" as CanonicalContext,
  CONTENT_TYPE: "contentType" as CanonicalContext,
  XML: "xml" as CanonicalContext,
  EVENT_STREAM: "eventStream" as CanonicalContext,
  JSONP_CALLBACK: "jsonpCallback" as CanonicalContext,
  ATTRIBUTE_CONTROL: "attributeControl" as CanonicalContext,
  CONTENT_DISPOSITION: "contentDisposition" as CanonicalContext,
  CHARSET_SNIFFING: "charsetSniffing" as CanonicalContext,
  META_TAG: "metaTag" as CanonicalContext,
  RESPONSE_HEADER: "responseHeader" as CanonicalContext,
  RESPONSE_SPLITTING: "responseSplitting" as CanonicalContext,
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

export function toCanonical(raw?: string): CanonicalContext | undefined {
  if (!raw) {
    return undefined;
  }
  const norm = raw.trim().toLowerCase();
  if ((ALIASES as any)[norm]) {
    return ALIASES[norm];
  }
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
  // remove common decoration words
  const simplified = norm.replace(/\s+value$/, "").replace(/\s*\(quoted\)/, "");
  // Direct lowercase canonical match (case-insensitive for camelCase entries)
  for (const c of CANONICAL_SET) {
    if (c.toLowerCase() === simplified) {
      return c;
    }
  }
  return undefined; // unknown / leave as-is at call site if needed
}

// Human readable label (used in reporting)
export function prettyPrintContext(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === "htmlcomment") {
    return "HTML Comment";
  }
  const canonical = toCanonical(raw) ?? raw; // fallback to raw
  switch (canonical) {
    case "js":
      return "Script";
    case "jsInQuote":
      return "Script String";
    case "jsTemplateLiteral":
      return "JS Template Literal";
    case "jsUri":
      return lower.includes("(hidden link)") ? "JavaScript URI (hidden link)" : "JavaScript URI";
    case "dataUri":
      return "Data URI";
    case "css":
      return "Style";
    case "cssInQuote":
      return "Style String";
    case "eventHandler":
      return "Event Handler Attribute";
    case "eventHandlerEscaped":
      return "Event Handler Attribute (encoded)";
    case "attribute":
      return "Tag Attribute (unquoted) Value";
    case "attributeInQuote":
      return "Tag Attribute (quoted) Value";
    case "attributeEscaped":
      return "Tag Attribute (encoded)";
    case "jsonEscaped":
      return "Script (JSON block, \\uXXXX)";
    case "jsonString":
      return "JSON String";
    case "jsonStructure":
      return "JSON Structure";
    case "html":
      return "HTML";
    case "htmlComment":
      return "HTML Comment";
    case "htmlBaseInjection":
      return "HTML (Base Tag Injection)";
    case "rawtextElement":
      return "RAWTEXT/RCDATA Element";
    case "svgContext":
      return "SVG Context";
    case "mathContext":
      return "MathML Context";
    case "domClobber":
      return "DOM Clobbering (id/name)";
    case "importMap":
      return "Import Map";
    case "importMapString":
      return "Import Map String";
    case "responseHeader":
      return "Response Header";
    case "responseSplitting":
      return lower.includes("headers only")
        ? "Response Splitting (CRLF, headers only)"
        : "Response Splitting (CRLF)";
    case "scriptDataBlock":
      return lower.includes("(template)") ? "Script Data Block (template)" : "Script Data Block";
    case "tagName":
      return "Tag Name";
    case "attributeName":
      return lower.includes("(partial)") ? "Attribute Name (partial)" : "Attribute Name";
    case "urlControl":
      return raw.trim();
    case "jsSink":
      return raw.trim();
    case "csti":
      return raw.trim();
    case "ssti":
      return raw.trim();
    case "contentType":
      return raw.trim();
    case "contentDisposition":
      return raw.trim();
    case "charsetSniffing":
      return raw.trim();
    case "metaTag":
      return raw.trim();
    case "xml":
      return raw.trim();
    case "eventStream":
      return raw.trim();
    case "jsonpCallback":
      return raw.trim();
    case "attributeControl":
      return raw.trim();
    default:
      return canonical;
  }
}
