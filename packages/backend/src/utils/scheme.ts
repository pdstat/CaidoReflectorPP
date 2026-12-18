// javascript: scheme probing (docs/reflection-gap-plan.md, Q2). Variants are tried in order,
// one request each, with the variant at position 0 of the reflected value: many filters only
// look at the start of the value, so a variant behind a marker would slip past them.
const JAVASCRIPT_SCHEME = "javascript:";

export const SCHEME_VARIANTS: readonly string[] = [
  JAVASCRIPT_SCHEME,
  "JaVaScRiPt:",
  "java\tscript:",
  "java&#x09;script:",
  "&#x6a;avascript:",
  "javascript&colon;",
  "\u0001javascript:",
  "java\nscript:",
];

// The catalogue name of each variant after the first, for the encodings a report lists.
export const SCHEME_VARIANT_NAMES: Readonly<Record<string, string>> = {
  "JaVaScRiPt:": "scheme-mixed-case",
  "java\tscript:": "scheme-tab",
  "java&#x09;script:": "scheme-entity-tab",
  "&#x6a;avascript:": "scheme-entity-letter",
  "javascript&colon;": "scheme-entity-colon",
  "\u0001javascript:": "scheme-leading-control",
  "java\nscript:": "scheme-newline",
};

// How a browser reads the start of a URL attribute value (after entity decoding): leading
// C0 controls and spaces are trimmed, ASCII tab/LF/CR are removed anywhere, and the scheme
// is case-insensitive.
export function urlSchemeIsJavascript(prefix: string): boolean {
  // eslint-disable-next-line no-control-regex -- C0 controls are what browsers trim here
  const trimmed = prefix.replace(/^[\u0000- ]+/, "").replace(/[\t\n\r]/g, "");
  return trimmed.toLowerCase() === JAVASCRIPT_SCHEME;
}
