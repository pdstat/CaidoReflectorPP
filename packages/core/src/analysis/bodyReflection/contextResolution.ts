// Context resolution helpers extracted from bodyReflection.ts
// Converts raw detection arrays and baseline matches into a user-facing best context label.

import { getReflectionContext, type Tag } from "#analysis/bodyReflection/context";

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

type FlagLabel = [flag: string, label: string];

// The labels in priority order: the first flag the context holds names it.
function flagLabels(
  context: unknown,
  hasFlag: (flag: string) => boolean,
  quoteSuffix: QuoteSuffix,
): FlagLabel[] {
  return [
    ["jsTemplateLiteral", "JS Template Literal"],
    ["jsUri", "JavaScript URI"],
    ["jsInQuote", hasFlag("jsInSQuote") ? "Script String (')" : 'Script String (")'],
    ["js", "Script"],
    [
      "scriptDataBlock",
      hasFlag("scriptDataBlockTemplate") ? "Script Data Block (template)" : "Script Data Block",
    ],
    ["importMapString", "Import Map String"],
    ["importMap", "Import Map"],
    ["jsonString", "JSON String"],
    ["cssInQuote", 'Style String (")'],
    ["css", "Style"],
    ["jsonStructure", "JSON Structure"],
    ["eventHandlerAttrInQuote", "Event Handler Attribute (quoted)"],
    ["eventHandlerAttr", "Event Handler Attribute (unquoted)"],
    ["eventHandler", "Event Handler Attribute"],
    ["tagName", "Tag Name"],
    ["attributeName", hasFlag("attrNamePartial") ? "Attribute Name (partial)" : "Attribute Name"],
    ["dataUri", "Data URI"],
    ["urlAttrInQuote", "URL Attribute" + quoteSuffix],
    ["urlAttr", "URL Attribute (unquoted)"],
    ["cssUrl", "CSS url()"],
    ["styleAttrInQuote", "Style Attribute" + quoteSuffix],
    ["styleAttr", "Style Attribute (unquoted)"],
    ["srcsetUrlInQuote", "Srcset Attribute" + quoteSuffix],
    ["srcsetUrl", "Srcset Attribute (unquoted)"],
    ["metaRefresh", "Meta Refresh URL" + (quoteSuffix === " (quoted)" ? "" : quoteSuffix)],
    ["srcdocHtmlInQuote", "Iframe Srcdoc" + quoteSuffix],
    ["srcdocHtml", "Iframe Srcdoc (unquoted)"],
    ["templateHtml", "Template HTML"],
    ["jsonInQuote", "JSON Script Block (string)"],
    ["json", "JSON Script Block"],
    ["attributeInQuote", quotedAttributeLabel(context)],
    ["attribute", "Tag Attribute (unquoted) Value"],
    ["domClobber", "DOM Clobbering (id/name)"],
    ["attributeEscaped", "Tag Attribute (encoded)"],
    ["svgContext", "SVG Context"],
    ["mathContext", "MathML Context"],
    ["rawtextElement", "RAWTEXT/RCDATA Element"],
    ["htmlBaseInjection", "HTML (Base Tag Injection)"],
    ["htmlComment", "HTML Comment"],
    ["html", "HTML"],
  ];
}

/** @public param-repeater's scripts/reflector-parity imports this. */
export function resolveBestContext(
  baselineMatches: Array<[number, number]>,
  bodyText: string,
  tags: Tag[] | undefined,
  contextInfo: { context?: string[] | undefined } | undefined,
): string {
  const bestContext = getReflectionContext(baselineMatches, bodyText, tags);
  if (!contextInfo?.context) {
    return bestContext;
  }
  const ctxArr = contextInfo.context;
  function hasFlag(flag: string): boolean {
    return ctxArr.includes(flag);
  }
  // The real enclosing quote of a quoted attribute, so scoring rejects a
  // non-enclosing quote (inert) and credits the enclosing one (a breakout).
  const quoteSuffix = quoteSuffixOf(ctxArr);
  for (const [flag, label] of flagLabels(ctxArr, hasFlag, quoteSuffix)) {
    if (hasFlag(flag)) {
      return label;
    }
  }
  return bestContext;
}
