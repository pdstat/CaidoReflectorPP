// Base64 and UTF-8 codecs in plain TypeScript: the Caido backend runtime is not Node, so
// Buffer, atob and TextDecoder are not relied on.

const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE = STD.slice(0, 62) + "-_";
const PADDING = "=";

// Decodes standard or URL-safe base64, padded or not. undefined for any other character or
// an impossible length.
export function decodeBase64(text: string): Uint8Array | undefined {
  const body = withoutPadding(text);
  if (body.length % 4 === 1) {
    return undefined;
  }
  const bytes: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const char of body) {
    let value = STD.indexOf(char);
    if (value === -1) {
      value = URL_SAFE.indexOf(char);
    }
    if (value === -1) {
      return undefined;
    }
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

// `text` without the "=" padding at its end.
function withoutPadding(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === PADDING) {
    end--;
  }
  return text.slice(0, end);
}

export function encodeBase64(bytes: Uint8Array, isUrlSafe: boolean): string {
  const alphabet = isUrlSafe ? URL_SAFE : STD;
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const triple = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let j = 0; j < chars; j++) {
      out += alphabet[(triple >> (18 - 6 * j)) & 63];
    }
  }
  return isUrlSafe ? out : out + "=".repeat((4 - (out.length % 4)) % 4);
}

export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x80) {
      out.push(codePoint);
    } else if (codePoint < 0x800) {
      out.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 63));
    } else if (codePoint < 0x10000) {
      out.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 63), 0x80 | (codePoint & 63));
    } else {
      out.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 63),
        0x80 | ((codePoint >> 6) & 63),
        0x80 | (codePoint & 63),
      );
    }
  }
  return Uint8Array.from(out);
}

const UTF8_LEAD = [
  // [mask, lead bits, continuation bytes]
  [0x80, 0x00, 0],
  [0xe0, 0xc0, 1],
  [0xf0, 0xe0, 2],
  [0xf8, 0xf0, 3],
] as const;
const UTF8_MIN = [0, 0x80, 0x800, 0x10000] as const;
type ContinuationCount = (typeof UTF8_LEAD)[number][2];

// Strict UTF-8: undefined for a malformed, overlong or surrogate sequence.
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i] ?? 0;
    const lead = UTF8_LEAD.find(([mask, bitsOf]) => (byte & mask) === bitsOf);
    if (!lead) {
      return undefined;
    }
    const extra = lead[2];
    const codePoint = sequenceCodePoint(bytes, i, byte, extra);
    if (codePoint === undefined || !isEncodable(codePoint, extra)) {
      return undefined;
    }
    out += String.fromCodePoint(codePoint);
    i += extra + 1;
  }
  return out;
}

// Whether UTF-8 encodes `codePoint` in 1 + `extra` bytes: not overlong, not past U+10FFFF
// and not a surrogate.
function isEncodable(codePoint: number, extra: ContinuationCount): boolean {
  return !(
    codePoint < UTF8_MIN[extra] ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

// The code point of the sequence at `i` led by `lead` with `extra` continuation bytes, or
// undefined when one of them is missing or is not a continuation byte.
function sequenceCodePoint(
  bytes: Uint8Array,
  i: number,
  lead: number,
  extra: number,
): number | undefined {
  let codePoint = lead & (0x7f >> extra);
  for (let k = 1; k <= extra; k++) {
    const byte = bytes[i + k];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      return undefined;
    }
    codePoint = (codePoint << 6) | (byte & 63);
  }
  return codePoint;
}
