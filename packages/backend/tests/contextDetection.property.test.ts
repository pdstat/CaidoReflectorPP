import { fc, test } from "@fast-check/vitest";

import { toCanonical } from "#analysis/contextMap";

import { MARKER, detectContext } from "./contracts/detectContext";

// docs/adr/0010, property 1. Detection runs in Caido's QuickJS, often 10-30x slower than Node: a
// body that takes this long here stalls the UI there.
const BUDGET_MS = 250;
const MAX_FRAGMENTS = 400;

// Pieces of markup, script and template syntax that move a parser between states.
const FRAGMENTS = [
  "<",
  ">",
  "</",
  "/>",
  '"',
  "'",
  "`",
  "=",
  " ",
  "/",
  "\\",
  "\n",
  "x",
  "abc",
  "<p>",
  "</p>",
  "<script>",
  "</script>",
  '<script type="text/template">',
  "<style>",
  "</style>",
  "<!--",
  "-->",
  "<!-->",
  "<![CDATA[",
  "]]>",
  '<?xml version="1.0"?>',
  "<!DOCTYPE html>",
  '<a href="',
  "<a href=",
  '<img src=x onerror="',
  "<div class=",
  "<svg>",
  "</svg>",
  "<math>",
  "<textarea>",
  "</textarea>",
  "<title>",
  "<template>",
  "<noscript>",
  '<iframe srcdoc="',
  "<base href=",
  '<meta http-equiv="refresh" content="0;url=',
  "<form action=",
  "<input value=",
  "&amp;",
  "&#39;",
  "&lt;",
  "&quot;",
  "${",
  "}",
  "{{",
  "}}",
  "javascript:",
  "data:text/html,",
  "//",
  "/*",
  "*/",
  "var a = '",
  'var b = "',
  "`${",
  "\u2028",
  "\0",
];

const markup = fc.array(fc.oneof(fc.constantFrom(...FRAGMENTS), fc.string({ maxLength: 8 })), {
  maxLength: MAX_FRAGMENTS,
});

/** A body with the marker inserted at any offset, and where it went. */
const markedBody = fc.tuple(markup, fc.nat()).map(([parts, offset]) => {
  const text = parts.join("");
  const index = offset % (text.length + 1);
  return { body: text.slice(0, index) + MARKER + text.slice(index), index };
});

// Flags the HTML generator passes along with its contexts for contextResolution.ts and its own
// later passes: the quote around a value, a name-position hit, and the string or comment that
// traps a value inside a handler, javascript: URL or srcdoc attribute. No context is reported
// from them; every other label must map to a canonical context or it vanishes from reports.
const INTERNAL_FLAGS = new Set([
  "namePositionOnly",
  "attrNamePartial",
  "attrInSQuote",
  "attrInDQuote",
  "jsInSQuote",
  "jsInDQuote",
]);
const INTERNAL_FLAG_PREFIXES = [
  "schemeTarget:",
  "eventHandlerLineComment:",
  "eventHandlerNestedString:",
  "jsUriLineComment:",
  "jsUriNestedString:",
  "srcdocNestedAttr:",
];

function isInternalFlag(label: string): boolean {
  return (
    INTERNAL_FLAGS.has(label) || INTERNAL_FLAG_PREFIXES.some((prefix) => label.startsWith(prefix))
  );
}

const kind = fc.constantFrom("html", "js", "xml" as const);

test.prop([kind, markedBody])(
  "detection finishes in budget and picks a canonical context",
  (responseKind, { body, index }) => {
    const started = performance.now();
    const { labels, expected } = detectContext(responseKind, body, index);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(BUDGET_MS);
    expect(expected).not.toBeNull();
    if (responseKind !== "xml") {
      // XML labels are the generator's own keys, which xmlLabel turns into one context.
      const unknown = labels.filter(
        (label) => toCanonical(label) === undefined && !isInternalFlag(label),
      );
      expect(unknown).toEqual([]);
    }
  },
);
