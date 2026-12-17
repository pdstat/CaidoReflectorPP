import type { SeverityTier } from "#core/types";
import { decodeCodePointEscape } from "#utils/decode";
import { SCHEME_VARIANTS } from "#utils/scheme";

// Script strings that feed a DOM, code or navigation sink (docs/reflection-gap-plan.md, Q17):
// directly (`el.innerHTML = "...VAL"`, `eval("VAL")`) or through one variable or property
// (`var q = "VAL"; ... el.innerHTML = q`). Token-level only: no parser dependency.

export type JsSinkKind = "html" | "code" | "url";

export interface JsSink {
  kind: JsSinkKind;
  // The sink as written, e.g. "innerHTML", "document.write", "location.href".
  name: string;
  // The value starts the string the sink receives (needed to set a URL scheme or host).
  atStart: boolean;
  // For a code sink: the quote of the string literal, inside that code, holding the value.
  // For an HTML sink: the quote of the attribute value, inside that markup, holding it.
  quote?: "'" | '"';
}

interface Tok {
  kind: "str" | "word" | "punct";
  text: string;
  start: number;
  end: number;
}

const PUNCT = ["===", "!==", "==", "!=", "=>", "+=", "&&", "||", "??", "?."];

function scanString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === "\\") {
      j += 1;
    }
    j += 1;
  }
  return Math.min(j + 1, src.length);
}

function skipComment(src: string, i: number): number {
  if (src[i + 1] === "/") {
    const nl = src.slice(i).search(/[\n\r\u2028\u2029]/);
    return nl < 0 ? src.length : i + nl;
  }
  const close = src.indexOf("*/", i + 2);
  return close < 0 ? src.length : close + 2;
}

// Strings, words and punctuation, with the quote and comment rules of the JS response
// lexer (jsResponseBodyPayloadGenerator.ts). Regex literals are not tracked.
export function tokenizeJs(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? "";
    let end: number;
    let kind: Tok["kind"] = "punct";
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    } else if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      i = skipComment(src, i);
      continue;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      kind = "str";
      end = scanString(src, i);
    } else if (/[\w$]/.test(ch)) {
      kind = "word";
      end = i + (/^[\w$]+/.exec(src.slice(i))?.[0].length ?? 1);
    } else {
      const op = PUNCT.find((p) => src.startsWith(p, i));
      end = i + (op?.length ?? 1);
    }
    toks.push({ kind, text: src.slice(i, end), start: i, end });
    i = end;
  }
  return toks;
}

const isPunct = (t: Tok | undefined, text: string): boolean =>
  t?.kind === "punct" && t.text === text;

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

// The member chain ending at `end` ("document.body.innerHTML", "$('#x').html"), read
// leftwards over words, "." and call groups. Returns its words and its first token index.
function chainLeft(toks: Tok[], end: number): { words: string[]; start: number } {
  const words: string[] = [];
  let k = end;
  for (;;) {
    if (isPunct(toks[k], ")")) {
      const open = groupStart(toks, k);
      if (open < 0) {
        return { words, start: k + 1 };
      }
      k = open - 1;
      if (toks[k]?.kind !== "word") {
        return { words, start: open };
      }
    }
    const t = toks[k];
    if (t?.kind !== "word") {
      return { words, start: k + 1 };
    }
    words.unshift(t.text);
    if (!isPunct(toks[k - 1], ".") && !isPunct(toks[k - 1], "?.")) {
      return { words, start: k };
    }
    k -= 2;
  }
}

// First token of the operand ending at `end`: a string or a member chain.
function operandStart(toks: Tok[], end: number): number | undefined {
  const t = toks[end];
  if (t?.kind === "str") {
    return end;
  }
  if (t?.kind === "word" || isPunct(t, ")")) {
    return chainLeft(toks, end).start;
  }
  return undefined;
}

