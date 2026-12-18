// Per-offset lexical tables of a script: buildQuoteOpenTable for an inline script in HTML,
// JsLexer for a standalone script response.
//
// Runs between quotes and escapes are found with indexOf and written with fill, both native:
// a character-by-character loop costs QuickJS a second per large inline script, and minutes
// on a multi-megabyte bundle.

// buildQuoteOpenTable: for each offset i, the index of the JS string quote open before
// src[i], or -1 in code position. Backslash escapes only inside a string; outside a string
// any of " ' ` opens one, and only the same char closes it. A "..." or '...' string also
// ends at a line break: it cannot hold one, and a browser reads the script on from there.

type Quote = '"' | "'" | "`";

// The value of a cached offset before its first search.
const NOT_SEARCHED = -2;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

// Next offset of `ch` at or after `from`, reusing the last answer while it is still ahead.
class NextOf {
  private cached = NOT_SEARCHED;

  constructor(
    private readonly src: string,
    private readonly ch: string,
  ) {}

  from(from: number): number {
    if (this.cached !== -1 && this.cached < from) {
      this.cached = this.src.indexOf(this.ch, from);
    }
    return this.cached === -1 ? Infinity : this.cached;
  }
}

/** Builds the quote-open table described above; it has src.length + 1 entries. */
export function buildQuoteOpenTable(src: string): Int32Array {
  const length = src.length;
  const table = new Int32Array(length + 1);
  const double = new NextOf(src, '"');
  const single = new NextOf(src, "'");
  const backtick = new NextOf(src, "`");
  const closers: Record<Quote, NextOf> = { '"': double, "'": single, "`": backtick };
  const backslash = new NextOf(src, "\\");
  const lineFeed = new NextOf(src, "\n");
  const carriageReturn = new NextOf(src, "\r");
  let open = -1;
  let i = 0;
  while (i < length) {
    if (open === -1) {
      const quoteAt = Math.min(double.from(i), single.from(i), backtick.from(i));
      if (quoteAt === Infinity) {
        table.fill(-1, i, length);
        break;
      }
      table.fill(-1, i, quoteAt + 1);
      open = quoteAt;
      i = quoteAt + 1;
      continue;
    }
    const quote = src[open] as Quote;
    const lineBreak = quote === "`" ? Infinity : Math.min(lineFeed.from(i), carriageReturn.from(i));
    const close = Math.min(closers[quote].from(i), lineBreak);
    const esc = backslash.from(i);
    if (esc < close) {
      const end = Math.min(escapeEnd(src, esc), length);
      table.fill(open, i, end);
      i = end;
    } else if (close !== Infinity) {
      table.fill(open, i, close + 1);
      open = -1;
      i = close + 1;
    } else {
      table.fill(open, i, length);
      i = length;
    }
  }
  table[length] = open;
  return table;
}

// Offset just past the escape whose "\" is at `esc`: a "\r\n" after it is one line break.
function escapeEnd(src: string, esc: number): number {
  const end = esc + 2;
  const isCrLf = src.charCodeAt(esc + 1) === CARRIAGE_RETURN && src.charCodeAt(end) === LINE_FEED;
  return isCrLf ? end + 1 : end;
}

// Whether an odd run of "\" ends just before src[offset].
function isEscaped(src: string, offset: number): boolean {
  let i = offset;
  while (i > 0 && src.charCodeAt(i - 1) === BACKSLASH) {
    i--;
  }
  return (offset - i) % 2 === 1;
}

// Whether a backslash escapes the line break at `offset`, the "\n" of an escaped "\r\n" included.
function continuesLine(src: string, offset: number): boolean {
  if (isEscaped(src, offset)) {
    return true;
  }
  return (
    src.charCodeAt(offset) === LINE_FEED &&
    src.charCodeAt(offset - 1) === CARRIAGE_RETURN &&
    isEscaped(src, offset - 1)
  );
}

// Next offset of `needle` at or after `from`, given the last answer `cached` for it
// (NOT_SEARCHED before the first search): reused while still ahead, Infinity when there is none.
function nextOf(src: string, needle: string, cached: number, from: number): number {
  if (cached >= from) {
    return cached;
  }
  const found = src.indexOf(needle, from);
  return found === -1 ? Infinity : found;
}

