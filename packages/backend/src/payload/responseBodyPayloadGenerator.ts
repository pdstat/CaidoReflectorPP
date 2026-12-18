import type { HTMLElement, Node } from "node-html-parser";
import { NodeType, parse } from "node-html-parser";

import type { LogSdk, PageLibraries, TemplateHit, UrlSink } from "#core/types";
import { urlSchemeIsJavascript } from "#utils/scheme";
import { isJsSpace, TagPositions, type TagPosition } from "#payload/tagPositions";
import { buildQuoteOpenTable } from "#payload/jsQuoteTable";
import {
  decodeHtmlEntities,
  decodeHtmlEntitiesOnce,
  decodeJsEscapes,
  safeDecodeURIComponent,
} from "#utils/decode";

// Script types whose body a client-side template engine renders as HTML (Q8).
const _TEMPLATING_SCRIPT_TYPES = new Set([
  "text/template",
  "text/x-template",
  "text/html",
  "text/ng-template",
  "text/x-handlebars",
  "text/x-handlebars-template",
  "text/x-mustache",
  "text/x-tmpl",
  "text/x-jquery-tmpl",
  "text/x-underscore-template",
]);

type RawAttrDetail = { value: string; quote: '"' | "'" | "" };
type Spans = { starts: number[]; ends: number[] };

interface SpecializedProbe {
  contexts: string[];
  prefix: string;
  payload: string;
  marker: string;
  out: Array<{ char: string; context: string }>;
}

// Without `chars`, any payload is tried.
interface SpecializedRule {
  context: string;
  chars?: ReadonlySet<string>;
  isIn: () => boolean;
}

interface UrlValueRule {
  inQuote: string;
  plain: string;
  chars: ReadonlySet<string>;
  isIn: () => boolean;
}

// The parts of a client-side template probe `p{{a}}b(c<%s`.
interface TemplateProbe {
  p: string;
  a: string;
  b: string;
  c: string;
  s: string;
}

// One detect() call: the probe's marker is prefix + payload + suffix.
interface DetectProbe {
  sdk: LogSdk;
  ctx: { context: string[] };
  prefix: string;
  payload: string;
  suffix: string;
  out: Array<{ char: string; context: string }>;
}

// A detect() context `holds` some variant of the marker in; checked only when `isWanted`.
interface MarkerRule {
  context: string;
  isWanted: boolean;
  holds: (marker: string) => boolean;
}

interface ScriptHit {
  text: string;
  reflectedValue: string;
  payloadSet: Set<string>;
  contextSet: Set<string>;
}

interface AttrHit {
  el: HTMLElement;
  lower: string;
  decoded: string;
  raw: RawAttrDetail | null;
  tagName: string;
  reflectedValue: string;
  payloadSet: Set<string>;
  contextSet: Set<string>;
}

// The HTML void elements. node-html-parser's own list leaves out the legacy ones, so an
// unclosed <frame> swallows the rest of its <frameset> and the frames drop out of the parse.
const VOID_TAGS = [
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "basefont",
  "bgsound",
  "frame",
  "keygen",
];

function isQuoteChar(char: string | undefined): char is '"' | "'" {
  return char === '"' || char === "'";
}

function isElementNode(node: unknown): node is HTMLElement {
  return (
    typeof node === "object" &&
    node !== null &&
    "nodeType" in node &&
    node.nodeType === NodeType.ELEMENT_NODE &&
    "rawTagName" in node &&
    typeof node.rawTagName === "string"
  );
}

function isTextNode(node: unknown): boolean {
  if (typeof node !== "object" || node === null) {
    return false;
  }
  return (
    ("nodeType" in node && node.nodeType === NodeType.TEXT_NODE) ||
    node.constructor.name === "TextNode"
  );
}

// A script element's source as written: its raw text, else its text.
function sourceOf(element: unknown): string {
  if (typeof element !== "object" || element === null) {
    return "";
  }
  if ("rawText" in element && typeof element.rawText === "string") {
    return element.rawText;
  }
  return "text" in element && typeof element.text === "string" ? element.text : "";
}

