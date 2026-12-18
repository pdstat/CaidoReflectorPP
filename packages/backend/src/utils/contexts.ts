// Context classification helpers migrated from legacy utils.ts

export const isLiteralContext = (ctx: string | undefined): boolean => {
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
  const label = (bestContext || "").toLowerCase();
  return (
    dataContexts(label) ??
    nameAndScriptContexts(label) ??
    styleAndAttrValueContexts(label) ??
    urlAndDocumentContexts(label) ??
    genericContexts(label) ??
    new Set<string>()
  );
};

// The checks below run in this order: a label matching several keeps the first.
function dataContexts(label: string): Set<string> | undefined {
  // An XML document or event stream (analysis/xmlSse.ts): before the generic 'attribute' check.
  if (label.startsWith("xml ")) {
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
  if (label === "event stream") {
    return new Set(["eventStream"]);
  }
  if (label.includes("json script block") || label.includes("json block")) {
    return new Set(["jsonInQuote", "json"]);
  }
  // Must precede the generic 'script' / 'attribute' checks, whose words these labels contain.
  if (label.includes("script data block")) {
    return new Set(["scriptDataBlock"]);
  }
  return undefined;
}

function nameAndScriptContexts(label: string): Set<string> | undefined {
  if (label.includes("tag name")) {
    return new Set(["tagName"]);
  }
  if (label.includes("attribute name")) {
    return new Set(["attributeName"]);
  }
  // Must precede the generic 'script' check: "javascript uri" contains "script".
  if (label.includes("javascript uri")) {
    return new Set(["jsUri"]);
  }
  if (label.includes("script string") || label === "script" || label.includes("script")) {
    return new Set(["jsInQuote", "js"]);
  }
  return undefined;
}

function styleAndAttrValueContexts(label: string): Set<string> | undefined {
  if (label.includes("style attribute")) {
    return new Set(["styleAttrInQuote", "styleAttr"]);
  }
  if (label.includes("style string") || label === "style" || label.includes("style")) {
    return new Set(["cssInQuote", "css"]);
  }
  if (label.includes("event handler")) {
    return new Set(["eventHandlerAttrInQuote", "eventHandlerAttr", "eventHandler"]);
  }
  // A quoted URL/srcset/meta-refresh value whose enclosing quote breaks out escapes
  // into generic tag-attribute space, reported as attributeInQuote -- accept it here.
  if (label.includes("url attribute")) {
    return new Set(["urlAttrInQuote", "urlAttr", "attributeInQuote"]);
  }
  return undefined;
}

function urlAndDocumentContexts(label: string): Set<string> | undefined {
  if (label.includes("css url")) {
    return new Set(["cssUrl"]);
  }
  if (label.includes("srcset")) {
    return new Set(["srcsetUrlInQuote", "srcsetUrl", "attributeInQuote"]);
  }
  if (label.includes("meta refresh")) {
    return new Set(["metaRefresh", "attributeInQuote"]);
  }
  if (label.includes("iframe srcdoc") || label.includes("srcdoc")) {
    return new Set(["srcdocHtmlInQuote", "srcdocHtml"]);
  }
  if (label.includes("template html") || label === "template") {
    return new Set(["templateHtml"]);
  }
  return undefined;
}

function genericContexts(label: string): Set<string> | undefined {
  if (label.includes("html comment") || label.includes("comment")) {
    return new Set(["htmlComment"]);
  }
  if (label.includes("tag attribute") || label.includes("attribute")) {
    return new Set(["attributeInQuote", "attribute"]);
  }
  if (label === "html" || label.includes("body")) {
    return new Set(["html"]);
  }
  return undefined;
}
