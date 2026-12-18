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

// Next offset of `ch` at or after `from`, reusing the last answer while it is still ahead.
class NextOf {
  private at = -2;

  constructor(
    private readonly src: string,
    private readonly ch: string,
  ) {}

  from(from: number): number {
    if (this.at !== -1 && this.at < from) {
      this.at = this.src.indexOf(this.ch, from);
    }
    return this.at === -1 ? Infinity : this.at;
  }
}

/** Builds the quote-open table described above; it has src.length + 1 entries. */
export function buildQuoteOpenTable(src: string): Int32Array {
  const n = src.length;
  const table = new Int32Array(n + 1);
  const double = new NextOf(src, '"');
  const single = new NextOf(src, "'");
  const backtick = new NextOf(src, "`");
  const closers: Record<Quote, NextOf> = { '"': double, "'": single, "`": backtick };
  const backslash = new NextOf(src, "\\");
  const lf = new NextOf(src, "\n");
  const cr = new NextOf(src, "\r");
  let open = -1;
  let i = 0;
  while (i < n) {
    if (open === -1) {
      const q = Math.min(double.from(i), single.from(i), backtick.from(i));
      if (q === Infinity) {
        table.fill(-1, i, n);
        i = n;
        break;
      }
      table.fill(-1, i, q + 1);
      open = q;
      i = q + 1;
      continue;
    }
    const quote = src[open] as Quote;
    const lineBreak = quote === "`" ? Infinity : Math.min(lf.from(i), cr.from(i));
    const close = Math.min(closers[quote].from(i), lineBreak);
    const esc = backslash.from(i);
    if (esc < close) {
      const end = Math.min(escapeEnd(src, esc), n);
      table.fill(open, i, end);
      i = end;
    } else if (close !== Infinity) {
      table.fill(open, i, close + 1);
      open = -1;
      i = close + 1;
    } else {
      table.fill(open, i, n);
      i = n;
    }
  }
  table[n] = open;
  return table;
}

// Offset just past the escape whose "\" is at `esc`: a "\r\n" after it is one line break.
function escapeEnd(src: string, esc: number): number {
  return src.startsWith("\r\n", esc + 1) ? esc + 3 : esc + 2;
}

// Whether an odd run of "\" ends just before src[at].
function isEscaped(src: string, at: number): boolean {
  let i = at;
  while (i > 0 && src.charCodeAt(i - 1) === 92) {
    i--;
  }
  return (at - i) % 2 === 1;
}

// Whether a backslash escapes the line break at `at`, the "\n" of an escaped "\r\n" included.
function continuesLine(src: string, at: number): boolean {
  if (isEscaped(src, at)) {
    return true;
  }
  return src[at] === "\n" && src[at - 1] === "\r" && isEscaped(src, at - 1);
}

// Next offset of `ch` at or after `from`, given the last answer `at` for it (-2 before the
// first search): reused while it is still ahead, Infinity when there is none.
function nextOf(src: string, ch: string, at: number, from: number): number {
  if (at >= from) {
    return at;
  }
  const found = src.indexOf(ch, from);
  return found === -1 ? Infinity : found;
}

const DQ = 34;
const SQ = 39;
const SLASH = 47;
const STAR = 42;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

// The table state a string opened by this quote starts: 1 after ", 2 after ', 3 after `.
function stringStateOf(quote: number): number {
  if (quote === DQ) {
    return 1;
  }
  return quote === SQ ? 2 : 3;
}

// The longest regex literal looked for: a "/" read as a regex start that does not close
// within it is division, so a misread never scans a whole minified line.
const REGEX_MAX = 2_000;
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

