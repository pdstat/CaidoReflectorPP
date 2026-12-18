// Context classification helpers migrated from legacy utils.ts

// Escaped variants (attributeEscaped, eventHandlerEscaped) and a JSON script are not literal.
const ESCAPED_SUFFIX = "escaped";
const JSON_SCRIPT_CONTEXT = "jsonscript";

export function isLiteralContext(ctx: string | undefined): boolean {
  if (!ctx) {
    return false;
  }
  const k = ctx.toLowerCase();
  if (k.endsWith(ESCAPED_SUFFIX)) {
    return false;
  }
  if (k === JSON_SCRIPT_CONTEXT) {
    return false;
  }
  return true;
}

// A lowercased label matches a rule when it starts with `prefix`, equals one of `labels` or
// contains one of `words`.
interface LabelRule {
  prefix?: string;
  labels?: readonly string[];
  words?: readonly string[];
  contexts: readonly string[];
}

// The rules run in this order: a label matching several keeps the first. Built per call, not at
// import, so mutation testing can kill the mutants in it.
function labelRules(): readonly LabelRule[] {
  return [
    // An XML document or event stream (analysis/xmlSse.ts): before the generic 'attribute' check.
    {
      prefix: "xml ",
      contexts: [
        "xmlText",
        "xmlTag",
        "xmlAttrDQuote",
        "xmlAttrSQuote",
        "xmlCdata",
        "xmlComment",
        "xmlPi",
      ],
    },
    { labels: ["event stream"], contexts: ["eventStream"] },
    { words: ["json script block", "json block"], contexts: ["jsonInQuote", "json"] },
    // Must precede the generic 'script' / 'attribute' checks, whose words these labels contain.
    { words: ["script data block"], contexts: ["scriptDataBlock"] },
    { words: ["tag name"], contexts: ["tagName"] },
    { words: ["attribute name"], contexts: ["attributeName"] },
    // Must precede the generic 'script' check: "javascript uri" contains "script".
    { words: ["javascript uri"], contexts: ["jsUri"] },
    { labels: ["script"], words: ["script string", "script"], contexts: ["jsInQuote", "js"] },
    { words: ["style attribute"], contexts: ["styleAttrInQuote", "styleAttr"] },
    { labels: ["style"], words: ["style string", "style"], contexts: ["cssInQuote", "css"] },
    {
      words: ["event handler"],
      contexts: ["eventHandlerAttrInQuote", "eventHandlerAttr", "eventHandler"],
    },
    // A quoted URL/srcset/meta-refresh value whose enclosing quote breaks out escapes
    // into generic tag-attribute space, reported as attributeInQuote -- accept it here.
    { words: ["url attribute"], contexts: ["urlAttrInQuote", "urlAttr", "attributeInQuote"] },
    { words: ["css url"], contexts: ["cssUrl"] },
    { words: ["srcset"], contexts: ["srcsetUrlInQuote", "srcsetUrl", "attributeInQuote"] },
    { words: ["meta refresh"], contexts: ["metaRefresh", "attributeInQuote"] },
    { words: ["iframe srcdoc", "srcdoc"], contexts: ["srcdocHtmlInQuote", "srcdocHtml"] },
    { labels: ["template"], words: ["template html"], contexts: ["templateHtml"] },
    { words: ["html comment", "comment"], contexts: ["htmlComment"] },
    { words: ["tag attribute", "attribute"], contexts: ["attributeInQuote", "attribute"] },
    { labels: ["html"], words: ["body"], contexts: ["html"] },
  ];
}

function matchesRule(label: string, rule: LabelRule): boolean {
  if (rule.prefix !== undefined && label.startsWith(rule.prefix)) {
    return true;
  }
  if (rule.labels?.includes(label)) {
    return true;
  }
  return rule.words?.some((word) => label.includes(word)) ?? false;
}

export function allowedDetectionContextsFor(bestContext: string): Set<string> {
  const label = (bestContext || "").toLowerCase();
  const rule = labelRules().find((candidate) => matchesRule(label, candidate));
  return new Set<string>(rule?.contexts ?? []);
}
