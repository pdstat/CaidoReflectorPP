import type { ParamSource } from "#core/types";
import {
  decodeCssEscapes,
  decodeHtmlEntitiesOnce,
  decodeJsEscapes,
  decodePercentU,
  safeDecodeURIComponent,
} from "#utils/decode";
import { findBaselineMatches } from "#utils/text";
import { fc, test } from "@fast-check/vitest";

// docs/adr/0010, property 4. Values from characters the server-side decoders act on, and text
// built from a value's encoded, decoded and partial echoes, so every form findBaselineMatches
// tries turns up. The two-letter values overlap themselves ("aa" in "aaaa").
const VALUE_CHARS = [
  "a",
  "B",
  "1",
  "3",
  "C",
  "5",
  "%",
  "2",
  "+",
  "&",
  "#",
  ";",
  "\\",
  "u",
  "<",
  " ",
  "é",
];
const paramValue = fc.oneof(
  fc.string({ unit: fc.constantFrom(...VALUE_CHARS), minLength: 1, maxLength: 12 }),
  fc.string({ unit: fc.constantFrom("a", "b"), minLength: 1, maxLength: 3 }),
);
const SOURCES: ParamSource[] = [
  "URL",
  "Body",
  "Cookie",
  "UrlJson",
  "BodyJson",
  "BodyJsonRaw",
  "Path",
  "Header",
];

function plusDecode(value: string): string {
  return safeDecodeURIComponent(value.replace(/\+/g, " "));
}

// The value as a server may echo it: URL-decoded up to three times, then at most one more
// decoder or a case change.
function transformsOf(value: string): Set<string> {
  const once = safeDecodeURIComponent(value);
  const twice = safeDecodeURIComponent(once);
  const bases = [value, once, plusDecode(value), twice, safeDecodeURIComponent(twice)];
  const layers: Array<(text: string) => string> = [
    (text) => text,
    decodeHtmlEntitiesOnce,
    decodeJsEscapes,
    decodeCssEscapes,
    decodePercentU,
    (text) => text.normalize("NFKC"),
    (text) => text.toUpperCase(),
    (text) => text.toLowerCase(),
  ];
  return new Set(bases.flatMap((base) => layers.map((layer) => layer(base))));
}

const valueAndText = paramValue.chain((value) => {
  const filler = fc.string({
    unit: fc.constantFrom(...Array.from(value), "%", "1"),
    maxLength: 6,
  });
  const piece = fc.oneof(
    fc.constant(value),
    fc.constant(value.toUpperCase()),
    fc.constant(value.toLowerCase()),
    fc.constant(plusDecode(value)),
    fc
      .tuple(fc.nat(value.length), fc.nat(value.length))
      .map(([start, end]) => value.slice(start, end)),
    filler,
  );
  return fc.array(piece, { maxLength: 6 }).map((parts) => [value, parts.join("")] as const);
});

test.prop([valueAndText, fc.constantFrom(...SOURCES)])(
  "every match is the value or a transform of it, in order, without overlap",
  ([value, text], source) => {
    const { matches, needle } = findBaselineMatches(text, value, source);
    if (matches.length > 0) {
      expect(transformsOf(value)).toContain(needle);
    }
    let previousEnd = 0;
    for (const [start, end] of matches) {
      expect(start).toBeGreaterThanOrEqual(previousEnd);
      expect(text.slice(start, end)).toBe(needle);
      previousEnd = end;
    }
  },
);

test.prop([valueAndText, fc.constantFrom(...SOURCES)])(
  "a literal echo is found at every non-overlapping occurrence",
  ([value, text], source) => {
    fc.pre(text.includes(value));
    const { matches, needle } = findBaselineMatches(text, value, source);
    expect(needle).toBe(value);
    expect(matches).toHaveLength(text.split(value).length - 1);
  },
);
