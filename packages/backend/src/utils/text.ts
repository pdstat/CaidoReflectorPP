// Text & encoding related helpers
import type { EngineHooks, HookSdk } from "#core/hooks";
import type { ParamSource, ServerDecoder } from "#core/types";
import {
  decodeCssEscapes,
  decodeHtmlEntitiesOnce,
  decodeJsEscapes,
  decodePercentU,
  safeDecodeURIComponent,
} from "#utils/decode";

const DEFAULT_RANDOM_LENGTH = 8;
// Setting this bit lower-cases an ASCII letter.
const ASCII_LOWER_BIT = 0x20;

// Starts with a letter: a marker that lands in a tag-name position ("<VAL") must still
// open a tag, and "<" followed by a digit is parsed as text.
export function randomValue(
  hooks: Pick<EngineHooks, "random">,
  length = DEFAULT_RANDOM_LENGTH,
): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const chars = letters + "0123456789";
  let out = length > 0 ? letters.charAt(Math.floor(hooks.random() * letters.length)) : "";
  for (let i = 1; i < length; i++) {
    out += chars.charAt(Math.floor(hooks.random() * chars.length));
  }
  return out;
}

function containsUrlEncodedValues(str: unknown): boolean {
  if (typeof str !== "string" || str.length === 0) {
    return false;
  }
  // case-insensitive: handles %2a, %2A, etc.
  return /%[0-9A-F]{2}/i.test(str);
}

function findAll(text: string, needle: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (needle.length === 0) {
    return out;
  }

  let startIndex = 0;
  for (;;) {
    const start = text.indexOf(needle, startIndex);
    if (start === -1) {
      break;
    }
    const end = start + needle.length;
    out.push([start, end]);
    startIndex = end; // non-overlapping, same behavior as your original
  }
  return out;
}