const BACKSLASH = 92;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const SLASH = 47;
const STAR = 42;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

// JsLexer table codes (see JsLexer).
const CODE = 0;
const IN_DOUBLE = 1;
const IN_SINGLE = 2;
const IN_TEMPLATE = 3;
const LINE_COMMENT = 4;
const BLOCK_COMMENT = 5;
const REGEX_LITERAL = 6;

// The table state a string opened by this quote starts: 1 after ", 2 after ', 3 after `.
function stringStateOf(quote: number): number {
  if (quote === DOUBLE_QUOTE) {
    return IN_DOUBLE;
  }
  return quote === SINGLE_QUOTE ? IN_SINGLE : IN_TEMPLATE;
}

// The longest regex literal looked for: a "/" read as a regex start that does not close
// within it is division, so a misread never scans a whole minified line.
const REGEX_MAX = 2_000;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const PLUS = 43;
const MINUS = 45;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
// Keywords after which "/" starts a regex literal rather than dividing.
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

// Whether the "/" at `slashAt`, in code and not starting a comment, starts a regex literal: it
// does after an operator, punctuation, a keyword or nothing, and divides after a value.
export function regexAllowedAt(src: string, slashAt: number): boolean {
  const prevAt = lastNonSpaceBefore(src, slashAt);
  if (prevAt < 0) {
    return true;
  }
  const prevChar = src.charAt(prevAt);
  const prevCode = src.charCodeAt(prevAt);
  // "++" and "--" end a value: a "/" after them divides.
  if ((prevCode === PLUS || prevCode === MINUS) && src.charCodeAt(prevAt - 1) === prevCode) {
    return false;
  }
  if ("(,=:[!&|?{};+-*%<>~^}".includes(prevChar)) {
    return true;
  }
  if (!/[\w$]/.test(prevChar)) {
    return false;
  }
  return REGEX_KEYWORDS.has(src.slice(wordStart(src, prevAt), prevAt + 1));
}

// Offset of the last non-whitespace character before `end`, or -1.
function lastNonSpaceBefore(src: string, end: number): number {
  let pos = end - 1;
  while (pos >= 0 && /\s/.test(src.charAt(pos))) {
    pos--;
  }
  return pos;
}

// Offset where the run of word characters ending at `end` starts.
function wordStart(src: string, end: number): number {
  let start = end;
  while (start > 0 && /[\w$]/.test(src.charAt(start - 1))) {
    start--;
  }
  return start;
}

// Offset of the "/" closing the regex literal opened at `slashAt`, or -1 when none does on the
// same line within REGEX_MAX chars. A "/" inside a [...] class does not close it.
export function regexEnd(src: string, slashAt: number): number {
  const limit = Math.min(src.length, slashAt + 1 + REGEX_MAX);
  let isInClass = false;
  for (let j = slashAt + 1; j < limit; j++) {
    if (LINE_TERMINATOR.test(src.charAt(j))) {
      return -1;
    }
    const code = src.charCodeAt(j);
    if (code === BACKSLASH) {
      j++;
    } else if (code === OPEN_BRACKET) {
      isInClass = true;
    } else if (code === CLOSE_BRACKET) {
      isInClass = false;
    } else if (code === SLASH && !isInClass) {
      return j;
    }
  }
  return -1;
}

/**
 * Lexical state before every offset of a standalone script, as codes in `table`: 0 code,
 * 1 inside "...", 2 inside '...', 3 inside `...`, 4 a // comment, 5 a /* *\/ comment, 6 a
 * regex literal. The table has src.length + 1 entries. A quote or comment start preceded by
 * an odd run of backslashes does not open. A "..." or '...' string ends at its closing quote
 * or at a line break ("\n" or "\r") no backslash escapes. A template's ${...} is code up to
 * its matching "}"; a "/" starts a regex literal where regexAllowedAt says so and regexEnd
 * finds its end.
 *
 * Built in steps (advance), so a caller can yield between them: a dense multi-megabyte
 * bundle has over a million transitions, seconds of work in QuickJS.
 */
