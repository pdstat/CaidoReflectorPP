import type { SeverityTier } from "#core/types";
import { decodeCodePointEscape } from "#utils/decode";
import { SCHEME_VARIANTS } from "#utils/scheme";

// Script strings that feed a DOM, code or navigation sink (docs/reflection-gap-plan.md, Q17):
// directly (`el.innerHTML = "...VAL"`, `eval("VAL")`) or through one variable or property
// (`var q = "VAL"; ... el.innerHTML = q`). Token-level only: no parser dependency.

export type JsSinkKind = "html" | "code" | "url";

type Quote = "'" | '"';

export interface JsSink {
  kind: JsSinkKind;
  // The sink as written, e.g. "innerHTML", "document.write", "location.href".
  name: string;
  // The value starts the string the sink receives (needed to set a URL scheme or host).
  atStart: boolean;
  // For a code sink: the quote of the string literal, inside that code, holding the value.
  // For an HTML sink: the quote of the attribute value, inside that markup, holding it.
  quote?: Quote;
}

interface Tok {
  kind: "str" | "word" | "punct";
  text: string;
  start: number;
  end: number;
}

const PUNCT = ["===", "!==", "==", "!=", "=>", "+=", "&&", "||", "??", "?."];

const BACKSLASH = "\\";
const SLASH = "/";
const STAR = "*";
const SINGLE_QUOTE = "'";
const DOUBLE_QUOTE = '"';
const STRING_QUOTES = new Set([DOUBLE_QUOTE, SINGLE_QUOTE, "`"]);

function scanString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === BACKSLASH) {
      j += 1;
    }
    j += 1;
  }
  return Math.min(j + 1, src.length);
}

function skipComment(src: string, i: number): number {
  if (src[i + 1] === SLASH) {
    const lineEnd = src.slice(i).search(/[\n\r\u2028\u2029]/);
    return lineEnd < 0 ? src.length : i + lineEnd;
  }
  const close = src.indexOf("*/", i + 2);
  return close < 0 ? src.length : close + 2;
}

// Where whitespace or a comment starting at `i` ends, if one starts there.
function skipEnd(src: string, i: number): number | undefined {
  const char = src[i] ?? "";
  if (/\s/.test(char)) {
    return i + 1;
  }
  if (char === SLASH && (src[i + 1] === SLASH || src[i + 1] === STAR)) {
    return skipComment(src, i);
  }
  return undefined;
}

function wordEnd(src: string, i: number): number {
  return i + (/^[\w$]+/.exec(src.slice(i))?.[0].length ?? 1);
}

function punctEnd(src: string, i: number): number {
  const punct = PUNCT.find((candidate) => src.startsWith(candidate, i));
  return i + (punct?.length ?? 1);
}

function tokenAt(src: string, i: number): { kind: Tok["kind"]; end: number } {
  const char = src[i] ?? "";
  if (STRING_QUOTES.has(char)) {
    return { kind: "str", end: scanString(src, i) };
  }
  if (/[\w$]/.test(char)) {
    return { kind: "word", end: wordEnd(src, i) };
  }
  return { kind: "punct", end: punctEnd(src, i) };
}

// Strings, words and punctuation, with the quote and comment rules of the JS response
// lexer (jsResponseBodyPayloadGenerator.ts). Regex literals are not tracked.
export function tokenizeJs(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const skipped = skipEnd(src, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    const { kind, end } = tokenAt(src, i);
    toks.push({ kind, text: src.slice(i, end), start: i, end });
    i = end;
  }
  return toks;
}

function isPunct(tok: Tok | undefined, text: string): boolean {
  return tok?.kind === "punct" && tok.text === text;
}

// Index of the "(" that opens the group closing at `close`, or -1.
function groupStart(toks: Tok[], close: number): number {
  let depth = 0;
  for (let k = close; k >= 0; k -= 1) {
    if (isPunct(toks[k], ")") || isPunct(toks[k], "]")) {
      depth += 1;
    } else if (isPunct(toks[k], "(") || isPunct(toks[k], "[")) {
      depth -= 1;
    }
    if (depth === 0) {
      return k;
    }
  }
  return -1;
}

function isMemberAccess(tok: Tok | undefined): boolean {
  return isPunct(tok, ".") || isPunct(tok, "?.");
}

