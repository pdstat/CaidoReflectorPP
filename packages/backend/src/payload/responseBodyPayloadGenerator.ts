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
const TEMPLATING_SCRIPT_TYPES = new Set([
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

// Script types the browser runs as JS.
const JS_SCRIPT_TYPES = new Set([
  "text/javascript",
  "application/javascript",
  "module",
  "application/ecmascript",
  "text/ecmascript",
]);

// Upper-case tag names, as rawTagName.toUpperCase() gives them.
const TAG = {
  A: "A",
  ANIMATE: "ANIMATE",
  AREA: "AREA",
  BASE: "BASE",
  BUTTON: "BUTTON",
  EMBED: "EMBED",
  FORM: "FORM",
  FRAME: "FRAME",
  IFRAME: "IFRAME",
  IMAGE: "IMAGE",
  INPUT: "INPUT",
  LINK: "LINK",
  META: "META",
  OBJECT: "OBJECT",
  PLAINTEXT: "PLAINTEXT",
  SCRIPT: "SCRIPT",
  SET: "SET",
  STYLE: "STYLE",
  SVG: "SVG",
  TEMPLATE: "TEMPLATE",
  USE: "USE",
} as const;

const LOWER_TAG = { SCRIPT: "script", TEMPLATE: "template" } as const;

// Lower-case attribute names.
const ATTR = {
  ACTION: "action",
  CONTENT: "content",
  DATA: "data",
  FORMACTION: "formaction",
  HREF: "href",
  HTTP_EQUIV: "http-equiv",
  ID: "id",
  NAME: "name",
  PING: "ping",
  SRC: "src",
  SRCDOC: "srcdoc",
  SRCSET: "srcset",
  STYLE: "style",
  XLINK_HREF: "xlink:href",
} as const;

// The context names generate() and detect() use.
const CONTEXT_NAME = {
  ATTRIBUTE_IN_QUOTE: "attributeInQuote",
  CSS_IN_QUOTE: "cssInQuote",
  EVENT_HANDLER: "eventHandler",
  HTML: "html",
  HTML_COMMENT: "htmlComment",
  JS_IN_QUOTE: "jsInQuote",
  JS_IN_QUOTE_ESCAPED: "jsInQuoteEscaped",
  JSON: "json",
  JSON_IN_QUOTE: "jsonInQuote",
  MATH_CONTEXT: "mathContext",
  NAME_POSITION_ONLY: "namePositionOnly",
  RAWTEXT_ELEMENT: "rawtextElement",
  SRCDOC_HTML: "srcdocHtml",
  SRCDOC_HTML_IN_QUOTE: "srcdocHtmlInQuote",
  SVG_CONTEXT: "svgContext",
  TEMPLATE_HTML: "templateHtml",
} as const;

const CHAR = {
  AMP: "&",
  BACKSLASH: "\\",
  BACKTICK: "`",
  DOUBLE_QUOTE: '"',
  GT: ">",
  LT: "<",
  PERCENT: "%",
  SINGLE_QUOTE: "'",
  SLASH: "/",
  SPACE: " ",
} as const;

// constructor.name of node-html-parser's text and comment nodes.
const NODE_CLASS = { TEXT: "TextNode", COMMENT: "CommentNode" } as const;

const LINK_REL = {
  IMPORT: "import",
  MODULEPRELOAD: "modulepreload",
  STYLESHEET: "stylesheet",
} as const;
const INPUT_TYPE = { HIDDEN: "hidden", PASSWORD: "password" } as const;
// Script src and inline text fragments that show a client-side library is loaded.
const LIBRARY_MARKER = {
  HTMX: "htmx",
  KNOCKOUT: "knockout",
  KNOCKOUT_INLINE: "ko.applyBindings",
} as const;
const IMPORTMAP_TYPE = "importmap";
const HTTP_EQUIV_REFRESH = "refresh";
const TRUE_VALUE = "true";

// The span an on*= value covers when no ">" follows its closing quote.
const HANDLER_SPAN_FALLBACK = 500;
// The deepest backslash nesting a marker variant is expanded to.
const MAX_BACKSLASH_DEPTH = 3;
// How many occurrences of a variant (or candidate) are checked for a JS string around them.
const MAX_VARIANT_TRIES = 20;
const MAX_CANDIDATE_TRIES = 32;

function isQuoteChar(char: string | undefined): char is '"' | "'" {
  return char === CHAR.DOUBLE_QUOTE || char === CHAR.SINGLE_QUOTE;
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
    node.constructor.name === NODE_CLASS.TEXT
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

// param-repeater imports the default export by name: keep it.
class ResponseBodyPayloadGenerator {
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
  private nodeList?: Node[];
  private textNodeList?: Array<{ raw: string | undefined; tag: string }>;
  private selectorCache = new Map<string, HTMLElement[]>();
  private execScriptList?: HTMLElement[];
  private commentTexts?: string[];
  private attrCache = new WeakMap<object, Record<string, string>>();
  private rawAttrCache = new WeakMap<object, Map<string, RawAttrDetail | null>>();
  private rawAttrRegexes = new Map<string, RegExp>();
  private textCache = new WeakMap<object, unknown>();
  private innerLowerCache = new WeakMap<object, string>();
  private lowerCache = new Map<string, string>();
  private quoteOpenTables = new Map<string, Int32Array>();
  private bodyLowerCache?: string;
  private tagSpanCache?: Spans;
  private handlerSpanCache?: Spans;
  private tagPositionIndex?: TagPositions;
  private scopeChainCache = new WeakMap<object, TemplateHit["scopes"] | null>();

  // All nodes in document order (pre-order, the order a recursive walk visits them).
  private nodes(): Node[] {
    if (this.nodeList) {
      return this.nodeList;
    }
    const out: Node[] = [];
    function walk(node: Node): void {
      out.push(node);
      for (const child of node.childNodes) {
        walk(child);
      }
    }
    walk(this.root);
    this.nodeList = out;
    return out;
  }

  // Text nodes with their raw (undecoded) text and parent tag, in document order.
  private textNodes(): Array<{ raw: string | undefined; tag: string }> {
    if (!this.textNodeList) {
      this.textNodeList = this.collectTextNodes();
    }
    return this.textNodeList;
  }

  private collectTextNodes(): Array<{ raw: string | undefined; tag: string }> {
    const out: Array<{ raw: string | undefined; tag: string }> = [];
    for (const node of this.nodes()) {
      const isText =
        node.nodeType === NodeType.TEXT_NODE || node.constructor.name === NODE_CLASS.TEXT;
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

  private select(selector: string): HTMLElement[] {
    let els = this.selectorCache.get(selector);
    if (!els) {
      els = this.root.querySelectorAll(selector);
      this.selectorCache.set(selector, els);
    }
    return els;
  }

  // Elements whose attributes, raw or entity-decoded, could hold `marker`, in document
  // order. A decoded value differs from its raw text only where "&" starts an entity, so
  // any other element can be skipped without decoding its attributes.
  private elsMaybeHolding(marker: string): HTMLElement[] {
    return this.select("*").filter((element) => {
      const raw: unknown = element.rawAttrs;
      return (
        typeof raw !== "string" ||
        raw.includes(marker) ||
        raw.includes(CHAR.AMP) ||
        raw.includes(CHAR.PERCENT)
      );
    });
  }

  private execScripts(): HTMLElement[] {
    if (!this.execScriptList) {
      this.execScriptList = this.select("script").filter((element) =>
        this.isJsExecutableScriptType(element.getAttribute("type") || ""),
      );
    }
    return this.execScriptList;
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
    for (const element of this.execScripts()) {
      if (
        !this.findAncestorTag(element.parentNode, ResponseBodyPayloadGenerator.SVG_MATH_ELEMENTS)
      ) {
        continue;
      }
      const raw = typeof element.rawText === "string" ? element.rawText : "";
      const decoded = decodeHtmlEntitiesOnce(raw);
      const pos = decoded.indexOf(marker);
      if (pos === -1) {
        continue;
      }
      return this.isInsideJsQuotedStringAt(decoded, pos) ? "jsInQuote" : "js";
    }
    return undefined;
  }

  // Decoded attributes (node-html-parser re-decodes them on every `attributes` access).
  private attrsOf(element: HTMLElement): Record<string, string> {
    let attrs = this.attrCache.get(element);
    if (!attrs) {
      attrs = element.attributes;
      this.attrCache.set(element, attrs);
    }
    return attrs;
  }

  // Entity-decoded node text (node-html-parser decodes on every `text` access).
  private textOf(node: Node): unknown {
    if (!this.textCache.has(node)) {
      this.textCache.set(node, node.text);
    }
    return this.textCache.get(node);
  }

  private lowercase(text: string): string {
    let lowered = this.lowerCache.get(text);
    if (lowered === undefined) {
      lowered = text.toLowerCase();
      this.lowerCache.set(text, lowered);
    }
    return lowered;
  }

  private bodyLower(): string {
    if (this.bodyLowerCache === undefined) {
      this.bodyLowerCache = this.body.toLowerCase();
    }
    return this.bodyLowerCache;
  }

  // See buildQuoteOpenTable; cached per script source.
  private quoteOpenTable(src: string): Int32Array {
    let table = this.quoteOpenTables.get(src);
    if (!table) {
      table = buildQuoteOpenTable(src);
      this.quoteOpenTables.set(src, table);
    }
    return table;
  }

  // Start/end of every regex match region in the body, for "is this marker occurrence
  // inside any region" queries. Regions are found left to right and their ends never
  // decrease, so the last region starting at or before a position has the furthest end.
  // With `isStartOnly`, an occurrence counts when it starts inside a region: a breakout char
  // in the marker ends the region itself.
  private static spansContain(
    spans: Spans,
    body: string,
    marker: string,
    isStartOnly = false,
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
      if ((isStartOnly ? pos : pos + marker.length) <= (spans.ends[last] ?? -1)) {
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
  private tagSpans(): Spans {
    if (this.tagSpanCache) {
      return this.tagSpanCache;
    }
    const spans: Spans = { starts: [], ends: [] };
    const tagRe = /<[a-z][a-z0-9]*\s/gi;
    let tagMatch;
    while ((tagMatch = tagRe.exec(this.body)) !== null) {
      const tagEnd = this.startTagEnd(tagMatch.index);
      if (tagEnd === -1) {
        continue;
      }
      ResponseBodyPayloadGenerator.pushSpan(spans, tagMatch.index, tagEnd + 1);
    }
    this.tagSpanCache = spans;
    return spans;
  }

  // Each on*= attribute value region: up to the next ">" (exclusive) after the value's
  // closing quote, as a ">" in the handler's own JS ("i => f(i)") does not end the tag;
  // else 500 chars. A marker counts when it starts here (a breaker in it ends the value).
  private handlerSpans(): Spans {
    if (this.handlerSpanCache) {
      return this.handlerSpanCache;
    }
    const spans: Spans = { starts: [], ends: [] };
    const regex = /\bon[a-z]+\s*=\s*/gi;
    let match;
    while ((match = regex.exec(this.body)) !== null) {
      const start = match.index + match[0].length;
      const quote = this.body[start];
      const close =
        quote === CHAR.DOUBLE_QUOTE || quote === CHAR.SINGLE_QUOTE
          ? this.body.indexOf(quote, start + 1)
          : start;
      const tagEnd = close === -1 ? -1 : this.body.indexOf(">", close);
      ResponseBodyPayloadGenerator.pushSpan(
        spans,
        start,
        tagEnd === -1 ? start + HANDLER_SPAN_FALLBACK : tagEnd,
      );
    }
    this.handlerSpanCache = spans;
    return spans;
  }

  // spansContain reads the last region starting at or before an offset, so ends must not
  // decrease: a region nested in an earlier one (a tag inside a srcdoc value) keeps its end.
  private static pushSpan(spans: Spans, start: number, end: number): void {
    const prev = spans.ends[spans.ends.length - 1];
    spans.starts.push(start);
    spans.ends.push(prev !== undefined && prev > end ? prev : end);
  }

  // Offset of the ">" ending the start tag that `from` lies in, or -1. As in the browser, a
  // quote right after "=" opens a value that a ">" inside does not end. Jumps with indexOf
  // (a per-char loop is slow in QuickJS), looks for the next ">" again only once a quoted
  // value has passed it, and gives up after more values than a real tag has, so a "<x "
  // match inside a long script costs about what one indexOf(">") did.
  private startTagEnd(from: number): number {
    const body = this.body;
    let gtIndex = body.indexOf(">", from);
    let i = from;
    for (
      let values = 0;
      gtIndex !== -1 && values < ResponseBodyPayloadGenerator.MAX_TAG_VALUES;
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

  private static readonly MAX_TAG_VALUES = 64;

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
  private static readonly NEVER_TEXT = ["SCRIPT", "STYLE"];

  // True when every occurrence of the marker follows an opening <plaintext>: browsers treat
  // the rest of the document as text from there on (the element has no end tag), while
  // node-html-parser drops the element and reports that text as ordinary flow text.
  private onlyAfterPlaintext(marker: string): boolean {
    const bodyLC = this.bodyLower();
    const open = bodyLC.search(/<plaintext[\s/>]/);
    if (open === -1) {
      return false;
    }
    const first = bodyLC.indexOf(marker.toLowerCase());
    return first !== -1 && first > open;
  }

  private containsTextOutsideTags(
    marker: string,
    exclude: string[] = ["SCRIPT", "STYLE"],
  ): boolean {
    if (exclude.includes(TAG.PLAINTEXT) && this.onlyAfterPlaintext(marker)) {
      return false;
    }
    const skip = new Set([...exclude, ...ResponseBodyPayloadGenerator.NEVER_TEXT]);
    if (this.textNodeHolds(marker, skip)) {
      return true;
    }
    return this.body.includes(marker) && !this.noTextOccurrence(marker, Array.from(skip));
  }

  private textNodeHolds(marker: string, skip: ReadonlySet<string>): boolean {
    for (const { raw, tag } of this.textNodes()) {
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
  private noTextOccurrence(marker: string, exclude: string[]): boolean {
    const bodyLC = this.bodyLower();
    const markerLC = marker.toLowerCase();
    // Lowercasing can change length for some non-ASCII chars; only then are bodyLC
    // offsets unusable as body offsets for the attribute-value check.
    const shouldCheckAttrValue = marker.includes(CHAR.LT) && bodyLC.length === this.body.length;
    let pos = bodyLC.indexOf(markerLC);
    while (pos !== -1) {
      const where = shouldCheckAttrValue ? this.tagPositionAt(pos) : "text";
      const isInAttrValue = where === "quoted" || where === "unquoted";
      const isInComment = bodyLC.lastIndexOf("<!--", pos) > bodyLC.lastIndexOf("-->", pos);
      const isElsewhere = isInAttrValue || isInComment || this.insideElement(bodyLC, pos, exclude);
      if (!isElsewhere) {
        return false;
      }
      pos = bodyLC.indexOf(markerLC, pos + 1);
    }
    return true;
  }

  private insideElement(bodyLC: string, pos: number, tags: string[]): boolean {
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

  private uniq<T>(items: T[]): T[] {
    return Array.from(new Set(items));
  }

  private isJsExecutableScriptType(scriptType?: string | null): boolean {
    if (!scriptType) {
      return true;
    } // no type => JS by default
    const value = scriptType.toLowerCase().trim();
    return JS_SCRIPT_TYPES.has(value);
  }

  // A script element the browser never runs and that no other context covers (not JS,
  // import map or JSON): its content is inert data until a "</script" ends it.
  private isDataBlockScriptType(type?: string): boolean {
    if (this.isJsExecutableScriptType(type)) {
      return false;
    }
    const value = (type || "").toLowerCase().trim();
    return value !== IMPORTMAP_TYPE && !/(?:application|text)\/(?:json|ld\+json)/.test(value);
  }

  // How a javascript: URL in this element/attribute runs (docs/reflection-gap-plan.md, Q3):
  // on load ("auto"), after one click or submit ("click"), or from a link with no content
  // that a user can hardly click ("clickHidden"). undefined: the attribute never runs it.
  private schemeExecClass(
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
    if ((tag === TAG.ANIMATE || tag === TAG.SET) && ["values", "to", "from"].includes(attr)) {
      return ResponseBodyPayloadGenerator.animatesHref(element) ? "click" : undefined;
    }
    return this.linkSchemeClass(element, tag, attr);
  }

  private static loadsOnRender(tag: string, attr: string): boolean {
    return (
      ((tag === TAG.IFRAME || tag === TAG.FRAME || tag === TAG.EMBED) && attr === ATTR.SRC) ||
      (tag === TAG.OBJECT && attr === ATTR.DATA)
    );
  }

  private static submitsTo(tag: string, attr: string): boolean {
    return (
      (tag === TAG.FORM && attr === ATTR.ACTION) ||
      ((tag === TAG.BUTTON || tag === TAG.INPUT) && attr === ATTR.FORMACTION)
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
    if (!(
      (tag === TAG.A || tag === TAG.AREA) &&
      (attr === ATTR.HREF || attr === ATTR.XLINK_HREF)
    )) {
      return undefined;
    }
    return tag === "A" && this.isBlankLink(element) ? "clickHidden" : "click";
  }

  private isBlankLink(element: HTMLElement): boolean {
    const text = this.textOf(element);
    return (
      (typeof text === "string" ? text : "").trim().length === 0 &&
      !element.childNodes.some((child) => child.nodeType === NodeType.ELEMENT_NODE)
    );
  }

  // Flags a reflection that starts a URL attribute able to run javascript:, for the scheme
  // ladder in probeRunner. A value behind any prefix ("/path?x=VAL") cannot set the scheme.
  private noteSchemeTarget(
    element: HTMLElement,
    attr: string,
    beforeRef: string,
    contextSet: Set<string>,
  ): void {
    if (beforeRef.trim().length > 0) {
      return;
    }
    const cls = this.schemeExecClass(element, attr);
    if (cls) {
      contextSet.add("schemeTarget:" + cls);
    }
  }

  // True when an element attribute that can run a javascript: URL begins (as a browser
  // reads it) with javascript: right before the marker.
  public schemeExecutesAt(marker: string): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string") {
          continue;
        }
        const idx = value.indexOf(marker);
        if (idx < 0 || !this.schemeExecClass(element, name.toLowerCase())) {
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
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string" || !value.includes(marker)) {
          continue;
        }
        const lower = name.toLowerCase();
        const sink = this.urlSinkOf(element, lower);
        if (sink) {
          out.push({ url: this.urlCarrying(element, lower, value, marker), sink });
        }
      }
    }
    return out;
  }

  // The single URL inside an attribute value that holds the marker: the url= part of a meta
  // refresh, one srcset candidate, one ping entry, else the whole value.
  private urlCarrying(element: HTMLElement, attr: string, value: string, marker: string): string {
    if ((element.rawTagName || "").toUpperCase() === TAG.META) {
      return ResponseBodyPayloadGenerator.refreshUrl(value);
    }
    if (attr === ATTR.SRCSET || attr === ATTR.PING) {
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
  private urlSinkOf(element: HTMLElement, attr: string): UrlSink | undefined {
    const tag = (element.rawTagName || "").toUpperCase();
    if (["srcset", "poster", "ping", "background", "lowsrc"].includes(attr)) {
      return "media";
    }
    if (tag === TAG.META && attr === ATTR.CONTENT) {
      return ResponseBodyPayloadGenerator.metaUrlSink(element);
    }
    if (attr === ATTR.SRC) {
      return this.srcSink(tag);
    }
    if (tag === TAG.OBJECT && attr === ATTR.DATA) {
      return "frame";
    }
    return this.formOrLinkSink(element, tag, attr);
  }

  private static metaUrlSink(element: HTMLElement): UrlSink | undefined {
    const equiv = (element.getAttribute(ATTR.HTTP_EQUIV) ?? "").toLowerCase();
    return equiv === HTTP_EQUIV_REFRESH ? "meta-refresh" : undefined;
  }

  private formOrLinkSink(element: HTMLElement, tag: string, attr: string): UrlSink | undefined {
    if (tag === TAG.FORM && attr === ATTR.ACTION) {
      return this.formSink(element);
    }
    if ((tag === TAG.BUTTON || tag === TAG.INPUT) && attr === ATTR.FORMACTION) {
      return this.formSink(this.enclosingForm(element));
    }
    if (attr === ATTR.HREF || attr === ATTR.XLINK_HREF) {
      return this.hrefSink(element, tag);
    }
    return undefined;
  }

  private srcSink(tag: string): UrlSink | undefined {
    if (tag === TAG.SCRIPT) {
      return "script";
    }
    if (tag === TAG.IFRAME || tag === TAG.FRAME || tag === TAG.EMBED) {
      return "frame";
    }
    if (["IMG", "VIDEO", "AUDIO", "SOURCE", "TRACK", "INPUT"].includes(tag)) {
      return "media";
    }
    return undefined;
  }

  private hrefSink(element: HTMLElement, tag: string): UrlSink | undefined {
    if (tag === TAG.SCRIPT) {
      return "script";
    }
    if (tag === TAG.A || tag === TAG.AREA) {
      return "link";
    }
    if (tag === TAG.IMAGE || tag === TAG.USE) {
      return "media";
    }
    if (tag === TAG.BASE) {
      return this.baseHrefSink();
    }
    return tag === TAG.LINK ? ResponseBodyPayloadGenerator.linkHrefSink(element) : undefined;
  }

  private baseHrefSink(): UrlSink {
    return this.hasRelativeScript() ? "base-script" : "base";
  }

  private static linkHrefSink(element: HTMLElement): UrlSink | undefined {
    const rel = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    if (rel.includes(LINK_REL.MODULEPRELOAD)) {
      return "script";
    }
    if (rel.includes(LINK_REL.STYLESHEET) || rel.includes(LINK_REL.IMPORT)) {
      return "stylesheet";
    }
    const fetched = ["icon", "apple-touch-icon", "manifest", "preload", "prefetch"];
    return rel.some((token) => fetched.includes(token)) ? "media" : undefined;
  }

  // A <base> host takes over every script whose src is relative.
  private hasRelativeScript(): boolean {
    return this.select("script").some((script) => {
      const src = script.getAttribute("src");
      return (
        typeof src === "string" &&
        src.trim().length > 0 &&
        !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src.trim())
      );
    });
  }

  private enclosingForm(element: HTMLElement): HTMLElement | undefined {
    for (let node = element.parentNode; node; node = node.parentNode) {
      if ((node.rawTagName || "").toUpperCase() === TAG.FORM) {
        return node;
      }
    }
    return undefined;
  }

  // A form that posts a password or a token-like hidden field sends secrets to the host.
  private formSink(form: HTMLElement | undefined): UrlSink {
    const inputs: HTMLElement[] = form?.querySelectorAll("input") ?? [];
    const isSensitive = inputs.some((i) => {
      const type = (i.getAttribute("type") ?? "").toLowerCase();
      if (type === INPUT_TYPE.PASSWORD) {
        return true;
      }
      const name = i.getAttribute("name") ?? i.getAttribute("id") ?? "";
      return (
        type === INPUT_TYPE.HIDDEN && /csrf|xsrf|token|nonce|auth|session|secret|key/i.test(name)
      );
    });
    return isSensitive ? "form-sensitive" : "form";
  }

  private markerInDataBlockScript(marker: string): boolean {
    const markerLC = marker.toLowerCase();
    for (const element of this.select("script")) {
      if (!this.isDataBlockScriptType(element.getAttribute("type") || "")) {
        continue;
      }
      const src: string = typeof element.rawText === "string" ? element.rawText : "";
      if (this.lowercase(src).includes(markerLC)) {
        return true;
      }
    }
    return false;
  }

  private namePositionAt(pos: number): "tagName" | "attrNameStart" | "attrNamePartial" | undefined {
    return this.tagPositions().namePositionAt(pos);
  }

  private handleNamePositions(
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    const bodyLC = this.bodyLower();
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
      const where = this.namePositionAt(pos);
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
  // anywhere when the value reflects only in name positions (see handleNamePositions).
  private markerInNamePosition(
    marker: string,
    kind: "tagName" | "attributeName",
    isNameOnly: boolean,
  ): boolean {
    if (isNameOnly) {
      return this.body.includes(marker);
    }
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      const where = this.namePositionAt(pos);
      if (kind === "tagName" ? where === "tagName" : where !== undefined && where !== "tagName") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  private variantsOf(value: string): string[] {
    const urlDec = safeDecodeURIComponent(value);
    const htmlDec = decodeHtmlEntities(urlDec);
    const jsDec = decodeJsEscapes(urlDec);
    const htmlJsDec = decodeJsEscapes(htmlDec);
    return this.uniq([value, urlDec, htmlDec, jsDec, htmlJsDec]);
  }

  /**
   * Escape a string so it can be safely embedded as a literal inside a RegExp pattern.
   */
  private static escapeRegexLiteral(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private getRawAttrDetail(element: HTMLElement, name: string): RawAttrDetail | null {
    let byName = this.rawAttrCache.get(element);
    if (!byName) {
      byName = new Map();
      this.rawAttrCache.set(element, byName);
    }
    let detail = byName.get(name);
    if (detail === undefined) {
      detail = this.parseRawAttrDetail(element, name);
      byName.set(name, detail);
    }
    return detail;
  }

  private parseRawAttrDetail(element: HTMLElement, name: string): RawAttrDetail | null {
    const raw: string | undefined = element.rawAttrs;
    if (!raw) {
      return null;
    }
    let regex = this.rawAttrRegexes.get(name);
    if (!regex) {
      regex = new RegExp(
        `(?:^|\\s)${ResponseBodyPayloadGenerator.escapeRegexLiteral(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "i",
      );
      this.rawAttrRegexes.set(name, regex);
    }
    const found = regex.exec(raw);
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
  private getQuoteInfo(text: string, value: string): string[] {
    const res = new Set<string>();
    const table = this.quoteOpenTable(text);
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
    for (const node of this.nodes()) {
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
    if (parentTag === TAG.SCRIPT || parentTag === TAG.STYLE) {
      return;
    }
    const text = this.textOf(node);
    if (typeof text === "string" && text.includes(probe.p)) {
      hits.push({
        where: "text",
        name: "",
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, text),
        ...this.templateScope(parent),
      });
    }
  }

  private addTemplateElementHits(node: Node, probe: TemplateProbe, hits: TemplateHit[]): void {
    if (!isElementNode(node)) {
      return;
    }
    const tag = node.rawTagName.toUpperCase();
    if (tag === TAG.SCRIPT) {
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
    if (this.isDataBlockScriptType(type) && raw.includes(probe.p)) {
      hits.push({
        where: "script",
        name: type,
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, raw),
        ...this.templateScope(element),
      });
    }
  }

  private addTemplateAttrHits(node: HTMLElement, probe: TemplateProbe, hits: TemplateHit[]): void {
    const rawAttrs: unknown = node.rawAttrs;
    if (
      typeof rawAttrs === "string" &&
      !rawAttrs.includes(probe.p) &&
      !rawAttrs.includes(CHAR.AMP)
    ) {
      return;
    }
    const attrs: Record<string, string> = this.attrsOf(node);
    for (const name in attrs) {
      const value = attrs[name];
      if (typeof value !== "string" || !value.includes(probe.p)) {
        continue;
      }
      hits.push({
        where: "attr",
        name: name.toLowerCase(),
        ...ResponseBodyPayloadGenerator.templateEvidence(probe, value),
        ...this.templateScope(node),
      });
    }
  }

  // Framework scope roots on `el` and its ancestors, and Bootstrap's data-html on `el`.
  // A ng-non-bindable or v-pre on the way up turns interpolation off below it.
  private templateScope(element: HTMLElement | null): {
    scopes: TemplateHit["scopes"];
    dataHtml: boolean;
  } {
    const scopes = this.scopeChain(element);
    if (scopes === null) {
      return { scopes: [], dataHtml: false };
    }
    const isHtml = ["data-html", "data-bs-html"].some(
      (attrName) => (element?.getAttribute(attrName) ?? "").toLowerCase() === TRUE_VALUE,
    );
    return { scopes: [...scopes], dataHtml: isHtml };
  }

  // Scope roots on `el` and its ancestors, nearest first, or null when a ng-non-bindable or
  // v-pre on the way up turns interpolation off. Cached per element: a probe that lands
  // hundreds of times would otherwise walk the same ancestors for every hit.
  private scopeChain(element: HTMLElement | null): TemplateHit["scopes"] | null {
    const path: HTMLElement[] = [];
    let above: TemplateHit["scopes"] | null = [];
    for (let node = element; node && node.rawTagName; node = node.parentNode) {
      const cached = this.scopeChainCache.get(node);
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
      this.scopeChainCache.set(node, above);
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
    const srcs = this.select("script").map((script) =>
      (script.getAttribute("src") ?? "").toLowerCase(),
    );
    const inline = this.executableScriptTexts().join("\n");
    return {
      vue:
        srcs.some((srcUrl) => /(?:^|[/@.-])vue(?:[@./-]|$)/.test(srcUrl)) ||
        /\b(?:Vue\.createApp|new Vue)\b/.test(inline),
      htmx: srcs.some((srcUrl) => srcUrl.includes(LIBRARY_MARKER.HTMX)),
      knockout:
        srcs.some((srcUrl) => srcUrl.includes(LIBRARY_MARKER.KNOCKOUT)) ||
        inline.includes(LIBRARY_MARKER.KNOCKOUT_INLINE),
    };
  }

  // Source text of every inline script the browser runs.
  public executableScriptTexts(): string[] {
    return this.execScripts().map((element) =>
      typeof element.rawText === "string" ? element.rawText : "",
    );
  }

  isInScriptOutsideString(needle: string): boolean {
    for (const element of this.execScripts()) {
      const src = sourceOf(element);
      if (!src) {
        continue;
      }
      let pos = -1;
      while ((pos = src.indexOf(needle, pos + 1)) !== -1) {
        if (!this.isInsideJsQuotedStringAt(src, pos)) {
          return true;
        }
      }
    }
    return false;
  }

  private isInsideJsQuotedStringAt(src: string, idxStart: number): boolean {
    return this.jsQuoteOpenAt(src, idxStart).quote !== null;
  }

  // Delimiter of the JS string enclosing src[idxStart] and the index of its opening quote
  // (null / -1 in code position).
  private jsQuoteOpenAt(
    src: string,
    idxStart: number,
  ): { quote: '"' | "'" | "`" | null; open: number } {
    const open = this.quoteOpenTable(src)[Math.max(0, Math.min(idxStart, src.length))] ?? -1;
    return { quote: open === -1 ? null : (src[open] as '"' | "'" | "`"), open };
  }
  // For a value reflected in JS run from an attribute, what traps it: the delimiter of the
  // enclosing string literal (onclick="f('VAL')"), or a // line comment; null in code
  // position. When the value reflects in several spots, a code-position occurrence wins
  // (null): that one is directly executable, as is a mix of traps. Only " and ' are
  // reported -- a template literal (`) has ${} code holes, so its chars are not trapped.
  private jsTrapOf(src: string, reflectedValue: string): '"' | "'" | "comment" | null {
    let trap: '"' | "'" | "comment" | null = null;
    let pos = src.indexOf(reflectedValue);
    while (pos !== -1) {
      const here = this.inJsLineComment(src, pos) ? "comment" : this.jsQuoteOpenAt(src, pos).quote;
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
  private inJsLineComment(src: string, idx: number): boolean {
    const lineStart = Math.max(src.lastIndexOf("\n", idx - 1), src.lastIndexOf("\r", idx - 1)) + 1;
    let pos = src.indexOf("//", lineStart);
    while (pos !== -1 && pos < idx) {
      if (this.jsQuoteOpenAt(src, pos).quote === null) {
        return true;
      }
      pos = src.indexOf("//", pos + 1);
    }
    return false;
  }

  // Flags where a value sits in JS run from an attribute, for runProbes to drop the chars
  // trapped there: a // comment (only a line break ends it, so "\n" is probed) or a string
  // (only its delimiter ends it). The attribute's own breaker still ends the attribute.
  private flagJsTrap(
    src: string,
    kind: "eventHandler" | "jsUri",
    attrBreaker: string,
    hit: Pick<AttrHit, "reflectedValue" | "payloadSet" | "contextSet">,
  ): void {
    const { payloadSet, contextSet } = hit;
    const trap = this.jsTrapOf(src, hit.reflectedValue);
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
  private static jsUriSource(decodedAttr: string): string {
    return ResponseBodyPayloadGenerator.percentDecoded(
      decodedAttr.replace(/[\t\n\r]/g, "").replace(/^\s*javascript\s*:/i, ""),
    );
  }

  // The document a data: URL holds: the entity-decoded value after the first comma, with
  // tabs and line breaks removed, then percent-decoded. Empty for base64 data, which no
  // probe char reaches as written.
  private static dataUriContent(decodedAttr: string): string {
    const url = decodedAttr.replace(/[\t\n\r]/g, "");
    const comma = url.indexOf(",");
    if (comma === -1 || /;\s*base64\s*$/i.test(url.slice(0, comma))) {
      return "";
    }
    return ResponseBodyPayloadGenerator.percentDecoded(url.slice(comma + 1));
  }

  // Percent-decoded as a browser does it: an invalid escape stays as written.
  private static percentDecoded(text: string): string {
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
    let hasSeenInert = false;
    for (const element of this.execScripts()) {
      const src: string = typeof element.rawText === "string" ? element.rawText : "";
      let pos = src.indexOf(marker);
      while (pos !== -1) {
        const { quote: enclosing, open } = this.jsQuoteOpenAt(src, pos + prefix.length);
        if (
          enclosing === null ||
          enclosing === quote ||
          !ResponseBodyPayloadGenerator.openedBeforeBatch(src, batchStartPrefix, pos, open)
        ) {
          return false;
        }
        hasSeenInert = true;
        pos = src.indexOf(marker, pos + 1);
      }
    }
    return hasSeenInert;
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

  private isPayloadInSpecifiedContext(
    tagName: string,
    marker: string,
    isInQuote: boolean,
  ): boolean {
    const lower = tagName.toLowerCase();
    const nodes: HTMLElement[] =
      lower === LOWER_TAG.SCRIPT ? this.execScripts() : this.select(tagName);
    const variants = ResponseBodyPayloadGenerator.escapedVariants(marker);
    for (const element of nodes) {
      const src = sourceOf(element);
      if (!src) {
        continue;
      }
      if (isInQuote) {
        if (this.variantInJsString(src, variants)) {
          return true;
        }
      } else if (this.variantInElement(element, src, variants, lower === LOWER_TAG.TEMPLATE)) {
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
      for (let depth = 0; depth <= MAX_BACKSLASH_DEPTH; depth++) {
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
    const srcLC = this.lowercase(src);
    for (const cand of variants) {
      const candLC = cand.toLowerCase();
      let pos = -1,
        tries = 0;
      while ((pos = srcLC.indexOf(candLC, pos + 1)) !== -1) {
        tries++;
        if (this.isInsideJsQuotedStringAt(src, pos)) {
          return true;
        }
        if (tries > MAX_VARIANT_TRIES) {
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
    if (ResponseBodyPayloadGenerator.holdsVariant(this.lowercase(src), variants)) {
      return true;
    }
    return (
      isTemplate && ResponseBodyPayloadGenerator.holdsVariant(this.innerLower(element), variants)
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

  private innerLower(element: HTMLElement): string {
    let inner = this.innerLowerCache.get(element);
    if (inner === undefined) {
      inner = typeof element.innerHTML === "string" ? element.innerHTML.toLowerCase() : "";
      this.innerLowerCache.set(element, inner);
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
    this.detectAttributeQuotePayload(probe);
    this.detectJsInQuote(probe);
    this.detectCssInQuote(probe);
    this.detectSlashSpaceGt(probe);
    this.detectLessThanPayload(context, prefix, payload, suffix, res);
    this.detectBackslashOrEmpty(context, prefix, payload, suffix, res);
    this.detectSpecializedPayload(context, prefix, payload, suffix, res);
    this.detectNamePosition(context, prefix + payload + suffix, payload, res);
    return res;
  }

  // Includes the "" (alphanumeric) payload: a letters-only name reflection is confirmed
  // too, it just cannot break out.
  private detectNamePosition(
    ctx: { context: string[] },
    marker: string,
    payload: string,
    out: Array<{ char: string; context: string }>,
  ): void {
    const isNameOnly = ctx.context.includes(CONTEXT_NAME.NAME_POSITION_ONLY);
    for (const kind of ["tagName", "attributeName"] as const) {
      if (ctx.context.includes(kind) && this.markerInNamePosition(marker, kind, isNameOnly)) {
        out.push({ char: payload, context: kind });
      }
    }
  }

  // The quote of an attribute value that ends right after `prefix`: the char after the
  // prefix closed the value. Undefined when no quoted value ends there.
  public quoteEndingAttrAt(prefix: string): string | undefined {
    for (const element of this.elsMaybeHolding(prefix)) {
      for (const name in this.attrsOf(element)) {
        const raw = this.getRawAttrDetail(element, name);
        if (raw?.quote && raw.value.endsWith(prefix)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  // ------- detect() helper breakdown -------
  private detectAttributeQuotePayload(probe: DetectProbe) {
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
      (payload === CHAR.DOUBLE_QUOTE || payload === CHAR.SINGLE_QUOTE)
    )) {
      return;
    }
    sdk.console.log(`[Reflector++] checking [${payload}] is reflected in quoted attribute`);
    const marker = probe.prefix + payload + probe.suffix;
    for (const element of this.elsMaybeHolding(marker)) {
      if (this.quotedAttrHolds(element, marker, probe)) {
        return;
      }
    }
    // A quote that broke out ends the value early, so no attribute holds the marker: it
    // stands in the tag's markup. A raw copy in text elsewhere breaks nothing.
    if (this.inTagMarkup(marker)) {
      out.push({ char: payload, context: "attributeInQuote" });
    }
  }

  // Whether a raw attribute value of `el` holds the marker; reports an enclosing-quote
  // breakout there, and each decoded-only copy in an attribute before it.
  private quotedAttrHolds(element: HTMLElement, marker: string, probe: DetectProbe): boolean {
    const { sdk, payload, out } = probe;
    const attrs: Record<string, string> = this.attrsOf(element);
    for (const name in attrs) {
      const raw = this.getRawAttrDetail(element, name);
      if (!raw) {
        continue;
      }
      if (raw.value.includes(marker)) {
        // Only the ENCLOSING quote breaks out of the attribute; the other quote
        // reflects inertly inside the value and must not count as a breakout.
        if (payload === raw.quote) {
          sdk.console.log(
            `[Reflector++] found enclosing-quote [${payload}] breakout in quoted attribute`,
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
  private inTagMarkup(marker: string): boolean {
    for (
      let pos = this.body.indexOf(marker);
      pos !== -1;
      pos = this.body.indexOf(marker, pos + 1)
    ) {
      const ltIndex = this.body.lastIndexOf("<", pos);
      const isTagOpener = /[a-z/]/i.test(this.body[ltIndex + 1] ?? "");
      if (ltIndex > this.body.lastIndexOf(">", pos) && isTagOpener) {
        return true;
      }
    }
    return false;
  }

  private detectJsInQuote(probe: DetectProbe) {
    const { sdk, ctx, prefix, payload, suffix, out } = probe;
    if (!ctx.context.includes(CONTEXT_NAME.JS_IN_QUOTE)) {
      return;
    }
    const marker = prefix + payload + suffix;
    try {
      sdk.console.log(
        `[Reflector++][detect] jsInQuote check: payload=${JSON.stringify(payload)} prefix=${JSON.stringify(
          prefix,
        )} suffix=${JSON.stringify(suffix)} marker=${JSON.stringify(marker)}`,
      );
    } catch {
      // A failing logger must not stop detection.
    }
    const { literalCandidates, escapedCandidates } =
      ResponseBodyPayloadGenerator.jsQuoteCandidates(marker);
    const scriptSrcs = this.execScripts()
      .map((element) => sourceOf(element))
      .filter((src) => src.length > 0);
    const match = this.jsQuoteCandidateMatch(literalCandidates, escapedCandidates, scriptSrcs);
    const isLiteralMatch = match === "literal";
    const isEscapedMatch = match === "escaped";
    sdk.console.log(
      `[Reflector++][detect] jsInQuote literal=${String(isLiteralMatch)} escaped=${String(isEscapedMatch)}`,
    );
    if (isLiteralMatch) {
      out.push({ char: payload, context: "jsInQuote" });
    } else if (isEscapedMatch) {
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
      const srcLC = this.lowercase(src);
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
          if (this.isInsideJsQuotedStringAt(src, pos)) {
            return true;
          }
          if (++tries > MAX_CANDIDATE_TRIES) {
            break;
          }
        }
      }
    }
    return false;
  }

  private detectCssInQuote(probe: DetectProbe) {
    const { sdk, ctx, prefix, payload, suffix, out } = probe;
    if (!ctx.context.includes(CONTEXT_NAME.CSS_IN_QUOTE)) {
      return;
    }
    const marker = prefix + payload + suffix;
    sdk.console.log(
      `[Reflector++][detect] cssInQuote check: payload=${JSON.stringify(payload)} prefix=${JSON.stringify(
        prefix,
      )} suffix=${JSON.stringify(suffix)} marker=${JSON.stringify(marker)}`,
    );
    const isHit =
      this.isPayloadInSpecifiedContext("style", marker, true) ||
      this.isPayloadInSpecifiedContext("style", marker, false);
    sdk.console.log(`[Reflector++][detect] cssInQuote result=${String(isHit)}`);
    if (isHit) {
      out.push({ char: payload, context: "cssInQuote" });
    }
  }

  private detectSlashSpaceGt(probe: DetectProbe) {
    const { sdk, ctx, payload } = probe;
    if (!(payload === CHAR.SLASH || payload === CHAR.SPACE || payload === CHAR.GT)) {
      return;
    }
    sdk.console.log(`[Reflector++] checking [${payload}] is reflected`);
    const marker = probe.prefix + payload + probe.suffix;
    if (ctx.context.includes(CONTEXT_NAME.ATTRIBUTE_IN_QUOTE)) {
      this.detectSlashSpaceGtInAttr(probe, marker);
    }
    if (ctx.context.includes(CONTEXT_NAME.EVENT_HANDLER)) {
      this.detectSlashSpaceGtInHandler(probe, marker);
    }
    this.detectSlashSpaceGtInElement(probe, marker, "script", ["js", "jsInQuote"]);
    this.detectSlashSpaceGtInElement(probe, marker, "style", ["css", "cssInQuote"]);
    this.detectSlashSpaceGtInJson(probe, marker);
  }

  private detectSlashSpaceGtInAttr(probe: DetectProbe, marker: string): void {
    const { payload, out } = probe;
    probe.sdk.console.log(`[Reflector++] checking [${payload}] is reflected in quoted attribute`);
    if (this.markerInAnyAttr(marker)) {
      out.push({ char: payload, context: "attributeInQuote" });
    } else if (this.decodedAttrHolds(marker, false)) {
      out.push({ char: payload, context: "attributeEscaped" });
    }
  }

  private detectSlashSpaceGtInHandler(probe: DetectProbe, marker: string): void {
    const { payload, out } = probe;
    if (this.markerInEventHandler(marker, true) || this.markerInEventHandler(marker, false)) {
      out.push({ char: payload, context: "eventHandler" });
    } else if (this.decodedAttrHolds(marker, true)) {
      out.push({ char: payload, context: "eventHandlerEscaped" });
    }
  }

  private decodedAttrHolds(marker: string, isHandlerOnly: boolean): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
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
    const isInQuote = payload === CHAR.SLASH;
    if (this.isPayloadInSpecifiedContext(tagName, marker, isInQuote)) {
      out.push({ char: payload, context: isInQuote ? quoted : plain });
    }
  }

  private detectSlashSpaceGtInJson(probe: DetectProbe, marker: string): void {
    const { ctx, payload, out } = probe;
    if (
      !ctx.context.includes(CONTEXT_NAME.JSON_IN_QUOTE) &&
      !ctx.context.includes(CONTEXT_NAME.JSON)
    ) {
      return;
    }
    const isQuoted = ctx.context.includes(CONTEXT_NAME.JSON_IN_QUOTE);
    if (this.markerInJsonScriptBlock(marker, isQuoted)) {
      out.push({ char: payload, context: isQuoted ? "jsonInQuote" : "json" });
    }
  }

  private detectLessThanPayload(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (payload !== CHAR.LT) {
      return;
    }
    const markers = this.variantsOf(prefix + payload + suffix);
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
    const flowTextExclude = ["SCRIPT", "STYLE", ...ResponseBodyPayloadGenerator.RAWTEXT_ELEMENTS];
    return [
      {
        context: "js",
        isWanted: true,
        holds: (candidate) => this.isPayloadInSpecifiedContext("script", candidate, false),
      },
      {
        context: "css",
        isWanted: true,
        holds: (candidate) => this.isPayloadInSpecifiedContext("style", candidate, false),
      },
      {
        context: "srcdocHtmlInQuote",
        isWanted: contexts.includes(CONTEXT_NAME.SRCDOC_HTML_IN_QUOTE),
        holds: (candidate) => this.markerInSrcdoc(candidate, true),
      },
      {
        context: "srcdocHtml",
        isWanted: contexts.includes(CONTEXT_NAME.SRCDOC_HTML),
        holds: (candidate) => this.markerInSrcdoc(candidate, false),
      },
      {
        context: "templateHtml",
        isWanted: contexts.includes(CONTEXT_NAME.TEMPLATE_HTML),
        holds: (candidate) =>
          this.isPayloadInSpecifiedContext("template", candidate, false) ||
          this.markerInTemplateRaw(candidate),
      },
      {
        context: "jsonInQuote",
        isWanted: contexts.includes(CONTEXT_NAME.JSON_IN_QUOTE),
        holds: (candidate) => this.markerInJsonScriptBlock(candidate, true),
      },
      {
        context: "json",
        isWanted:
          contexts.includes(CONTEXT_NAME.JSON) && !contexts.includes(CONTEXT_NAME.JSON_IN_QUOTE),
        holds: (candidate) => this.markerInJsonScriptBlock(candidate, false),
      },
      {
        context: "rawtextElement",
        isWanted: contexts.includes(CONTEXT_NAME.RAWTEXT_ELEMENT),
        holds: (candidate) => this.containsTextOutsideTags(candidate, []),
      },
      {
        context: "svgContext",
        isWanted: contexts.includes(CONTEXT_NAME.SVG_CONTEXT),
        holds: (candidate) => this.containsTextOutsideTags(candidate, []),
      },
      {
        context: "mathContext",
        isWanted: contexts.includes(CONTEXT_NAME.MATH_CONTEXT),
        holds: (candidate) => this.containsTextOutsideTags(candidate, []),
      },
      {
        context: "htmlComment",
        isWanted: contexts.includes(CONTEXT_NAME.HTML_COMMENT),
        holds: (candidate) => this.markerInComment(candidate),
      },
      {
        context: "html",
        isWanted: true,
        holds: (candidate) => this.containsTextOutsideTags(candidate, flowTextExclude),
      },
    ];
  }

  private detectBackslashOrEmpty(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (!(payload === CHAR.BACKSLASH || payload.length === 0)) {
      return;
    }
    const marker = prefix + payload + suffix;
    const hasJsInQuote = ResponseBodyPayloadGenerator.hasJsInQuote(out);
    for (const [context, isIn] of this.backslashRules(marker, hasJsInQuote)) {
      if (ctx.context.includes(context) && isIn()) {
        out.push({ char: payload, context });
        return;
      }
    }
  }

  private static hasJsInQuote(out: Array<{ char: string; context: string }>): boolean {
    return out.some(
      (result) =>
        result.context === CONTEXT_NAME.JS_IN_QUOTE ||
        result.context === CONTEXT_NAME.JS_IN_QUOTE_ESCAPED,
    );
  }

  // In order: the first context the marker is found in is the only one reported.
  private backslashRules(marker: string, hasJsInQuote: boolean): Array<[string, () => boolean]> {
    return [
      [
        "jsInQuote",
        () =>
          !hasJsInQuote &&
          (this.isPayloadInSpecifiedContext("script", marker, true) ||
            this.isPayloadInSpecifiedContext("script", marker, false)),
      ],
      ["js", () => this.isPayloadInSpecifiedContext("script", marker, false)],
      [
        "cssInQuote",
        () =>
          this.isPayloadInSpecifiedContext("style", marker, true) ||
          this.isPayloadInSpecifiedContext("style", marker, false),
      ],
      ["css", () => this.isPayloadInSpecifiedContext("style", marker, false)],
      ["eventHandlerAttrInQuote", () => this.markerInEventHandler(marker, true)],
      ["eventHandlerAttr", () => this.markerInEventHandler(marker, false)],
      ["urlAttrInQuote", () => this.markerInUrlAttr(marker)],
      ["urlAttr", () => this.markerInUrlAttr(marker)],
      ["cssUrl", () => this.markerInCssUrl(marker)],
      ["styleAttrInQuote", () => this.markerInStyleAttr(marker)],
      ["styleAttr", () => this.markerInStyleAttr(marker)],
      ["srcsetUrlInQuote", () => this.markerInSrcsetAttr(marker)],
      ["srcsetUrl", () => this.markerInSrcsetAttr(marker)],
      ["metaRefresh", () => this.markerInMetaRefresh(marker)],
      ["srcdocHtmlInQuote", () => this.markerInSrcdoc(marker, true)],
      ["srcdocHtml", () => this.markerInSrcdoc(marker, false)],
      ["jsTemplateLiteral", () => this.isPayloadInSpecifiedContext("script", marker, true)],
      ["importMapString", () => this.markerInImportMap(marker, true)],
      ["importMap", () => this.markerInImportMap(marker, false)],
      ["jsonInQuote", () => this.markerInJsonScriptBlock(marker, true)],
      ["json", () => this.markerInJsonScriptBlock(marker, false)],
      ["attributeInQuote", () => this.markerInAnyAttr(marker)],
      ["attribute", () => this.markerInAnyAttr(marker)],
      ["rawtextElement", () => this.containsTextOutsideTags(marker, [])],
      ["svgContext", () => this.containsTextOutsideTags(marker, [])],
      ["mathContext", () => this.containsTextOutsideTags(marker, [])],
      ["html", () => this.containsTextOutsideTags(marker)],
      ["htmlComment", () => this.markerInComment(marker)],
      [
        "templateHtml",
        () =>
          this.isPayloadInSpecifiedContext("template", marker, false) ||
          this.markerInTemplateRaw(marker),
      ],
    ];
  }

  private detectSpecializedPayload(
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ): void {
    if (payload === CHAR.BACKSLASH || payload.length === 0) {
      return;
    }
    const marker = prefix + payload + suffix;
    const probe: SpecializedProbe = { contexts: ctx.context, prefix, payload, marker, out };
    ResponseBodyPayloadGenerator.pushSpecialized(probe, this.styleRules(probe));
    this.pushUrlValueContext(probe, {
      inQuote: "srcsetUrlInQuote",
      plain: "srcsetUrl",
      chars: new Set(['"', "'", "/", ",", " "]),
      isIn: () => this.markerInSrcsetAttr(marker),
    });
    ResponseBodyPayloadGenerator.pushSpecialized(probe, this.embeddedRules(probe));
    this.pushUrlValueContext(probe, {
      inQuote: "urlAttrInQuote",
      plain: "urlAttr",
      chars: new Set([":", "//", "?", "#", "&", "=", "'", '"', " "]),
      isIn: () => this.markerInUrlAttr(marker),
    });
    ResponseBodyPayloadGenerator.pushSpecialized(probe, this.markupRules(probe));
    ResponseBodyPayloadGenerator.pushSpecialized(probe, this.codeRules(probe));
  }

  private static pushSpecialized(probe: SpecializedProbe, rules: SpecializedRule[]): void {
    for (const rule of rules) {
      const isCharTried = rule.chars?.has(probe.payload) ?? true;
      if (probe.contexts.includes(rule.context) && isCharTried && rule.isIn()) {
        probe.out.push({ char: probe.payload, context: rule.context });
      }
    }
  }

  // Outside `chars`, only a ">" ending an unquoted value counts, and it is reported unquoted.
  private pushUrlValueContext(probe: SpecializedProbe, rule: UrlValueRule): void {
    const { contexts, payload, marker } = probe;
    if (!contexts.includes(rule.inQuote) && !contexts.includes(rule.plain)) {
      return;
    }
    const isIn = rule.chars.has(payload)
      ? rule.isIn()
      : contexts.includes(rule.plain) && this.unquotedGtBreakout(payload, marker);
    if (isIn) {
      const context =
        contexts.includes(rule.inQuote) && payload !== CHAR.GT ? rule.inQuote : rule.plain;
      probe.out.push({ char: payload, context });
    }
  }

  private styleRules(probe: SpecializedProbe): SpecializedRule[] {
    const { payload, marker } = probe;
    const styleChars = new Set(["(", ")", ";", ":", "'", '"', " "]);
    return [
      {
        context: "cssUrl",
        chars: new Set([")", "(", "//", "http:", ";", "/", ":", " ", '"', "'"]),
        isIn: () => this.markerInCssUrl(marker),
      },
      {
        context: "styleAttrInQuote",
        chars: styleChars,
        isIn: () => this.markerInStyleAttr(marker, true),
      },
      {
        context: "styleAttr",
        isIn: () =>
          styleChars.has(payload)
            ? this.markerInStyleAttr(marker, true)
            : this.unquotedGtBreakout(payload, marker),
      },
    ];
  }

  private embeddedRules(probe: SpecializedProbe): SpecializedRule[] {
    const { prefix, payload, marker } = probe;
    const srcdocChars = new Set(["<", ">", '"', "'", "&", " "]);
    const jsonChars = new Set(['"', "'", ",", "}", "]", ":"]);
    const handlerChars = [";", '"', "'", "(", ")", "&", " ", "\n"];
    return [
      {
        context: "metaRefresh",
        chars: new Set(["/", "//", "http:", ";", ":", "?", "#", '"', "<", ">"]),
        isIn: () => this.markerInMetaRefresh(marker),
      },
      {
        context: "srcdocHtmlInQuote",
        chars: srcdocChars,
        isIn: () =>
          this.markerInSrcdoc(marker, true) || this.srcdocNestedQuoteEnds(prefix, payload, true),
      },
      {
        context: "srcdocHtml",
        chars: srcdocChars,
        isIn: () =>
          this.markerInSrcdoc(marker, false) || this.srcdocNestedQuoteEnds(prefix, payload, false),
      },
      {
        context: "jsonInQuote",
        chars: jsonChars,
        isIn: () => this.markerInJsonScriptBlock(marker, true),
      },
      {
        context: "json",
        chars: jsonChars,
        isIn: () => this.markerInJsonScriptBlock(marker, false),
      },
      {
        context: "eventHandlerAttrInQuote",
        chars: new Set(handlerChars),
        isIn: () => this.markerInEventHandler(marker, true, true),
      },
      // ">" ends an unquoted handler (and its tag), never a quoted one.
      {
        context: "eventHandlerAttr",
        chars: new Set([...handlerChars, ">"]),
        isIn: () => this.markerInEventHandler(marker, false, true),
      },
    ];
  }

  private markupRules(probe: SpecializedProbe): SpecializedRule[] {
    const { payload, marker } = probe;
    const htmlChars = [">", '"', "'", "/", ";", "&"];
    const svgChars = new Set(["<", ">", "/", '"', "'", ";"]);
    const rawtextChars = new Set([">", "/", '"', "'", ";"]);
    return [
      {
        context: "html",
        chars: new Set(htmlChars),
        isIn: () => this.containsTextOutsideTags(marker),
      },
      {
        context: "htmlBaseInjection",
        chars: new Set(["<", ...htmlChars]),
        isIn: () => this.containsTextOutsideTags(marker),
      },
      { context: "domClobber", isIn: () => this.markerInAnyAttr(marker) },
      {
        context: "htmlComment",
        chars: new Set([...htmlChars, "-"]),
        isIn: () => this.markerInComment(marker),
      },
      {
        context: "templateHtml",
        chars: new Set(htmlChars),
        isIn: () =>
          this.isPayloadInSpecifiedContext("template", marker, false) ||
          this.markerInTemplateRaw(marker),
      },
      {
        context: "attributeInQuote",
        chars: new Set(["<", ">", "'", '"', "&"]),
        isIn: () => this.markerInAnyAttr(marker),
      },
      {
        context: "attribute",
        chars: new Set([" ", '"', "'", ">", "<", ";", "="]),
        isIn: () =>
          (this.markerInAnyAttr(marker) || this.body.includes(marker)) &&
          !this.markerOnlyInQuotedAttrValues(marker),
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
        isIn: () => this.containsTextOutsideTags(marker, []),
      },
      {
        context: "mathContext",
        chars: svgChars,
        isIn: () => this.containsTextOutsideTags(marker, []),
      },
      {
        context: "scriptDataBlock",
        chars: new Set(["<", "/", ">"]),
        isIn: () => this.markerInDataBlockScript(marker),
      },
    ];
  }

  private codeRules(probe: SpecializedProbe): SpecializedRule[] {
    const { marker } = probe;
    const importMapChars = new Set(['"', "'", ",", "}", "]", ":", "\\", "<", "/"]);
    const jsChars = new Set(["<", ">", "/", ";", "'", '"', "`", "(", ")", "{", "}", "*"]);
    const cssChars = new Set(["<", ">", "/", ";", "(", ")", ":", "@"]);
    const hasJsInQuote = ResponseBodyPayloadGenerator.hasJsInQuote(probe.out);
    return [
      {
        context: "jsUri",
        chars: new Set(["(", ")", ";", "'", '"', "//", "\\", "\n"]),
        isIn: () => this.markerInJsUri(marker),
      },
      {
        context: "dataUri",
        chars: new Set(["/", ",", ";", "<", ">", "'", '"']),
        isIn: () => this.markerInDataUri(marker),
      },
      {
        context: "jsTemplateLiteral",
        chars: new Set(["$", "{", "}", "`", "\\", "<", ">", "/", ";", "(", ")", "*"]),
        isIn: () => this.isPayloadInSpecifiedContext("script", marker, true),
      },
      {
        context: "importMapString",
        chars: importMapChars,
        isIn: () => this.markerInImportMap(marker, true),
      },
      {
        context: "importMap",
        chars: importMapChars,
        isIn: () => this.markerInImportMap(marker, false),
      },
      {
        context: "jsInQuote",
        chars: jsChars,
        isIn: () => !hasJsInQuote && this.isPayloadInSpecifiedContext("script", marker, true),
      },
      {
        context: "js",
        chars: jsChars,
        isIn: () => this.isPayloadInSpecifiedContext("script", marker, false),
      },
      {
        context: "cssInQuote",
        chars: cssChars,
        isIn: () => this.isPayloadInSpecifiedContext("style", marker, true),
      },
      {
        context: "css",
        chars: cssChars,
        isIn: () => this.isPayloadInSpecifiedContext("style", marker, false),
      },
    ];
  }

  // With `decoded`, a marker in the entity-decoded handler value counts as well.
  private markerInEventHandler(marker: string, isQuoted: boolean, isDecoded = false): boolean {
    // The handler runs the entity-decoded value, so an encoded quote is live JS, and an
    // encoded line break ends a // comment. An encoded char cannot end the attribute,
    // and an encoded "&" starts no entity.
    const canMatchDecoded = isDecoded && !/[<>&]|[^\S\n]/.test(marker);
    for (const element of this.elsMaybeHolding(marker)) {
      if (this.handlerAttrHolds(element, marker, isQuoted, canMatchDecoded)) {
        return true;
      }
    }
    return ResponseBodyPayloadGenerator.spansContain(this.handlerSpans(), this.body, marker, true);
  }

  private handlerAttrHolds(
    element: HTMLElement,
    marker: string,
    isQuoted: boolean,
    canMatchDecoded: boolean,
  ): boolean {
    for (const [name, value] of Object.entries(this.attrsOf(element))) {
      if (!/^on/i.test(name)) {
        continue;
      }
      const raw = this.getRawAttrDetail(element, name);
      if (!raw || (raw.quote !== "") !== isQuoted) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (canMatchDecoded && this.decodedJsCharLive(value, marker, raw.quote)) {
        return true;
      }
    }
    return false;
  }

  // Whether a marker in the decoded JS of an attribute (a handler, a javascript: URL) carries
  // a live char. An encoded copy of the attribute's own quote cannot end the attribute: it
  // only acts where it ends the JS string around it (onclick="f(&quot;VAL&quot;)"), a string
  // the page opened before the probe.
  private decodedJsCharLive(decodedValue: string, marker: string, attrQuote: string): boolean {
    const pos = decodedValue.indexOf(marker);
    if (pos === -1) {
      return false;
    }
    if (attrQuote.length === 0 || !marker.includes(attrQuote)) {
      return true;
    }
    const { quote, open } = this.jsQuoteOpenAt(decodedValue, pos);
    if (quote !== attrQuote) {
      return false;
    }
    const probeAt = this.probeStart ? decodedValue.indexOf(this.probeStart) : -1;
    return probeAt === -1 || open < probeAt;
  }

  // Whether a marker acts in a javascript: URL: written raw in a URL attribute, or in the JS
  // the URL runs once the browser entity- and percent-decodes it. Encoded, the attribute's
  // own quote only ends a JS string.
  private markerInJsUri(marker: string): boolean {
    return this.markerInDecodedUrl(marker, /^\s*javascript\s*:/i, (attr, quote) =>
      this.decodedJsCharLive(ResponseBodyPayloadGenerator.jsUriSource(attr), marker, quote),
    );
  }

  // The JS each event handler and javascript: URL holding `marker` runs: the entity-decoded
  // handler value, or the URL's code once percent-decoded.
  public attributeJsSources(marker: string): string[] {
    const out: string[] = [];
    for (const element of this.elsMaybeHolding(marker)) {
      for (const [name, value] of Object.entries(this.attrsOf(element))) {
        if (/^on/i.test(name)) {
          out.push(value);
        } else if (
          this.urlAttrs.has(name.toLowerCase()) &&
          /^\s*javascript\s*:/i.test(value.replace(/[\t\n\r]/g, ""))
        ) {
          out.push(ResponseBodyPayloadGenerator.jsUriSource(value));
        }
      }
    }
    return out.filter((src) => src.includes(marker));
  }

  // Whether a marker acts in a data: URL: written raw in a URL attribute, or in the document
  // the URL holds once the browser entity- and percent-decodes it.
  private markerInDataUri(marker: string): boolean {
    return this.markerInDecodedUrl(marker, /^\s*data\s*:/i, (attr) =>
      ResponseBodyPayloadGenerator.dataUriContent(attr).includes(marker),
    );
  }

  // A marker raw in a URL attribute (a raw tab or line break is stripped by the URL parser),
  // or found by `liveIn` in the entity-decoded value of a URL attribute with `scheme`.
  private markerInDecodedUrl(
    marker: string,
    scheme: RegExp,
    liveIn: (decodedAttr: string, attrQuote: string) => boolean,
  ): boolean {
    const isRawLive = !/[\t\n\r]/.test(marker);
    for (const element of this.elsMaybeHolding(marker)) {
      if (this.urlAttrHolds(element, marker, isRawLive, { scheme, liveIn })) {
        return true;
      }
    }
    return isRawLive && this.markerInRawAttrFallback(marker);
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
    for (const [name, value] of Object.entries(this.attrsOf(element))) {
      if (!this.urlAttrs.has(name.toLowerCase())) {
        continue;
      }
      const raw = this.getRawAttrDetail(element, name);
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

  private markerInUrlAttr(marker: string): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
      for (const name in attrs) {
        if (!this.urlAttrs.has(name.toLowerCase())) {
          continue;
        }
        const raw = this.getRawAttrDetail(element, name);
        if (raw && raw.value.includes(marker)) {
          return true;
        }
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  // With `decoded`, a marker in the entity-decoded style value counts as well: the browser
  // parses that as CSS. An encoded copy of the attribute's own quote only ends a CSS string
  // there; an encoded space ends nothing.
  private markerInStyleAttr(marker: string, isDecoded = false): boolean {
    const canMatchDecoded = isDecoded && !/[<>&\s]/.test(marker);
    for (const element of this.elsMaybeHolding(marker)) {
      if (this.styleAttrHolds(element, marker, canMatchDecoded)) {
        return true;
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  private styleAttrHolds(element: HTMLElement, marker: string, canMatchDecoded: boolean): boolean {
    const attrs: Record<string, string> = this.attrsOf(element);
    if (!("style" in attrs)) {
      return false;
    }
    const raw = this.getRawAttrDetail(element, "style");
    if (!raw) {
      return false;
    }
    if (raw.value.includes(marker)) {
      return true;
    }
    return canMatchDecoded && this.decodedJsCharLive(attrs["style"] ?? "", marker, raw.quote);
  }

  private markerInAnyAttr(marker: string): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
      for (const name in attrs) {
        const raw = this.getRawAttrDetail(element, name);
        if (raw && raw.value.includes(marker)) {
          return true;
        }
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  // True when the marker shows up inside a QUOTED attribute value and never in an unquoted
  // value or a tag's attribute area -- i.e. the server re-quoted the value (minifiers do
  // this once it contains a space or quote), so a "surviving" char cannot end the value.
  // Text-only occurrences are left to the caller: in a batch probe, markers after a real
  // ">" breakout legitimately land in text.
  private markerOnlyInQuotedAttrValues(marker: string): boolean {
    let isQuoted = false;
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      const where = this.tagPositionAt(pos);
      if (where === "unquoted" || where === "tag") {
        return false;
      }
      if (where === "quoted") {
        isQuoted = true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return isQuoted;
  }

  private tagPositionAt(pos: number): TagPosition {
    return this.tagPositions().positionAt(pos);
  }

  private tagPositions(): TagPositions {
    if (!this.tagPositionIndex) {
      this.tagPositionIndex = new TagPositions(this.body);
    }
    return this.tagPositionIndex;
  }

  // True when the marker sits inside a start tag's text (from "<name " to its ">").
  private markerInRawAttrFallback(marker: string): boolean {
    return ResponseBodyPayloadGenerator.spansContain(this.tagSpans(), this.body, marker);
  }

  private markerInCssUrl(marker: string): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      if (this.cssUrlHolds(element, marker)) {
        return true;
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  private cssUrlHolds(element: HTMLElement, marker: string): boolean {
    const attrs: Record<string, string> = this.attrsOf(element);
    if (!("style" in attrs)) {
      return false;
    }
    const raw = this.getRawAttrDetail(element, "style");
    if (!raw) {
      return false;
    }
    if (/\burl\s*\(/i.test(raw.value) && raw.value.includes(marker)) {
      return true;
    }
    // The browser parses the entity-decoded value as CSS (see markerInStyleAttr).
    const css = attrs["style"] ?? "";
    return (
      !/[<>&\s]/.test(marker) &&
      /\burl\s*\(/i.test(css) &&
      this.decodedJsCharLive(css, marker, raw.quote)
    );
  }

  private markerInSrcsetAttr(marker: string): boolean {
    for (const element of this.elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this.attrsOf(element);
      if (!("srcset" in attrs)) {
        continue;
      }
      const raw = this.getRawAttrDetail(element, "srcset");
      if (raw && raw.value.includes(marker)) {
        return true;
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  private markerInMetaRefresh(marker: string): boolean {
    for (const element of this.select("meta")) {
      const httpEquiv = (element.getAttribute(ATTR.HTTP_EQUIV) || "").toLowerCase();
      if (httpEquiv !== HTTP_EQUIV_REFRESH) {
        continue;
      }
      const raw = this.getRawAttrDetail(element, "content");
      if (raw && raw.value.includes(marker)) {
        return true;
      }
    }
    return false;
  }

  // A ">" whose marker starts in an unquoted attribute value ends the value and its tag.
  // (The tag-span fallback needs the whole marker inside the tag, which this ">" ends.)
  private unquotedGtBreakout(payload: string, marker: string): boolean {
    if (payload !== CHAR.GT) {
      return false;
    }
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      if (this.tagPositionAt(pos) === "unquoted") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  // The frame parses the entity-decoded value as HTML, so an encoded "<" opens a tag there
  // (any other encoded char is inert or cannot end the attribute).
  private markerInSrcdoc(marker: string, shouldBeQuoted: boolean): boolean {
    for (const element of this.select("iframe")) {
      const raw = this.getRawAttrDetail(element, "srcdoc");
      if (!raw) {
        continue;
      }
      const isQuoted = raw.quote !== "";
      if (shouldBeQuoted !== isQuoted) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (marker.includes(CHAR.LT) && this.attrsOf(element)["srcdoc"]?.includes(marker)) {
        return true;
      }
    }
    return this.markerInRawAttrFallback(marker);
  }

  // Whether `quote`, after `prefix`, ends a quoted attribute value of a tag in the document a
  // srcdoc holds (<iframe srcdoc="<img alt='VAL'>">). The frame parses the entity-decoded
  // value, so an encoded quote does it as well as a raw one.
  private srcdocNestedQuoteEnds(prefix: string, quote: string, isQuoted: boolean): boolean {
    if (!isQuoteChar(quote)) {
      return false;
    }
    for (const element of this.select("iframe")) {
      const raw = this.getRawAttrDetail(element, "srcdoc");
      if (!raw || (raw.quote !== "") !== isQuoted) {
        continue;
      }
      const doc = this.attrsOf(element)["srcdoc"];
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
  private static srcdocNestedQuote(doc: string, value: string): string | undefined {
    const inner = new ResponseBodyPayloadGenerator(doc);
    for (const element of inner.elsMaybeHolding(value)) {
      for (const name in inner.attrsOf(element)) {
        const raw = inner.getRawAttrDetail(element, name);
        if (raw?.quote && raw.value.includes(value)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  private markerInImportMap(marker: string, isInQuote: boolean): boolean {
    for (const element of this.select("script")) {
      const type = (element.getAttribute("type") || "").toLowerCase();
      if (type !== IMPORTMAP_TYPE) {
        continue;
      }
      const src = sourceOf(element);
      if (src && this.markerInSource(src, marker, isInQuote)) {
        return true;
      }
    }
    return false;
  }

  // A JSON string holding the marker counts as well as any other copy of it.
  private markerInJsonScriptBlock(marker: string, isInQuote: boolean): boolean {
    for (const element of this.select("script")) {
      const type = (element.getAttribute("type") || "").toLowerCase();
      if (!/(?:application|text)\/(?:json|ld\+json)/.test(type)) {
        continue;
      }
      const src = sourceOf(element);
      // Other chars in the probe batch can break the JSON's quoting, so a marker anywhere
      // in the block counts even when isInQuote asks for one inside a string.
      if (src && (this.markerInSource(src, marker, isInQuote) || src.includes(marker))) {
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
      if (this.isInsideJsQuotedStringAt(src, pos)) {
        return true;
      }
    }
    return false;
  }

  private markerInTemplateRaw(marker: string): boolean {
    if (!this.body.includes(marker)) {
      return false;
    }
    const bodyLC = this.bodyLower();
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
   *     a. handleElementStructural: SCRIPT / STYLE / TEMPLATE containers where the reflected value
   *        is inside raw text. Determines scripting vs style contexts & whether inside quotes.
   *     b. handleTextNode: Plain text nodes outside script/style map to 'html'. If nested in <template>,
   *        we classify as 'templateHtml'.
   *     c. handleCommentNode: Marks 'htmlComment'. (Lower signal for exploitation, but recorded.)
   *     d. handleAttributes: Attribute‑level heuristics – distinguishes:
   *         - Generic attributes (quoted vs unquoted vs encoded only)
   *         - Event handler attributes (on*) w/ quoting
   *         - URL attributes (href/src/etc.) + srcset descriptors
   *         - style / meta refresh / iframe srcdoc special cases
   *         - style/event/url attribute forms add tailored probe characters (e.g., ':' '//' ';' '(' ')').
   *  2. After traversal, applyHtmlFallbackIfNeeded adds { '<', 'html' } if no other context matched but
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
    for (const node of this.nodes()) {
      // Order matters; each helper returns true if it handled the node fully.
      if (this.handleElementStructural(node, reflectedValue, payloadSet, contextSet, sdk)) {
        continue;
      }
      if (this.handleTextNode(node, reflectedValue, payloadSet, contextSet, sdk)) {
        continue;
      }
      if (this.handleCommentNode(node, reflectedValue, payloadSet, contextSet)) {
        continue;
      }
      this.handleAttributes(node, reflectedValue, payloadSet, contextSet);
    }
    this.handleNamePositions(reflectedValue, payloadSet, contextSet);
    this.applyHtmlFallbackIfNeeded(reflectedValue, payloadSet, contextSet);
    payloadSet.add("");
    sdk.console.log(`[Reflector++] Generated payloads: ${Array.from(payloadSet).join(", ")}`);
    sdk.console.log(`[Reflector++] Detected contexts: ${Array.from(contextSet).join(", ")}`);
    return { payload: Array.from(payloadSet), context: Array.from(contextSet) };
  }

  // -------- Helper decomposition for generate() --------
  private urlAttrs = new Set([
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

  private addHtmlProbes(set: Set<string>) {
    set.add("<");
    set.add(">");
    set.add('"');
    set.add("'");
    set.add("/");
    set.add(";");
  }
  private addUrlProbes(set: Set<string>, isQuoted: boolean, quoteChar?: string) {
    if (isQuoted && quoteChar) {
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
    if (!isQuoted) {
      set.add(" ");
      set.add(">");
    }
  }
  private addCssUrlProbes(set: Set<string>) {
    set.add(")");
    set.add("(");
    set.add("//");
    set.add("http:");
    set.add(";");
    set.add("\\");
  }
  private addStyleAttrProbes(set: Set<string>, quote?: string) {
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
  private addJsHandlerProbes(set: Set<string>, quote?: string) {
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
  private hasAncestorTag(node: HTMLElement | null, tagUpper: string): boolean {
    let parent = node;
    while (parent) {
      if (parent.rawTagName && parent.rawTagName.toUpperCase() === tagUpper) {
        return true;
      }
      parent = parent.parentNode;
    }
    return false;
  }

  private static readonly RAWTEXT_ELEMENTS = new Set([
    "TEXTAREA",
    "TITLE",
    "NOSCRIPT",
    "XMP",
    "IFRAME",
    "NOEMBED",
    "NOFRAMES",
    "PLAINTEXT",
  ]);

  private static readonly SVG_MATH_ELEMENTS = new Set(["SVG", "MATH"]);

  private findAncestorTag(node: HTMLElement | null, tagSet: Set<string>): string | null {
    let parent = node;
    while (parent) {
      if (parent.rawTagName && tagSet.has(parent.rawTagName.toUpperCase())) {
        return parent.rawTagName.toUpperCase();
      }
      parent = parent.parentNode;
    }
    return null;
  }

  private addRawtextProbes(set: Set<string>, closingTag?: string) {
    set.add("<");
    set.add(">");
    set.add("/");
    if (closingTag) {
      set.add(closingTag);
    }
  }

  private addSvgProbes(set: Set<string>) {
    set.add("<");
    set.add(">");
    set.add("/");
    set.add('"');
    set.add("'");
  }

  private addJsUriProbes(set: Set<string>, quote?: string) {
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

  private addDataUriProbes(set: Set<string>, quote?: string) {
    if (quote) {
      set.add(quote);
    }
    set.add("/");
    set.add(",");
    set.add(";");
    set.add("<");
    set.add(">");
  }

  private handleElementStructural(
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
      return this.handleScriptText({ text, reflectedValue, payloadSet, contextSet }, node, sdk);
    }
    if (tag === "STYLE") {
      return this.handleStyleText(text, reflectedValue, payloadSet, contextSet);
    }
    contextSet.add("templateHtml");
    this.addHtmlProbes(payloadSet);
    return true;
  }

  private static containerTagOf(node: unknown): "SCRIPT" | "STYLE" | "TEMPLATE" | undefined {
    if (!isElementNode(node)) {
      return undefined;
    }
    const tag = (node.rawTagName || "").toUpperCase();
    return tag === TAG.SCRIPT || tag === TAG.STYLE || tag === TAG.TEMPLATE ? tag : undefined;
  }

  private handleScriptText(hit: ScriptHit, node: HTMLElement, sdk: LogSdk): boolean {
    const typeAttr = node.getAttribute("type") || "";
    const logLine = this.addScriptProbes(hit, typeAttr);
    if (logLine !== undefined) {
      try {
        sdk.console.log(logLine);
      } catch {
        // A failing logger must not stop detection.
      }
    }
    return true;
  }

  // Returns the line to log for a script that holds code or JSON; a data block logs nothing.
  private addScriptProbes(hit: ScriptHit, typeAttr: string): string | undefined {
    if (this.isJsExecutableScriptType(typeAttr)) {
      return this.addExecutableScriptProbes(hit, typeAttr);
    }
    const lowerType = (typeAttr || "").toLowerCase();
    if (lowerType === IMPORTMAP_TYPE) {
      const { context } = this.addJsonScriptProbes(hit, "importMapString", "importMap");
      return `[Reflector++][gen] SCRIPT hit: type="importmap" ctx=${context}`;
    }
    if (/(?:application|text)\/(?:json|ld\+json)/.test(lowerType)) {
      const { context, quote } = this.addJsonScriptProbes(hit, "jsonInQuote", "json");
      return `[Reflector++][gen] SCRIPT hit: type="${typeAttr}" exec=false ctx=${context} quote=${JSON.stringify(
        quote,
      )}`;
    }
    // Any other type (text/x-template, text/plain, speculationrules, ...) is a data
    // block the browser never runs, but the HTML parser still ends it at "</script",
    // so a "</script>" breakout is a direct XSS whatever the type.
    hit.contextSet.add("scriptDataBlock");
    // A template engine renders a templating type's body as HTML (Q8).
    if (TEMPLATING_SCRIPT_TYPES.has(typeAttr.trim().toLowerCase())) {
      hit.contextSet.add("scriptDataBlockTemplate");
    }
    hit.payloadSet.add("<");
    hit.payloadSet.add("/");
    hit.payloadSet.add(">");
    return undefined;
  }

  private addExecutableScriptProbes(hit: ScriptHit, typeAttr: string): string {
    const { payloadSet, contextSet } = hit;
    const quotes = this.getQuoteInfo(hit.text, hit.reflectedValue);
    const quote = quotes[0] || "";
    let ctx = "js";
    if (quote === CHAR.BACKTICK) {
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
      contextSet.add(quote === CHAR.DOUBLE_QUOTE ? "jsInDQuote" : "jsInSQuote");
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
  private addJsonScriptProbes(
    hit: ScriptHit,
    inQuote: string,
    plain: string,
  ): { context: string; quote: string } {
    const { payloadSet } = hit;
    const quotes = this.getQuoteInfo(hit.text, hit.reflectedValue);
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

  private handleStyleText(
    text: string,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): boolean {
    const quotes = this.getQuoteInfo(text, reflectedValue);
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

  private handleTextNode(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: LogSdk,
  ): boolean {
    const text = isTextNode(node) ? this.textOf(node) : undefined;
    if (typeof text !== "string" || !text.includes(reflectedValue)) {
      return false;
    }
    const parent = node.parentNode;
    const hit: ScriptHit = { text, reflectedValue, payloadSet, contextSet };
    if (!parent?.rawTagName) {
      this.addHtmlProbes(payloadSet);
      contextSet.add("html");
      return true;
    }
    const tag = parent.rawTagName.toUpperCase();
    if (tag === TAG.SCRIPT) {
      return this.handleScriptText(hit, parent, sdk);
    }
    if (tag === TAG.STYLE) {
      return this.handleStyleText(text, reflectedValue, payloadSet, contextSet);
    }
    return this.handleFlowText(parent, tag, hit);
  }

  private handleFlowText(parent: HTMLElement, tag: string, hit: ScriptHit): boolean {
    const { reflectedValue, payloadSet, contextSet } = hit;
    if (this.hasAncestorTag(parent, "TEMPLATE")) {
      contextSet.add("templateHtml");
      this.addHtmlProbes(payloadSet);
      return true;
    }
    if (ResponseBodyPayloadGenerator.RAWTEXT_ELEMENTS.has(tag)) {
      contextSet.add("rawtextElement");
      // <plaintext> has no end tag: everything after it is text, so there is
      // no closing tag to probe and the reflection stays sealed.
      const closingTag = tag === TAG.PLAINTEXT ? undefined : `</${tag.toLowerCase()}>`;
      this.addRawtextProbes(payloadSet, closingTag);
      return true;
    }
    const svgMathAncestor = this.findAncestorTag(
      parent,
      ResponseBodyPayloadGenerator.SVG_MATH_ELEMENTS,
    );
    if (svgMathAncestor) {
      contextSet.add(svgMathAncestor === TAG.SVG ? "svgContext" : "mathContext");
      this.addSvgProbes(payloadSet);
      return true;
    }
    if (this.onlyAfterPlaintext(reflectedValue)) {
      contextSet.add("rawtextElement");
      this.addRawtextProbes(payloadSet);
      return true;
    }
    this.addHtmlProbes(payloadSet);
    contextSet.add("html");
    return true;
  }

  // Whether a comment holds `marker`. The value may reflect in a comment and elsewhere (a
  // script string), or the comment may hold the baseline value only by chance: a copy
  // outside every comment breaks out of none.
  private markerInComment(marker: string): boolean {
    if (!this.body.includes(marker)) {
      return false;
    }
    if (!this.commentTexts) {
      this.commentTexts = this.collectCommentTexts();
    }
    return this.commentTexts.some((text) => text.includes(marker)) || this.inOpenComment(marker);
  }

  private collectCommentTexts(): string[] {
    const texts: string[] = [];
    for (const node of this.nodes()) {
      if (node.nodeType !== NodeType.COMMENT_NODE && node.constructor.name !== NODE_CLASS.COMMENT) {
        continue;
      }
      const text = this.textOf(node);
      if (typeof text === "string") {
        texts.push(text);
      }
    }
    return texts;
  }

  // A comment never closed reaches no comment node (see applyMarkupFallback); the tokenizer
  // still reads the marker as comment text.
  private inOpenComment(marker: string): boolean {
    const positions = this.tagPositions();
    let pos = this.body.indexOf(marker);
    while (pos !== -1) {
      if (positions.markupAt(pos) === "comment") {
        return true;
      }
      pos = this.body.indexOf(marker, pos + 1);
    }
    return false;
  }

  private handleCommentNode(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): boolean {
    const isCommentNode =
      node.nodeType === NodeType.COMMENT_NODE || node.constructor.name === NODE_CLASS.COMMENT;
    const text = isCommentNode ? this.textOf(node) : undefined;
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

  private handleAttributes(
    node: Node,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    if (!isElementNode(node)) {
      return;
    }
    const element = node;
    const attrs: Record<string, string> = this.attrsOf(element);
    for (const name in attrs) {
      const decoded = attrs[name];
      if (!decoded || !decoded.includes(reflectedValue)) {
        continue;
      }
      this.handleReflectedAttr({
        el: element,
        raw: this.getRawAttrDetail(element, name),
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

  private static attrQuote(raw: RawAttrDetail | null): '"' | "'" | undefined {
    const quote = raw?.quote;
    return quote === '"' || quote === "'" ? quote : undefined;
  }

  private handleReflectedAttr(hit: AttrHit): void {
    if (/^on[a-z0-9_:-]+$/i.test(hit.lower)) {
      this.addEventHandlerAttrContext(hit);
      return;
    }
    if (hit.lower === ATTR.STYLE) {
      this.addStyleAttrContext(hit);
      return;
    }
    if (this.urlAttrs.has(hit.lower)) {
      this.addUrlAttrContext(hit);
      return;
    }
    if (hit.lower === ATTR.SRCSET) {
      ResponseBodyPayloadGenerator.addSrcsetAttrContext(hit);
      return;
    }
    if (this.addTagAttrContext(hit)) {
      return;
    }
    this.addPlainAttrContext(hit);
  }

  private addEventHandlerAttrContext(hit: AttrHit): void {
    const { raw, payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator.attrQuote(raw);
    if (quote) {
      contextSet.add("eventHandlerAttrInQuote");
      this.addJsHandlerProbes(payloadSet, quote);
    } else {
      contextSet.add("eventHandlerAttr");
      this.addJsHandlerProbes(payloadSet);
      payloadSet.add("");
    }
    // The handler runs the entity-decoded value, so a string delimited by &quot; or
    // &#39; is found there.
    if (raw) {
      const breaker = quote ?? " ";
      this.flagJsTrap(hit.decoded, "eventHandler", breaker, hit);
    }
  }

  private addStyleAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator.attrQuote(hit.raw);
    if (quote) {
      contextSet.add("styleAttrInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      this.addStyleAttrProbes(payloadSet, quote);
    } else {
      contextSet.add("styleAttr");
      this.addStyleAttrProbes(payloadSet);
      payloadSet.add("");
    }
    if (/\burl\s*\(/i.test(hit.decoded)) {
      contextSet.add("cssUrl");
      this.addCssUrlProbes(payloadSet);
    }
  }

  private addUrlAttrContext(hit: AttrHit): void {
    const { raw, payloadSet, contextSet } = hit;
    const attrVal = raw?.value ?? hit.decoded;
    const refIdx = attrVal.indexOf(hit.reflectedValue);
    const beforeRef = refIdx >= 0 ? attrVal.substring(0, refIdx) : "";
    const quote = ResponseBodyPayloadGenerator.attrQuote(raw);
    if (/^\s*javascript\s*:/i.test(beforeRef)) {
      this.addJsUriAttrContext(hit, quote);
      return;
    }
    if (/^\s*data\s*:/i.test(beforeRef)) {
      contextSet.add("dataUri");
      this.addDataUriProbes(payloadSet, quote);
      return;
    }
    this.noteSchemeTarget(hit.el, hit.lower, beforeRef, contextSet);
    if (quote) {
      contextSet.add("urlAttrInQuote");
      contextSet.add(quote === '"' ? "attrInDQuote" : "attrInSQuote");
      payloadSet.add(quote);
      this.addUrlProbes(payloadSet, true, quote);
    } else {
      contextSet.add("urlAttr");
      this.addUrlProbes(payloadSet, false);
      payloadSet.add("");
    }
  }

  private addJsUriAttrContext(hit: AttrHit, quote: '"' | "'" | undefined): void {
    const { payloadSet, contextSet } = hit;
    contextSet.add("jsUri");
    this.addJsUriProbes(payloadSet, quote);
    const src = ResponseBodyPayloadGenerator.jsUriSource(hit.decoded);
    if (hit.raw) {
      this.flagJsTrap(src, "jsUri", quote ?? " ", hit);
    }
  }

  private static addSrcsetAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator.attrQuote(hit.raw);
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
  private addTagAttrContext(hit: AttrHit): boolean {
    if (hit.tagName === TAG.META && hit.lower === ATTR.CONTENT) {
      return ResponseBodyPayloadGenerator.addMetaRefreshContext(hit);
    }
    if (hit.tagName === TAG.IFRAME && hit.lower === ATTR.SRCDOC) {
      ResponseBodyPayloadGenerator.addSrcdocAttrContext(hit);
      return true;
    }
    return false;
  }

  private static addMetaRefreshContext(hit: AttrHit): boolean {
    const { payloadSet, contextSet } = hit;
    const httpEquiv = (hit.el.getAttribute(ATTR.HTTP_EQUIV) || "").toLowerCase();
    if (!(httpEquiv === HTTP_EQUIV_REFRESH && /url\s*=/.test(hit.decoded))) {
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

  private static addSrcdocAttrContext(hit: AttrHit): void {
    const { payloadSet, contextSet } = hit;
    const quote = ResponseBodyPayloadGenerator.attrQuote(hit.raw);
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
    const nested = ResponseBodyPayloadGenerator.srcdocNestedQuote(hit.decoded, hit.reflectedValue);
    if (nested) {
      contextSet.add(`srcdocNestedAttr:${nested}`);
      payloadSet.add(nested);
    }
  }

  private addPlainAttrContext(hit: AttrHit): void {
    const { raw, lower, reflectedValue, contextSet } = hit;
    this.noteAnimateTarget(hit);
    if (lower === ATTR.ID || lower === ATTR.NAME) {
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

  private noteAnimateTarget(hit: AttrHit): void {
    const { tagName, lower } = hit;
    if (
      (tagName === TAG.ANIMATE || tagName === TAG.SET) &&
      ["values", "to", "from"].includes(lower)
    ) {
      const attrVal = hit.raw?.value ?? hit.decoded;
      this.noteSchemeTarget(
        hit.el,
        lower,
        attrVal.substring(0, Math.max(0, attrVal.indexOf(hit.reflectedValue))),
        hit.contextSet,
      );
    }
  }

  // Tags loading a relative URL, each with the lowercase text it must start with.
  private static readonly RELATIVE_SCRIPT: [string, RegExp] = [
    "<script",
    /<script[^>]+src\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];
  private static readonly RELATIVE_LINK: [string, RegExp] = [
    "<link",
    /<link[^>]+href\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];
  private static readonly RELATIVE_FORM: [string, RegExp] = [
    "<form",
    /<form[^>]+action\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/iy,
  ];

  private isEarlyReflection(reflectedValue: string): boolean {
    const refIdx = this.body.indexOf(reflectedValue);
    if (refIdx < 0) {
      return false;
    }
    const before = this.body.substring(0, refIdx);
    const afterRef = this.body.substring(refIdx);
    const {
      RELATIVE_SCRIPT: script,
      RELATIVE_LINK: link,
      RELATIVE_FORM: form,
    } = ResponseBodyPayloadGenerator;
    return (
      (this.matchesIn(afterRef, refIdx, script) ||
        this.matchesIn(afterRef, refIdx, link) ||
        this.matchesIn(afterRef, refIdx, form)) &&
      !this.matchesIn(before, 0, script)
    );
  }

  // True when the sticky, case-insensitive `re` matches `text` (the body from `offset`) at
  // some start of `prefix`. Trying only those starts gives the same answer as an unanchored
  // search, without QuickJS running the regex at every offset of a large page.
  private matchesIn(text: string, offset: number, [prefix, regex]: [string, RegExp]): boolean {
    const lower = this.bodyLower();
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
    const positions = this.tagPositions();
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
      this.addRawtextProbes(payloadSet, `</${markup}>`);
      return true;
    }
    const quote = positions.valueQuoteAt(pos);
    if (quote === undefined) {
      return false;
    }
    this.addAttrValueContext(quote, payloadSet, contextSet);
    return true;
  }

  private applyHtmlFallbackIfNeeded(
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ) {
    const markers = this.variantsOf(reflectedValue);
    if (contextSet.size === 0) {
      this.applyMarkupFallback(markers, payloadSet, contextSet);
    }
    if (contextSet.size === 0 && markers.some((marker) => this.containsTextOutsideTags(marker))) {
      contextSet.add("html");
      payloadSet.add("<");
    }
    if (
      (contextSet.has(CONTEXT_NAME.HTML) || contextSet.size === 0) &&
      this.isEarlyReflection(reflectedValue)
    ) {
      contextSet.add("htmlBaseInjection");
      payloadSet.add("<");
    }
  }
}

/** @public param-repeater's scripts/reflector-parity imports this. */
export default ResponseBodyPayloadGenerator;