export class JsLexer {
  readonly table: Uint8Array;
  private state = CODE;
  private i = 0;
  // Cached next offsets of " ' ` / \n \r U+2028 U+2029 */ { } ${ (see nextOf).
  private nextDouble = NOT_SEARCHED;
  private nextSingle = NOT_SEARCHED;
  private nextBacktick = NOT_SEARCHED;
  private nextSlash = NOT_SEARCHED;
  private nextLf = NOT_SEARCHED;
  private nextCr = NOT_SEARCHED;
  private nextLineSep = NOT_SEARCHED;
  private nextParaSep = NOT_SEARCHED;
  // Next "\n" and "\r" for a string's end: apart from lf and cr, which a skipped escaped
  // line break would move past a comment's end.
  private slf = NOT_SEARCHED;
  private scr = NOT_SEARCHED;
  private nextCommentEnd = NOT_SEARCHED;
  private nextOpenBrace = NOT_SEARCHED;
  private nextCloseBrace = NOT_SEARCHED;
  private nextDollarBrace = NOT_SEARCHED;
  // Brace depth inside each open template ${...}, innermost last.
  private readonly braces: number[] = [];
  private finished = false;

  constructor(private readonly src: string) {
    this.table = new Uint8Array(src.length + 1);
  }

  get done(): boolean {
    return this.finished;
  }

  /** Runs up to `steps` transitions; returns whether the table is complete. */
  advance(steps: number): boolean {
    if (this.finished) {
      return true;
    }
    this.runSteps(steps);
    if (this.isReadingOn()) {
      return false;
    }
    // The script ended, or the string or comment open at i never closes.
    this.table.fill(this.state, this.i, this.src.length + 1);
    this.finished = true;
    return true;
  }

  private runSteps(steps: number): void {
    const length = this.src.length;
    for (let step = 0; step < steps && this.i < length; step++) {
      if (this.state === CODE) {
        this.leaveCode();
      } else if (!this.leaveOpen()) {
        break;
      }
    }
  }

  // Whether the script goes on past i, in code or in a string or comment that closes.
  private isReadingOn(): boolean {
    if (this.i >= this.src.length) {
      return false;
    }
    return this.state === CODE || this.endOfOpen() !== -1;
  }

  // From code position: to just past the next quote or comment start (entering it), or to
  // the end when there is none. Table entries in code stay 0.
  private leaveCode(): void {
    const src = this.src;
    const eventAt = this.nextCodeEvent();
    if (eventAt === Infinity) {
      this.i = src.length;
      return;
    }
    this.i = eventAt + 1;
    if (isEscaped(src, eventAt)) {
      return;
    }
    const code = src.charCodeAt(eventAt);
    if (code === SLASH) {
      this.leaveSlash(eventAt);
    } else if (code === OPEN_BRACE) {
      const top = this.braces.length - 1;
      this.braces[top] = (this.braces[top] ?? 0) + 1;
    } else if (code === CLOSE_BRACE) {
      this.closeBrace();
    } else {
      this.state = stringStateOf(code);
    }
  }

  // A "/" in code: a comment start, a regex literal (skipped past, its table entries 6) or
  // division.
  private leaveSlash(slashAt: number): void {
    const src = this.src;
    const next = src.charCodeAt(slashAt + 1);
    if (next === SLASH || next === STAR) {
      this.state = next === SLASH ? LINE_COMMENT : BLOCK_COMMENT;
      this.table[slashAt + 1] = this.state;
      this.i = slashAt + 2;
      return;
    }
    if (!regexAllowedAt(src, slashAt)) {
      return;
    }
    const end = regexEnd(src, slashAt);
    if (end === -1) {
      return;
    }
    this.table.fill(REGEX_LITERAL, slashAt + 1, end + 1);
    this.i = end + 1;
  }

  // A "}" in a template ${...}: the expression's own closes it, back in the template.
  private closeBrace(): void {
    const top = this.braces.length - 1;
    const depth = this.braces[top] ?? 0;
    if (depth > 0) {
      this.braces[top] = depth - 1;
      return;
    }
    this.braces.pop();
    this.state = IN_TEMPLATE;
  }