// At a call group closing at `k`: the word it is called on, or where the chain stops.
function callReceiver(toks: Tok[], k: number): { at: number } | { stop: number } {
  if (!isPunct(toks[k], ")")) {
    return { at: k };
  }
  const open = groupStart(toks, k);
  if (open < 0) {
    return { stop: k + 1 };
  }
  if (toks[open - 1]?.kind !== "word") {
    return { stop: open };
  }
  return { at: open - 1 };
}

// The member chain ending at `end` ("document.body.innerHTML", "$('#x').html"), read
// leftwards over words, "." and call groups. Returns its words and its first token index.
function chainLeft(toks: Tok[], end: number): { words: string[]; start: number } {
  const words: string[] = [];
  let k = end;
  for (;;) {
    const receiver = callReceiver(toks, k);
    if ("stop" in receiver) {
      return { words, start: receiver.stop };
    }
    k = receiver.at;
    const tok = toks[k];
    if (tok?.kind !== "word") {
      return { words, start: k + 1 };
    }
    words.unshift(tok.text);
    if (!isMemberAccess(toks[k - 1])) {
      return { words, start: k };
    }
    k -= 2;
  }
}

// First token of the operand ending at `end`: a string or a member chain.
function operandStart(toks: Tok[], end: number): number | undefined {
  const tok = toks[end];
  if (tok?.kind === "str") {
    return end;
  }
  if (tok?.kind === "word" || isPunct(tok, ")")) {
    return chainLeft(toks, end).start;
  }
  return undefined;
}

// First token of the "a" + "b" + c chain that the operand starting at `first` belongs to.
function concatStart(toks: Tok[], first: number): number {
  let start = first;
  while (isPunct(toks[start - 1], "+")) {
    const prev = operandStart(toks, start - 2);
    if (prev === undefined) {
      break;
    }
    start = prev;
  }
  return start;
}

const HTML_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
// jQuery methods that parse a string as HTML. The DOM methods of the same name (append,
// before, ...) insert text, so the receiver must look like a jQuery object.
const JQUERY_HTML_CALLS = new Set(["html", "append", "prepend", "after", "before", "replaceWith"]);
const CODE_CALLS = new Set(["eval", "Function", "setTimeout", "setInterval", "execScript"]);
// AngularJS calls that evaluate a string as an Angular expression. $interpolate evaluates
// only what sits inside {{ }}.
const ANGULAR_EXPRESSION_CALLS = new Set([
  "$parse",
  "$eval",
  "$evalAsync",
  "$apply",
  "$watch",
  "$interpolate",
]);
const URL_PROPS = new Set(["location", "href", "src", "action", "formAction"]);

// The sink, as named in a label, evaluates an AngularJS expression.
export function isAngularSink(name: string): boolean {
  return ANGULAR_EXPRESSION_CALLS.has(name.split(".").pop() ?? "");
}

type Target = { sink: { kind: JsSinkKind; name: string } } | { hop: string } | undefined;

function assignmentTarget(toks: Tok[], start: number): Target {
  const lhs = chainLeft(toks, start - 2);
  const last = lhs.words[lhs.words.length - 1];
  if (!last) {
    return undefined;
  }
  const name = lhs.words.join(".");
  if (HTML_PROPS.has(last)) {
    return { sink: { kind: "html", name: last } };
  }
  if (URL_PROPS.has(last)) {
    return { sink: { kind: "url", name } };
  }
  if (isPunct(toks[start - 1], "+=")) {
    return undefined;
  }
  return { hop: name };
}

const DOCUMENT = "document";
const JQUERY = "jQuery";
const DOLLAR = "$";
const JQUERY_FUNCTIONS = new Set([DOLLAR, JQUERY]);
const DOCUMENT_WRITES = new Set(["write", "writeln"]);
const FRAGMENT_CALLS = new Set(["createContextualFragment", "$compile"]);
const NAVIGATION_CALLS = new Set(["assign", "replace"]);
const LOCATION = "location";
const WINDOW_OPEN = "open";
const WINDOW = "window";
const INSERT_ADJACENT_HTML = "insertAdjacentHTML";

function isJqueryReceiver(first: string | undefined): boolean {
  return first === JQUERY || (first ?? "").startsWith(DOLLAR);
}

