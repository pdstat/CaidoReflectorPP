// Where a body offset sits relative to the start tag around it, answered without rescanning
// the tag for every offset. A body that reflects a value hundreds of times inside one long
// script or tag would otherwise be rescanned from the last "<" once per occurrence, which is
// quadratic and, in Caido's QuickJS runtime, takes seconds on a large page.

export type TagPosition = "quoted" | "unquoted" | "tag" | "text";

/**
 * Text no tag starts in: a comment ("<!--" to "-->"), a bogus comment ("<!x", "<?x" or "</"
 * and no letter, to ">"; a doctype reads the same way) or a raw text element's content.
 */
export type Markup = "comment" | "bogusComment" | RawTextName;

interface MarkupSpan {
  start: number;
  end: number;
  kind: Markup;
}

type Quote = '"' | "'" | "" | null;

// The reading of one start tag so far. `at`/`state` record where the state changes:
// state(pos) is the last state whose `at` is <= pos, after reading body[start+1 .. pos-1].
interface TagScan {
  at: number[];
  state: TagPosition[];
  next: number;
  quote: Quote;
  done: boolean;
}

const GREATER_THAN = 62; // ">"
const EQUALS = 61; // "="
const DOUBLE_QUOTE = 34; // '"'
const SINGLE_QUOTE = 39; // "'"
const SLASH = 47; // "/"
const EXCL = 33; // "!"
const QUESTION = 63; // "?"
const TAB = 9;
const CARRIAGE_RETURN = 13;
const SPACE = 32;
const UPPER_A = 65;
const UPPER_Z = 90;
const LOWER_A = 97;
const LOWER_Z = 122;
const NO_BREAK_SPACE = 0xa0;
const OGHAM_SPACE = 0x1680;
const EN_QUAD = 0x2000;
const HAIR_SPACE = 0x200a;
const LINE_SEPARATOR = 0x2028;
const PARAGRAPH_SEPARATOR = 0x2029;
const NARROW_NO_BREAK_SPACE = 0x202f;
const MEDIUM_MATH_SPACE = 0x205f;
const IDEOGRAPHIC_SPACE = 0x3000;
const BYTE_ORDER_MARK = 0xfeff;
// The value of a cached offset before its first search.
const NOT_SEARCHED = -2;
// What follows the "<" of a comment.
const COMMENT_OPEN_TAIL = "!--";

// Elements whose content is text up to their end tag: a "<" inside opens no tag.
const RAW_TEXT = [
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
] as const;
type RawTextName = (typeof RAW_TEXT)[number];

/** True for the characters a JS regex `\s` matches. */
export function isJsSpace(code: number): boolean {
  if (code <= SPACE) {
    return code === SPACE || (code >= TAB && code <= CARRIAGE_RETURN);
  }
  if (code < NO_BREAK_SPACE) {
    return false;
  }
  return isNonAsciiSpace(code);
}

function isNonAsciiSpace(code: number): boolean {
  if (code >= EN_QUAD && code <= HAIR_SPACE) {
    return true;
  }
  return (
    code === NO_BREAK_SPACE ||
    code === OGHAM_SPACE ||
    code === LINE_SEPARATOR ||
    code === PARAGRAPH_SEPARATOR ||
    isRareSpace(code)
  );
}

function isRareSpace(code: number): boolean {
  return (
    code === NARROW_NO_BREAK_SPACE ||
    code === MEDIUM_MATH_SPACE ||
    code === IDEOGRAPHIC_SPACE ||
    code === BYTE_ORDER_MARK
  );
}

function isMarkupOpener(code: number): boolean {
  return code === SLASH || code === EXCL || code === QUESTION;
}

function isAsciiLetter(code: number): boolean {
  return (code >= UPPER_A && code <= UPPER_Z) || (code >= LOWER_A && code <= LOWER_Z);
}

export class TagPositions {
  private readonly body: string;
  private tagStartOffsets?: number[];
  private readonly markupSpans: MarkupSpan[] = [];
  private readonly scans = new Map<number, TagScan>();
  private lower?: string;
  private nextGt = NOT_SEARCHED;
  private nextEq = NOT_SEARCHED;

  constructor(body: string) {
    this.body = body;
  }

