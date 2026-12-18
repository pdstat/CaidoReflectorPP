// Context resolution helpers extracted from bodyReflection.ts
// Converts raw detection arrays and baseline matches into a user-facing best context label.

import { getReflectionContext } from "#analysis/bodyReflection/context";

const ATTR_IN_DQUOTE = "attrInDQuote";
const ATTR_IN_SQUOTE = "attrInSQuote";

type QuoteSuffix = ' (")' | " (')" | " (quoted)";

function flagsOf(context: unknown): unknown[] {
  return Array.isArray(context) ? context : [];
}

// The real enclosing quote of a quoted attribute.
function quoteSuffixOf(context: unknown): QuoteSuffix {
  const ctxArr = flagsOf(context);
  if (ctxArr.includes(ATTR_IN_DQUOTE)) {
    return ' (")';
  }
  if (ctxArr.includes(ATTR_IN_SQUOTE)) {
    return " (')";
  }
  return " (quoted)";
}

// The single quote wins here, where quoteSuffixOf prefers the double.
function quotedAttributeLabel(context: unknown): string {
  const ctxArr = flagsOf(context);
  if (ctxArr.includes(ATTR_IN_SQUOTE)) {
    return "Tag Attribute (') Value";
  }
  if (ctxArr.includes(ATTR_IN_DQUOTE)) {
    return 'Tag Attribute (") Value';
  }
  return "Tag Attribute (quoted) Value";
}

/** @public param-repeater's scripts/reflector-parity imports this. */
export function resolveBestContext(
  baselineMatches: Array<[number, number]>,
  bodyText: string,
  tags: any,
  contextInfo: any,
): string {
  let bestContext = getReflectionContext(baselineMatches, bodyText, tags);
  if (contextInfo && contextInfo.context) {
    const ctxArr = contextInfo?.context ?? [];
    // The real enclosing quote of a quoted attribute, so scoring rejects a
    // non-enclosing quote (inert) and credits the enclosing one (a breakout).
    const quoteSuffix = quoteSuffixOf(ctxArr);
    if (ctxArr.includes("jsTemplateLiteral")) {
      bestContext = "JS Template Literal";
    } else if (ctxArr.includes("jsUri")) {
      bestContext = "JavaScript URI";
    } else if (ctxArr.includes("jsInQuote")) {
      bestContext = ctxArr.includes("jsInSQuote") ? "Script String (')" : 'Script String (")';
    } else if (ctxArr.includes("js")) {
      bestContext = "Script";
    } else if (ctxArr.includes("scriptDataBlock")) {
      bestContext = ctxArr.includes("scriptDataBlockTemplate")
        ? "Script Data Block (template)"
        : "Script Data Block";
    } else if (ctxArr.includes("importMapString")) {
      bestContext = "Import Map String";
    } else if (ctxArr.includes("importMap")) {
      bestContext = "Import Map";
    } else if (ctxArr.includes("jsonString")) {
      bestContext = "JSON String";
    } else if (ctxArr.includes("cssInQuote")) {
      bestContext = 'Style String (")';
    } else if (ctxArr.includes("css")) {
      bestContext = "Style";
    } else if (ctxArr.includes("jsonStructure")) {
      bestContext = "JSON Structure";
    } else if (ctxArr.includes("eventHandlerAttrInQuote")) {
      bestContext = "Event Handler Attribute (quoted)";
    } else if (ctxArr.includes("eventHandlerAttr")) {
      bestContext = "Event Handler Attribute (unquoted)";
    } else if (ctxArr.includes("eventHandler")) {
      bestContext = "Event Handler Attribute";
    } else if (ctxArr.includes("tagName")) {
      bestContext = "Tag Name";
    } else if (ctxArr.includes("attributeName")) {
      bestContext = ctxArr.includes("attrNamePartial")
        ? "Attribute Name (partial)"
        : "Attribute Name";
    } else if (ctxArr.includes("dataUri")) {
      bestContext = "Data URI";
    } else if (ctxArr.includes("urlAttrInQuote")) {
      bestContext = "URL Attribute" + quoteSuffix;
    } else if (ctxArr.includes("urlAttr")) {
      bestContext = "URL Attribute (unquoted)";
    } else if (ctxArr.includes("cssUrl")) {
      bestContext = "CSS url()";
    } else if (ctxArr.includes("styleAttrInQuote")) {
      bestContext = "Style Attribute" + quoteSuffix;
    } else if (ctxArr.includes("styleAttr")) {
      bestContext = "Style Attribute (unquoted)";
    } else if (ctxArr.includes("srcsetUrlInQuote")) {
      bestContext = "Srcset Attribute" + quoteSuffix;
    } else if (ctxArr.includes("srcsetUrl")) {
      bestContext = "Srcset Attribute (unquoted)";
    } else if (ctxArr.includes("metaRefresh")) {
      bestContext = "Meta Refresh URL" + (quoteSuffix === " (quoted)" ? "" : quoteSuffix);
    } else if (ctxArr.includes("srcdocHtmlInQuote")) {
      bestContext = "Iframe Srcdoc" + quoteSuffix;
    } else if (ctxArr.includes("srcdocHtml")) {
      bestContext = "Iframe Srcdoc (unquoted)";
    } else if (ctxArr.includes("templateHtml")) {
      bestContext = "Template HTML";
    } else if (ctxArr.includes("jsonInQuote")) {
      bestContext = "JSON Script Block (string)";
    } else if (ctxArr.includes("json")) {
      bestContext = "JSON Script Block";
    } else if (ctxArr.includes("attributeInQuote")) {
      bestContext = quotedAttributeLabel(ctxArr);
    } else if (ctxArr.includes("attribute")) {
      bestContext = "Tag Attribute (unquoted) Value";
    } else if (ctxArr.includes("domClobber")) {
      bestContext = "DOM Clobbering (id/name)";
    } else if (ctxArr.includes("attributeEscaped")) {
      bestContext = "Tag Attribute (encoded)";
    } else if (ctxArr.includes("svgContext")) {
      bestContext = "SVG Context";
    } else if (ctxArr.includes("mathContext")) {
      bestContext = "MathML Context";
    } else if (ctxArr.includes("rawtextElement")) {
      bestContext = "RAWTEXT/RCDATA Element";
    } else if (ctxArr.includes("htmlBaseInjection")) {
      bestContext = "HTML (Base Tag Injection)";
    } else if (ctxArr.includes("htmlComment")) {
      bestContext = "HTML Comment";
    } else if (ctxArr.includes("html")) {
      bestContext = "HTML";
    }
  }
  return bestContext;
}