function writeOrJqueryTarget(callee: string[], last: string, name: string): Target {
  if (DOCUMENT_WRITES.has(last) && callee.includes(DOCUMENT)) {
    return { sink: { kind: "html", name } };
  }
  const isJquery = isJqueryReceiver(callee[0]);
  if (JQUERY_HTML_CALLS.has(last) && callee.length > 1 && isJquery) {
    return { sink: { kind: "html", name } };
  }
  return undefined;
}

function fragmentOrWrapperTarget(callee: string[], last: string, name: string): Target {
  if (FRAGMENT_CALLS.has(last)) {
    return { sink: { kind: "html", name: last } };
  }
  if (callee.length === 1 && JQUERY_FUNCTIONS.has(last)) {
    return { sink: { kind: "html", name } };
  }
  return undefined;
}

function codeCallTarget(last: string, name: string): Target {
  if (CODE_CALLS.has(last) || ANGULAR_EXPRESSION_CALLS.has(last)) {
    return { sink: { kind: "code", name } };
  }
  return undefined;
}

function urlCallTarget(callee: string[], last: string, name: string): Target {
  const isNavigation = NAVIGATION_CALLS.has(last) && callee.includes(LOCATION);
  if (isNavigation || (last === WINDOW_OPEN && (callee.length === 1 || callee[0] === WINDOW))) {
    return { sink: { kind: "url", name } };
  }
  return undefined;
}

function callTarget(callee: string[], argIndex: number): Target {
  const last = callee[callee.length - 1] ?? "";
  const name = callee.join(".");
  if (argIndex === 1) {
    return last === INSERT_ADJACENT_HTML ? { sink: { kind: "html", name: last } } : undefined;
  }
  if (argIndex !== 0) {
    return undefined;
  }
  return (
    writeOrJqueryTarget(callee, last, name) ??
    fragmentOrWrapperTarget(callee, last, name) ??
    codeCallTarget(last, name) ??
    urlCallTarget(callee, last, name)
  );
}

// What the expression at token `exprStart` is handed to: a sink, or a variable/property
// (a hop) whose later uses may reach one.
function targetOf(toks: Tok[], exprStart: number): Target {
  const prev = toks[exprStart - 1];
  if (isPunct(prev, "=") || isPunct(prev, "+=")) {
    return assignmentTarget(toks, exprStart);
  }
  let argIndex = 0;
  let k = exprStart - 1;
  while (isPunct(toks[k], ",")) {
    argIndex += 1;
    const start = operandStart(toks, k - 1);
    if (start === undefined) {
      return undefined;
    }
    k = concatStart(toks, start) - 1;
  }
  if (!isPunct(toks[k], "(")) {
    return undefined;
  }
  const callee = chainLeft(toks, k - 1);
  return callTarget(callee.words, argIndex);
}

// A use of `name` later in the script that reaches a sink.
function sinkOfHop(
  toks: Tok[],
  name: string,
  after: number,
): { kind: JsSinkKind; name: string; first: boolean } | undefined {
  const parts = name.split(".");
  for (let j = after; j < toks.length; j += 1) {
    if (isPunct(toks[j - 1], ".")) {
      continue;
    }
    const span = parts.length * 2 - 1;
    const text = toks
      .slice(j, j + span)
      .map((tok) => tok.text)
      .join("");
    const next = toks[j + span];
    if (text !== name || ["=", ".", "?.", "[", "("].some((punct) => isPunct(next, punct))) {
      continue;
    }
    const start = concatStart(toks, j);
    const target = targetOf(toks, start);
    if (target && "sink" in target) {
      return { ...target.sink, first: start === j };
    }
  }
  return undefined;
}

// The quote left open before the value in a string that is run as code, if any.
function nestedQuote(prefix: string): Quote | undefined {
  const code = decodeJsString(prefix);
  let open: Quote | undefined;
  for (let i = 0; i < code.length; i += 1) {
    const char = code[i];
    if (char === BACKSLASH) {
      i += 1;
    } else if (!open && (char === SINGLE_QUOTE || char === DOUBLE_QUOTE)) {
      open = char;
    } else if (char === open) {
      open = undefined;
    }
  }
  return open;
}

type MarkupState = "text" | "tag" | "equals" | Quote;

const LESS_THAN = "<";
const GREATER_THAN = ">";
const EQUALS = "=";

// One step of a minimal HTML tokenizer: text, a tag from `<letter`, `=` then a quote opening
// an attribute value that the same quote closes.
function markupStep(state: MarkupState, char: string, next: string): MarkupState {
  if (state === "'" || state === '"') {
    return char === state ? "tag" : state;
  }
  if (state === "text") {
    return char === LESS_THAN && /[a-z]/i.test(next) ? "tag" : "text";
  }
  return tagStep(state, char);
}

