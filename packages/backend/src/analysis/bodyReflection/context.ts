// Body reflection context utilities extracted from reflector++.ts
// Provides lightweight DOM-less heuristics to classify reflection contexts.

import { isJsSpace } from "#payload/tagPositions";

const SCRIPT_TAG = "script";

export interface Tag {
  start: number;
  end: number;
  name: string; // lowercase tag name
}

// Scan for <tag ...> occurrences; naive but fast for reflection classification purposes.
export function getTags(body: string): Tag[] {
  const tags: Tag[] = [];
  let start = 0;
  while (true) {
    start = body.indexOf("<", start);
    if (start === -1) {
      break;
    }
    const end = body.indexOf(">", start);
    if (end === -1) {
      break;
    }
    let nameEnd = start + 1;
    while (nameEnd < end && !isJsSpace(body.charCodeAt(nameEnd))) {
      nameEnd++;
    }
    const name = body.slice(start + 1, nameEnd).toLowerCase();
    tags.push({ start, end: end + 1, name });
    start = end + 1;
  }
  return tags;
}

// Determine whether the reflection range lies inside a quoted attribute or script string.
export function inQuotes(body: string, start: number, end: number, tag: Tag, quoteChar: string) {
  let isInQuote = false;
  for (let i = tag.start; i < start; i++) {
    if (body[i] === quoteChar) {
      isInQuote = !isInQuote;
    }
  }
  if (!isInQuote) {
    return false;
  }
  for (let i = start; i < end; i++) {
    if (body[i] === quoteChar) {
      isInQuote = !isInQuote;
    }
  }
  return isInQuote; // true only if we never closed before end
}

// Classify reflection context based on surrounding tag / quotes.
export function getReflectionContext(
  matches: Array<[number, number]>,
  body: string,
  precomputedTags?: Tag[],
): string {
  const contexts = {
    OUT_OF_TAG: "HTML",
    TAG_UNQUOTED: "Tag",
    TAG_DQUOTE: 'Tag Attribute (") Value',
    TAG_SQUOTE: "Tag Attribute (') Value",
    SCRIPT_UNQUOTED: "Script",
    SCRIPT_DQUOTE: 'Script String (")',
    SCRIPT_SQUOTE: "Script String (')",
    FALLBACK: "BODY",
  } as const;

  const tags = precomputedTags ?? getTags(body);

  function classifyInsideTag(tag: Tag, start: number, end: number): string {
    const isScript = tag.name === SCRIPT_TAG;
    const isDoubleQuoted = inQuotes(body, start, end, tag, '"');
    if (isDoubleQuoted) {
      return isScript ? contexts.SCRIPT_DQUOTE : contexts.TAG_DQUOTE;
    }
    const isSingleQuoted = inQuotes(body, start, end, tag, "'");
    if (isSingleQuoted) {
      return isScript ? contexts.SCRIPT_SQUOTE : contexts.TAG_SQUOTE;
    }
    return isScript ? contexts.SCRIPT_UNQUOTED : contexts.TAG_UNQUOTED;
  }

  for (const [start, end] of matches) {
    const containing = tags.find((tag) => tag.start < start && tag.end > end);
    if (!containing) {
      return contexts.OUT_OF_TAG;
    }
    return classifyInsideTag(containing, start, end);
  }
  return contexts.FALLBACK; // no matches -> fallback
}