  /**
   * Offset of the last tag start ("<name" or "</name") at or before `pos`, or -1. A "<" in a
   * quoted attribute value, a comment or raw text (script, style, ...) starts no tag.
   */
  lastTagStart(pos: number): number {
    const lts = this.tagStarts();
    let low = 0;
    let high = lts.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if ((lts[mid] as number) <= pos) {
        found = lts[mid] as number;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }

  /**
   * Classifies body[pos] relative to the enclosing start tag: inside a quoted or unquoted
   * attribute value, elsewhere in the tag (names/whitespace), or outside any tag (text).
   */
  positionAt(pos: number): TagPosition {
    const tagStart = this.lastTagStart(pos);
    if (tagStart === -1 || !isAsciiLetter(this.body.charCodeAt(tagStart + 1))) {
      return "text";
    }
    let scan = this.scans.get(tagStart);
    if (!scan) {
      scan = { at: [tagStart], state: ["tag"], next: tagStart + 1, quote: null, done: false };
      this.scans.set(tagStart, scan);
    }
    while (!scan.done && scan.next < pos) {
      this.step(scan, pos);
    }
    return TagPositions.stateAt(scan, pos);
  }

  /**
   * Where body[pos] sits when it is in a tag outside any attribute value: the tag name
   * ("<VAL", "<x-VAL", "</VAL>"), the start of an attribute name ("<a VAL"), a later part
   * of one ("<a data-VAL"), or none of these.
   */
  namePositionAt(pos: number): "tagName" | "attrNameStart" | "attrNamePartial" | undefined {
    const tagStart = this.lastTagStart(pos);
    // An end tag name ("</VAL>") is a tag name too: "x><svg onload=...>" breaks out of it.
    if (this.isInEndTagName(tagStart, pos)) {
      return "tagName";
    }
    if (this.positionAt(pos) !== "tag") {
      return undefined;
    }
    return this.namePartAt(tagStart, pos);
  }

  private isInEndTagName(tagStart: number, pos: number): boolean {
    return (
      tagStart !== -1 &&
      this.body.charCodeAt(tagStart + 1) === SLASH &&
      this.endTagNameUpTo(tagStart + 2, pos)
    );
  }

  // The name position of body[pos] in the start tag at `tagStart`, outside any value.
  private namePartAt(
    tagStart: number,
    pos: number,
  ): "tagName" | "attrNameStart" | "attrNamePartial" {
    const body = this.body;
    for (let i = tagStart + 1; i < pos; i++) {
      const code = body.charCodeAt(i);
      if (isJsSpace(code) || code === SLASH || code === GREATER_THAN) {
        const last = body.charCodeAt(pos - 1);
        return isJsSpace(last) || last === SLASH ? "attrNameStart" : "attrNamePartial";
      }
    }
    return "tagName";
  }

  // True when body[from .. until-1] is empty or reads as the start of a tag name: a letter,
  // then no whitespace, "/" or ">".
  private endTagNameUpTo(from: number, until: number): boolean {
    if (from >= until) {
      return true;
    }
    if (!isAsciiLetter(this.body.charCodeAt(from))) {
      return false;
    }
    for (let i = from + 1; i < until; i++) {
      const code = this.body.charCodeAt(i);
      if (isJsSpace(code) || code === SLASH || code === GREATER_THAN) {
        return false;
      }
    }
    return true;
  }

  /**
   * The comment or raw text element body[pos] sits in, read the way the HTML tokenizer reads
   * it: one left open runs to the end of the body.
   */
  markupAt(pos: number): Markup | undefined {
    this.tagStarts();
    const spans = this.markupSpans;
    let low = 0;
    let high = spans.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const span = spans[mid] as MarkupSpan;
      if (pos < span.start) {
        high = mid - 1;
      } else if (pos >= span.end) {
        low = mid + 1;
      } else {
        return span.kind;
      }
    }
    return undefined;
  }

  // Every tag start in document order, read the way the HTML tokenizer reads them.
  private tagStarts(): number[] {
    if (this.tagStartOffsets) {
      return this.tagStartOffsets;
    }
    const out: number[] = [];
    let i = this.body.indexOf("<");
    while (i !== -1) {
      const next = this.afterLt(i, out);
      i = next === -1 ? -1 : this.body.indexOf("<", next);
    }
    this.tagStartOffsets = out;
    return out;
  }