function tagStep(state: "tag" | "equals", char: string): MarkupState {
  if (char === GREATER_THAN) {
    return "text";
  }
  if (char === EQUALS) {
    return "equals";
  }
  if (state === "equals" && (char === SINGLE_QUOTE || char === DOUBLE_QUOTE)) {
    return char;
  }
  return state === "equals" && /\s/.test(char) ? "equals" : "tag";
}

// The quote of the attribute value left open before the value in markup an HTML sink
// parses, if any.
function attributeQuote(prefix: string): Quote | undefined {
  const html = decodeJsString(prefix);
  let state: MarkupState = "text";
  for (let i = 0; i < html.length; i += 1) {
    state = markupStep(state, html[i] ?? "", html[i + 1] ?? "");
  }
  return state === "'" || state === '"' ? state : undefined;
}

// The quote the value must break in the code or markup its sink receives, if any.
function sinkQuote(kind: JsSinkKind, prefix: string): Quote | undefined {
  if (kind === "code") {
    return nestedQuote(prefix);
  }
  return kind === "html" ? attributeQuote(prefix) : undefined;
}

// The string literal token holding `index`, if any.
function literalAt(toks: Tok[], index: number): number {
  return toks.findIndex((x) => x.kind === "str" && x.start < index && index < x.end);
}

// Source text of the string literal holding `index`, before and after it: what a browser
// will decode into the runtime string around the value.
export function literalAround(
  script: string,
  index: number,
): { before: string; whole: string } | undefined {
  const toks = tokenizeJs(script);
  const lit = toks[literalAt(toks, index)];
  if (!lit) {
    return undefined;
  }
  const isClosed = lit.end - lit.start >= 2 && script[lit.end - 1] === script[lit.start];
  const whole = script.slice(lit.start + 1, isClosed ? lit.end - 1 : lit.end);
  return { before: script.slice(lit.start + 1, index), whole };
}

// The sink fed by the string literal holding `index` of `script`, if any.
export function jsSinkAt(script: string, index: number): JsSink | undefined {
  const toks = tokenizeJs(script);
  const litIndex = literalAt(toks, index);
  const lit = toks[litIndex];
  if (!lit) {
    return undefined;
  }
  const prefix = script.slice(lit.start + 1, index);
  const start = concatStart(toks, litIndex);
  const target = targetOf(toks, start);
  if (!target) {
    return undefined;
  }
  const isAtStartHere = prefix.length === 0 && start === litIndex;
  const sink =
    "sink" in target ? { ...target.sink, first: true } : sinkOfHop(toks, target.hop, litIndex + 1);
  if (!sink) {
    return undefined;
  }
  const quote = sinkQuote(sink.kind, prefix);
  return {
    kind: sink.kind,
    name: sink.name,
    atStart: isAtStartHere && sink.first,
    ...(quote ? { quote } : {}),
  };
}

// The runtime value of JS string literal source text: escapes decoded.
export function decodeJsString(raw: string): string {
  return raw.replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([0-7]{1,3})|([\s\S]))/g,
    (
      match: string,
      ...groups: [
        string | undefined,
        string | undefined,
        string | undefined,
        string | undefined,
        string,
      ]
    ) => {
      const [hex, brace, uni, oct, char] = groups;
      if (brace) {
        return decodeCodePointEscape(match, brace);
      }
      const code = hex ?? uni;
      if (code) {
        return String.fromCharCode(parseInt(code, 16));
      }
      if (oct) {
        return String.fromCharCode(parseInt(oct, 8));
      }
      const named: Record<string, string> = {
        n: "\n",
        r: "\r",
        t: "\t",
        b: "\b",
        f: "\f",
        v: "\v",
        "\n": "",
        "\r": "",
      };
      return named[char] ?? char;
    },
  );
}

// ---- Labels and severity ----

const KIND_WORD: Record<JsSinkKind, string> = {
  html: "HTML",
  code: "Code",
  url: "URL",
};

export function jsSinkLabel(sink: JsSink, opts: { host?: boolean } = {}): string {
  const host = opts.host === true ? ", host" : "";
  const quoted = sink.quote ? ", quoted" : "";
  return `Script String into ${KIND_WORD[sink.kind]} Sink${host} (${sink.name}${quoted})`;
}

