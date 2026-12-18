// Decoding steps the payload generators combine to build the variants a reflected
// marker may appear as. Each generator applies its own subset in its own order.

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function decodeBasicHtmlEntities(value: string): string {
  return value.replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
}

// The highest Unicode code point.
const MAX_CODE_POINT = 0x10ffff;

const ONCE_NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

// Entities decoded the way the HTML parser does it, in one pass: "&amp;#39;" is "&#39;",
// not a quote. Numeric references and the legacy names (all but apos) need no ";".
export function decodeHtmlEntitiesOnce(value: string): string {
  return value.replace(
    /&(?:#(\d+);?|#x([0-9a-f]+);?|(lt|gt|amp|quot);?|(apos);)/gi,
    (match: string, dec?: string, hex?: string, legacy?: string, apos?: string) => {
      if (dec) {
        return String.fromCharCode(parseInt(dec, 10));
      }
      if (hex) {
        return String.fromCharCode(parseInt(hex, 16));
      }
      return ONCE_NAMED[(legacy ?? apos ?? "").toLowerCase()] ?? match;
    },
  );
}

export function decodeHtmlEntities(value: string): string {
  return decodeBasicHtmlEntities(value)
    .replace(/&#(\d+);/g, (_match, digits: string) => String.fromCharCode(parseInt(digits, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

// A \u{} escape above U+10FFFF is a JS syntax error, not a character: keep its text.
export function decodeCodePointEscape(escape: string, hex: string): string {
  const codePoint = parseInt(hex, 16);
  return codePoint > MAX_CODE_POINT ? escape : String.fromCodePoint(codePoint);
}

export function decodeJsHexUnicodeEscapes(value: string): string {
  return value
    .replace(/\\x([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u\{([0-9a-f]+)\}/gi, decodeCodePointEscape)
    .replace(/\\u([0-9a-f]{4})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

export function decodeJsEscapes(value: string): string {
  return decodeJsHexUnicodeEscapes(value).replace(/\\([0-3]?[0-7]{1,2})/g, (_match, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

// CSS escapes: one to six hex digits and the single whitespace char that may end them.
export function decodeCssEscapes(value: string): string {
  return value.replace(/\\([0-9a-f]{1,6})[ \t\n]?/gi, decodeCodePointEscape);
}

// The non-standard %uXXXX escapes (JS escape(), IIS and some WAF decoders).
export function decodePercentU(value: string): string {
  return value.replace(/%u([0-9a-f]{4})/gi, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}