  // Reads what the "<" at `i` opens, recording a tag start in `out`. Returns where to look
  // for the next "<", or -1 when the rest of the body is inside it.
  private afterLt(i: number, out: number[]): number {
    const body = this.body;
    const code = body.charCodeAt(i + 1);
    if (isAsciiLetter(code)) {
      out.push(i);
      const end = this.startTagEnd(i);
      if (end === -1) {
        return -1;
      }
      const name = this.rawTextName(i + 1);
      if (!name) {
        return end + 1;
      }
      const close = this.lowerBody().indexOf(`</${name}`, end + 1);
      this.markupSpans.push({
        start: end + 1,
        end: close === -1 ? this.body.length : close,
        kind: name,
      });
      return close;
    }
    if (code === SLASH && isAsciiLetter(body.charCodeAt(i + 2))) {
      out.push(i);
    }
    return this.afterMarkup(i, code);
  }

  // After a "<" that opens no start tag: past a comment, an end tag or other "<!" / "<?" /
  // "</" markup, or just past the "<" when it is text.
  private afterMarkup(i: number, code: number): number {
    const body = this.body;
    const isComment = code === EXCL && body.startsWith(COMMENT_OPEN_TAIL, i + 1);
    if (!isComment && !isMarkupOpener(code)) {
      return i + 1;
    }
    const after = this.markupEnd(i, isComment);
    // "</" and a letter is an end tag; any other "<!", "<?" or "</" opens a bogus comment.
    if (code !== SLASH || !isAsciiLetter(body.charCodeAt(i + 2))) {
      const kind = isComment ? "comment" : "bogusComment";
      this.markupSpans.push({ start: i, end: after === -1 ? body.length : after, kind });
    }
    return after;
  }

  // Offset just past the end of the comment or other markup opened at `i`, or -1.
  private markupEnd(i: number, isComment: boolean): number {
    const body = this.body;
    const close = isComment ? body.indexOf("-->", i + 2) : body.indexOf(">", i + 1);
    if (close === -1) {
      return -1;
    }
    return close + (isComment ? "-->".length : ">".length);
  }

  // The raw text element whose name starts at `nameStart`, if it is one.
  private rawTextName(nameStart: number): RawTextName | undefined {
    const lower = this.lowerBody();
    for (const name of RAW_TEXT) {
      if (!lower.startsWith(name, nameStart)) {
        continue;
      }
      const after = lower.charCodeAt(nameStart + name.length);
      if (Number.isNaN(after) || after === GREATER_THAN || after === SLASH || isJsSpace(after)) {
        return name;
      }
    }
    return undefined;
  }

  // Offset of the ">" ending the start tag at `start`, skipping quoted attribute values, or
  // -1 when it runs to the end of the body. The next ">" and "=" are found natively and
  // reused while still ahead: tags are read in body order.
  private startTagEnd(start: number): number {
    const body = this.body;
    let j = start + 1;
    for (;;) {
      this.nextGt = TagPositions.ahead(body, ">", this.nextGt, j);
      this.nextEq = TagPositions.ahead(body, "=", this.nextEq, j);
      if (this.nextGt === -1) {
        return -1;
      }
      if (this.nextEq === -1 || this.nextEq > this.nextGt) {
        return this.nextGt;
      }
      j = this.afterValueStart(this.nextEq);
      if (j === -1) {
        return -1;
      }
    }
  }

  // Where to read on after the "=" at `equalsAt`: past a quoted value, else at its first
  // non-space character; -1 when a quoted value runs to the end of the body.
  private afterValueStart(equalsAt: number): number {
    const body = this.body;
    const j = this.skipJsSpace(equalsAt + 1);
    const quote = body.charCodeAt(j);
    if (quote !== DOUBLE_QUOTE && quote !== SINGLE_QUOTE) {
      return j;
    }
    const close = body.indexOf(quote === DOUBLE_QUOTE ? '"' : "'", j + 1);
    return close === -1 ? -1 : close + 1;
  }

  // First offset from `from` that is not JS whitespace, or the body length.
  private skipJsSpace(from: number): number {
    const body = this.body;
    let j = from;
    while (j < body.length && isJsSpace(body.charCodeAt(j))) {
      j++;
    }
    return j;
  }

  // The first `needle` at or after `from`: `cached` while it is still ahead, else searched.
  private static ahead(body: string, needle: string, cached: number, from: number): number {
    if (cached >= from || cached === -1) {
      return cached;
    }
    return body.indexOf(needle, from);
  }