const LABEL_RE = /^script string into (html|code|url) sink(, host)? \((.+)\)$/i;

// A char as it arrives at runtime: a literal "<" or a JS escape of it ("\\x3c").
export function arrivesAs(chars: string[], char: string): boolean {
  return chars.some((sent) => decodeJsString(sent) === char);
}

// A sink that navigates the page: location, location.href, location.assign/replace.
const NAVIGATION_SINK = /(^|\.)location(\.(href|assign|replace))?$/i;

// Code sinks need a call: "(" or a template-tag backtick.
export const CALL_CHARS = ["(", "`"];

// The chars an AngularJS expression needs: a call and a property access. Quotes are not
// needed, since String.fromCharCode builds any string.
export const ANGULAR_EXPRESSION_CHARS = ["(", ")", ".", "[", "]"];

const INTERPOLATE = "$interpolate";

function arrivesBoth(chars: string[], open: string, close: string): boolean {
  return arrivesAs(chars, open) && arrivesAs(chars, close);
}

// An AngularJS expression sink: high when a call and a property access arrive, medium when
// one of them does. $interpolate also needs the braces of {{ }}.
function angularSeverity(name: string, chars: string[]): SeverityTier {
  const canCall = arrivesBoth(chars, "(", ")");
  const canAccess = arrivesAs(chars, ".") || arrivesBoth(chars, "[", "]");
  const hasBraces = arrivesBoth(chars, "{", "}");
  if (name.endsWith(INTERPOLATE) && !hasBraces) {
    return "low";
  }
  if (canCall && canAccess) {
    return "high";
  }
  return canCall || canAccess ? "medium" : "low";
}

// HTML sink: critical when "<" reaches it at runtime, high when the value sits in a quoted
// attribute of that markup and the quote arrives. Code sink: critical when a call char
// survives and, if the value sits in a quoted string of the code, a quote arrives too. URL
// sink: critical with a working javascript: variant; with host control, high for a page
// navigation (an open redirect, as a Location header is) and medium for any other URL
// (window.open, a link's href, a src). An AngularJS code sink is scored by angularSeverity.
// Anything else is a low sink-fed-string gadget.
export function jsSinkSeverity(label: string, chars: string[]): SeverityTier {
  const sink = parseSinkLabel(label);
  const hasQuote = arrivesAs(chars, "'") || arrivesAs(chars, '"');
  if (sink.kind === "html") {
    return htmlSinkSeverity(chars, sink.isQuoted && hasQuote);
  }
  if (sink.kind === "code") {
    return codeSinkSeverity(sink.name, chars, !sink.isQuoted || hasQuote);
  }
  if (sink.kind === "url") {
    return urlSinkSeverity(sink.name, chars, sink.isHost);
  }
  return "low";
}

const SINK_KINDS = new Map<string, JsSinkKind>([
  ["html", "html"],
  ["code", "code"],
  ["url", "url"],
]);

function parseSinkLabel(label: string): {
  kind: JsSinkKind | undefined;
  name: string;
  isHost: boolean;
  isQuoted: boolean;
} {
  const match = LABEL_RE.exec(label.trim());
  return {
    kind: SINK_KINDS.get(match?.[1]?.toLowerCase() ?? ""),
    name: (match?.[3] ?? "").replace(/, quoted$/i, ""),
    isHost: Boolean(match?.[2]),
    isQuoted: /, quoted\)$/i.test(label.trim()),
  };
}

function htmlSinkSeverity(chars: string[], canBreakQuote: boolean): SeverityTier {
  if (arrivesAs(chars, "<")) {
    return "critical";
  }
  return canBreakQuote ? "high" : "low";
}

function codeSinkSeverity(name: string, chars: string[], isQuoteOk: boolean): SeverityTier {
  if (!isQuoteOk) {
    return "low";
  }
  if (isAngularSink(name)) {
    return angularSeverity(name, chars);
  }
  return chars.some((char) => CALL_CHARS.includes(char)) ? "critical" : "low";
}

function urlSinkSeverity(name: string, chars: string[], isHost: boolean): SeverityTier {
  if (isHost) {
    return NAVIGATION_SINK.test(name) ? "high" : "medium";
  }
  return chars.some((char) => SCHEME_VARIANTS.includes(char)) ? "critical" : "low";
}