// Moved from src/payloadGenerator.ts (original location) for modularization.
// NOTE: Keep default export name stable for existing imports via shim.
const ResponseBodyPayloadGenerator = class {
  root: HTMLElement;
  body = "";
  // The first probe marker's prefix when this is a probe response: the probe's chars all
  // follow it, so a string they open is the probe's own, not the page's.
  probeStart?: string;

  constructor(html: string) {
    this.body = html;
    this.root = parse(html, {
      comment: true,
      voidTag: { tags: VOID_TAGS },
      blockTextElements: {
        script: true,
        style: true,
        pre: true,
      },
    });
  }

  // ---------- Per-instance caches ----------
  // The parsed DOM and body are never modified after construction, so element lists,
  // decoded attributes, lowercased sources and JS quote state are computed once and reused
  // across the generate()/detect() calls made on one response.
  private _nodeList?: Node[];
  private _textNodeList?: Array<{ raw: string | undefined; tag: string }>;
  private _selectorCache = new Map<string, HTMLElement[]>();
  private _execScriptList?: HTMLElement[];
  private _commentTexts?: string[];
  private _attrCache = new WeakMap<object, Record<string, string>>();
  private _rawAttrCache = new WeakMap<object, Map<string, RawAttrDetail | null>>();
  private _rawAttrRegexes = new Map<string, RegExp>();
  private _textCache = new WeakMap<object, unknown>();
  private _innerLowerCache = new WeakMap<object, string>();
  private _lowerCache = new Map<string, string>();
  private _quoteOpenTables = new Map<string, Int32Array>();
  private _bodyLowerCache?: string;
  private _tagSpanCache?: Spans;
  private _handlerSpanCache?: Spans;
  private _tagPositionIndex?: TagPositions;
  private _scopeChainCache = new WeakMap<object, TemplateHit["scopes"] | null>();

  // All nodes in document order (pre-order, the order a recursive walk visits them).
  private _nodes(): Node[] {
    if (this._nodeList) {
      return this._nodeList;
    }
    const out: Node[] = [];
    const walk = (node: Node): void => {
      out.push(node);
      for (const child of node.childNodes) {
        walk(child);
      }
    };
    walk(this.root);
    this._nodeList = out;
    return out;
  }

  // Text nodes with their raw (undecoded) text and parent tag, in document order.
  private _textNodes(): Array<{ raw: string | undefined; tag: string }> {
    if (!this._textNodeList) {
      this._textNodeList = this.collectTextNodes();
    }
    return this._textNodeList;
  }

  private collectTextNodes(): Array<{ raw: string | undefined; tag: string }> {
    const out: Array<{ raw: string | undefined; tag: string }> = [];
    for (const node of this._nodes()) {
      const isText = node.nodeType === NodeType.TEXT_NODE || node.constructor.name === "TextNode";
      if (!isText) {
        continue;
      }
      const parent = node.parentNode;
      const tag = parent?.rawTagName ? parent.rawTagName.toUpperCase() : "";
      // rawText, not the entity-decoded text: "&lt;" in the source is not a literal "<".
      out.push({ raw: node.rawText, tag });
    }
    return out;
  }

  private _select(selector: string): HTMLElement[] {
    let els = this._selectorCache.get(selector);
    if (!els) {
      els = this.root.querySelectorAll(selector);
      this._selectorCache.set(selector, els);
    }
    return els;
  }

  // Elements whose attributes, raw or entity-decoded, could hold `marker`, in document
  // order. A decoded value differs from its raw text only where "&" starts an entity, so
  // any other element can be skipped without decoding its attributes.
  private _elsMaybeHolding(marker: string): HTMLElement[] {
    return this._select("*").filter((element) => {
      const raw: unknown = element.rawAttrs;
      return (
        typeof raw !== "string" || raw.includes(marker) || raw.includes("&") || raw.includes("%")
      );
    });
  }

  private _execScripts(): HTMLElement[] {
    if (!this._execScriptList) {
      this._execScriptList = this._select("script").filter((element) =>
        this._isJsExecutableScriptType(element.getAttribute("type") || ""),
      );
    }
    return this._execScriptList;
  }

  /**
   * The script context of `marker` in the entity-decoded text of a <script> inside <svg>:
   * there the HTML parser reads the script as foreign content and decodes entities before
   * it runs, so an encoded quote is live JS. A decoded "<", ">", "&" or whitespace is only
   * script text. Undefined when no such script holds it.
   */
  public svgScriptContextOf(marker: string): "jsInQuote" | "js" | undefined {
    if (/[<>&\s]/.test(marker)) {
      return undefined;
    }
    for (const element of this._execScripts()) {
      if (
        !this._findAncestorTag(element.parentNode, ResponseBodyPayloadGenerator._SVG_MATH_ELEMENTS)
      ) {
        continue;
      }
      const raw = typeof element.rawText === "string" ? element.rawText : "";
      const decoded = decodeHtmlEntitiesOnce(raw);
      const pos = decoded.indexOf(marker);
      if (pos === -1) {
        continue;
      }
      return this._isInsideJsQuotedStringAt(decoded, pos) ? "jsInQuote" : "js";
    }
    return undefined;
  }

  // Decoded attributes (node-html-parser re-decodes them on every `attributes` access).
  private _attrsOf(element: HTMLElement): Record<string, string> {
    let attrs = this._attrCache.get(element);
    if (!attrs) {
      attrs = element.attributes;
      this._attrCache.set(element, attrs);
    }
    return attrs;
  }

  // Entity-decoded node text (node-html-parser decodes on every `text` access).
  private _textOf(node: Node): unknown {
    if (!this._textCache.has(node)) {
      this._textCache.set(node, node.text);
    }
    return this._textCache.get(node);
  }

  private _lower(text: string): string {
    let lowered = this._lowerCache.get(text);
    if (lowered === undefined) {
      lowered = text.toLowerCase();
      this._lowerCache.set(text, lowered);
    }
    return lowered;
  }

  private _bodyLower(): string {
    if (this._bodyLowerCache === undefined) {
      this._bodyLowerCache = this.body.toLowerCase();
    }
    return this._bodyLowerCache;
  }

  // See buildQuoteOpenTable; cached per script source.
  private _quoteOpenTable(src: string): Int32Array {
    let table = this._quoteOpenTables.get(src);
    if (!table) {
      table = buildQuoteOpenTable(src);
      this._quoteOpenTables.set(src, table);
    }
    return table;
  }

  // Start/end of every regex match region in the body, for "is this marker occurrence
  // inside any region" queries. Regions are found left to right and their ends never
  // decrease, so the last region starting at or before a position has the furthest end.
  // With `startOnly`, an occurrence counts when it starts inside a region: a breakout char
  // in the marker ends the region itself.
  private static _spansContain(
    spans: Spans,
    body: string,
    marker: string,
    startOnly = false,
  ): boolean {
    if (spans.starts.length === 0) {
      return false;
    }
    if (marker.length === 0) {
      return true;
    } // "" is inside every region
    let pos = body.indexOf(marker);
    while (pos !== -1) {
      const last = ResponseBodyPayloadGenerator.lastSpanStartingBy(spans.starts, pos);
      if ((startOnly ? pos : pos + marker.length) <= (spans.ends[last] ?? -1)) {
        return true;
      }
      pos = body.indexOf(marker, pos + 1);
    }
    return false;
  }

  private static lastSpanStartingBy(starts: number[], pos: number): number {
    let low = 0,
      high = starts.length - 1,
      last = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if ((starts[mid] ?? Infinity) <= pos) {
        last = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return last;
  }

  // Each start tag "<name ..." up to its ">" (inclusive).
  private _tagSpans(): Spans {
    if (this._tagSpanCache) {
      return this._tagSpanCache;
    }
    const spans: Spans = { starts: [], ends: [] };
    const tagRe = /<[a-z][a-z0-9]*\s/gi;
    let tagMatch;
    while ((tagMatch = tagRe.exec(this.body)) !== null) {
      const tagEnd = this._startTagEnd(tagMatch.index);
      if (tagEnd === -1) {
        continue;
      }
      ResponseBodyPayloadGenerator._pushSpan(spans, tagMatch.index, tagEnd + 1);
    }
    this._tagSpanCache = spans;
    return spans;
  }

  // Each on*= attribute value region: up to the next ">" (exclusive) after the value's
  // closing quote, as a ">" in the handler's own JS ("i => f(i)") does not end the tag;
  // else 500 chars. A marker counts when it starts here (a breaker in it ends the value).
  private _handlerSpans(): Spans {
    if (this._handlerSpanCache) {
      return this._handlerSpanCache;
    }
    const spans: Spans = { starts: [], ends: [] };
    const regex = /\bon[a-z]+\s*=\s*/gi;
    let match;
    while ((match = regex.exec(this.body)) !== null) {
      const start = match.index + match[0].length;
      const quote = this.body[start];
      const close = quote === '"' || quote === "'" ? this.body.indexOf(quote, start + 1) : start;
      const tagEnd = close === -1 ? -1 : this.body.indexOf(">", close);
      ResponseBodyPayloadGenerator._pushSpan(spans, start, tagEnd === -1 ? start + 500 : tagEnd);
    }
    this._handlerSpanCache = spans;
    return spans;
  }

  // _spansContain reads the last region starting at or before an offset, so ends must not
  // decrease: a region nested in an earlier one (a tag inside a srcdoc value) keeps its end.
  private static _pushSpan(spans: Spans, start: number, end: number): void {
    const prev = spans.ends[spans.ends.length - 1];
    spans.starts.push(start);
    spans.ends.push(prev !== undefined && prev > end ? prev : end);
  }

  // Offset of the ">" ending the start tag that `from` lies in, or -1. As in the browser, a
  // quote right after "=" opens a value that a ">" inside does not end. Jumps with indexOf
  // (a per-char loop is slow in QuickJS), looks for the next ">" again only once a quoted
  // value has passed it, and gives up after more values than a real tag has, so a "<x "
  // match inside a long script costs about what one indexOf(">") did.
  private _startTagEnd(from: number): number {
    const body = this.body;
    let gtIndex = body.indexOf(">", from);
    let i = from;
    for (
      let values = 0;
      gtIndex !== -1 && values < ResponseBodyPayloadGenerator._MAX_TAG_VALUES;
      values++
    ) {
      const eqIndex = body.indexOf("=", i);
      if (eqIndex === -1 || gtIndex < eqIndex) {
        return gtIndex;
      }
      i = ResponseBodyPayloadGenerator.pastQuotedValue(body, eqIndex + 1);
      if (i === -1) {
        return -1;
      }
      if (i > gtIndex) {
        gtIndex = body.indexOf(">", i);
      }
    }
    return -1;
  }

  private static _MAX_TAG_VALUES = 64;

  // For an attribute value after the "=" at `from`: the offset past its closing quote, -1 when
  // the quote never closes, or the value's start when it is unquoted.
  private static pastQuotedValue(body: string, from: number): number {
    let i = from;
    while (i < body.length && isJsSpace(body.charCodeAt(i))) {
      i++;
    }
    const quote = body[i];
    if (!isQuoteChar(quote)) {
      return i;
    }
    const close = body.indexOf(quote, i + 1);
    return close === -1 ? -1 : close + 1;
  }

  // ---------- Utilities ----------

  // Script/style source is never element text: those contexts are detected separately,
  // so their raw content must not count here even when the caller excludes nothing.
  private static _NEVER_TEXT = ["SCRIPT", "STYLE"];

  // True when every occurrence of the marker follows an opening <plaintext>: browsers treat
  // the rest of the document as text from there on (the element has no end tag), while
  // node-html-parser drops the element and reports that text as ordinary flow text.
  private _onlyAfterPlaintext(marker: string): boolean {
    const bodyLC = this._bodyLower();
    const open = bodyLC.search(/<plaintext[\s/>]/);
    if (open === -1) {
      return false;
    }
    const first = bodyLC.indexOf(marker.toLowerCase());
    return first !== -1 && first > open;
  }

  private _containsTextOutsideTags(
    marker: string,
    exclude: string[] = ["SCRIPT", "STYLE"],
  ): boolean {
    if (exclude.includes("PLAINTEXT") && this._onlyAfterPlaintext(marker)) {
      return false;
    }
    const skip = new Set([...exclude, ...ResponseBodyPayloadGenerator._NEVER_TEXT]);
    if (this.textNodeHolds(marker, skip)) {
      return true;
    }
    return this.body.includes(marker) && !this._noTextOccurrence(marker, Array.from(skip));
  }

  private textNodeHolds(marker: string, skip: ReadonlySet<string>): boolean {
    for (const { raw, tag } of this._textNodes()) {
      if (!skip.has(tag) && raw?.includes(marker)) {
        return true;
      }
    }
    return false;
  }

  // True when no occurrence of the marker is page text: each one sits inside an excluded
  // element (script/style/...), in a comment, or -- for a "<" marker -- inside a start
  // tag's attribute value, where a raw "<" cannot open a tag. Other chars (notably quotes)
  // inside a value can still end it, so they keep counting.
  private _noTextOccurrence(marker: string, exclude: string[]): boolean {
    const bodyLC = this._bodyLower();
    const markerLC = marker.toLowerCase();
    // Lowercasing can change length for some non-ASCII chars; only then are bodyLC
    // offsets unusable as body offsets for the attribute-value check.
    const checkAttrValue = marker.includes("<") && bodyLC.length === this.body.length;
    let pos = bodyLC.indexOf(markerLC);
    while (pos !== -1) {
      const where = checkAttrValue ? this._tagPositionAt(pos) : "text";
      const inAttrValue = where === "quoted" || where === "unquoted";
      const inComment = bodyLC.lastIndexOf("<!--", pos) > bodyLC.lastIndexOf("-->", pos);
      const elsewhere = inAttrValue || inComment || this._insideElement(bodyLC, pos, exclude);
      if (!elsewhere) {
        return false;
      }
      pos = bodyLC.indexOf(markerLC, pos + 1);
    }
    return true;
  }

  private _insideElement(bodyLC: string, pos: number, tags: string[]): boolean {
    for (const tag of tags) {
      const lastOpen = bodyLC.lastIndexOf(`<${tag.toLowerCase()}`, pos);
      if (lastOpen === -1) {
        continue;
      }
      const lastClose = bodyLC.lastIndexOf(`</${tag.toLowerCase()}>`, pos);
      if (lastClose < lastOpen) {
        return true;
      }
    }
    return false;
  }

  private _uniq<T>(items: T[]): T[] {
    return Array.from(new Set(items));
  }

  private _isJsExecutableScriptType(scriptType?: string | null): boolean {
    if (!scriptType) {
      return true;
    } // no type => JS by default
    const value = scriptType.toLowerCase().trim();
    return (
      value === "text/javascript" ||
      value === "application/javascript" ||
      value === "module" ||
      value === "application/ecmascript" ||
      value === "text/ecmascript"
    );
  }

  // A script element the browser never runs and that no other context covers (not JS,
  // import map or JSON): its content is inert data until a "</script" ends it.
  private _isDataBlockScriptType(type?: string): boolean {
    if (this._isJsExecutableScriptType(type)) {
      return false;
    }
    const value = (type || "").toLowerCase().trim();
    return value !== "importmap" && !/(?:application|text)\/(?:json|ld\+json)/.test(value);
  }

  // How a javascript: URL in this element/attribute runs (docs/reflection-gap-plan.md, Q3):
  // on load ("auto"), after one click or submit ("click"), or from a link with no content
  // that a user can hardly click ("clickHidden"). undefined: the attribute never runs it.
  private _schemeExecClass(
    element: HTMLElement,
    attr: string,
  ): "auto" | "click" | "clickHidden" | undefined {
    const tag = (element.rawTagName || "").toUpperCase();
    if (ResponseBodyPayloadGenerator.loadsOnRender(tag, attr)) {
      return "auto";
    }
    if (ResponseBodyPayloadGenerator.submitsTo(tag, attr)) {
      return "click";
    }
    if ((tag === "ANIMATE" || tag === "SET") && ["values", "to", "from"].includes(attr)) {
      return ResponseBodyPayloadGenerator.animatesHref(element) ? "click" : undefined;
    }
    return this.linkSchemeClass(element, tag, attr);
  }

  private static loadsOnRender(tag: string, attr: string): boolean {
    return (
      ((tag === "IFRAME" || tag === "FRAME" || tag === "EMBED") && attr === "src") ||
      (tag === "OBJECT" && attr === "data")
    );
  }

  private static submitsTo(tag: string, attr: string): boolean {
    return (
      (tag === "FORM" && attr === "action") ||
      ((tag === "BUTTON" || tag === "INPUT") && attr === "formaction")
    );
  }

  private static animatesHref(element: HTMLElement): boolean {
    const target =
      element.getAttribute("attributeName") ?? element.getAttribute("attributename") ?? "";
    return /^(xlink:)?href$/i.test(target);
  }

  private linkSchemeClass(
    element: HTMLElement,
    tag: string,
    attr: string,
  ): "click" | "clickHidden" | undefined {
    if (!((tag === "A" || tag === "AREA") && (attr === "href" || attr === "xlink:href"))) {
      return undefined;
    }
    return tag === "A" && this.isBlankLink(element) ? "clickHidden" : "click";
  }

  private isBlankLink(element: HTMLElement): boolean {
    const text = this._textOf(element);
    return (
      (typeof text === "string" ? text : "").trim() === "" &&
      !element.childNodes.some((child) => child.nodeType === NodeType.ELEMENT_NODE)
    );
  }

  // Flags a reflection that starts a URL attribute able to run javascript:, for the scheme
  // ladder in probeRunner. A value behind any prefix ("/path?x=VAL") cannot set the scheme.
  private _noteSchemeTarget(
    element: HTMLElement,
    attr: string,
    beforeRef: string,
    contextSet: Set<string>,
  ): void {
    if (beforeRef.trim() !== "") {
      return;
    }
    const cls = this._schemeExecClass(element, attr);
    if (cls) {
      contextSet.add("schemeTarget:" + cls);
    }
  }

  // True when an element attribute that can run a javascript: URL begins (as a browser
  // reads it) with javascript: right before the marker.
  public schemeExecutesAt(marker: string): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string") {
          continue;
        }
        const idx = value.indexOf(marker);
        if (idx < 0 || !this._schemeExecClass(element, name.toLowerCase())) {
          continue;
        }
        if (urlSchemeIsJavascript(value.substring(0, idx))) {
          return true;
        }
      }
    }
    return false;
  }

  // Every URL in an element attribute that carries the marker, with what the URL loads or
  // navigates to (docs/reflection-gap-plan.md, Q4). analysis/urlControl.ts decides whether
  // the marker set the host.
  public urlSinksWith(marker: string): Array<{ url: string; sink: UrlSink }> {
    const out: Array<{ url: string; sink: UrlSink }> = [];
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string" || !value.includes(marker)) {
          continue;
        }
        const lower = name.toLowerCase();
        const sink = this._urlSinkOf(element, lower);
        if (sink) {
          out.push({ url: this._urlCarrying(element, lower, value, marker), sink });
        }
      }
    }
    return out;
  }

  // The single URL inside an attribute value that holds the marker: the url= part of a meta
  // refresh, one srcset candidate, one ping entry, else the whole value.
  private _urlCarrying(element: HTMLElement, attr: string, value: string, marker: string): string {
    if ((element.rawTagName || "").toUpperCase() === "META") {
      return ResponseBodyPayloadGenerator.refreshUrl(value);
    }
    if (attr === "srcset" || attr === "ping") {
      const parts = attr === "srcset" ? value.split(/,\s+/) : value.split(/\s+/);
      const part = parts.find((piece) => piece.includes(marker)) ?? value;
      return part.trim().split(/\s+/)[0] ?? part;
    }
    return value;
  }

  private static refreshUrl(content: string): string {
    const match = /url\s*=\s*['"]?/i.exec(content);
    return match
      ? content.substring(match.index + match[0].length).replace(/['"]\s*$/, "")
      : content;
  }

  // What a URL in this element attribute loads or navigates to; undefined when the browser
  // never fetches it (cite, longdesc, data-* ...).
  private _urlSinkOf(element: HTMLElement, attr: string): UrlSink | undefined {
    const tag = (element.rawTagName || "").toUpperCase();
    if (["srcset", "poster", "ping", "background", "lowsrc"].includes(attr)) {
      return "media";
    }
    if (tag === "META" && attr === "content") {
      return ResponseBodyPayloadGenerator.metaUrlSink(element);
    }
    if (attr === "src") {
      return this._srcSink(tag);
    }
    if (tag === "OBJECT" && attr === "data") {
      return "frame";
    }
    return this.formOrLinkSink(element, tag, attr);
  }

  private static metaUrlSink(element: HTMLElement): UrlSink | undefined {
    const equiv = (element.getAttribute("http-equiv") ?? "").toLowerCase();
    return equiv === "refresh" ? "meta-refresh" : undefined;
  }

  private formOrLinkSink(element: HTMLElement, tag: string, attr: string): UrlSink | undefined {
    if (tag === "FORM" && attr === "action") {
      return this._formSink(element);
    }
    if ((tag === "BUTTON" || tag === "INPUT") && attr === "formaction") {
      return this._formSink(this._enclosingForm(element));
    }
    if (attr === "href" || attr === "xlink:href") {
      return this._hrefSink(element, tag);
    }
    return undefined;
  }

  private _srcSink(tag: string): UrlSink | undefined {
    if (tag === "SCRIPT") {
      return "script";
    }
    if (tag === "IFRAME" || tag === "FRAME" || tag === "EMBED") {
      return "frame";
    }
    if (["IMG", "VIDEO", "AUDIO", "SOURCE", "TRACK", "INPUT"].includes(tag)) {
      return "media";
    }
    return undefined;
  }

  private _hrefSink(element: HTMLElement, tag: string): UrlSink | undefined {
    if (tag === "SCRIPT") {
      return "script";
    }
    if (tag === "A" || tag === "AREA") {
      return "link";
    }
    if (tag === "IMAGE" || tag === "USE") {
      return "media";
    }
    if (tag === "BASE") {
      return this.baseHrefSink();
    }
    return tag === "LINK" ? ResponseBodyPayloadGenerator.linkHrefSink(element) : undefined;
  }

  private baseHrefSink(): UrlSink {
    return this._hasRelativeScript() ? "base-script" : "base";
  }

  private static linkHrefSink(element: HTMLElement): UrlSink | undefined {
    const rel = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    if (rel.includes("modulepreload")) {
      return "script";
    }
    if (rel.includes("stylesheet") || rel.includes("import")) {
      return "stylesheet";
    }
    const fetched = ["icon", "apple-touch-icon", "manifest", "preload", "prefetch"];
    return rel.some((token) => fetched.includes(token)) ? "media" : undefined;
  }

  // A <base> host takes over every script whose src is relative.
  private _hasRelativeScript(): boolean {
    return this._select("script").some((script) => {
      const src = script.getAttribute("src");
      return (
        typeof src === "string" &&
        src.trim() !== "" &&
        !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src.trim())
      );
    });
  }

  private _enclosingForm(element: HTMLElement): HTMLElement | undefined {
    for (let node = element.parentNode; node; node = node.parentNode) {
      if ((node.rawTagName || "").toUpperCase() === "FORM") {
        return node;
      }
    }
    return undefined;
  }

  // A form that posts a password or a token-like hidden field sends secrets to the host.
  private _formSink(form: HTMLElement | undefined): UrlSink {
    const inputs: HTMLElement[] = form?.querySelectorAll("input") ?? [];
    const sensitive = inputs.some((i) => {
      const type = (i.getAttribute("type") ?? "").toLowerCase();
      if (type === "password") {
        return true;
      }
      const name = i.getAttribute("name") ?? i.getAttribute("id") ?? "";
      return type === "hidden" && /csrf|xsrf|token|nonce|auth|session|secret|key/i.test(name);
    });
    return sensitive ? "form-sensitive" : "form";
  }

  private _markerInDataBlockScript(marker: string): boolean {
    const markerLC = marker.toLowerCase();
    for (const element of this._select("script")) {
      if (!this._isDataBlockScriptType(element.getAttribute("type") || "")) {
        continue;
      }
      const src: string = typeof element.rawText === "string" ? element.rawText : "";
      if (this._lower(src).includes(markerLC)) {
        return true;
      }
    }
    return false;
  }

  private _namePositionAt(
    pos: number,
  ): "tagName" | "attrNameStart" | "attrNamePartial" | undefined {
    return this._tagPositions().namePositionAt(pos);
  }

  private _handleNamePositions(
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    const bodyLC = this._bodyLower();
    const valueLC = reflectedValue.toLowerCase();
    if (!valueLC || bodyLC.length !== this.body.length) {
      return;
    }
    const { hasNamePosition, hasOtherPosition } = this.noteNamePositions(
      bodyLC,
      valueLC,
      contextSet,
    );
    if (!hasNamePosition) {
      return;
    }
    for (const char of [" ", "/", "\t", "\n", "=", ">", "<", '"', "'"]) {
      payloadSet.add(char);
    }
    // Probe chars share one request, so after a surviving "=" or ">" the later markers of
    // the batch land in a value or in text. When the value reflects nowhere else, any
    // literal marker came from the name position and counts.
    if (!hasOtherPosition) {
      contextSet.add("namePositionOnly");
    }
  }

  private noteNamePositions(
    bodyLC: string,
    valueLC: string,
    contextSet: Set<string>,
  ): { hasNamePosition: boolean; hasOtherPosition: boolean } {
    let hasNamePosition = false;
    let hasOtherPosition = false;
    let pos = bodyLC.indexOf(valueLC);
    while (pos !== -1) {
      const where = this._namePositionAt(pos);
      if (where === "tagName") {
        contextSet.add("tagName");
      }
      if (where === "attrNameStart" || where === "attrNamePartial") {
        contextSet.add("attributeName");
        if (where === "attrNamePartial") {
          contextSet.add("attrNamePartial");
        }
      }
      if (where) {
        hasNamePosition = true;
      } else {
        hasOtherPosition = true;
      }
      pos = bodyLC.indexOf(valueLC, pos + 1);
    }
    return { hasNamePosition, hasOtherPosition };
  }

  // True when an occurrence of the marker starts in a tag- or attribute-name position, or
  // anywhere when the value reflects only in name positions (see _handleNamePositions).
  private _markerInNamePosition(
    marker: string,
    kind: "tagName" | "attributeName",
    nameOnly: boolean,
  ): boolean {
    if (nameOnly) {
      return this.body.includes(marker);
    }
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      const where = this._namePositionAt(pos);
      if (kind === "tagName" ? where === "tagName" : where !== undefined && where !== "tagName") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  private _variantsOf(value: string): string[] {
    const urlDec = safeDecodeURIComponent(value);
    const htmlDec = decodeHtmlEntities(urlDec);
    const jsDec = decodeJsEscapes(urlDec);
    const htmlJsDec = decodeJsEscapes(htmlDec);
    return this._uniq([value, urlDec, htmlDec, jsDec, htmlJsDec]);
  }

  /**
   * Escape a string so it can be safely embedded as a literal inside a RegExp pattern.
   */
  private static _escapeRegexLiteral(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private _getRawAttrDetail(element: HTMLElement, name: string): RawAttrDetail | null {
    let byName = this._rawAttrCache.get(element);
    if (!byName) {
      byName = new Map();
      this._rawAttrCache.set(element, byName);
    }
    let detail = byName.get(name);
    if (detail === undefined) {
      detail = this._parseRawAttrDetail(element, name);
      byName.set(name, detail);
    }
    return detail;
  }

  private _parseRawAttrDetail(element: HTMLElement, name: string): RawAttrDetail | null {
    const raw: string | undefined = element.rawAttrs;
    if (!raw) {
      return null;
    }
    let regex = this._rawAttrRegexes.get(name);
    if (!regex) {
      regex = new RegExp(
        `(?:^|\\s)${ResponseBodyPayloadGenerator._escapeRegexLiteral(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "i",
      );
      this._rawAttrRegexes.set(name, regex);
    }
    const found = raw.match(regex);
    if (!found) {
      return null;
    }
    if (found[1] !== undefined) {
      return { value: found[1], quote: '"' };
    }
    if (found[2] !== undefined) {
      return { value: found[2], quote: "'" };
    }
    return { value: found[3] ?? "", quote: "" };
  }

  // Quote chars enclosing the (non-overlapping) occurrences of value in text.
  private _getQuoteInfo(text: string, value: string): string[] {
    const res = new Set<string>();
    const table = this._quoteOpenTable(text);
    let startIndex = 0;
    while (startIndex < text.length) {
      const index = text.indexOf(value, startIndex);
      if (index === -1) {
        break;
      }
      const open = table[index] ?? -1;
      if (open !== -1) {
        res.add(text.charAt(open));
      }
      startIndex = index + value.length;
    }
    return Array.from(res);
  }

  // Every place a client-side template probe `p{{a}}b(c<%s` landed (Q6/Q8/Q21): text and
  // attribute values entity-decoded, as a framework reads them; template scripts raw.
  public templateProbeHits(probe: TemplateProbe): TemplateHit[] {
    const hits: TemplateHit[] = [];
    for (const node of this._nodes()) {
      if (isTextNode(node)) {
        this.addTemplateTextHit(node, probe, hits);
      } else {
        this.addTemplateElementHits(node, probe, hits);
      }
    }
    return hits;
  }

  private static templateEvidence(
    probe: TemplateProbe,
    text: string,
  ): Pick<TemplateHit, "braces" | "paren" | "lt" | "erb"> {
    return {
      braces: text.includes(`${probe.p}{{${probe.a}}}${probe.b}`),
      paren: text.includes(`${probe.b}(${probe.c}`),
      lt: text.includes(`${probe.c}<`),
      erb: text.includes(`${probe.c}<%${probe.s}`),
    };
  }

  private addTemplateTextHit(node: Node, probe: TemplateProbe, hits: TemplateHit[]): void {
    const parent = node.parentNode;
    const parentTag = (parent?.rawTagName ?? "").toUpperCase();
    if (parentTag === "SCRIPT" || parentTag === "STYLE") {
      return;
    }
    const text = this._textOf(node);
    if (typeof text === "string" && text.includes(probe.p)) {
      hits.push({
        where: "text",
        name: "",
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, text),
        ...this._templateScope(parent),
      });
    }
  }

  private addTemplateElementHits(node: Node, probe: TemplateProbe, hits: TemplateHit[]): void {
    if (!isElementNode(node)) {
      return;
    }
    const tag = node.rawTagName.toUpperCase();
    if (tag === "SCRIPT") {
      this.addTemplateScriptHit(node, probe, hits);
    }
    this.addTemplateAttrHits(node, probe, hits);
  }

  private addTemplateScriptHit(
    element: HTMLElement,
    probe: TemplateProbe,
    hits: TemplateHit[],
  ): void {
    const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
    const raw = element.rawText;
    if (this._isDataBlockScriptType(type) && raw.includes(probe.p)) {
      hits.push({
        where: "script",
        name: type,
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, raw),
        ...this._templateScope(element),
      });
    }
  }

  private addTemplateAttrHits(node: HTMLElement, probe: TemplateProbe, hits: TemplateHit[]): void {
    const rawAttrs: unknown = node.rawAttrs;
    if (typeof rawAttrs === "string" && !rawAttrs.includes(probe.p) && !rawAttrs.includes("&")) {
      return;
    }
    const attrs: Record<string, string> = this._attrsOf(node);
    for (const name in attrs) {
      const value = attrs[name];
      if (typeof value !== "string" || !value.includes(probe.p)) {
        continue;
      }
      hits.push({
        where: "attr",
        name: name.toLowerCase(),
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, value),
        ...this._templateScope(node),
      });
    }
  }

  // Framework scope roots on `el` and its ancestors, and Bootstrap's data-html on `el`.
  // A ng-non-bindable or v-pre on the way up turns interpolation off below it.
  private _templateScope(element: HTMLElement | null): {
    scopes: TemplateHit["scopes"];
    dataHtml: boolean;
  } {
    const scopes = this._scopeChain(element);
    if (scopes === null) {
      return { scopes: [], dataHtml: false };
    }
    const html = ["data-html", "data-bs-html"].some(
      (items) => (element?.getAttribute(items) ?? "").toLowerCase() === "true",
    );
    return { scopes: [...scopes], dataHtml: html };
  }

  // Scope roots on `el` and its ancestors, nearest first, or null when a ng-non-bindable or
  // v-pre on the way up turns interpolation off. Cached per element: a probe that lands
  // hundreds of times would otherwise walk the same ancestors for every hit.
  private _scopeChain(element: HTMLElement | null): TemplateHit["scopes"] | null {
    const path: HTMLElement[] = [];
    let above: TemplateHit["scopes"] | null = [];
    for (let node = element; node && node.rawTagName; node = node.parentNode) {
      const cached = this._scopeChainCache.get(node);
      if (cached !== undefined) {
        above = cached;
        break;
      }
      path.push(node);
    }
    for (const node of path.reverse()) {
      if (above !== null) {
        above = ResponseBodyPayloadGenerator.withOwnScopes(node, above);
      }
      this._scopeChainCache.set(node, above);
    }
    return above;
  }

  private static withOwnScopes(
    node: HTMLElement,
    above: TemplateHit["scopes"],
  ): TemplateHit["scopes"] | null {
    if (node.hasAttribute("ng-non-bindable") || node.hasAttribute("v-pre")) {
      return null;
    }
    const own: TemplateHit["scopes"] = [];
    if (["ng-app", "data-ng-app", "x-ng-app"].some((name) => node.hasAttribute(name))) {
      own.push("AngularJS");
    }
    if (node.hasAttribute("v-scope")) {
      own.push("petite-vue");
    }
    if (node.hasAttribute("x-data")) {
      own.push("Alpine");
    }
    return own.length > 0 ? [...own, ...above] : above;
  }

  // Template libraries the page loads, judged from script src and inline bootstrap calls.
  public pageLibraries(): PageLibraries {
    const srcs = this._select("script").map((script) =>
      (script.getAttribute("src") ?? "").toLowerCase(),
    );
    const inline = this.executableScriptTexts().join("\n");
    return {
      vue:
        srcs.some((srcUrl) => /(?:^|[/@.-])vue(?:[@./-]|$)/.test(srcUrl)) ||
        /\b(?:Vue\.createApp|new Vue)\b/.test(inline),
      htmx: srcs.some((srcUrl) => srcUrl.includes("htmx")),
      knockout:
        srcs.some((srcUrl) => srcUrl.includes("knockout")) || inline.includes("ko.applyBindings"),
    };
  }

  // Source text of every inline script the browser runs.
  public executableScriptTexts(): string[] {
    return this._execScripts().map((element) =>
      typeof element.rawText === "string" ? element.rawText : "",
    );
  }

  isInScriptOutsideString(needle: string): boolean {
    for (const element of this._execScripts()) {
      const src = sourceOf(element);
      if (!src) {
        continue;
      }
      let pos = -1;
      while ((pos = src.indexOf(needle, pos + 1)) !== -1) {
        if (!this._isInsideJsQuotedStringAt(src, pos)) {
          return true;
        }
      }
    }
    return false;
  }

  private _isInsideJsQuotedStringAt(src: string, idxStart: number): boolean {
    return this._jsQuoteOpenAt(src, idxStart).quote !== null;
  }

  // Delimiter of the JS string enclosing src[idxStart] and the index of its opening quote
  // (null / -1 in code position).
  private _jsQuoteOpenAt(
    src: string,
    idxStart: number,
  ): { quote: '"' | "'" | "`" | null; open: number } {
    const open = this._quoteOpenTable(src)[Math.max(0, Math.min(idxStart, src.length))] ?? -1;
    return { quote: open === -1 ? null : (src[open] as '"' | "'" | "`"), open };
  }
  // For a value reflected in JS run from an attribute, what traps it: the delimiter of the
  // enclosing string literal (onclick="f('VAL')"), or a // line comment; null in code
  // position. When the value reflects in several spots, a code-position occurrence wins
  // (null): that one is directly executable, as is a mix of traps. Only " and ' are
  // reported -- a template literal (`) has ${} code holes, so its chars are not trapped.
  private _jsTrapOf(src: string, reflectedValue: string): '"' | "'" | "comment" | null {
    let trap: '"' | "'" | "comment" | null = null;
    let pos = src.indexOf(reflectedValue);
    while (pos !== -1) {
      const here = this._inJsLineComment(src, pos)
        ? "comment"
        : this._jsQuoteOpenAt(src, pos).quote;
      if (here === null || here === "`") {
        return null;
      }
      if (trap === null) {
        trap = here;
      } else if (trap !== here) {
        return null;
      }
      pos = src.indexOf(reflectedValue, pos + 1);
    }
    return trap;
  }

  // Whether src[idx] follows a "//" in code position on the same line.
  private _inJsLineComment(src: string, idx: number): boolean {
    const lineStart = Math.max(src.lastIndexOf("\n", idx - 1), src.lastIndexOf("\r", idx - 1)) + 1;
    let pos = src.indexOf("//", lineStart);
    while (pos !== -1 && pos < idx) {
      if (this._jsQuoteOpenAt(src, pos).quote === null) {
        return true;
      }
      pos = src.indexOf("//", pos + 1);
    }
    return false;
  }

  // Flags where a value sits in JS run from an attribute, for runProbes to drop the chars
  // trapped there: a // comment (only a line break ends it, so "\n" is probed) or a string
  // (only its delimiter ends it). The attribute's own breaker still ends the attribute.
  private _flagJsTrap(
    src: string,
    kind: "eventHandler" | "jsUri",
    attrBreaker: string,
    hit: Pick<AttrHit, "reflectedValue" | "payloadSet" | "contextSet">,
  ): void {
    const { payloadSet, contextSet } = hit;
    const trap = this._jsTrapOf(src, hit.reflectedValue);
    if (trap === "comment") {
      contextSet.add(`${kind}LineComment:${attrBreaker}`);
      payloadSet.add("\n");
    } else if (trap) {
      contextSet.add(`${kind}NestedString:${trap}${attrBreaker}`);
    }
  }

  // The JS a javascript: URL runs: the entity-decoded value after the scheme, with the tabs
  // and line breaks the URL parser strips removed, then percent-decoded (an invalid escape
  // stays as written). Only %0A puts a line break in the code.
  private static _jsUriSource(decodedAttr: string): string {
    return ResponseBodyPayloadGenerator._percentDecoded(
      decodedAttr.replace(/[\t\n\r]/g, "").replace(/^\s*javascript\s*:/i, ""),
    );
  }

  // The document a data: URL holds: the entity-decoded value after the first comma, with
  // tabs and line breaks removed, then percent-decoded. Empty for base64 data, which no
  // probe char reaches as written.
  private static _dataUriContent(decodedAttr: string): string {
    const url = decodedAttr.replace(/[\t\n\r]/g, "");
    const comma = url.indexOf(",");
    if (comma === -1 || /;\s*base64\s*$/i.test(url.slice(0, comma))) {
      return "";
    }
    return ResponseBodyPayloadGenerator._percentDecoded(url.slice(comma + 1));
  }

  // Percent-decoded as a browser does it: an invalid escape stays as written.
  private static _percentDecoded(text: string): string {
    try {
      return decodeURIComponent(text);
    } catch {
      return text.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
  }

  // True when a probed quote char lands, in every executable-script occurrence, inside a
  // JS string delimited by a DIFFERENT quote that was already open before the probe value
  // began (`batchStartPrefix` = first marker of the probe batch). Such a quote cannot end
  // its string. A string opened by the probe's own earlier chars does not count -- those
  // markers are really in the reflection's original context.
  public isQuoteInertInScript(
    batchStartPrefix: string,
    prefix: string,
    quote: string,
    suffix: string,
  ): boolean {
    const marker = prefix + quote + suffix;
    let sawInert = false;
    for (const element of this._execScripts()) {
      const src: string = typeof element.rawText === "string" ? element.rawText : "";
      let pos = src.indexOf(marker);
      while (pos !== -1) {
        const { quote: enclosing, open } = this._jsQuoteOpenAt(src, pos + prefix.length);
        if (
          enclosing === null ||
          enclosing === quote ||
          !ResponseBodyPayloadGenerator.openedBeforeBatch(src, batchStartPrefix, pos, open)
        ) {
          return false;
        }
        sawInert = true;
        pos = src.indexOf(marker, pos + 1);
      }
    }
    return sawInert;
  }

  // Whether the string opened at `open` was already open where the probe batch holding the
  // occurrence at `pos` begins.
  private static openedBeforeBatch(
    src: string,
    batchStartPrefix: string,
    pos: number,
    open: number,
  ): boolean {
    const batchStart = src.lastIndexOf(batchStartPrefix, pos);
    return batchStart !== -1 && open !== -1 && open < batchStart;
  }

  private _isPayloadInSpecifiedContext(tagName: string, marker: string, inquote: boolean): boolean {
    const lower = tagName.toLowerCase();
    const nodes: HTMLElement[] = lower === "script" ? this._execScripts() : this._select(tagName);
    const variants = ResponseBodyPayloadGenerator.escapedVariants(marker);
    for (const element of nodes) {
      const src = sourceOf(element);
      if (!src) {
        continue;
      }
      if (inquote) {
        if (this.variantInJsString(src, variants)) {
          return true;
        }
      } else if (this.variantInElement(element, src, variants, lower === "template")) {
        return true;
      }
    }
    return false;
  }

  private static escapedVariants(marker: string): Set<string> {
    const variants = new Set<string>();
    const seeds = ResponseBodyPayloadGenerator.withQuoteEscapes(marker);
    seeds.push(marker.replace(/\\/g, "\\\\"));
    for (const seed of seeds) {
      for (let depth = 0; depth <= 3; depth++) {
        variants.add(ResponseBodyPayloadGenerator.expandBackslashes(seed, depth));
      }
    }
    return variants;
  }

  private static expandBackslashes(text: string, depth: number): string {
    let out = text;
    for (let i = 0; i < depth; i++) {
      out = out.replace(/\\/g, "\\\\");
    }
    return out;
  }

  private static withQuoteEscapes(text: string): string[] {
    const out = new Set<string>([text]);
    for (const quote of ['"', "'", "`"]) {
      if (text.includes(quote)) {
        const esc = text.split(quote).join("\\" + quote);
        out.add(esc);
      }
    }
    return Array.from(out);
  }

  private variantInJsString(src: string, variants: Set<string>): boolean {
    const srcLC = this._lower(src);
    for (const cand of variants) {
      const candLC = cand.toLowerCase();
      let pos = -1,
        tries = 0;
      while ((pos = srcLC.indexOf(candLC, pos + 1)) !== -1) {
        tries++;
        if (this._isInsideJsQuotedStringAt(src, pos)) {
          return true;
        }
        if (tries > 20) {
          break;
        }
      }
    }
    return false;
  }

  private variantInElement(
    element: HTMLElement,
    src: string,
    variants: Set<string>,
    isTemplate: boolean,
  ): boolean {
    if (ResponseBodyPayloadGenerator.holdsVariant(this._lower(src), variants)) {
      return true;
    }
    return (
      isTemplate && ResponseBodyPayloadGenerator.holdsVariant(this._innerLower(element), variants)
    );
  }

  private static holdsVariant(textLC: string, variants: Set<string>): boolean {
    for (const cand of variants) {
      if (textLC.includes(cand.toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  private _innerLower(element: HTMLElement): string {
    let inner = this._innerLowerCache.get(element);
    if (inner === undefined) {
      inner = typeof element.innerHTML === "string" ? element.innerHTML.toLowerCase() : "";
      this._innerLowerCache.set(element, inner);
    }
    return inner;
  }

  public detect(
    sdk: LogSdk,
    context: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
  ): Array<{ char: string; context: string }> {
    const res: Array<{ char: string; context: string }> = [];
    sdk.console.log(
      `[Reflector++] Detecting payload: prefix=${JSON.stringify(prefix)} payload=${JSON.stringify(payload)} suffix=${JSON.stringify(suffix)} in contexts: ${context.context.join(", ")}`,
    );
    // Maintain original ordering – each helper may append to results.
    const probe: DetectProbe = { sdk, ctx: context, prefix, payload, suffix, out: res };
    this._detectAttributeQuotePayload(probe);
    this._detectJsInQuote(probe);
    this._detectCssInQuote(probe);
    this._detectSlashSpaceGt(probe);
    this._detectLessThanPayload(context, prefix, payload, suffix, res);
    this._detectBackslashOrEmpty(context, prefix, payload, suffix, res);
    this._detectSpecializedPayload(context, prefix, payload, suffix, res);
    this._detectNamePosition(context, prefix + payload + suffix, payload, res);
    return res;
  }

  // Includes the "" (alphanumeric) payload: a letters-only name reflection is confirmed
  // too, it just cannot break out.
  private _detectNamePosition(
    ctx: { context: string[] },
    marker: string,
    payload: string,
    out: Array<{ char: string; context: string }>,
  ): void {
    const nameOnly = ctx.context.includes("namePositionOnly");
    for (const kind of ["tagName", "attributeName"] as const) {
      if (ctx.context.includes(kind) && this._markerInNamePosition(marker, kind, nameOnly)) {
        out.push({ char: payload, context: kind });
      }
    }
  }

  // The quote of an attribute value that ends right after `prefix`: the char after the
  // prefix closed the value. Undefined when no quoted value ends there.
  public quoteEndingAttrAt(prefix: string): string | undefined {
    for (const element of this._elsMaybeHolding(prefix)) {
      for (const name in this._attrsOf(element)) {
        const raw = this._getRawAttrDetail(element, name);
        if (raw?.quote && raw.value.endsWith(prefix)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  // ------- detect() helper breakdown -------
  private _detectAttributeQuotePayload(probe: DetectProbe) {
    const { sdk, ctx, payload, out } = probe;
    // URL/srcset/meta-refresh values live inside a quoted attribute too, so an
    // enclosing-quote breakout there is the same generic tag-attribute escape. Run
    // the check for them as well, not only for a plain quoted attribute.
    const quoteAttrContexts = [
      "attributeInQuote",
      "urlAttrInQuote",
      "srcsetUrlInQuote",
      "metaRefresh",
    ];
    if (!(
      quoteAttrContexts.some((quoteContext) => ctx.context.includes(quoteContext)) &&
      (payload === '"' || payload === "'")
    )) {
      return;
    }
    sdk.console.log(`\[Reflector++] checking [${payload}] is reflected in quoted attribute`);
    const marker = probe.prefix + payload + probe.suffix;
    for (const element of this._elsMaybeHolding(marker)) {
      if (this.quotedAttrHolds(element, marker, probe)) {
        return;
      }
    }
    // A quote that broke out ends the value early, so no attribute holds the marker: it
    // stands in the tag's markup. A raw copy in text elsewhere breaks nothing.
    if (this._inTagMarkup(marker)) {
      out.push({ char: payload, context: "attributeInQuote" });
    }
  }

  // Whether a raw attribute value of `el` holds the marker; reports an enclosing-quote
  // breakout there, and each decoded-only copy in an attribute before it.
  private quotedAttrHolds(element: HTMLElement, marker: string, probe: DetectProbe): boolean {
    const { sdk, payload, out } = probe;
    const attrs: Record<string, string> = this._attrsOf(element);
    for (const name in attrs) {
      const raw = this._getRawAttrDetail(element, name);
      if (!raw) {
        continue;
      }
      if (raw.value.includes(marker)) {
        // Only the ENCLOSING quote breaks out of the attribute; the other quote
        // reflects inertly inside the value and must not count as a breakout.
        if (payload === raw.quote) {
          sdk.console.log(
            `\[Reflector++] found enclosing-quote [${payload}] breakout in quoted attribute`,
          );
          out.push({ char: payload, context: "attributeInQuote" });
        }
        return true;
      }
      const decoded = attrs[name];
      if (typeof decoded === "string" && decoded.includes(marker)) {
        out.push({ char: payload, context: "attributeEscaped" });
      }
    }
    return false;
  }

  // Whether some raw copy of `marker` stands between a tag's "<" and its ">". A "<" that
  // opens no tag ("<!--", "< ") leaves the copy in a comment or in text.
  private _inTagMarkup(marker: string): boolean {
    for (
      let pos = this.body.indexOf(marker);
      pos !== -1;
      pos = this.body.indexOf(marker, pos + 1)
    ) {
      const ltIndex = this.body.lastIndexOf("<", pos);
      const opensTag = /[a-z/]/i.test(this.body[ltIndex + 1] ?? "");
      if (ltIndex > this.body.lastIndexOf(">", pos) && opensTag) {
        return true;
      }
    }
    return false;
  }

  private _detectJsInQuote(probe: DetectProbe) {
    const { sdk, ctx, prefix, payload, suffix, out } = probe;
    if (!ctx.context.includes("jsInQuote")) {
      return;
    }
    const marker = prefix + payload + suffix;
    try {
      sdk.console.log(
        `[Reflector++][detect] jsInQuote check: payload=${JSON.stringify(payload)} prefix=${JSON.stringify(
          prefix,
        )} suffix=${JSON.stringify(suffix)} marker=${JSON.stringify(marker)}`,
      );
    } catch {}
    const { literalCandidates, escapedCandidates } =
      ResponseBodyPayloadGenerator.jsQuoteCandidates(marker);
    const scriptSrcs = this._execScripts()
      .map((element) => sourceOf(element))
      .filter((src) => src.length > 0);
    const match = this.jsQuoteCandidateMatch(literalCandidates, escapedCandidates, scriptSrcs);
    const literalMatch = match === "literal";
    const escapedMatch = match === "escaped";
    sdk.console.log(
      `[Reflector++][detect] jsInQuote literal=${literalMatch} escaped=${escapedMatch}`,
    );
    if (literalMatch) {
      out.push({ char: payload, context: "jsInQuote" });
    } else if (escapedMatch) {
      out.push({ char: payload, context: "jsInQuoteEscaped" });
    }
  }

  // The marker as written (literal) and with its backslashes and quotes escaped once or
  // more (escaped); no candidate is in both sets.
  private static jsQuoteCandidates(marker: string): {
    literalCandidates: Set<string>;
    escapedCandidates: Set<string>;
  } {
    const literalCandidates = new Set<string>();
    const escapedCandidates = new Set<string>();
    literalCandidates.add(marker);
    escapedCandidates.add(marker.replace(/\\/g, "\\\\"));
    for (const quote of ['"', "'", "`"]) {
      if (marker.includes(quote)) {
        const esc = marker.split(quote).join("\\" + quote);
        escapedCandidates.add(esc);
        escapedCandidates.add(esc.replace(/\\/g, "\\\\"));
      }
    }
    for (const base of Array.from(literalCandidates)) {
      literalCandidates.add(base.replace(/\\/g, "\\"));
    }
    for (const base of Array.from(escapedCandidates)) {
      escapedCandidates.add(base.replace(/\\/g, "\\\\\\"));
    }
    for (const lit of literalCandidates) {
      escapedCandidates.delete(lit);
    }
    return { literalCandidates, escapedCandidates };
  }

  private jsQuoteCandidateMatch(
    literalCandidates: Set<string>,
    escapedCandidates: Set<string>,
    srcs: string[],
  ): "literal" | "escaped" | undefined {
    if (this.candidateInJsString(literalCandidates, srcs)) {
      return "literal";
    }
    if (this.candidateInJsString(escapedCandidates, srcs)) {
      return "escaped";
    }
    for (const src of srcs) {
      const srcLC = this._lower(src);
      if (ResponseBodyPayloadGenerator.holdsVariant(srcLC, literalCandidates)) {
        return "literal";
      }
      if (ResponseBodyPayloadGenerator.holdsVariant(srcLC, escapedCandidates)) {
        return "escaped";
      }
    }
    return undefined;
  }

  private candidateInJsString(cands: Set<string>, srcs: string[]): boolean {
    for (const src of srcs) {
      for (const cand of cands) {
        let pos = -1,
          tries = 0;
        while ((pos = src.indexOf(cand, pos + 1)) !== -1) {
          if (this._isInsideJsQuotedStringAt(src, pos)) {
            return true;
          }
          if (++tries > 32) {
            break;
          }
        }
      }
    }
    return false;
  }

  private _detectCssInQuote(probe: DetectProbe) {
    const { sdk, ctx, prefix, payload, suffix, out } = probe;
    if (!ctx.context.includes("cssInQuote")) {
      return;
    }
    const marker = prefix + payload + suffix;
    sdk.console.log(
      `[Reflector++][detect] cssInQuote check: payload=${JSON.stringify(payload)} prefix=${JSON.stringify(
        prefix,
      )} suffix=${JSON.stringify(suffix)} marker=${JSON.stringify(marker)}`,
    );
    const hit =
      this._isPayloadInSpecifiedContext("style", marker, true) ||
      this._isPayloadInSpecifiedContext("style", marker, false);
    sdk.console.log(`[Reflector++][detect] cssInQuote result=${hit}`);
    if (hit) {
      out.push({ char: payload, context: "cssInQuote" });
    }
  }

  private _detectSlashSpaceGt(probe: DetectProbe) {
    const { sdk, ctx, payload } = probe;
    if (!(payload === "/" || payload === " " || payload === ">")) {
      return;
    }
    sdk.console.log(`[Reflector++] checking [${payload}] is reflected`);
    const marker = probe.prefix + payload + probe.suffix;
    if (ctx.context.includes("attributeInQuote")) {
      this.detectSlashSpaceGtInAttr(probe, marker);
    }
    if (ctx.context.includes("eventHandler")) {
      this.detectSlashSpaceGtInHandler(probe, marker);
    }
    this.detectSlashSpaceGtInElement(probe, marker, "script", ["js", "jsInQuote"]);
    this.detectSlashSpaceGtInElement(probe, marker, "style", ["css", "cssInQuote"]);
    this.detectSlashSpaceGtInJson(probe, marker);
  }

  private detectSlashSpaceGtInAttr(probe: DetectProbe, marker: string): void {
    const { payload, out } = probe;
    probe.sdk.console.log(`\[Reflector++] checking [${payload}] is reflected in quoted attribute`);
    if (this._markerInAnyAttr(marker)) {
      out.push({ char: payload, context: "attributeInQuote" });
    } else if (this.decodedAttrHolds(marker, false)) {
      out.push({ char: payload, context: "attributeEscaped" });
    }
  }

  private detectSlashSpaceGtInHandler(probe: DetectProbe, marker: string): void {
    const { payload, out } = probe;
    if (this._markerInEventHandler(marker, true) || this._markerInEventHandler(marker, false)) {
      out.push({ char: payload, context: "eventHandler" });
    } else if (this.decodedAttrHolds(marker, true)) {
      out.push({ char: payload, context: "eventHandlerEscaped" });
    }
  }

  private decodedAttrHolds(marker: string, isHandlerOnly: boolean): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      for (const name in attrs) {
        if (isHandlerOnly && !/^on/i.test(name)) {
          continue;
        }
        const decoded = attrs[name];
        if (typeof decoded === "string" && decoded.includes(marker)) {
          return true;
        }
      }
    }
    return false;
  }

  // A "/" probes the quoted context, a " " or ">" the plain one.
  private detectSlashSpaceGtInElement(
    probe: DetectProbe,
    marker: string,
    tagName: string,
    contexts: readonly [plain: string, quoted: string],
  ): void {
    const [plain, quoted] = contexts;
    const { ctx, payload, out } = probe;
    if (!ctx.context.includes(plain) && !ctx.context.includes(quoted)) {
      return;
    }
    const isInQuote = payload === "/";
    if (this._isPayloadInSpecifiedContext(tagName, marker, isInQuote)) {
      out.push({ char: payload, context: isInQuote ? quoted : plain });
    }
  }

  private detectSlashSpaceGtInJson(probe: DetectProbe, marker: string): void {
    const { ctx, payload, out } = probe;
    if (!ctx.context.includes("jsonInQuote") && !ctx.context.includes("json")) {
      return;
    }
    const isQuoted = ctx.context.includes("jsonInQuote");
    if (this._markerInJsonScriptBlock(marker, isQuoted)) {
      out.push({ char: payload, context: isQuoted ? "jsonInQuote" : "json" });
    }
  }

  private _detectLessThanPayload(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (payload !== "<") {
      return;
    }
    const markers = this._variantsOf(prefix + payload + suffix);
    for (const rule of this.lessThanRules(ctx.context)) {
      if (rule.isWanted && markers.some((candidate) => rule.holds(candidate))) {
        out.push({ char: payload, context: rule.context });
      }
    }
  }

  private lessThanRules(contexts: string[]): MarkerRule[] {
    // A raw "<" in genuine HTML flow text is an html breakout, even when a looser
    // rawtext/comment check above already matched the same occurrence. Exclude the
    // rawtext elements (their content is not flow text) so a textarea/title-only "<"
    // stays rawtext and does not become a false html breakout.
    const flowTextExclude = ["SCRIPT", "STYLE", ...ResponseBodyPayloadGenerator._RAWTEXT_ELEMENTS];
    return [
      {
        context: "js",
        isWanted: true,
        holds: (candidate) => this._isPayloadInSpecifiedContext("script", candidate, false),
      },
      {
        context: "css",
        isWanted: true,
        holds: (candidate) => this._isPayloadInSpecifiedContext("style", candidate, false),
      },
      {
        context: "srcdocHtmlInQuote",
        isWanted: contexts.includes("srcdocHtmlInQuote"),
        holds: (candidate) => this._markerInSrcdoc(candidate, true),
      },
      {
        context: "srcdocHtml",
        isWanted: contexts.includes("srcdocHtml"),
        holds: (candidate) => this._markerInSrcdoc(candidate, false),
      },
      {
        context: "templateHtml",
        isWanted: contexts.includes("templateHtml"),
        holds: (candidate) =>
          this._isPayloadInSpecifiedContext("template", candidate, false) ||
          this._markerInTemplateRaw(candidate),
      },
      {
        context: "jsonInQuote",
        isWanted: contexts.includes("jsonInQuote"),
        holds: (candidate) => this._markerInJsonScriptBlock(candidate, true),
      },
      {
        context: "json",
        isWanted: contexts.includes("json") && !contexts.includes("jsonInQuote"),
        holds: (candidate) => this._markerInJsonScriptBlock(candidate, false),
      },
      {
        context: "rawtextElement",
        isWanted: contexts.includes("rawtextElement"),
        holds: (candidate) => this._containsTextOutsideTags(candidate, []),
      },
      {
        context: "svgContext",
        isWanted: contexts.includes("svgContext"),
        holds: (candidate) => this._containsTextOutsideTags(candidate, []),
      },
      {
        context: "mathContext",
        isWanted: contexts.includes("mathContext"),
        holds: (candidate) => this._containsTextOutsideTags(candidate, []),
      },
      {
        context: "htmlComment",
        isWanted: contexts.includes("htmlComment"),
        holds: (candidate) => this._markerInComment(candidate),
      },
      {
        context: "html",
        isWanted: true,
        holds: (candidate) => this._containsTextOutsideTags(candidate, flowTextExclude),
      },
    ];
  }

  private _detectBackslashOrEmpty(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (!(payload === "\\" || payload === "")) {
      return;
    }
    const marker = prefix + payload + suffix;
    const hasJsInQuote = ResponseBodyPayloadGenerator._hasJsInQuote(out);
    for (const [context, isIn] of this._backslashRules(marker, hasJsInQuote)) {
      if (ctx.context.includes(context) && isIn()) {
        out.push({ char: payload, context });
        return;
      }
    }
  }

  private static _hasJsInQuote(out: Array<{ char: string; context: string }>): boolean {
    return out.some(
      (result) => result.context === "jsInQuote" || result.context === "jsInQuoteEscaped",
    );
  }

  // In order: the first context the marker is found in is the only one reported.
  private _backslashRules(marker: string, hasJsInQuote: boolean): Array<[string, () => boolean]> {
    return [
      [
        "jsInQuote",
        () =>
          !hasJsInQuote &&
          (this._isPayloadInSpecifiedContext("script", marker, true) ||
            this._isPayloadInSpecifiedContext("script", marker, false)),
      ],
      ["js", () => this._isPayloadInSpecifiedContext("script", marker, false)],
      [
        "cssInQuote",
        () =>
          this._isPayloadInSpecifiedContext("style", marker, true) ||
          this._isPayloadInSpecifiedContext("style", marker, false),
      ],
      ["css", () => this._isPayloadInSpecifiedContext("style", marker, false)],
      ["eventHandlerAttrInQuote", () => this._markerInEventHandler(marker, true)],
      ["eventHandlerAttr", () => this._markerInEventHandler(marker, false)],
      ["urlAttrInQuote", () => this._markerInUrlAttr(marker)],
      ["urlAttr", () => this._markerInUrlAttr(marker)],
      ["cssUrl", () => this._markerInCssUrl(marker)],
      ["styleAttrInQuote", () => this._markerInStyleAttr(marker)],
      ["styleAttr", () => this._markerInStyleAttr(marker)],
      ["srcsetUrlInQuote", () => this._markerInSrcsetAttr(marker)],
      ["srcsetUrl", () => this._markerInSrcsetAttr(marker)],
      ["metaRefresh", () => this._markerInMetaRefresh(marker)],
      ["srcdocHtmlInQuote", () => this._markerInSrcdoc(marker, true)],
      ["srcdocHtml", () => this._markerInSrcdoc(marker, false)],
      ["jsTemplateLiteral", () => this._isPayloadInSpecifiedContext("script", marker, true)],
      ["importMapString", () => this._markerInImportMap(marker, true)],
      ["importMap", () => this._markerInImportMap(marker, false)],
      ["jsonInQuote", () => this._markerInJsonScriptBlock(marker, true)],
      ["json", () => this._markerInJsonScriptBlock(marker, false)],
      ["attributeInQuote", () => this._markerInAnyAttr(marker)],
      ["attribute", () => this._markerInAnyAttr(marker)],
      ["rawtextElement", () => this._containsTextOutsideTags(marker, [])],
      ["svgContext", () => this._containsTextOutsideTags(marker, [])],
      ["mathContext", () => this._containsTextOutsideTags(marker, [])],
      ["html", () => this._containsTextOutsideTags(marker)],
      ["htmlComment", () => this._markerInComment(marker)],
      [
        "templateHtml",
        () =>
          this._isPayloadInSpecifiedContext("template", marker, false) ||
          this._markerInTemplateRaw(marker),
      ],
    ];
  }

  private _detectSpecializedPayload(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ): void {
    if (payload === "\\" || payload === "") {
      return;
    }
    const marker = prefix + payload + suffix;
    const probe: SpecializedProbe = { contexts: ctx.context, prefix, payload, marker, out };
    ResponseBodyPayloadGenerator._pushSpecialized(probe, this._styleRules(probe));
    this._pushUrlValueContext(probe, {
      inQuote: "srcsetUrlInQuote",
      plain: "srcsetUrl",
      chars: new Set(['"', "'", "/", ",", " "]),
      isIn: () => this._markerInSrcsetAttr(marker),
    });
    ResponseBodyPayloadGenerator._pushSpecialized(probe, this._embeddedRules(probe));
    this._pushUrlValueContext(probe, {
      inQuote: "urlAttrInQuote",
      plain: "urlAttr",
      chars: new Set([":", "//", "?", "#", "&", "=", "'", '"', " "]),
      isIn: () => this._markerInUrlAttr(marker),
    });
    ResponseBodyPayloadGenerator._pushSpecialized(probe, this._markupRules(probe));
    ResponseBodyPayloadGenerator._pushSpecialized(probe, this._codeRules(probe));
  }

  private static _pushSpecialized(probe: SpecializedProbe, rules: SpecializedRule[]): void {
    for (const rule of rules) {
      const isCharTried = rule.chars?.has(probe.payload) ?? true;
      if (probe.contexts.includes(rule.context) && isCharTried && rule.isIn()) {
        probe.out.push({ char: probe.payload, context: rule.context });
      }
    }
  }

  // Outside `chars`, only a ">" ending an unquoted value counts, and it is reported unquoted.
  private _pushUrlValueContext(probe: SpecializedProbe, rule: UrlValueRule): void {
    const { contexts, payload, marker } = probe;
    if (!contexts.includes(rule.inQuote) && !contexts.includes(rule.plain)) {
      return;
    }
    const isIn = rule.chars.has(payload)
      ? rule.isIn()
      : contexts.includes(rule.plain) && this._unquotedGtBreakout(payload, marker);
    if (isIn) {
      const context =
        contexts.includes(rule.inQuote) && payload !== ">" ? rule.inQuote : rule.plain;
      probe.out.push({ char: payload, context });
    }
  }

  private _styleRules(probe: SpecializedProbe): SpecializedRule[] {
    const { payload, marker } = probe;
    const styleChars = new Set(["(", ")", ";", ":", "'", '"', " "]);
    return [
      {
        context: "cssUrl",
        chars: new Set([")", "(", "//", "http:", ";", "/", ":", " ", '"', "'"]),
        isIn: () => this._markerInCssUrl(marker),
      },
      {
        context: "styleAttrInQuote",
        chars: styleChars,
        isIn: () => this._markerInStyleAttr(marker, true),
      },
      {
        context: "styleAttr",
        isIn: () =>
          styleChars.has(payload)
            ? this._markerInStyleAttr(marker, true)
            : this._unquotedGtBreakout(payload, marker),
      },
    ];
  }

  private _embeddedRules(probe: SpecializedProbe): SpecializedRule[] {
    const { prefix, payload, marker } = probe;
    const srcdocChars = new Set(["<", ">", '"', "'", "&", " "]);
    const jsonChars = new Set(['"', "'", ",", "}", "]", ":"]);
    const handlerChars = [";", '"', "'", "(", ")", "&", " ", "\n"];
    return [
      {
        context: "metaRefresh",
        chars: new Set(["/", "//", "http:", ";", ":", "?", "#", '"', "<", ">"]),
        isIn: () => this._markerInMetaRefresh(marker),
      },
      {
        context: "srcdocHtmlInQuote",
        chars: srcdocChars,
        isIn: () =>
          this._markerInSrcdoc(marker, true) || this._srcdocNestedQuoteEnds(prefix, payload, true),
      },
      {
        context: "srcdocHtml",
        chars: srcdocChars,
        isIn: () =>
          this._markerInSrcdoc(marker, false) ||
          this._srcdocNestedQuoteEnds(prefix, payload, false),
      },
      {
        context: "jsonInQuote",
        chars: jsonChars,
        isIn: () => this._markerInJsonScriptBlock(marker, true),
      },
      {
        context: "json",
        chars: jsonChars,
        isIn: () => this._markerInJsonScriptBlock(marker, false),
      },
      {
        context: "eventHandlerAttrInQuote",
        chars: new Set(handlerChars),
        isIn: () => this._markerInEventHandler(marker, true, true),
      },
      // ">" ends an unquoted handler (and its tag), never a quoted one.
      {
        context: "eventHandlerAttr",
        chars: new Set([...handlerChars, ">"]),
        isIn: () => this._markerInEventHandler(marker, false, true),
      },
    ];
  }

  private _markupRules(probe: SpecializedProbe): SpecializedRule[] {
    const { payload, marker } = probe;
    const htmlChars = [">", '"', "'", "/", ";", "&"];
    const svgChars = new Set(["<", ">", "/", '"', "'", ";"]);
    const rawtextChars = new Set([">", "/", '"', "'", ";"]);
    return [
      {
        context: "html",
        chars: new Set(htmlChars),
        isIn: () => this._containsTextOutsideTags(marker),
      },
      {
        context: "htmlBaseInjection",
        chars: new Set(["<", ...htmlChars]),
        isIn: () => this._containsTextOutsideTags(marker),
      },
      { context: "domClobber", isIn: () => this._markerInAnyAttr(marker) },
      {
        context: "htmlComment",
        chars: new Set([...htmlChars, "-"]),
        isIn: () => this._markerInComment(marker),
      },
      {
        context: "templateHtml",
        chars: new Set(htmlChars),
        isIn: () =>
          this._isPayloadInSpecifiedContext("template", marker, false) ||
          this._markerInTemplateRaw(marker),
      },
      {
        context: "attributeInQuote",
        chars: new Set(["<", ">", "'", '"', "&"]),
        isIn: () => this._markerInAnyAttr(marker),
      },
      {
        context: "attribute",
        chars: new Set([" ", '"', "'", ">", "<", ";", "="]),
        isIn: () =>
          (this._markerInAnyAttr(marker) || this.body.includes(marker)) &&
          !this._markerOnlyInQuotedAttrValues(marker),
      },
      {
        context: "rawtextElement",
        isIn: () =>
          (/^<\/[a-z]+>$/i.test(payload) || rawtextChars.has(payload)) &&
          this.body.includes(marker),
      },
      {
        context: "svgContext",
        chars: svgChars,
        isIn: () => this._containsTextOutsideTags(marker, []),
      },
      {
        context: "mathContext",
        chars: svgChars,
        isIn: () => this._containsTextOutsideTags(marker, []),
      },
      {
        context: "scriptDataBlock",
        chars: new Set(["<", "/", ">"]),
        isIn: () => this._markerInDataBlockScript(marker),
      },
    ];
  }

  private _codeRules(probe: SpecializedProbe): SpecializedRule[] {
    const { marker } = probe;
    const importMapChars = new Set(['"', "'", ",", "}", "]", ":", "\\", "<", "/"]);
    const jsChars = new Set(["<", ">", "/", ";", "'", '"', "`", "(", ")", "{", "}", "*"]);
    const cssChars = new Set(["<", ">", "/", ";", "(", ")", ":", "@"]);
    const hasJsInQuote = ResponseBodyPayloadGenerator._hasJsInQuote(probe.out);
    return [
      {
        context: "jsUri",
        chars: new Set(["(", ")", ";", "'", '"', "//", "\\", "\n"]),
        isIn: () => this._markerInJsUri(marker),
      },
      {
        context: "dataUri",
        chars: new Set(["/", ",", ";", "<", ">", "'", '"']),
        isIn: () => this._markerInDataUri(marker),
      },
      {
        context: "jsTemplateLiteral",
        chars: new Set(["$", "{", "}", "`", "\\", "<", ">", "/", ";", "(", ")", "*"]),
        isIn: () => this._isPayloadInSpecifiedContext("script", marker, true),
      },
      {
        context: "importMapString",
        chars: importMapChars,
        isIn: () => this._markerInImportMap(marker, true),
      },
      {
        context: "importMap",
        chars: importMapChars,
        isIn: () => this._markerInImportMap(marker, false),
      },
      {
        context: "jsInQuote",
        chars: jsChars,
        isIn: () => !hasJsInQuote && this._isPayloadInSpecifiedContext("script", marker, true),
      },
      {
        context: "js",
        chars: jsChars,
        isIn: () => this._isPayloadInSpecifiedContext("script", marker, false),
      },
      {
        context: "cssInQuote",
        chars: cssChars,
        isIn: () => this._isPayloadInSpecifiedContext("style", marker, true),
      },
      {
        context: "css",
        chars: cssChars,
        isIn: () => this._isPayloadInSpecifiedContext("style", marker, false),
      },
    ];
  }

  // With `decoded`, a marker in the entity-decoded handler value counts as well.
  private _markerInEventHandler(marker: string, quoted: boolean, decoded = false): boolean {
    // The handler runs the entity-decoded value, so an encoded quote is live JS, and an
    // encoded line break ends a // comment. An encoded char cannot end the attribute,
    // and an encoded "&" starts no entity.
    const canMatchDecoded = decoded && !/[<>&]|[^\S\n]/.test(marker);
    for (const element of this._elsMaybeHolding(marker)) {
      if (this.handlerAttrHolds(element, marker, quoted, canMatchDecoded)) {
        return true;
      }
    }
    return ResponseBodyPayloadGenerator._spansContain(
      this._handlerSpans(),
      this.body,
      marker,
      true,
    );
  }

  private handlerAttrHolds(
    element: HTMLElement,
    marker: string,
    isQuoted: boolean,
    canMatchDecoded: boolean,
  ): boolean {
    for (const [name, value] of Object.entries(this._attrsOf(element))) {
      if (!/^on/i.test(name)) {
        continue;
      }
      const raw = this._getRawAttrDetail(element, name);
      if (!raw || (raw.quote !== "") !== isQuoted) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (canMatchDecoded && this._decodedJsCharLive(value, marker, raw.quote)) {
        return true;
      }
    }
    return false;
  }

  // Whether a marker in the decoded JS of an attribute (a handler, a javascript: URL) carries
  // a live char. An encoded copy of the attribute's own quote cannot end the attribute: it
  // only acts where it ends the JS string around it (onclick="f(&quot;VAL&quot;)"), a string
  // the page opened before the probe.
  private _decodedJsCharLive(decodedValue: string, marker: string, attrQuote: string): boolean {
    const pos = decodedValue.indexOf(marker);
    if (pos === -1) {
      return false;
    }
    if (attrQuote === "" || !marker.includes(attrQuote)) {
      return true;
    }
    const { quote, open } = this._jsQuoteOpenAt(decodedValue, pos);
    if (quote !== attrQuote) {
      return false;
    }
    const probeAt = this.probeStart ? decodedValue.indexOf(this.probeStart) : -1;
    return probeAt === -1 || open < probeAt;
  }

  // Whether a marker acts in a javascript: URL: written raw in a URL attribute, or in the JS
  // the URL runs once the browser entity- and percent-decodes it. Encoded, the attribute's
  // own quote only ends a JS string.
  private _markerInJsUri(marker: string): boolean {
    return this._markerInDecodedUrl(marker, /^\s*javascript\s*:/i, (attr, quote) =>
      this._decodedJsCharLive(ResponseBodyPayloadGenerator._jsUriSource(attr), marker, quote),
    );
  }

  // The JS each event handler and javascript: URL holding `marker` runs: the entity-decoded
  // handler value, or the URL's code once percent-decoded.
  public attributeJsSources(marker: string): string[] {
    const out: string[] = [];
    for (const element of this._elsMaybeHolding(marker)) {
      for (const [name, value] of Object.entries(this._attrsOf(element))) {
        if (/^on/i.test(name)) {
          out.push(value);
        } else if (
          this._urlAttrs.has(name.toLowerCase()) &&
          /^\s*javascript\s*:/i.test(value.replace(/[\t\n\r]/g, ""))
        ) {
          out.push(ResponseBodyPayloadGenerator._jsUriSource(value));
        }
      }
    }
    return out.filter((src) => src.includes(marker));
  }

  // Whether a marker acts in a data: URL: written raw in a URL attribute, or in the document
  // the URL holds once the browser entity- and percent-decodes it.
  private _markerInDataUri(marker: string): boolean {
    return this._markerInDecodedUrl(marker, /^\s*data\s*:/i, (attr) =>
      ResponseBodyPayloadGenerator._dataUriContent(attr).includes(marker),
    );
  }

  // A marker raw in a URL attribute (a raw tab or line break is stripped by the URL parser),
  // or found by `liveIn` in the entity-decoded value of a URL attribute with `scheme`.
  private _markerInDecodedUrl(
    marker: string,
    scheme: RegExp,
    liveIn: (decodedAttr: string, attrQuote: string) => boolean,
  ): boolean {
    const rawLive = !/[\t\n\r]/.test(marker);
    for (const element of this._elsMaybeHolding(marker)) {
      if (this.urlAttrHolds(element, marker, rawLive, { scheme, liveIn })) {
        return true;
      }
    }
    return rawLive && this._markerInRawAttrFallback(marker);
  }

  private urlAttrHolds(
    element: HTMLElement,
    marker: string,
    isRawLive: boolean,
    decodedUrl: {
      scheme: RegExp;
      liveIn: (decodedAttr: string, attrQuote: string) => boolean;
    },
  ): boolean {
    for (const [name, value] of Object.entries(this._attrsOf(element))) {
      if (!this._urlAttrs.has(name.toLowerCase())) {
        continue;
      }
      const raw = this._getRawAttrDetail(element, name);
      if (!raw) {
        continue;
      }
      if (isRawLive && raw.value.includes(marker)) {
        return true;
      }
      if (!decodedUrl.scheme.test(value.replace(/[\t\n\r]/g, ""))) {
        continue;
      }
      if (decodedUrl.liveIn(value, raw.quote)) {
        return true;
      }
    }
    return false;
  }

  private _markerInUrlAttr(marker: string): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      for (const name in attrs) {
        if (!this._urlAttrs.has(name.toLowerCase())) {
          continue;
        }
        const raw = this._getRawAttrDetail(element, name);
        if (raw && raw.value.includes(marker)) {
          return true;
        }
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  // With `decoded`, a marker in the entity-decoded style value counts as well: the browser
  // parses that as CSS. An encoded copy of the attribute's own quote only ends a CSS string
  // there; an encoded space ends nothing.
  private _markerInStyleAttr(marker: string, decoded = false): boolean {
    const canMatchDecoded = decoded && !/[<>&\s]/.test(marker);
    for (const element of this._elsMaybeHolding(marker)) {
      if (this.styleAttrHolds(element, marker, canMatchDecoded)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private styleAttrHolds(element: HTMLElement, marker: string, canMatchDecoded: boolean): boolean {
    const attrs: Record<string, string> = this._attrsOf(element);
    if (!("style" in attrs)) {
      return false;
    }
    const raw = this._getRawAttrDetail(element, "style");
    if (!raw) {
      return false;
    }
    if (raw.value.includes(marker)) {
      return true;
    }
    return canMatchDecoded && this._decodedJsCharLive(attrs["style"] ?? "", marker, raw.quote);
  }

  private _markerInAnyAttr(marker: string): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      for (const name in attrs) {
        const raw = this._getRawAttrDetail(element, name);
        if (raw && raw.value.includes(marker)) {
          return true;
        }
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  // True when the marker shows up inside a QUOTED attribute value and never in an unquoted
  // value or a tag's attribute area -- i.e. the server re-quoted the value (minifiers do
  // this once it contains a space or quote), so a "surviving" char cannot end the value.
  // Text-only occurrences are left to the caller: in a batch probe, markers after a real
  // ">" breakout legitimately land in text.
  private _markerOnlyInQuotedAttrValues(marker: string): boolean {
    let quoted = false;
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      const where = this._tagPositionAt(pos);
      if (where === "unquoted" || where === "tag") {
        return false;
      }
      if (where === "quoted") {
        quoted = true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return quoted;
  }

  private _tagPositionAt(pos: number): TagPosition {
    return this._tagPositions().positionAt(pos);
  }

  private _tagPositions(): TagPositions {
    if (!this._tagPositionIndex) {
      this._tagPositionIndex = new TagPositions(this.body);
    }
    return this._tagPositionIndex;
  }

  // True when the marker sits inside a start tag's text (from "<name " to its ">").
  private _markerInRawAttrFallback(marker: string): boolean {
    return ResponseBodyPayloadGenerator._spansContain(this._tagSpans(), this.body, marker);
  }

  private _markerInCssUrl(marker: string): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      if (this.cssUrlHolds(element, marker)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private cssUrlHolds(element: HTMLElement, marker: string): boolean {
    const attrs: Record<string, string> = this._attrsOf(element);
    if (!("style" in attrs)) {
      return false;
    }
    const raw = this._getRawAttrDetail(element, "style");
    if (!raw) {
      return false;
    }
    if (/\burl\s*\(/i.test(raw.value) && raw.value.includes(marker)) {
      return true;
    }
    // The browser parses the entity-decoded value as CSS (see _markerInStyleAttr).
    const css = attrs["style"] ?? "";
    return (
      !/[<>&\s]/.test(marker) &&
      /\burl\s*\(/i.test(css) &&
      this._decodedJsCharLive(css, marker, raw.quote)
    );
  }

  private _markerInSrcsetAttr(marker: string): boolean {
    for (const element of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(element);
      if (!("srcset" in attrs)) {
        continue;
      }
      const raw = this._getRawAttrDetail(element, "srcset");
      if (raw && raw.value.includes(marker)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private _markerInMetaRefresh(marker: string): boolean {
    for (const element of this._select("meta")) {
      const httpEquiv = (element.getAttribute("http-equiv") || "").toLowerCase();
      if (httpEquiv !== "refresh") {
        continue;
      }
      const raw = this._getRawAttrDetail(element, "content");
      if (raw && raw.value.includes(marker)) {
        return true;
      }
    }
    return false;
  }

  // A ">" whose marker starts in an unquoted attribute value ends the value and its tag.
  // (The tag-span fallback needs the whole marker inside the tag, which this ">" ends.)
  private _unquotedGtBreakout(payload: string, marker: string): boolean {
    if (payload !== ">") {
      return false;
    }
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      if (this._tagPositionAt(pos) === "unquoted") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  // The frame parses the entity-decoded value as HTML, so an encoded "<" opens a tag there
  // (any other encoded char is inert or cannot end the attribute).
  private _markerInSrcdoc(marker: string, quoted: boolean): boolean {
    for (const element of this._select("iframe")) {
      const raw = this._getRawAttrDetail(element, "srcdoc");
      if (!raw) {
        continue;
      }
      const isQuoted = raw.quote !== "";
      if (quoted !== isQuoted) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (marker.includes("<") && this._attrsOf(element)["srcdoc"]?.includes(marker)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  // Whether `quote`, after `prefix`, ends a quoted attribute value of a tag in the document a
  // srcdoc holds (<iframe srcdoc="<img alt='VAL'>">). The frame parses the entity-decoded
  // value, so an encoded quote does it as well as a raw one.
  private _srcdocNestedQuoteEnds(prefix: string, quote: string, quoted: boolean): boolean {
    if (!isQuoteChar(quote)) {
      return false;
    }
    for (const element of this._select("iframe")) {
      const raw = this._getRawAttrDetail(element, "srcdoc");
      if (!raw || (raw.quote !== "") !== quoted) {
        continue;
      }
      const doc = this._attrsOf(element)["srcdoc"];
      if (!doc?.includes(prefix + quote)) {
        continue;
      }
      if (new ResponseBodyPayloadGenerator(doc).quoteEndingAttrAt(prefix) === quote) {
        return true;
      }
    }
    return false;
  }

  // The quote of the attribute holding `value` in the document a srcdoc holds, if any.
  private static _srcdocNestedQuote(doc: string, value: string): string | undefined {
    const inner = new ResponseBodyPayloadGenerator(doc);
    for (const element of inner._elsMaybeHolding(value)) {
      for (const name in inner._attrsOf(element)) {
        const raw = inner._getRawAttrDetail(element, name);
        if (raw?.quote && raw.value.includes(value)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  private _markerInImportMap(marker: string, inquote: boolean): boolean {
    for (const element of this._select("script")) {
      const type = (element.getAttribute("type") || "").toLowerCase();
      if (type !== "importmap") {
        continue;
      }
      const src = sourceOf(element);
      if (src && this.markerInSource(src, marker, inquote)) {
        return true;
      }
    }
    return false;
  }

  // A JSON string holding the marker counts as well as any other copy of it.
  private _markerInJsonScriptBlock(marker: string, inquote: boolean): boolean {
    for (const element of this._select("script")) {
      const type = (element.getAttribute("type") || "").toLowerCase();
      if (!/(?:application|text)\/(?:json|ld\+json)/.test(type)) {
        continue;
      }
      const src = sourceOf(element);
      if (src && (this.markerInSource(src, marker, inquote) || src.includes(marker))) {
        return true;
      }
    }
    return false;
  }

  private markerInSource(src: string, marker: string, isInQuote: boolean): boolean {
    if (!isInQuote) {
      return src.includes(marker);
    }
    let pos = -1;
    while ((pos = src.indexOf(marker, pos + 1)) !== -1) {
      if (this._isInsideJsQuotedStringAt(src, pos)) {
        return true;
      }
    }
    return false;
  }

  private _markerInTemplateRaw(marker: string): boolean {
    if (!this.body.includes(marker)) {
      return false;
    }
    const bodyLC = this._bodyLower();
    const open = "<template";
    const close = "</template>";
    let pos = 0;
    while ((pos = bodyLC.indexOf(open, pos)) !== -1) {
      const tagEnd = bodyLC.indexOf(">", pos + open.length);
      if (tagEnd === -1) {
        break;
      }
      const contentStart = tagEnd + 1;
      const closePos = bodyLC.indexOf(close, contentStart);
      if (closePos === -1) {
        break;
      }
      const content = this.body.substring(contentStart, closePos);
      if (content.includes(marker)) {
        return true;
      }
      pos = closePos + close.length;
    }
    return false;
  }

  /**
   * High-level: Derive a minimal yet capability‑revealing set of probe payload characters ("payload")
   * and the set of contextual classifications ("context") for a value already observed in the
   * response body. These guide follow‑up probing & scoring.
   *
   * Inputs:
   *  - sdk: logging surface (subset of Caido SDK; only console.log used here).
   *  - reflectedValue: The raw reflected parameter value as originally supplied by the request.
   *    NOTE: It may arrive URL‑encoded (possibly twice). We intentionally perform TWO decodeURIComponent
   *    passes (mirroring legacy behavior) to surface decoded appearances while still marking contexts.
   *
   * Output object:
   *  {
   *    payload: string[]  // Ordered set of unique probe tokens (single chars or short strings) that
   *                       // have evidential value in the detected contexts. Examples:
   *                       //   '"' or '\''  → attempt quote breakout
   *                       //   '<'            → tag / markup injection capability
   *                       //   '\\'         → escape sequence leverage (JS/CSS string contexts)
   *                       //   '' (empty)     → attribute / handler / url attr value present unquoted
   *                       //   ':' '//' 'http:' ')' '(' ';' etc. → context‑specific follow‑up probes
   *    context: string[]  // Unique set (string identifiers) of where the reflection appears literally
   *                       // or structurally. Examples: 'js', 'jsInQuote', 'css', 'attributeInQuote',
   *                       // 'eventHandlerAttr', 'styleAttrInQuote', 'urlAttr', 'html', 'htmlComment'.
   *  }
   *
   * Detection Strategy (ordered for determinism & minimal probe inflation):
   *  1. DOM Walk (document order) – For each node we attempt mutually exclusive specialized handlers:
   *     a. _handleElementStructural: SCRIPT / STYLE / TEMPLATE containers where the reflected value
   *        is inside raw text. Determines scripting vs style contexts & whether inside quotes.
   *     b. _handleTextNode: Plain text nodes outside script/style map to 'html'. If nested in <template>,
   *        we classify as 'templateHtml'.
   *     c. _handleCommentNode: Marks 'htmlComment'. (Lower signal for exploitation, but recorded.)
   *     d. _handleAttributes: Attribute‑level heuristics – distinguishes:
   *         - Generic attributes (quoted vs unquoted vs encoded only)
   *         - Event handler attributes (on*) w/ quoting
   *         - URL attributes (href/src/etc.) + srcset descriptors
   *         - style / meta refresh / iframe srcdoc special cases
   *         - style/event/url attribute forms add tailored probe characters (e.g., ':' '//' ';' '(' ')').
   *  2. After traversal, _applyHtmlFallbackIfNeeded adds { '<', 'html' } if no other context matched but
   *     the value clearly appears in visible text outside tags after decoding variants.
   *
   * Probe Generation Principles:
   *  - Only add characters relevant to the confirmed context(s) to keep later probing efficient.
   *  - Quote characters (" ' `) added only when the value appears inside that quote type.
   *  - Backslash (\\) added when inside quoted JS/CSS or JSON string contexts to test escape handling.
   *  - Empty string payload ("") signals that re‑sending the baseline can confirm structure where
   *    literal injection already implies capability (e.g., unquoted attribute, handler, or url attr).
   *  - URL / navigation contexts add ':' '//' 'http:' to explore protocol / scheme vector potential.
   *
   * Encoding / Variant Considerations:
   *  - We examine the literal reflected body text for inclusion; separate encoded‑only signals are
   *    handled elsewhere (encodedSignalDetection). Here we focus strictly on literal presences.
   *  - Attribute raw vs decoded value: If the *raw* attribute source contains the exact string, we can
   *    infer quoting precisely. If only the decoded value (parser normalized) includes the reflection,
   *    we mark it as an encoded / escaped variant (e.g., 'attributeEscaped').
   *
   * Ordering & Determinism:
   *  - Sets (payloadSet/contextSet) preserve logical insertion order by operating on a Set then
   *    spreading to arrays at the end – consistent test snapshots rely on stable ordering of traversal.
   *  - Early returns in handlers ensure the *first* structural match for a node governs classification,
   *    preventing double counting the same occurrence into multiple mutually exclusive contexts.
   *
   * Complexity:
   *  Let N = total DOM nodes, A = total attributes on candidate elements.
   *  Traversal is O(N + A). Per‑node operations are string includes / small RegExp matches; no quadratic
   *  concatenations. This method executes once per reflected parameter candidate.
   *
   * Edge Cases / Defensive Notes:
   *  - Extremely large bodies: current library parsing cost dominates; this routine adds minimal overhead.
   *  - Duplicate contexts from multiple occurrences are de‑duplicated by the Set semantics.
   *  - If a value appears in multiple structural contexts (rare), multiple context labels are emitted,
   *    enabling composite scoring later.
   */
  public generate(sdk: LogSdk, reflectedValue: string): { payload: string[]; context: string[] } {
    // Two-step decode (intentional) mirrors original logic: handle double-encoded inputs.
    // A step that is not valid percent-encoding (a literal "%") keeps its input.
    reflectedValue = safeDecodeURIComponent(reflectedValue);
    sdk.console.log(`[Reflector++] Generating payloads for reflected value: ${reflectedValue}`);
    reflectedValue = safeDecodeURIComponent(reflectedValue);
    const payloadSet = new Set<string>();
    const contextSet = new Set<string>();
    for (const node of this._nodes()) {
      // Order matters; each helper returns true if it handled the node fully.
      if (this._handleElementStructural(node, reflectedValue, payloadSet, contextSet, sdk)) {
        continue;
      }
      if (this._handleTextNode(node, reflectedValue, payloadSet, contextSet, sdk)) {
        continue;
      }
      if (this._handleCommentNode(node, reflectedValue, payloadSet, contextSet)) {
        continue;
      }
      this._handleAttributes(node, reflectedValue, payloadSet, contextSet);
    }
    this._handleNamePositions(reflectedValue, payloadSet, contextSet);
    this._applyHtmlFallbackIfNeeded(reflectedValue, payloadSet, contextSet);
    payloadSet.add("");
    sdk.console.log(`[Reflector++] Generated payloads: ${Array.from(payloadSet).join(", ")}`);
    sdk.console.log(`[Reflector++] Detected contexts: ${Array.from(contextSet).join(", ")}`);
    return { payload: Array.from(payloadSet), context: Array.from(contextSet) };
  }

  // -------- Helper decomposition for generate() --------
  private _urlAttrs = new Set([
    "href",
    "src",
    "action",
    "formaction",
    "cite",
    "data",
    "poster",
    "background",
    "lowsrc",
    "ping",
    "xlink:href",
  ]);

  private _addHtmlProbes(set: Set<string>) {
    set.add("<");
    set.add(">");
    set.add('"');
    set.add("'");
    set.add("/");
    set.add(";");
  }
  private _addUrlProbes(set: Set<string>, quoted: boolean, quoteChar?: string) {
    if (quoted && quoteChar) {
      set.add(quoteChar);
    }
    for (const quote of ["'", '"']) {
      if (quote !== quoteChar) {
        set.add(quote);
      }
    }
    set.add(":");
    set.add("//");
    set.add("?");
    set.add("#");
    set.add("&");
    set.add("=");
    if (!quoted) {
      set.add(" ");
      set.add(">");
    }
  }
  private _addCssUrlProbes(set: Set<string>) {
    set.add(")");
    set.add("(");
    set.add("//");
    set.add("http:");
    set.add(";");
    set.add("\\");
  }
  private _addStyleAttrProbes(set: Set<string>, quote?: string) {
    if (quote) {
      set.add(quote);
    }
    for (const quoteChar of ["'", '"']) {
      if (quoteChar !== quote) {
        set.add(quoteChar);
      }
    }
    set.add("\\");
    set.add("(");
    set.add(")");
    set.add(";");
    set.add(":");
    if (!quote) {
      set.add(" ");
      set.add(">");
    }
  }
  private _addJsHandlerProbes(set: Set<string>, quote?: string) {
    if (quote) {
      set.add(quote);
    }
    for (const quoteChar of ["'", '"']) {
      if (quoteChar !== quote) {
        set.add(quoteChar);
      }
    }
    set.add("\\");
    set.add(";");
    set.add("(");
    set.add(")");
    set.add("&");
    if (!quote) {
      set.add(" ");
      set.add(">");
    }
  }
  private _hasAncestorTag(node: HTMLElement | null, tagUpper: string): boolean {
    let parent = node;
    while (parent) {
      if (parent.rawTagName && parent.rawTagName.toUpperCase() === tagUpper) {
        return true;
      }
      parent = parent.parentNode;
    }
    return false;
  }

  private static _RAWTEXT_ELEMENTS = new Set([
    "TEXTAREA",
    "TITLE",
    "NOSCRIPT",
    "XMP",
    "IFRAME",
    "NOEMBED",
    "NOFRAMES",
    "PLAINTEXT",
  ]);

  private static _SVG_MATH_ELEMENTS = new Set(["SVG", "MATH"]);

  private _findAncestorTag(node: HTMLElement | null, tagSet: Set<string>): string | null {
    let parent = node;
    while (parent) {
      if (parent.rawTagName && tagSet.has(parent.rawTagName.toUpperCase())) {
        return parent.rawTagName.toUpperCase();
      }
      parent = parent.parentNode;
    }
    return null;
  }

  private _addRawtextProbes(set: Set<string>, closingTag?: string) {
    set.add("<");
    set.add(">");
    set.add("/");
    if (closingTag) {
      set.add(closingTag);
    }
  }

  private _addSvgProbes(set: Set<string>) {
    set.add("<");
    set.add(">");
    set.add("/");
    set.add('"');
    set.add("'");
  }

  private _addJsUriProbes(set: Set<string>, quote?: string) {
    if (quote) {
      set.add(quote);
    }
    set.add("(");
    set.add(")");
    set.add(";");
    set.add("'");
    set.add('"');
    set.add("//");
    set.add("\\");
  }

  private _addDataUriProbes(set: Set<string>, quote?: string) {
    if (quote) {
      set.add(quote);
    }
    set.add("/");
    set.add(",");
    set.add(";");
    set.add("<");
    set.add(">");
  }

  private _handleElementStructural(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: LogSdk,
  ): boolean {
    if (!isElementNode(node)) {
      return false;
    }
    const tag = ResponseBodyPayloadGenerator.containerTagOf(node);
    if (tag === undefined) {
      return false;
    }
    const text = sourceOf(node);
    if (!text || !text.includes(reflectedValue)) {
      return false;
    }
    if (tag === "SCRIPT") {
      return this._handleScriptText({ text, reflectedValue, payloadSet, contextSet }, node, sdk);
    }
    if (tag === "STYLE") {
      return this._handleStyleText(text, reflectedValue, payloadSet, contextSet);
    }
    contextSet.add("templateHtml");
    this._addHtmlProbes(payloadSet);
    return true;
  }

  private static containerTagOf(node: unknown): "SCRIPT" | "STYLE" | "TEMPLATE" | undefined {
    if (!isElementNode(node)) {
      return undefined;
    }
    const tag = (node.rawTagName || "").toUpperCase();
    return tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE" ? tag : undefined;
  }

  private _handleScriptText(hit: ScriptHit, node: HTMLElement, sdk: LogSdk): boolean {
    const typeAttr = node.getAttribute("type") || "";
    const logLine = this._addScriptProbes(hit, typeAttr);
    if (logLine !== undefined) {
      try {
        sdk.console.log(logLine);
      } catch {}
    }
    return true;
  }

  // Returns the line to log for a script that holds code or JSON; a data block logs nothing.
  private _addScriptProbes(hit: ScriptHit, typeAttr: string): string | undefined {
    if (this._isJsExecutableScriptType(typeAttr)) {
      return this._addExecutableScriptProbes(hit, typeAttr);
    }
    const lowerType = (typeAttr || "").toLowerCase();
    if (lowerType === "importmap") {
      const { context } = this._addJsonScriptProbes(hit, "importMapString", "importMap");
      return `[Reflector++][gen] SCRIPT hit: type="importmap" ctx=${context}`;
    }
    if (/(?:application|text)\/(?:json|ld\+json)/.test(lowerType)) {
      const { context, quote } = this._addJsonScriptProbes(hit, "jsonInQuote", "json");
      return `[Reflector++][gen] SCRIPT hit: type="${typeAttr}" exec=false ctx=${context} quote=${JSON.stringify(
        quote,
      )}`;
    }
    // Any other type (text/x-template, text/plain, speculationrules, ...) is a data
    // block the browser never runs, but the HTML parser still ends it at "</script",
    // so a "</script>" breakout is a direct XSS whatever the type.
    hit.contextSet.add("scriptDataBlock");
    // A template engine renders a templating type's body as HTML (Q8).
    if (_TEMPLATING_SCRIPT_TYPES.has(typeAttr.trim().toLowerCase())) {
      hit.contextSet.add("scriptDataBlockTemplate");
    }
    hit.payloadSet.add("<");
    hit.payloadSet.add("/");
    hit.payloadSet.add(">");
    return undefined;
  }

  private _addExecutableScriptProbes(hit: ScriptHit, typeAttr: string): string {
    const { payloadSet, contextSet } = hit;
    const quotes = this._getQuoteInfo(hit.text, hit.reflectedValue);
    const quote = quotes[0] || "";
    let ctx = "js";
    if (quote === "`") {
      ctx = "jsTemplateLiteral";
      payloadSet.add("`");
      payloadSet.add("\\");
      payloadSet.add("$");
      payloadSet.add("{");
      payloadSet.add("}");
      for (const quoteChar of ["'", '"']) {
        payloadSet.add(quoteChar);
      }
      payloadSet.add("<");
      payloadSet.add(">");
      payloadSet.add("/");
      payloadSet.add(";");
      payloadSet.add("(");
      payloadSet.add(")");
      payloadSet.add("*");
    } else if (quote) {
      payloadSet.add(quote);
      payloadSet.add("\\");
      ctx = "jsInQuote";
      contextSet.add(quote === '"' ? "jsInDQuote" : "jsInSQuote");
      for (const quoteMark of ["'", '"', "`"]) {
        if (quoteMark !== quote) {
          payloadSet.add(quoteMark);
        }
      }
      payloadSet.add("<");
      payloadSet.add(">");
      payloadSet.add("/");
      payloadSet.add(";");
      payloadSet.add("(");
      payloadSet.add(")");
      payloadSet.add("{");
      payloadSet.add("}");
      payloadSet.add("*");
    } else {
      payloadSet.add("<");
      payloadSet.add(">");
      payloadSet.add("/");
      payloadSet.add(";");
      payloadSet.add("'");
      payloadSet.add('"');
      payloadSet.add("`");
      payloadSet.add("\\");
      payloadSet.add("(");
      payloadSet.add(")");
      payloadSet.add("{");
      payloadSet.add("}");
      payloadSet.add("*");
    }
    contextSet.add(ctx);
    return `[Reflector++][gen] SCRIPT hit: type="${typeAttr}" exec=true ctx=${ctx} quote=${JSON.stringify(
      quote,
    )}`;
  }

  // An import map or JSON block: a string context when the value sits in quotes.
  private _addJsonScriptProbes(
    hit: ScriptHit,
    inQuote: string,
    plain: string,
  ): { context: string; quote: string } {
    const { payloadSet } = hit;
    const quotes = this._getQuoteInfo(hit.text, hit.reflectedValue);
    const quote = quotes[0] || '"';
    const context = quotes.length ? inQuote : plain;
    hit.contextSet.add(context);
    payloadSet.add(quote);
    payloadSet.add("\\");
    payloadSet.add(",");
    payloadSet.add("}");
    payloadSet.add("]");
    payloadSet.add(":");
    // The HTML parser ends the block at "</script", whatever the JSON escaping.
    payloadSet.add("<");
    payloadSet.add("/");
    return { context, quote };
  }

  private _handleStyleText(
    text: string,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): boolean {
    const quotes = this._getQuoteInfo(text, reflectedValue);
    const quote = quotes[0] || "";
    let ctx = "css";
    if (quote) {
      payloadSet.add(quote);
      payloadSet.add("\\");
      ctx = "cssInQuote";
      for (const quoteChar of ["'", '"']) {
        if (quoteChar !== quote) {
          payloadSet.add(quoteChar);
        }
      }
      payloadSet.add("<");
      payloadSet.add(">");
      payloadSet.add("/"); // needed to detect a </style> breakout from a quoted CSS string
      payloadSet.add(";");
      payloadSet.add("(");
      payloadSet.add(")");
      payloadSet.add("@");
    } else {
      payloadSet.add("<");
      payloadSet.add(">");
      payloadSet.add("/");
      payloadSet.add(";");
      payloadSet.add("(");
      payloadSet.add(")");
      payloadSet.add("\\");
      payloadSet.add(":");
      payloadSet.add("@");
    }
    contextSet.add(ctx);
    return true;
  }

  private _handleTextNode(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: LogSdk,
  ): boolean {
    const text = isTextNode(node) ? this._textOf(node) : undefined;
    if (typeof text !== "string" || !text.includes(reflectedValue)) {
      return false;
    }
    const parent = node.parentNode;
    const hit: ScriptHit = { text, reflectedValue, payloadSet, contextSet };
    if (!parent?.rawTagName) {
      this._addHtmlProbes(payloadSet);
      contextSet.add("html");
      return true;
    }
    const tag = parent.rawTagName.toUpperCase();
    if (tag === "SCRIPT") {
      return this._handleScriptText(hit, parent, sdk);
    }
    if (tag === "STYLE") {
      return this._handleStyleText(text, reflectedValue, payloadSet, contextSet);
    }
    return this.handleFlowText(parent, tag, hit);
  }

  private handleFlowText(parent: HTMLElement, tag: string, hit: ScriptHit): boolean {
    const { reflectedValue, payloadSet, contextSet } = hit;
    if (this._hasAncestorTag(parent, "TEMPLATE")) {
      contextSet.add("templateHtml");
      this._addHtmlProbes(payloadSet);
      return true;
    }
    if (ResponseBodyPayloadGenerator._RAWTEXT_ELEMENTS.has(tag)) {
      contextSet.add("rawtextElement");
      // <plaintext> has no end tag: everything after it is text, so there is
      // no closing tag to probe and the reflection stays sealed.
      const closingTag = tag === "PLAINTEXT" ? undefined : `</${tag.toLowerCase()}>`;
      this._addRawtextProbes(payloadSet, closingTag);
      return true;
    }
    const svgMathAncestor = this._findAncestorTag(
      parent,
      ResponseBodyPayloadGenerator._SVG_MATH_ELEMENTS,
    );
    if (svgMathAncestor) {
      contextSet.add(svgMathAncestor === "SVG" ? "svgContext" : "mathContext");
      this._addSvgProbes(payloadSet);
      return true;
    }
    if (this._onlyAfterPlaintext(reflectedValue)) {
      contextSet.add("rawtextElement");
      this._addRawtextProbes(payloadSet);
      return true;
    }
    this._addHtmlProbes(payloadSet);
    contextSet.add("html");
    return true;
  }

  // Whether a comment holds `marker`. The value may reflect in a comment and elsewhere (a
  // script string), or the comment may hold the baseline value only by chance: a copy
  // outside every comment breaks out of none.
  private _markerInComment(marker: string): boolean {
    if (!this.body.includes(marker)) {
      return false;
    }
    if (!this._commentTexts) {
      this._commentTexts = this.collectCommentTexts();
    }
    return this._commentTexts.some((text) => text.includes(marker)) || this.inOpenComment(marker);
  }

  private collectCommentTexts(): string[] {
    const texts: string[] = [];
    for (const node of this._nodes()) {
      if (node.nodeType !== NodeType.COMMENT_NODE && node.constructor.name !== "CommentNode") {
        continue;
      }
      const text = this._textOf(node);
      if (typeof text === "string") {
        texts.push(text);
      }
    }
    return texts;
  }

  // A comment never closed reaches no comment node (see applyMarkupFallback); the tokenizer
  // still reads the marker as comment text.
  private inOpenComment(marker: string): boolean {
    const positions = this._tagPositions();
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      if (positions.markupAt(pos) === "comment") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  private _handleCommentNode(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): boolean {
    const isCommentNode =
      node.nodeType === NodeType.COMMENT_NODE || node.constructor.name === "CommentNode";
    const text = isCommentNode ? this._textOf(node) : undefined;
    if (typeof text !== "string" || !text.includes(reflectedValue)) {
      return false;
    }
    payloadSet.add("<");
    payloadSet.add(">");
    payloadSet.add("-");
    payloadSet.add('"');
    payloadSet.add("'");
    contextSet.add("htmlComment");
    return true;
  }

  private _handleAttributes(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    if (!isElementNode(node)) {
      return;
    }
    const element = node;
    const attrs: Record<string, string> = this._attrsOf(element);
    for (const name in attrs) {
      const decoded = attrs[name];
      if (!decoded || !decoded.includes(reflectedValue)) {
        continue;
      }
      this._handleReflectedAttr({
        el: element,
        raw: this._getRawAttrDetail(element, name),
        lower: name.toLowerCase(),
        tagName: (element.rawTagName || "").toUpperCase(),
        decoded,
        reflectedValue,
        payloadSet,
        contextSet,
      });
      return;
    }
  }

  private static _attrQuote(raw: RawAttrDetail | null): '"' | "'" | undefined {
    const quote = raw?.quote;
    return quote === '"' || quote === "'" ? quote : undefined;
  }

  private _handleReflectedAttr(hit: AttrHit): void {
    if (/^on[a-z0-9_:-]+$/i.test(hit.lower)) {
      this._addEventHandlerAttrContext(hit);
      return;
    }
    if (hit.lower === "style") {
      this._addStyleAttrContext(hit);
      return;
    }
    if (this._urlAttrs.has(hit.lower)) {
      this._addUrlAttrContext(hit);
      return;
    }
    if (hit.lower === "srcset") {
      ResponseBodyPayloadGenerator._addSrcsetAttrContext(hit);
      return;
    }
    if (this._addTagAttrContext(hit)) {
      return;
    }
    this._addPlainAttrContext(hit);
  }

  private _addEventHandlerAttrContext(hit: AttrHit): void {
    const { raw, payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator._attrQuote(raw);
    if (quote) {
      contextSet.add("eventHandlerAttrInQuote");
      this._addJsHandlerProbes(payloadSet, quote);
    } else {
      contextSet.add("eventHandlerAttr");
      this._addJsHandlerProbes(payloadSet);
      payloadSet.add("");
    }
    // The handler runs the entity-decoded value, so a string delimited by &quot; or
    // &#39; is found there.
    if (raw) {
      const breaker = quote ?? " ";
      this._flagJsTrap(hit.decoded, "eventHandler", breaker, hit);
    }
  }

  private _addStyleAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator._attrQuote(hit.raw);
    if (quote) {
      contextSet.add("styleAttrInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      this._addStyleAttrProbes(payloadSet, quote);
    } else {
      contextSet.add("styleAttr");
      this._addStyleAttrProbes(payloadSet);
      payloadSet.add("");
    }
    if (/\burl\s*\(/i.test(hit.decoded)) {
      contextSet.add("cssUrl");
      this._addCssUrlProbes(payloadSet);
    }
  }

  private _addUrlAttrContext(hit: AttrHit): void {
    const { raw, payloadSet, contextSet } = hit;
    const attrVal = raw?.value ?? hit.decoded;
    const refIdx = attrVal.indexOf(hit.reflectedValue);
    const beforeRef = refIdx >= 0 ? attrVal.substring(0, refIdx) : "";
    const quote = ResponseBodyPayloadGenerator._attrQuote(raw);
    if (/^\s*javascript\s*:/i.test(beforeRef)) {
      this._addJsUriAttrContext(hit, quote);
      return;
    }
    if (/^\s*data\s*:/i.test(beforeRef)) {
      contextSet.add("dataUri");
      this._addDataUriProbes(payloadSet, quote);
      return;
    }
    this._noteSchemeTarget(hit.el, hit.lower, beforeRef, contextSet);
    if (quote) {
      contextSet.add("urlAttrInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      payloadSet.add(quote);
      this._addUrlProbes(payloadSet, true, quote);
    } else {
      contextSet.add("urlAttr");
      this._addUrlProbes(payloadSet, false);
      payloadSet.add("");
    }
  }

  private _addJsUriAttrContext(hit: AttrHit, quote: '"' | "'" | undefined): void {
    const { payloadSet, contextSet } = hit;
    contextSet.add("jsUri");
    this._addJsUriProbes(payloadSet, quote);
    const src = ResponseBodyPayloadGenerator._jsUriSource(hit.decoded);
    if (hit.raw) {
      this._flagJsTrap(src, "jsUri", quote ?? " ", hit);
    }
  }

  private static _addSrcsetAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator._attrQuote(hit.raw);
    if (quote) {
      contextSet.add("srcsetUrlInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      payloadSet.add(quote);
    } else {
      contextSet.add("srcsetUrl");
      payloadSet.add("");
      payloadSet.add(" ");
      payloadSet.add(">");
    }
    payloadSet.add("/");
    payloadSet.add(",");
  }

  // Whether a META refresh or IFRAME srcdoc value took the reflection.
  private _addTagAttrContext(hit: AttrHit): boolean {
    if (hit.tagName === "META" && hit.lower === "content") {
      return ResponseBodyPayloadGenerator._addMetaRefreshContext(hit);
    }
    if (hit.tagName === "IFRAME" && hit.lower === "srcdoc") {
      ResponseBodyPayloadGenerator._addSrcdocAttrContext(hit);
      return true;
    }
    return false;
  }

  private static _addMetaRefreshContext(hit: AttrHit): boolean {
    const { payloadSet, contextSet } = hit;
    const httpEquiv = (hit.el.getAttribute("http-equiv") || "").toLowerCase();
    if (!(httpEquiv === "refresh" && /url\s*=/.test(hit.decoded))) {
      return false;
    }
    contextSet.add("metaRefresh");
    const metaQuote = hit.raw?.quote === "'" ? "'" : '"';
    contextSet.add(metaQuote === '"' ? "attrInDQuote" : "attrInSQuote");
    payloadSet.add("/");
    payloadSet.add("//");
    payloadSet.add("http:");
    payloadSet.add(";");
    payloadSet.add(":");
    payloadSet.add("?");
    payloadSet.add("#");
    // Breakout of content="0;url=..." (enclosing quote) and tag injection.
    payloadSet.add(metaQuote);
    payloadSet.add("<");
    payloadSet.add(">");
    return true;
  }

  private static _addSrcdocAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator._attrQuote(hit.raw);
    if (quote) {
      contextSet.add("srcdocHtmlInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      payloadSet.add(quote);
      for (const quoteChar of ["'", '"']) {
        if (quoteChar !== quote) {
          payloadSet.add(quoteChar);
        }
      }
    } else {
      contextSet.add("srcdocHtml");
      payloadSet.add("");
      payloadSet.add(" ");
    }
    payloadSet.add("<");
    payloadSet.add(">");
    payloadSet.add("&");
    // A value in a quoted attribute of the frame's document: its quote ends that
    // attribute there. runProbes names the finding after it.
    const nested = ResponseBodyPayloadGenerator._srcdocNestedQuote(hit.decoded, hit.reflectedValue);
    if (nested) {
      contextSet.add(`srcdocNestedAttr:${nested}`);
      payloadSet.add(nested);
    }
  }

  private _addPlainAttrContext(hit: AttrHit): void {
    const { raw, lower, reflectedValue, contextSet } = hit;
    this._noteAnimateTarget(hit);
    if (lower === "id" || lower === "name") {
      contextSet.add("domClobber");
    }
    if (!raw) {
      contextSet.add("attributeEscaped");
      return;
    }
    if (raw.value.includes(reflectedValue)) {
      this.addAttrValueContext(raw.quote, hit.payloadSet, contextSet);
    } else {
      contextSet.add("attributeEscaped");
    }
  }

  private _noteAnimateTarget(hit: AttrHit): void {
    const { tagName, lower } = hit;
    if ((tagName === "ANIMATE" || tagName === "SET") && ["values", "to", "from"].includes(lower)) {
      const attrVal = hit.raw?.value ?? hit.decoded;
      this._noteSchemeTarget(
        hit.el,
        lower,
        attrVal.substring(0, Math.max(0, attrVal.indexOf(hit.reflectedValue))),
        hit.contextSet,
      );
    }
  }

  // Tags loading a relative URL, each with the lowercase text it must start with.
  private static readonly _RELATIVE_SCRIPT: [string, RegExp] = [
    "<script",
    /<script[^>]+src\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];
  private static readonly _RELATIVE_LINK: [string, RegExp] = [
    "<link",
    /<link[^>]+href\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];
  private static readonly _RELATIVE_FORM: [string, RegExp] = [
    "<form",
    /<form[^>]+action\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];

  private _isEarlyReflection(reflectedValue: string): boolean {
    const refIdx = this.body.indexOf(reflectedValue);
    if (refIdx < 0) {
      return false;
    }
    const before = this.body.substring(0, refIdx);
    const afterRef = this.body.substring(refIdx);
    const {
      _RELATIVE_SCRIPT: script,
      _RELATIVE_LINK: link,
      _RELATIVE_FORM: form,
    } = ResponseBodyPayloadGenerator;
    return (
      (this._matchesIn(afterRef, refIdx, script) ||
        this._matchesIn(afterRef, refIdx, link) ||
        this._matchesIn(afterRef, refIdx, form)) &&
      !this._matchesIn(before, 0, script)
    );
  }

  // True when the sticky, case-insensitive `re` matches `text` (the body from `offset`) at
  // some start of `prefix`. Trying only those starts gives the same answer as an unanchored
  // search, without QuickJS running the regex at every offset of a large page.
  private _matchesIn(text: string, offset: number, [prefix, regex]: [string, RegExp]): boolean {
    const lower = this._bodyLower();
    if (lower.length !== this.body.length) {
      return new RegExp(regex.source, "i").test(text);
    }
    let pos = lower.indexOf(prefix, offset);
    while (pos !== -1 && pos < offset + text.length) {
      regex.lastIndex = pos - offset;
      if (regex.test(text)) {
        return true;
      }
      pos = lower.indexOf(prefix, pos + 1);
    }
    return false;
  }

  // A value in an attribute of no special kind, quoted or not.
  private addAttrValueContext(
    quote: '"' | "'" | "",
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    if (quote) {
      for (const char of [quote, quote === '"' ? "'" : '"', "<", ">", "&"]) {
        payloadSet.add(char);
      }
      contextSet.add("attributeInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      return;
    }
    for (const char of ["", " ", '"', "'", ">", "<", ";", "="]) {
      payloadSet.add(char);
    }
    contextSet.add("attribute");
  }

  // Where node-html-parser misreads the markup around the value (a comment, bogus comment, raw
  // text element or attribute value left open, or a "<" inside an unquoted value), no node
  // holds it; the tokenizer still places it.
  private applyMarkupFallback(
    markers: string[],
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    for (const marker of markers) {
      const pos = marker ? this.body.indexOf(marker) : -1;
      if (pos !== -1 && this.labelMarkupAt(pos, payloadSet, contextSet)) {
        return;
      }
    }
  }

  // Labels body[pos] by the tokenizer's reading; false when it is in text or a script/style.
  private labelMarkupAt(pos: number, payloadSet: Set<string>, contextSet: Set<string>): boolean {
    const positions = this._tagPositions();
    const markup = positions.markupAt(pos);
    if (markup === "comment") {
      for (const char of ["<", ">", "-", '"', "'"]) {
        payloadSet.add(char);
      }
      contextSet.add("htmlComment");
      return true;
    }
    // A bogus comment ends at the first ">", as a tag does: "<" after it opens a tag.
    if (markup === "bogusComment") {
      payloadSet.add("<");
      payloadSet.add(">");
      contextSet.add("html");
      return true;
    }
    if (markup === "script" || markup === "style") {
      return false;
    }
    if (markup) {
      contextSet.add("rawtextElement");
      this._addRawtextProbes(payloadSet, `</${markup}>`);
      return true;
    }
    const quote = positions.valueQuoteAt(pos);
    if (quote === undefined) {
      return false;
    }
    this.addAttrValueContext(quote, payloadSet, contextSet);
    return true;
  }

  private _applyHtmlFallbackIfNeeded(
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ) {
    const markers = this._variantsOf(reflectedValue);
    if (contextSet.size === 0) {
      this.applyMarkupFallback(markers, payloadSet, contextSet);
    }
    if (contextSet.size === 0 && markers.some((marker) => this._containsTextOutsideTags(marker))) {
      contextSet.add("html");
      payloadSet.add("<");
    }
    if (
      (contextSet.has("html") || contextSet.size === 0) &&
      this._isEarlyReflection(reflectedValue)
    ) {
      contextSet.add("htmlBaseInjection");
      payloadSet.add("<");
    }
  }
};

/** @public param-repeater's scripts/reflector-parity imports this. */
export default ResponseBodyPayloadGenerator;