  private lowerBody(): string {
    this.lower ??= this.body.toLowerCase();
    return this.lower;
  }

  /**
   * The quote around the attribute value body[pos] sits in: '"' or "'", "" for an unquoted
   * value, undefined outside any value.
   */
  valueQuoteAt(pos: number): '"' | "'" | "" | undefined {
    const where = this.positionAt(pos);
    if (where === "unquoted") {
      return "";
    }
    const scan = this.scans.get(this.lastTagStart(pos));
    if (where !== "quoted" || !scan) {
      return undefined;
    }
    const opened = scan.at[TagPositions.changeIndexAt(scan, pos)] as number;
    return this.body.charCodeAt(opened - 1) === SINGLE_QUOTE ? "'" : '"';
  }

  private static stateAt(scan: TagScan, pos: number): TagPosition {
    return scan.state[TagPositions.changeIndexAt(scan, pos)] as TagPosition;
  }

  // Index of the last state change at or before pos.
  private static changeIndexAt(scan: TagScan, pos: number): number {
    let low = 0;
    let high = scan.at.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((scan.at[mid] as number) <= pos) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return low;
  }

  private static record(scan: TagScan, offset: number, state: TagPosition): void {
    if (scan.state[scan.state.length - 1] === state) {
      return;
    }
    scan.at.push(offset);
    scan.state.push(state);
  }

  // Reads the tag from scan.next, recording state changes. Plain characters, which change
  // nothing, are skipped in one loop up to `limit`.
  private step(scan: TagScan, limit: number): void {
    const body = this.body;
    const i = scan.next;
    if (i >= body.length) {
      scan.done = true;
      return;
    }
    const quote = scan.quote;
    if (quote === '"' || quote === "'") {
      this.stepQuoted(scan, quote);
      return;
    }
    const code = body.charCodeAt(i);
    if (code === GREATER_THAN) {
      TagPositions.record(scan, i + 1, "text");
      scan.done = true;
    } else if (quote === "") {
      if (isJsSpace(code)) {
        scan.quote = null;
        TagPositions.record(scan, i + 1, "tag");
        scan.next = i + 1;
      } else {
        scan.next = this.skipUnquoted(i + 1, limit);
      }
    } else if (code === EQUALS) {
      this.readValueStart(scan, i);
    } else {
      scan.next = this.skipTagText(i + 1, limit);
    }
  }

  // Reads a quoted value from scan.next to just past its closing quote.
  private stepQuoted(scan: TagScan, quote: '"' | "'"): void {
    const close = this.body.indexOf(quote, scan.next);
    if (close === -1) {
      scan.next = this.body.length;
      return;
    }
    scan.quote = null;
    TagPositions.record(scan, close + 1, "tag");
    scan.next = close + 1;
  }

  // First offset from `from` (below `limit`) of a character that ends an unquoted value.
  private skipUnquoted(from: number, limit: number): number {
    const body = this.body;
    let j = from;
    while (j < limit) {
      const code = body.charCodeAt(j);
      if (code === GREATER_THAN || isJsSpace(code)) {
        break;
      }
      j++;
    }
    return j;
  }

  // First offset from `from` (below `limit`) of a ">" or "=" outside a value.
  private skipTagText(from: number, limit: number): number {
    const body = this.body;
    let j = from;
    while (j < limit) {
      const code = body.charCodeAt(j);
      if (code === GREATER_THAN || code === EQUALS) {
        break;
      }
      j++;
    }
    return j;
  }

  // After "=" at `equalsAt`: whitespace, then a quoted value or an unquoted one. Up to and
  // including the first non-space character, an offset reads as an unquoted value.
  private readValueStart(scan: TagScan, equalsAt: number): void {
    const body = this.body;
    const j = this.skipJsSpace(equalsAt + 1);
    TagPositions.record(scan, equalsAt + 1, "unquoted");
    const quote = body.charCodeAt(j);
    if (j < body.length && (quote === DOUBLE_QUOTE || quote === SINGLE_QUOTE)) {
      scan.quote = quote === DOUBLE_QUOTE ? '"' : "'";
      TagPositions.record(scan, j + 1, "quoted");
      scan.next = j + 1;
    } else {
      scan.quote = "";
      scan.next = j;
    }
  }
}