// First token of the "a" + "b" + c chain that the operand starting at `first` belongs to.
function concatStart(toks: Tok[], first: number): number {
  let s = first;
  while (isPunct(toks[s - 1], "+")) {
    const prev = operandStart(toks, s - 2);
    if (prev === undefined) {
      break;
    }
    s = prev;
  }
  return s;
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

function assignmentTarget(toks: Tok[], s: number): Target {
  const lhs = chainLeft(toks, s - 2);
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
  if (isPunct(toks[s - 1], "+=")) {
    return undefined;
  }
  return { hop: name };
}

function callTarget(callee: string[], argIndex: number): Target {
  const last = callee[callee.length - 1] ?? "";
  const name = callee.join(".");
  if (argIndex === 1) {
    return last === "insertAdjacentHTML" ? { sink: { kind: "html", name: last } } : undefined;
  }
  if (argIndex !== 0) {
    return undefined;
  }
  if ((last === "write" || last === "writeln") && callee.includes("document")) {
    return { sink: { kind: "html", name } };
  }
  const jquery = callee[0] === "jQuery" || (callee[0] ?? "").startsWith("$");
  if (JQUERY_HTML_CALLS.has(last) && callee.length > 1 && jquery) {
    return { sink: { kind: "html", name } };
  }
  if (last === "createContextualFragment" || last === "$compile") {
    return { sink: { kind: "html", name: last } };
  }
  if (callee.length === 1 && (last === "$" || last === "jQuery")) {
    return { sink: { kind: "html", name } };
  }
  if (CODE_CALLS.has(last) || ANGULAR_EXPRESSION_CALLS.has(last)) {
    return { sink: { kind: "code", name } };
  }
  const navigation = (last === "assign" || last === "replace") && callee.includes("location");
  if (navigation || (last === "open" && (callee.length === 1 || callee[0] === "window"))) {
    return { sink: { kind: "url", name } };
  }
  return undefined;
}

// What the expression starting at token `s` is handed to: a sink, or a variable/property
// (a hop) whose later uses may reach one.
function targetOf(toks: Tok[], s: number): Target {
  const prev = toks[s - 1];
  if (isPunct(prev, "=") || isPunct(prev, "+=")) {
    return assignmentTarget(toks, s);
  }
  let argIndex = 0;
  let k = s - 1;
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
      .map((t) => t.text)
      .join("");
    const next = toks[j + span];
    if (text !== name || ["=", ".", "?.", "[", "("].some((p) => isPunct(next, p))) {
      continue;
    }
    const s = concatStart(toks, j);
    const target = targetOf(toks, s);
    if (target && "sink" in target) {
      return { ...target.sink, first: s === j };
    }
  }
  return undefined;
}

// The quote left open before the value in a string that is run as code, if any.
function nestedQuote(prefix: string): "'" | '"' | undefined {
  const code = decodeJsString(prefix);
  let open: "'" | '"' | undefined;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "\\") {
      i += 1;
    } else if (!open && (ch === "'" || ch === '"')) {
      open = ch;
    } else if (ch === open) {
      open = undefined;
    }
  }
  return open;
}

type MarkupState = "text" | "tag" | "equals" | "'" | '"';

// One step of a minimal HTML tokenizer: text, a tag from `<letter`, `=` then a quote opening
// an attribute value that the same quote closes.
function markupStep(state: MarkupState, ch: string, next: string): MarkupState {
  if (state === "'" || state === '"') {
    return ch === state ? "tag" : state;
  }
  if (state === "text") {
    return ch === "<" && /[a-z]/i.test(next) ? "tag" : "text";
  }
  if (ch === ">") {
    return "text";
  }
  if (ch === "=") {
    return "equals";
  }
  if (state === "equals" && (ch === "'" || ch === '"')) {
    return ch;
  }
  return state === "equals" && /\s/.test(ch) ? "equals" : "tag";
}

// The quote of the attribute value left open before the value in markup an HTML sink
// parses, if any.
function attributeQuote(prefix: string): "'" | '"' | undefined {
  const html = decodeJsString(prefix);
  let state: MarkupState = "text";
  for (let i = 0; i < html.length; i += 1) {
    state = markupStep(state, html[i] ?? "", html[i + 1] ?? "");
  }
  return state === "'" || state === '"' ? state : undefined;
}

// The quote the value must break in the code or markup its sink receives, if any.
function sinkQuote(kind: JsSinkKind, prefix: string): "'" | '"' | undefined {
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
  const closed = lit.end - lit.start >= 2 && script[lit.end - 1] === script[lit.start];
  const whole = script.slice(lit.start + 1, closed ? lit.end - 1 : lit.end);
  return { before: script.slice(lit.start + 1, index), whole };
}

