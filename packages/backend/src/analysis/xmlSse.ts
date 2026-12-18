import type { SeverityTier } from "#core/types";
import { XML_CLOSERS, type XmlContext } from "#payload/xmlResponseBodyPayloadGenerator";
import { detectRedirectPosition, type PageScheme } from "#analysis/redirectAnalysis";

// XML and server-sent event responses (docs/reflection-gap-plan.md, Q16).

const CARRIAGE_RETURN = "\r";
const DOUBLE_QUOTE = '"';
const LINE_FEED = "\n";
const SINGLE_QUOTE = "'";
const SLASH = "/";

const XML: Record<XmlContext, string> = {
  xmlText: "XML Text",
  xmlTag: "XML Tag",
  xmlAttrDQuote: 'XML Attribute (")',
  xmlAttrSQuote: "XML Attribute (')",
  xmlCdata: "XML CDATA",
  xmlComment: "XML Comment",
  xmlPi: "XML Processing Instruction",
};
const STYLESHEET = "XML Stylesheet Host Control";
export const EVENT_STREAM = "Event Stream";

export const XML_LABEL =
  /^xml (?:text|tag|attribute \(["']\)|cdata|comment|processing instruction|stylesheet host control)$/;
export const EVENT_STREAM_LABEL = /^event stream$/;

// The most exploitable position the value reflects in, in this order.
const PRIORITY: XmlContext[] = [
  "xmlText",
  "xmlTag",
  "xmlAttrDQuote",
  "xmlAttrSQuote",
  "xmlCdata",
  "xmlPi",
  "xmlComment",
];

export function xmlLabel(contexts: string[]): string {
  const best = PRIORITY.find((context) => contexts.includes(context)) ?? "xmlText";
  return XML[best];
}

// An element in the XHTML namespace (<x:script xmlns:x="...">) needs "<", ">", "=" and a
// quote, after whatever closes the position the value sits in.
export function xmlSeverity(label: string, chars: string[]): SeverityTier {
  if (label === STYLESHEET) {
    return "high";
  }
  const ctx = (Object.keys(XML) as XmlContext[]).find((context) => XML[context] === label);
  if (!ctx) {
    return "low";
  }
  const needed = ["<", ">", "=", ...XML_CLOSERS[ctx]];
  const hasQuote = chars.includes(DOUBLE_QUOTE) || chars.includes(SINGLE_QUOTE);
  return hasQuote && needed.every((char) => chars.includes(char)) ? "high" : "low";
}

function hrefLoadsFrom(
  tag: string,
  value: string,
  page: { chars: string[]; scheme: PageScheme },
): boolean {
  const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
  if (!href?.includes(value)) {
    return false;
  }
  const position = detectRedirectPosition(href, value, "location", page.scheme);
  const isHostControl = position === "host" || position === "host-suffix";
  return isHostControl || (position === "full-url" && page.chars.includes(SLASH));
}

// A value that sets where an <?xml-stylesheet?> loads from: its host, or the whole URL with
// a raw "/" to start one.
export function stylesheetControl(
  body: string,
  value: string,
  matches: Array<[number, number]>,
  page: { chars: string[]; scheme: PageScheme },
): string | undefined {
  for (const match of body.matchAll(/<\?xml-stylesheet\b[^?]*\?>/gi)) {
    const start = match.index ?? 0;
    if (
      !matches.some(([matchStart]) => matchStart >= start && matchStart < start + match[0].length)
    ) {
      continue;
    }
    if (hrefLoadsFrom(match[0], value, page)) {
      return STYLESHEET;
    }
  }
  return undefined;
}

export function sseInjection(chars: string[]): boolean {
  return chars.includes(LINE_FEED) || chars.includes(CARRIAGE_RETURN);
}

const XHTML_SCRIPT = '<x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script>';

const ASSESSMENT: Record<string, string> = {
  [XML.xmlText]: "Element injection in an XML document: a script in the XHTML namespace runs",
  [XML.xmlTag]: "Tag injection in an XML document: a script in the XHTML namespace runs",
  [XML.xmlAttrDQuote]: "XML attribute breakout into an element in the XHTML namespace",
  [XML.xmlAttrSQuote]: "XML attribute breakout into an element in the XHTML namespace",
  [XML.xmlCdata]: "CDATA breakout (`]]>`) into an element in the XHTML namespace",
  [XML.xmlComment]: "XML comment breakout (`-->`) into an element in the XHTML namespace",
  [XML.xmlPi]: "Processing instruction breakout (`?>`) into an element in the XHTML namespace",
  [STYLESHEET]:
    "The value sets where the document's `<?xml-stylesheet?>` loads from " +
    "(an XSLT stylesheet must be same-origin; a CSS one need not be)",
  [EVENT_STREAM]: "A raw line break in an event stream field adds event, id, retry or data lines",
};

const PREFIX: Record<string, string> = {
  [XML.xmlText]: "",
  [XML.xmlTag]: ">",
  [XML.xmlAttrDQuote]: '">',
  [XML.xmlAttrSQuote]: "'>",
  [XML.xmlCdata]: "]]>",
  [XML.xmlComment]: "-->",
  [XML.xmlPi]: "?>",
};

export function xmlSseAssessment(label: string): string | undefined {
  return ASSESSMENT[label];
}

export function xmlSsePayload(label: string): string | undefined {
  if (label === STYLESHEET) {
    return "//attacker.example/x.xsl";
  }
  if (label === EVENT_STREAM) {
    return "%0Aevent: x%0Adata: injected";
  }
  const prefix = PREFIX[label];
  return prefix === undefined ? undefined : prefix + XHTML_SCRIPT;
}