// Whether `name` (lowercase ASCII) follows the "<" at body[ltAt], ASCII case-insensitively.
function opensTag(body: string, ltAt: number, name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    if ((body.charCodeAt(ltAt + 1 + i) | ASCII_LOWER_BIT) !== name.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

/**
 * Every match of a /gi regex whose matches all start with "<" + name, the same matches
 * body.matchAll would give. `sticky` is that regex with the flags "iy" instead of "gi"; it
 * is tried only where such a tag opens, found with indexOf: QuickJS has no literal
 * prefilter, so a whole-body regex costs ~30 ns a char, half a second on a 12 MB script.
 *
 * Args:
 *   body: the text to search.
 *   name: the tag name, lowercase ASCII letters.
 *   sticky: the regex, with the "y" flag; its lastIndex is overwritten.
 */
export function matchTags(body: string, name: string, sticky: RegExp): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  let ltAt = body.indexOf("<");
  while (ltAt !== -1) {
    let next = ltAt + 1;
    if (opensTag(body, ltAt, name)) {
      sticky.lastIndex = ltAt;
      const match = sticky.exec(body);
      if (match) {
        out.push(match);
        next = ltAt + Math.max(match[0].length, 1);
      }
    }
    ltAt = body.indexOf("<", next);
  }
  return out;
}

export function findMatches(
  text: string | undefined,
  substring: string,
  isFromProbe = false,
  sdk?: HookSdk,
): Array<[number, number]> {
  if (!text) {
    return [];
  }

  // 1) literal match
  const literalMatches = findAll(text, substring);
  if (literalMatches.length > 0) {
    return literalMatches;
  }

  // If trying to find matches from a probe, no need to try decoding
  if (isFromProbe) {
    return [];
  }

  // If it doesn't look URL-encoded at all, we're done.
  if (!containsUrlEncodedValues(substring)) {
    return [];
  }

  if (sdk) {
    sdk.hooks.log(
      `[Reflector++] No literal matches for "${substring}", trying URL-decoded variants`,
    );
  }

  return decodedMatches(text, substring);
}

// Matches of `substring` URL-decoded once, else twice (a double-encoded input).
function decodedMatches(text: string, substring: string): Array<[number, number]> {
  let onceDecoded: string;
  try {
    onceDecoded = decodeURIComponent(substring);
  } catch {
    // malformed percent-encoding; nothing more to do
    return [];
  }

  const onceDecodedMatches = findAll(text, onceDecoded);
  if (onceDecodedMatches.length > 0) {
    return onceDecodedMatches;
  }

  try {
    const twiceDecoded = decodeURIComponent(onceDecoded);
    const twiceDecodedMatches = findAll(text, twiceDecoded);
    if (twiceDecodedMatches.length > 0) {
      return twiceDecodedMatches;
    }
  } catch {
    // second decode failed; fall through to empty result
  }

  return [];
}

export interface BaselineMatch {
  matches: Array<[number, number]>;
  // The text that was found: the value itself, or the value as the server decoded it.
  needle: string;
  decodedBy?: ServerDecoder;
}

// Sources whose value is the wire text: the server URL-decodes it, "+" being a space in a
// query or form pair. A cookie parser leaves "+" as it is. A path segment's value is stored
// decoded already, like a JSON leaf.
const PLUS_SPACE_SOURCES = new Set<ParamSource>(["URL", "Body", "ParamName"]);
const WIRE_SOURCES = new Set<ParamSource>([...PLUS_SPACE_SOURCES, "Cookie"]);
const DECODED_SOURCES = new Set<ParamSource>([
  ...WIRE_SOURCES,
  "UrlJson",
  "BodyJson",
  "BodyJsonRaw",
  "Path",
]);
// The characters that start the escapes a server may decode.
const PLUS = "+";
const AMPERSAND = "&";
const BACKSLASH = "\\";
// As short a decoded text as a JSON leaf may be: shorter ones match by chance.
const MIN_DECODED_LEN = 4;

// The value as a server that decodes one more layer would reflect it: only forms whose escape
// syntax the value contains, so a plain value costs little. Last, the value upper- or
// lower-cased, as a server that shouts or normalises it would reflect it.
type DecodedForm = { needle: string; decodedBy: ServerDecoder };

function serverDecodedForms(value: string, source: ParamSource): DecodedForm[] {
  const isWire = WIRE_SOURCES.has(source);
  const plusAsSpace = safeDecodeURIComponent(value.replace(/\+/g, " "));
  let base = value;
  if (isWire) {
    base = PLUS_SPACE_SOURCES.has(source) ? plusAsSpace : safeDecodeURIComponent(value);
  }
  const forms: DecodedForm[] = isWire ? wireDecodedForms(value, base, plusAsSpace) : [];
  forms.push(...escapeDecodedForms(base));
  forms.push({ needle: base.toUpperCase(), decodedBy: "upper" });
  forms.push({ needle: base.toLowerCase(), decodedBy: "lower" });
  const seen = new Set([value, isWire ? safeDecodeURIComponent(value) : value]);
  return forms.filter((form) => {
    if (form.needle.length < MIN_DECODED_LEN || seen.has(form.needle)) {
      return false;
    }
    seen.add(form.needle);
    return true;
  });
}

// The forms of a wire value (see WIRE_SOURCES) a server decoding "+" or a third layer reflects.
function wireDecodedForms(value: string, base: string, plusAsSpace: string): DecodedForm[] {
  const forms: DecodedForm[] = [];
  if (value.includes(PLUS)) {
    forms.push({ needle: plusAsSpace, decodedBy: "plus" });
  }
  if (/%25/i.test(value)) {
    forms.push({ needle: safeDecodeURIComponent(safeDecodeURIComponent(base)), decodedBy: "url3" });
  }
  return forms;
}

// The forms a server decoding the entities, escapes or Unicode the value holds reflects.
function escapeDecodedForms(base: string): DecodedForm[] {
  const forms: DecodedForm[] = [];
  if (base.includes(AMPERSAND)) {
    forms.push({ needle: decodeHtmlEntitiesOnce(base), decodedBy: "entity" });
  }
  if (base.includes(BACKSLASH)) {
    forms.push({ needle: decodeJsEscapes(base), decodedBy: "js" });
    forms.push({ needle: decodeCssEscapes(base), decodedBy: "css" });
  }
  if (/[\u0080-\uffff]/.test(base)) {
    forms.push({ needle: base.normalize("NFKC"), decodedBy: "nfkc" });
  }
  if (/%u[0-9a-f]{4}/i.test(base)) {
    forms.push({ needle: decodePercentU(base), decodedBy: "percentU" });
  }
  return forms;
}

// findMatches may have matched the value URL-decoded once or twice: the needle is the text that
// matched, so payload generation finds it in the body.
function matchedText(text: string | undefined, [start, end]: [number, number]): string {
  return text?.slice(start, end) ?? "";
}

/**
 * Where a param value reflects in a response body: literally or URL-decoded (findMatches),
 * else as the server would reflect it after decoding one more layer (gap plan E6): "+" as a
 * space, a third URL decode, HTML entities, JS escapes, CSS escapes, NFKC or %u escapes; else
 * upper- or lower-cased.
 *
 * Args:
 *   text: the response body.
 *   value: the param value as the request carries it.
 *   source: the param's source; Header, RawUrl and base64 values are matched literally and
 *     URL-decoded only.
 *   sdk: for logging.
 */
export function findBaselineMatches(
  text: string | undefined,
  value: string,
  source: ParamSource | undefined,
  sdk?: HookSdk,
): BaselineMatch {
  const matches = findMatches(text, value, false, sdk);
  const first = matches[0];
  if (first) {
    return { matches, needle: matchedText(text, first) };
  }
  if (!text || !source || !DECODED_SOURCES.has(source)) {
    return { matches, needle: value };
  }
  for (const form of serverDecodedForms(value, source)) {
    const found = findAll(text, form.needle);
    if (found.length === 0) {
      continue;
    }
    sdk?.hooks.log(`[Reflector++] "${value}" reflects after server ${form.decodedBy} decoding`);
    return { matches: found, ...form };
  }
  return { matches: [], needle: value };
}

export function encVariants(raw: string): { url: string; html: string } {
  const url = encodeURIComponent(raw);
  const html = raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return { url, html };
}

// Count occurrences of each keyword string in given text using findMatches logic.
export function computeKeywordCounts(text: string, keywords: string[]): number[] {
  return keywords.map((k) => findMatches(text, k).length);
}