  // Offset of the next " ' ` or / at or after i, and of { or } inside a template ${...},
  // or Infinity.
  private nextCodeEvent(): number {
    const { src, i } = this;
    this.nextDouble = nextOf(src, '"', this.nextDouble, i);
    this.nextSingle = nextOf(src, "'", this.nextSingle, i);
    this.nextBacktick = nextOf(src, "`", this.nextBacktick, i);
    this.nextSlash = nextOf(src, "/", this.nextSlash, i);
    const first = Math.min(this.nextDouble, this.nextSingle, this.nextBacktick, this.nextSlash);
    if (this.braces.length === 0) {
      return first;
    }
    this.nextOpenBrace = nextOf(src, "{", this.nextOpenBrace, i);
    this.nextCloseBrace = nextOf(src, "}", this.nextCloseBrace, i);
    return Math.min(first, this.nextOpenBrace, this.nextCloseBrace);
  }

  // From inside a string or comment: to just past its end, back in code. False when it
  // never ends.
  private leaveOpen(): boolean {
    const end = this.endOfOpen();
    if (end === -1) {
      return false;
    }
    this.table.fill(this.state, this.i, end + 1);
    this.i = end + (this.state === BLOCK_COMMENT ? 2 : 1);
    if (this.state === IN_TEMPLATE && this.src.charCodeAt(end) === OPEN_BRACE) {
      this.braces.push(0);
    }
    this.state = CODE;
    return true;
  }

  // Offset of the char ending the string or comment open at i ("*" of a closing "*\/",
  // "{" of a template's "${"), or -1 when it runs to the end of the script.
  private endOfOpen(): number {
    const { src, i, state } = this;
    let end: number;
    if (state === LINE_COMMENT) {
      this.nextLf = nextOf(src, "\n", this.nextLf, i);
      this.nextCr = nextOf(src, "\r", this.nextCr, i);
      this.nextLineSep = nextOf(src, "\u2028", this.nextLineSep, i);
      this.nextParaSep = nextOf(src, "\u2029", this.nextParaSep, i);
      end = Math.min(this.nextLf, this.nextCr, this.nextLineSep, this.nextParaSep);
    } else if (state === BLOCK_COMMENT) {
      end = this.nextCommentEnd = nextOf(src, "*/", this.nextCommentEnd, i);
    } else if (state === IN_TEMPLATE) {
      end = Math.min(this.closingQuote("`"), this.expressionStart() + 1);
    } else {
      end = Math.min(this.closingQuote(state === IN_DOUBLE ? '"' : "'"), this.stringLineBreak());
    }
    return end === Infinity ? -1 : end;
  }

  // Offset of the first line break at or after i that no backslash continues, or Infinity.
  private stringLineBreak(): number {
    const src = this.src;
    let from = this.i;
    for (;;) {
      this.slf = nextOf(src, "\n", this.slf, from);
      this.scr = nextOf(src, "\r", this.scr, from);
      const breakAt = Math.min(this.slf, this.scr);
      if (breakAt === Infinity || !continuesLine(src, breakAt)) {
        return breakAt;
      }
      from = breakAt + 1;
    }
  }

  // Offset of the first unescaped "${" at or after i, or Infinity.
  private expressionStart(): number {
    const src = this.src;
    this.nextDollarBrace = nextOf(src, "${", this.nextDollarBrace, this.i);
    while (this.nextDollarBrace !== Infinity && isEscaped(src, this.nextDollarBrace)) {
      this.nextDollarBrace = nextOf(src, "${", NOT_SEARCHED, this.nextDollarBrace + 1);
    }
    return this.nextDollarBrace;
  }

  // Offset of the first unescaped `quote` at or after i, or Infinity.
  private closingQuote(quote: string): number {
    const src = this.src;
    let close = src.indexOf(quote, this.i);
    while (close !== -1 && isEscaped(src, close)) {
      close = src.indexOf(quote, close + 1);
    }
    return close === -1 ? Infinity : close;
  }
}