// Whether the "/" at `q`, in code and not starting a comment, starts a regex literal: it
// does after an operator, punctuation, a keyword or nothing, and divides after a value.
export function regexAllowedAt(src: string, q: number): boolean {
  const p = lastNonSpaceBefore(src, q);
  if (p < 0) {
    return true;
  }
  const c = src.charAt(p);
  if ((c === "+" || c === "-") && src[p - 1] === c) {
    return false;
  }
  if ("(,=:[!&|?{};+-*%<>~^}".includes(c)) {
    return true;
  }
  if (!/[\w$]/.test(c)) {
    return false;
  }
  return REGEX_KEYWORDS.has(src.slice(wordStart(src, p), p + 1));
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

// Offset of the "/" closing the regex literal opened at `q`, or -1 when none does on the
// same line within REGEX_MAX chars. A "/" inside a [...] class does not close it.
export function regexEnd(src: string, q: number): number {
  const limit = Math.min(src.length, q + 1 + REGEX_MAX);
  let inClass = false;
  for (let j = q + 1; j < limit; j++) {
    const ch = src.charAt(j);
    if (LINE_TERMINATOR.test(ch)) {
      return -1;
    }
    if (ch === "\\") {
      j++;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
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
  private state = 0;
  private i = 0;
  // Cached next offsets of " ' ` / \n \r U+2028 U+2029 */ { } ${ (see nextOf).
  private dq = -2;
  private sq = -2;
  private bt = -2;
  private sl = -2;
  private lf = -2;
  private cr = -2;
  private ls = -2;
  private ps = -2;
  // Next "\n" and "\r" for a string's end: apart from lf and cr, which a skipped escaped
  // line break would move past a comment's end.
  private slf = -2;
  private scr = -2;
  private ce = -2;
  private ob = -2;
  private cb = -2;
  private ds = -2;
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
    const n = this.src.length;
    for (let step = 0; step < steps && this.i < n; step++) {
      if (this.state === 0) {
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
    return this.state === 0 || this.endOfOpen() !== -1;
  }

  // From code position: to just past the next quote or comment start (entering it), or to
  // the end when there is none. Table entries in code stay 0.
  private leaveCode(): void {
    const src = this.src;
    const q = this.nextCodeEvent();
    if (q === Infinity) {
      this.i = src.length;
      return;
    }
    this.i = q + 1;
    if (isEscaped(src, q)) {
      return;
    }
    const ch = src.charCodeAt(q);
    if (ch === SLASH) {
      this.leaveSlash(q);
    } else if (ch === OPEN_BRACE) {
      const top = this.braces.length - 1;
      this.braces[top] = (this.braces[top] ?? 0) + 1;
    } else if (ch === CLOSE_BRACE) {
      this.closeBrace();
    } else {
      this.state = stringStateOf(ch);
    }
  }

  // A "/" in code: a comment start, a regex literal (skipped past, its table entries 6) or
  // division.
  private leaveSlash(q: number): void {
    const src = this.src;
    const next = src.charCodeAt(q + 1);
    if (next === SLASH || next === STAR) {
      this.state = next === SLASH ? 4 : 5;
      this.table[q + 1] = this.state;
      this.i = q + 2;
      return;
    }
    if (!regexAllowedAt(src, q)) {
      return;
    }
    const end = regexEnd(src, q);
    if (end === -1) {
      return;
    }
    this.table.fill(6, q + 1, end + 1);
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
    this.state = 3;
  }

  // Offset of the next " ' ` or / at or after i, and of { or } inside a template ${...},
  // or Infinity.
  private nextCodeEvent(): number {
    const { src, i } = this;
    this.dq = nextOf(src, '"', this.dq, i);
    this.sq = nextOf(src, "'", this.sq, i);
    this.bt = nextOf(src, "`", this.bt, i);
    this.sl = nextOf(src, "/", this.sl, i);
    const first = Math.min(this.dq, this.sq, this.bt, this.sl);
    if (this.braces.length === 0) {
      return first;
    }
    this.ob = nextOf(src, "{", this.ob, i);
    this.cb = nextOf(src, "}", this.cb, i);
    return Math.min(first, this.ob, this.cb);
  }

  // From inside a string or comment: to just past its end, back in code. False when it
  // never ends.
  private leaveOpen(): boolean {
    const end = this.endOfOpen();
    if (end === -1) {
      return false;
    }
    this.table.fill(this.state, this.i, end + 1);
    this.i = end + (this.state === 5 ? 2 : 1);
    if (this.state === 3 && this.src.charCodeAt(end) === OPEN_BRACE) {
      this.braces.push(0);
    }
    this.state = 0;
    return true;
  }

  // Offset of the char ending the string or comment open at i ("*" of a closing "*\/",
  // "{" of a template's "${"), or -1 when it runs to the end of the script.
  private endOfOpen(): number {
    const { src, i, state } = this;
    let end: number;
    if (state === 4) {
      this.lf = nextOf(src, "\n", this.lf, i);
      this.cr = nextOf(src, "\r", this.cr, i);
      this.ls = nextOf(src, "\u2028", this.ls, i);
      this.ps = nextOf(src, "\u2029", this.ps, i);
      end = Math.min(this.lf, this.cr, this.ls, this.ps);
    } else if (state === 5) {
      end = this.ce = nextOf(src, "*/", this.ce, i);
    } else if (state === 3) {
      end = Math.min(this.closingQuote("`"), this.expressionStart() + 1);
    } else {
      end = Math.min(this.closingQuote(state === 1 ? '"' : "'"), this.stringLineBreak());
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
      const at = Math.min(this.slf, this.scr);
      if (at === Infinity || !continuesLine(src, at)) {
        return at;
      }
      from = at + 1;
    }
  }

  // Offset of the first unescaped "${" at or after i, or Infinity.
  private expressionStart(): number {
    const src = this.src;
    this.ds = nextOf(src, "${", this.ds, this.i);
    while (this.ds !== Infinity && isEscaped(src, this.ds)) {
      this.ds = nextOf(src, "${", -2, this.ds + 1);
    }
    return this.ds;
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
