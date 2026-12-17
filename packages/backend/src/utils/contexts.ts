// Context classification helpers migrated from legacy utils.ts

export const isLiteralContext = (ctx: string): boolean => {
  if (!ctx) {
    return false;
  }
  const k = ctx.toLowerCase();
  if (k.endsWith("escaped")) {
    return false;
  } // escaped variants (attributeEscaped, eventHandlerEscaped)
  if (k === "jsonscript") {
    return false;
  }
  return true;
};

export const allowedDetectionContextsFor = (bestContext: string): Set<string> => {
  const c = (bestContext || "").toLowerCase();
  // An XML document or event stream (analysis/xmlSse.ts): before the generic 'attribute' check.
  if (c.startsWith("xml ")) {
    return new Set([
      "xmlText",
      "xmlTag",
      "xmlAttrDQuote",
      "xmlAttrSQuote",
      "xmlCdata",
      "xmlComment",
      "xmlPi",
    ]);
  }
  if (c === "event stream") {
    return new Set(["eventStream"]);
  }
  if (c.includes("json script block") || c.includes("json block")) {
    return new Set(["jsonInQuote", "json"]);
  }
  // Must precede the generic 'script' / 'attribute' checks, whose words these labels contain.
  if (c.includes("script data block")) {
    return new Set(["scriptDataBlock"]);
  }
  if (c.includes("tag name")) {
    return new Set(["tagName"]);
  }
  if (c.includes("attribute name")) {
    return new Set(["attributeName"]);
  }
  // Must precede the generic 'script' check: "javascript uri" contains "script".
  if (c.includes("javascript uri")) {
    return new Set(["jsUri"]);
  }
  if (c.includes("script string") || c === "script" || c.includes("script")) {
    return new Set(["jsInQuote", "js"]);
  }
  if (c.includes("style attribute")) {
    return new Set(["styleAttrInQuote", "styleAttr"]);
  }
  if (c.includes("style string") || c === "style" || c.includes("style")) {
    return new Set(["cssInQuote", "css"]);
  }
  if (c.includes("event handler")) {
    return new Set(["eventHandlerAttrInQuote", "eventHandlerAttr", "eventHandler"]);
  }
  // A quoted URL/srcset/meta-refresh value whose enclosing quote breaks out escapes
  // into generic tag-attribute space, reported as attributeInQuote -- accept it here.
  if (c.includes("url attribute")) {
    return new Set(["urlAttrInQuote", "urlAttr", "attributeInQuote"]);
  }
  if (c.includes("css url")) {
    return new Set(["cssUrl"]);
  }
  if (c.includes("srcset")) {
    return new Set(["srcsetUrlInQuote", "srcsetUrl", "attributeInQuote"]);
  }
  if (c.includes("meta refresh")) {
    return new Set(["metaRefresh", "attributeInQuote"]);
  }
  if (c.includes("iframe srcdoc") || c.includes("srcdoc")) {
    return new Set(["srcdocHtmlInQuote", "srcdocHtml"]);
  }
  if (c.includes("template html") || c === "template") {
    return new Set(["templateHtml"]);
  }
  if (c.includes("html comment") || c.includes("comment")) {
    return new Set(["htmlComment"]);
  }
  if (c.includes("tag attribute") || c.includes("attribute")) {
    return new Set(["attributeInQuote", "attribute"]);
  }
  if (c === "html" || c.includes("body")) {
    return new Set(["html"]);
  }
  return new Set<string>();
};
