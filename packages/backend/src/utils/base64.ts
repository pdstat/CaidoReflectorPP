// Base64 and UTF-8 codecs in plain TypeScript: the Caido backend runtime is not Node, so
// Buffer, atob and TextDecoder are not relied on.

const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE = STD.replace("+/", "-_");
const PADDING = "=";
// Base64 reads 3 bytes, 8 bits each, as 4 chars of 6 bits.
const BITS_PER_BYTE = 8;
const BITS_PER_CHAR = 6;
const BYTES_PER_GROUP = 3;
const CHARS_PER_GROUP = 4;
const BYTE_MASK = 0xff;
const CHAR_MASK = 0x3f;

// Decodes standard or URL-safe base64, padded or not. undefined for any other character or
// an impossible length.
export function decodeBase64(text: string): Uint8Array | undefined {
  const body = withoutPadding(text);
  if (body.length % CHARS_PER_GROUP === 1) {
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
    acc = (acc << BITS_PER_CHAR) | value;
    bits += BITS_PER_CHAR;
    if (bits >= BITS_PER_BYTE) {
      bits -= BITS_PER_BYTE;
      bytes.push((acc >> bits) & BYTE_MASK);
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
  for (let i = 0; i < bytes.length; i += BYTES_PER_GROUP) {
    const triple =
      ((bytes[i] ?? 0) << (2 * BITS_PER_BYTE)) |
      ((bytes[i + 1] ?? 0) << BITS_PER_BYTE) |
      (bytes[i + 2] ?? 0);
    const chars = Math.min(
      CHARS_PER_GROUP,
      Math.ceil(((bytes.length - i) * BITS_PER_BYTE) / BITS_PER_CHAR),
    );
    for (let j = 0; j < chars; j++) {
      out += alphabet.charAt((triple >> ((CHARS_PER_GROUP - 1 - j) * BITS_PER_CHAR)) & CHAR_MASK);
    }
  }
  const padding = (CHARS_PER_GROUP - (out.length % CHARS_PER_GROUP)) % CHARS_PER_GROUP;
  return isUrlSafe ? out : out + PADDING.repeat(padding);
}

// UTF-8: a lead byte, then continuation bytes of 6 payload bits each.
const CONTINUATION_BITS = 6;
const CONTINUATION_MASK = 0x3f;
const CONTINUATION_TAG = 0x80;
const CONTINUATION_TAG_MASK = 0xc0;
const TWO_BYTE_LEAD = 0xc0;
const THREE_BYTE_LEAD = 0xe0;
const FOUR_BYTE_LEAD = 0xf0;
const FIVE_BYTE_LEAD = 0xf8;
const TWO_BYTE_MIN = 0x80;
const THREE_BYTE_MIN = 0x800;
const FOUR_BYTE_MIN = 0x10000;
const MAX_CONTINUATIONS = 3;
const LEAD_PAYLOAD_MASK = 0x7f;
const MAX_CODE_POINT = 0x10ffff;
const SURROGATE_MIN = 0xd800;
const SURROGATE_MAX = 0xdfff;

// The continuation byte holding the bits of `codePoint` from `shift` up.
function continuationByte(codePoint: number, shift: number): number {
  return CONTINUATION_TAG | ((codePoint >> shift) & CONTINUATION_MASK);
}

export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < TWO_BYTE_MIN) {
      out.push(codePoint);
    } else if (codePoint < THREE_BYTE_MIN) {
      out.push(TWO_BYTE_LEAD | (codePoint >> CONTINUATION_BITS), continuationByte(codePoint, 0));
    } else if (codePoint < FOUR_BYTE_MIN) {
      out.push(
        THREE_BYTE_LEAD | (codePoint >> (2 * CONTINUATION_BITS)),
        continuationByte(codePoint, CONTINUATION_BITS),
        continuationByte(codePoint, 0),
      );
    } else {
      out.push(
        FOUR_BYTE_LEAD | (codePoint >> (MAX_CONTINUATIONS * CONTINUATION_BITS)),
        continuationByte(codePoint, 2 * CONTINUATION_BITS),
        continuationByte(codePoint, CONTINUATION_BITS),
        continuationByte(codePoint, 0),
      );
    }
  }
  return Uint8Array.from(out);
}

const UTF8_LEAD = [
  // [mask, lead bits, continuation bytes]
  [CONTINUATION_TAG, 0x00, 0],
  [THREE_BYTE_LEAD, TWO_BYTE_LEAD, 1],
  [FOUR_BYTE_LEAD, THREE_BYTE_LEAD, 2],
  [FIVE_BYTE_LEAD, FOUR_BYTE_LEAD, MAX_CONTINUATIONS],
] as const;
const UTF8_MIN = [0, TWO_BYTE_MIN, THREE_BYTE_MIN, FOUR_BYTE_MIN] as const;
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
    codePoint > MAX_CODE_POINT ||
    (codePoint >= SURROGATE_MIN && codePoint <= SURROGATE_MAX)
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
  let codePoint = lead & (LEAD_PAYLOAD_MASK >> extra);
  for (let k = 1; k <= extra; k++) {
    const byte = bytes[i + k];
    if (byte === undefined || (byte & CONTINUATION_TAG_MASK) !== CONTINUATION_TAG) {
      return undefined;
    }
    codePoint = (codePoint << CONTINUATION_BITS) | (byte & CONTINUATION_MASK);
  }
  return codePoint;
}