// The sink fed by the string literal holding `index` of `script`, if any.
export function jsSinkAt(script: string, index: number): JsSink | undefined {
  const toks = tokenizeJs(script);
  const t = literalAt(toks, index);
  const lit = toks[t];
  if (!lit) {
    return undefined;
  }
  const prefix = script.slice(lit.start + 1, index);
  const s = concatStart(toks, t);
  const target = targetOf(toks, s);
  if (!target) {
    return undefined;
  }
  const atStartHere = prefix === "" && s === t;
  if ("sink" in target) {
    const quote = sinkQuote(target.sink.kind, prefix);
    return {
      ...target.sink,
      atStart: atStartHere,
      ...(quote ? { quote } : {}),
    };
  }
  const hop = sinkOfHop(toks, target.hop, t + 1);
  if (!hop) {
    return undefined;
  }
  const quote = sinkQuote(hop.kind, prefix);
  return {
    kind: hop.kind,
    name: hop.name,
    atStart: atStartHere && hop.first,
    ...(quote ? { quote } : {}),
  };
}

// The runtime value of JS string literal source text: escapes decoded.
export function decodeJsString(raw: string): string {
  return raw.replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([0-7]{1,3})|([\s\S]))/g,
    (m: string, hex: string, brace: string, uni: string, oct: string, ch: string) => {
      if (brace) {
        return decodeCodePointEscape(m, brace);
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
      return named[ch] ?? ch;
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
export const arrivesAs = (chars: string[], ch: string): boolean =>
  chars.some((c) => decodeJsString(c) === ch);

// A sink that navigates the page: location, location.href, location.assign/replace.
const NAVIGATION_SINK = /(^|\.)location(\.(href|assign|replace))?$/i;

// Code sinks need a call: "(" or a template-tag backtick.
export const CALL_CHARS = ["(", "`"];

// The chars an AngularJS expression needs: a call and a property access. Quotes are not
// needed, since String.fromCharCode builds any string.
export const ANGULAR_EXPRESSION_CHARS = ["(", ")", ".", "[", "]"];

// An AngularJS expression sink: high when a call and a property access arrive, medium when
// one of them does. $interpolate also needs the braces of {{ }}.
function angularSeverity(name: string, chars: string[]): SeverityTier {
  const call = arrivesAs(chars, "(") && arrivesAs(chars, ")");
  const access = arrivesAs(chars, ".") || (arrivesAs(chars, "[") && arrivesAs(chars, "]"));
  const braces = arrivesAs(chars, "{") && arrivesAs(chars, "}");
  if (name.endsWith("$interpolate") && !braces) {
    return "low";
  }
  if (call && access) {
    return "high";
  }
  return call || access ? "medium" : "low";
}

// HTML sink: critical when "<" reaches it at runtime, high when the value sits in a quoted
// attribute of that markup and the quote arrives. Code sink: critical when a call char
// survives and, if the value sits in a quoted string of the code, a quote arrives too. URL
// sink: critical with a working javascript: variant; with host control, high for a page
// navigation (an open redirect, as a Location header is) and medium for any other URL
// (window.open, a link's href, a src). An AngularJS code sink is scored by angularSeverity.
// Anything else is a low sink-fed-string gadget.
export function jsSinkSeverity(label: string, chars: string[]): SeverityTier {
  const m = LABEL_RE.exec(label.trim());
  const kind = m?.[1]?.toLowerCase();
  const quoted = /, quoted\)$/i.test(label.trim());
  const quoteArrives = arrivesAs(chars, "'") || arrivesAs(chars, '"');
  if (kind === "html") {
    if (arrivesAs(chars, "<")) {
      return "critical";
    }
    return quoted && quoteArrives ? "high" : "low";
  }
  if (kind === "code") {
    const quoteOk = !quoted || quoteArrives;
    if (!quoteOk) {
      return "low";
    }
    const name = (m?.[3] ?? "").replace(/, quoted$/i, "");
    if (isAngularSink(name)) {
      return angularSeverity(name, chars);
    }
    return chars.some((c) => CALL_CHARS.includes(c)) ? "critical" : "low";
  }
  if (kind === "url") {
    const name = (m?.[3] ?? "").replace(/, quoted$/i, "");
    if (m?.[2]) {
      return NAVIGATION_SINK.test(name) ? "high" : "medium";
    }
    return chars.some((c) => SCHEME_VARIANTS.includes(c)) ? "critical" : "low";
  }
  return "low";
}
