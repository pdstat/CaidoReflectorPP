import { decodeBase64, decodeUtf8, encodeBase64, encodeUtf8 } from "#utils/base64";
import {
  decodeCssEscapes,
  decodeHtmlEntities,
  decodeHtmlEntitiesOnce,
  decodeJsEscapes,
  decodeJsHexUnicodeEscapes,
  decodePercentU,
  safeDecodeURIComponent,
} from "#utils/decode";
import { fc, test } from "@fast-check/vitest";

const BACKSLASH = "\\";

function hex(code: number, width: number): string {
  return code.toString(16).padStart(width, "0");
}

// Escapes every UTF-16 unit, or every code point, of text with escape. The plugin only decodes,
// so the encoders live here.
function escapeUnits(text: string, escape: (unit: number) => string): string {
  return Array.from({ length: text.length }, (_unit, index) => escape(text.charCodeAt(index))).join(
    "",
  );
}

function escapeCodePoints(text: string, escape: (codePoint: number) => string): string {
  return Array.from(text, (char) => escape(char.codePointAt(0) ?? 0)).join("");
}

type Codec = (text: string) => string;

// Each case escapes the whole string, so a decoder that rescans its own output, and decodes a
// char twice, fails the round trip.
const ROUND_TRIPS: Array<[string, Codec, Codec]> = [
  [
    "decimal entity",
    decodeHtmlEntitiesOnce,
    (text) => escapeUnits(text, (unit) => `&#${String(unit)};`),
  ],
  [
    "hex entity",
    decodeHtmlEntitiesOnce,
    (text) => escapeUnits(text, (unit) => `&#x${hex(unit, 1)};`),
  ],
  [
    "JS \\u escape",
    decodeJsHexUnicodeEscapes,
    (text) => escapeUnits(text, (unit) => `${BACKSLASH}u${hex(unit, 4)}`),
  ],
  [
    "JS \\u{} escape",
    decodeJsHexUnicodeEscapes,
    (text) => escapeCodePoints(text, (point) => `${BACKSLASH}u{${hex(point, 1)}}`),
  ],
  [
    "CSS escape",
    decodeCssEscapes,
    (text) => escapeCodePoints(text, (point) => `${BACKSLASH}${hex(point, 1)} `),
  ],
  ["%u escape", decodePercentU, (text) => escapeUnits(text, (unit) => `%u${hex(unit, 4)}`)],
];

const anyText = fc.string({ unit: "binary", maxLength: 40 });
const wellFormedText = fc.string({ unit: "grapheme", maxLength: 40 });

describe.each(ROUND_TRIPS)("%s", (_name, decode, encode) => {
  test.prop([anyText])("decodes the escaped string back to the string", (text) => {
    expect(decode(encode(text))).toBe(text);
  });
});

test.prop([wellFormedText])("percent-decoding inverts encodeURIComponent", (text) => {
  expect(safeDecodeURIComponent(encodeURIComponent(text))).toBe(text);
});

test.prop([anyText])("percent-decoding never throws, and returns bad input unchanged", (text) => {
  let expected = text;
  try {
    expected = decodeURIComponent(text);
  } catch {
    // safeDecodeURIComponent returns its input here
  }
  expect(safeDecodeURIComponent(text)).toBe(expected);
});

const DECODERS: Array<[string, Codec, string]> = [
  ["decodeHtmlEntitiesOnce", decodeHtmlEntitiesOnce, "&"],
  ["decodeHtmlEntities", decodeHtmlEntities, "&"],
  ["decodeJsEscapes", decodeJsEscapes, BACKSLASH],
  ["decodeCssEscapes", decodeCssEscapes, BACKSLASH],
  ["decodePercentU", decodePercentU, "%"],
  ["safeDecodeURIComponent", safeDecodeURIComponent, "%"],
];

describe.each(DECODERS)("%s", (_name, decode, escapeChar) => {
  test.prop([anyText])("leaves text without its escape character unchanged", (text) => {
    const plain = text.replaceAll(escapeChar, "");
    expect(decode(plain)).toBe(plain);
  });
});

test.prop([fc.uint8Array({ maxLength: 64 }), fc.boolean()])(
  "base64 decodes what it encodes, standard or URL-safe",
  (bytes, isUrlSafe) => {
    expect(decodeBase64(encodeBase64(bytes, isUrlSafe))).toEqual(bytes);
  },
);

test.prop([wellFormedText])("UTF-8 decodes what it encodes", (text) => {
  expect(decodeUtf8(encodeUtf8(text))).toBe(text);
});

// Sequences built from a lead byte and the continuation bytes it calls for, both at the edges
// of their ranges, so overlong forms, surrogates and code points past U+10FFFF turn up as
// often as well-formed ones. Arbitrary bytes between them cover the malformed rest.
const LEADS: Array<[number, number]> = [
  [0xc0, 1],
  [0xc1, 1],
  [0xc2, 1],
  [0xdf, 1],
  [0xe0, 2],
  [0xed, 2],
  [0xef, 2],
  [0xf0, 3],
  [0xf4, 3],
  [0xf5, 3],
];
const continuation = fc.constantFrom(0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf);
const sequence = fc
  .constantFrom(...LEADS)
  .chain(([lead, count]) =>
    fc.array(continuation, { minLength: count, maxLength: count }).map((rest) => [lead, ...rest]),
  );
const anyByte = fc.integer({ min: 0, max: 255 }).map((byte) => [byte]);
const utf8ishBytes = fc
  .array(fc.oneof(sequence, anyByte), { maxLength: 6 })
  .map((chunks) => Uint8Array.from(chunks.flat()));

test.prop([utf8ishBytes])("UTF-8 decoding agrees with a fatal TextDecoder", (bytes) => {
  let expected: string | undefined;
  try {
    expected = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    expected = undefined;
  }
  expect(decodeUtf8(bytes)).toBe(expected);
});
