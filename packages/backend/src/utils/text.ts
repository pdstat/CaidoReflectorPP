// Text & encoding related helpers
import type { LogSdk } from "../core/types.js";

// Starts with a letter: a marker that lands in a tag-name position ("<VAL") must still
// open a tag, and "<" followed by a digit is parsed as text.
export const randomValue = (length = 8): string => {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const chars = letters + '0123456789';
  let out = length > 0 ? letters.charAt(Math.floor(Math.random() * letters.length)) : '';
  for (let i = 1; i < length; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
};

const containsUrlEncodedValues = (str: unknown): boolean => {
  if (typeof str !== 'string' || str.length === 0) return false;
  // case-insensitive: handles %2a, %2A, etc.
  return /%[0-9A-F]{2}/i.test(str);
};

const findAll = (text: string, needle: string): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  if (needle.length === 0) return out;

  let startIndex = 0;
  while (true) {
    const start = text.indexOf(needle, startIndex);
    if (start === -1) break;
    const end = start + needle.length;
    out.push([start, end]);
    startIndex = end; // non-overlapping, same behavior as your original
  }
  return out;
};

// Whether `name` (lowercase ASCII) follows the "<" at body[at], ASCII case-insensitively.
const opensTag = (body: string, at: number, name: string): boolean => {
  for (let i = 0; i < name.length; i++) {
    if ((body.charCodeAt(at + 1 + i) | 0x20) !== name.charCodeAt(i)) return false;
  }
  return true;
};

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
  let at = body.indexOf("<");
  while (at !== -1) {
    let next = at + 1;
    if (opensTag(body, at, name)) {
      sticky.lastIndex = at;
      const m = sticky.exec(body);
      if (m) {
        out.push(m);
        next = at + Math.max(m[0].length, 1);
      }
    }
    at = body.indexOf("<", next);
  }
  return out;
}

export const findMatches = (text: string | undefined, substring: string, fromProbe=false, sdk?: LogSdk): Array<[number, number]> => {
  if (!text) return [];

  // 1) literal match
  const literalMatches = findAll(text, substring);
  if (literalMatches.length > 0) return literalMatches;

  // If trying to find matches from a probe, no need to try decoding
  if (fromProbe) return [];

  // If it doesn't look URL-encoded at all, we're done.
  if (!containsUrlEncodedValues(substring)) return [];

  if (sdk) {
    sdk.console.log(`[Reflector++] No literal matches for "${substring}", trying URL-decoded variants`);
  }
  
  // 2) decode once, try again
  let onceDecoded: string | null = null;
  try {
    onceDecoded = decodeURIComponent(substring);
  } catch {
    // malformed percent-encoding; nothing more to do
    return [];
  }

  const onceDecodedMatches = findAll(text, onceDecoded);
  if (onceDecodedMatches.length > 0) return onceDecodedMatches;

  // 3) decode twice (handle double-encoded inputs), try again
  try {
    const twiceDecoded = decodeURIComponent(onceDecoded);
    const twiceDecodedMatches = findAll(text, twiceDecoded);
    if (twiceDecodedMatches.length > 0) return twiceDecodedMatches;
  } catch {
    // second decode failed; fall through to empty result
  }

  return [];
};


export function encVariants(raw: string): { url: string; html: string } {
  const url = encodeURIComponent(raw);
  const html = raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return { url, html };
}

// Count occurrences of each keyword string in given text using findMatches logic.
export function computeKeywordCounts(text: string, keywords: string[]): number[] {
  return keywords.map(k => findMatches(text, k).length);
}
