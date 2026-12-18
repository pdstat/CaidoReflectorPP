import type { HTMLElement, Node } from "node-html-parser";
import { parse } from "node-html-parser";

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

// Moved from src/payloadGenerator.ts (original location) for modularization.
// NOTE: Keep default export name stable for existing imports via shim.
const ResponseBodyPayloadGenerator = class {
  root: HTMLElement | Node;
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
  private _nodeList?: any[];
  private _textNodeList?: Array<{ raw: string | undefined; tag: string }>;
  private _selectorCache = new Map<string, any[]>();
  private _execScriptList?: any[];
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
  private _nodes(): any[] {
    if (this._nodeList) {
      return this._nodeList;
    }
    const out: any[] = [];
    const walk = (node: any): void => {
      out.push(node);
      const kids = node.childNodes as any[] | undefined;
      if (Array.isArray(kids)) {
        for (const child of kids) {
          walk(child);
        }
      }
    };
    walk(this.root);
    this._nodeList = out;
    return out;
  }

  // Text nodes with their raw (undecoded) text and parent tag, in document order.
  private _textNodes(): Array<{ raw: string | undefined; tag: string }> {
    if (this._textNodeList) {
      return this._textNodeList;
    }
    const out: Array<{ raw: string | undefined; tag: string }> = [];
    for (const n of this._nodes()) {
      const isText = n.nodeType === 3 || n.constructor?.name === "TextNode";
      if (!isText) {
        continue;
      }
      const parent = n.parentNode;
      const tag = parent?.rawTagName ? String(parent.rawTagName).toUpperCase() : "";
      // rawText, not the entity-decoded text: "&lt;" in the source is not a literal "<".
      out.push({ raw: n.rawText ?? n.text, tag });
    }
    this._textNodeList = out;
    return out;
  }

  private _select(selector: string): any[] {
    let els = this._selectorCache.get(selector);
    if (!els) {
      els = ((this.root as any).querySelectorAll?.(selector) ?? []) as any[];
      this._selectorCache.set(selector, els);
    }
    return els;
  }

  // Elements whose attributes, raw or entity-decoded, could hold `marker`, in document
  // order. A decoded value differs from its raw text only where "&" starts an entity, so
  // any other element can be skipped without decoding its attributes.
  private _elsMaybeHolding(marker: string): any[] {
    return this._select("*").filter((el) => {
      const raw: unknown = el.rawAttrs;
      return (
        typeof raw !== "string" || raw.includes(marker) || raw.includes("&") || raw.includes("%")
      );
    });
  }

  private _execScripts(): any[] {
    if (!this._execScriptList) {
      this._execScriptList = this._select("script").filter((el) =>
        this._isJsExecutableScriptType((el.getAttribute?.("type") || "").toString()),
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
    for (const el of this._execScripts()) {
      if (!this._findAncestorTag(el.parentNode, ResponseBodyPayloadGenerator._SVG_MATH_ELEMENTS)) {
        continue;
      }
      const raw = typeof el.rawText === "string" ? el.rawText : "";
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
  private _attrsOf(el: any): Record<string, string> {
    let attrs = this._attrCache.get(el);
    if (!attrs) {
      attrs = el.attributes || {};
      this._attrCache.set(el, attrs!);
    }
    return attrs!;
  }

  // Entity-decoded node text (node-html-parser decodes on every `text` access).
  private _textOf(node: any): unknown {
    if (!this._textCache.has(node)) {
      this._textCache.set(node, node.text);
    }
    return this._textCache.get(node);
  }

  private _lower(s: string): string {
    let lc = this._lowerCache.get(s);
    if (lc === undefined) {
      lc = s.toLowerCase();
      this._lowerCache.set(s, lc);
    }
    return lc;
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
      let lo = 0,
        hi = spans.starts.length - 1,
        last = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (spans.starts[mid]! <= pos) {
          last = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (last !== -1 && (startOnly ? pos : pos + marker.length) <= spans.ends[last]!) {
        return true;
      }
      pos = body.indexOf(marker, pos + 1);
    }
    return false;
  }

  // Each start tag "<name ..." up to its ">" (inclusive).
  private _tagSpans(): Spans {
    if (this._tagSpanCache) {
      return this._tagSpanCache;
    }
    const spans: Spans = { starts: [], ends: [] };
    const tagRe = /<[a-z][a-z0-9]*\s/gi;
    let tm;
    while ((tm = tagRe.exec(this.body)) !== null) {
      const tagEnd = this._startTagEnd(tm.index);
      if (tagEnd === -1) {
        continue;
      }
      ResponseBodyPayloadGenerator._pushSpan(spans, tm.index, tagEnd + 1);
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
    const re = /\bon[a-z]+\s*=\s*/gi;
    let m;
    while ((m = re.exec(this.body)) !== null) {
      const start = m.index + m[0].length;
      const q = this.body[start];
      const close = q === '"' || q === "'" ? this.body.indexOf(q, start + 1) : start;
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
    let gt = body.indexOf(">", from);
    let i = from;
    for (
      let values = 0;
      gt !== -1 && values < ResponseBodyPayloadGenerator._MAX_TAG_VALUES;
      values++
    ) {
      const eq = body.indexOf("=", i);
      if (eq === -1 || gt < eq) {
        return gt;
      }
      i = eq + 1;
      while (i < body.length && isJsSpace(body.charCodeAt(i))) {
        i++;
      }
      const q = body[i];
      if (q !== '"' && q !== "'") {
        continue;
      }
      const close = body.indexOf(q, i + 1);
      if (close === -1) {
        return -1;
      }
      i = close + 1;
      if (i > gt) {
        gt = body.indexOf(">", i);
      }
    }
    return -1;
  }

  private static _MAX_TAG_VALUES = 64;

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
    let found = false;
    for (const { raw, tag } of this._textNodes()) {
      if (!skip.has(tag) && raw?.includes(marker)) {
        found = true;
        break;
      }
    }
    if (!found && this.body.includes(marker)) {
      found = !this._noTextOccurrence(marker, Array.from(skip));
    }
    return found;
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

  private _uniq<T>(a: T[]): T[] {
    return Array.from(new Set(a));
  }

  private _isJsExecutableScriptType(t?: string | null): boolean {
    if (!t) {
      return true;
    } // no type => JS by default
    const v = t.toLowerCase().trim();
    return (
      v === "text/javascript" ||
      v === "application/javascript" ||
      v === "module" ||
      v === "application/ecmascript" ||
      v === "text/ecmascript"
    );
  }

  // A script element the browser never runs and that no other context covers (not JS,
  // import map or JSON): its content is inert data until a "</script" ends it.
  private _isDataBlockScriptType(t?: string): boolean {
    if (this._isJsExecutableScriptType(t)) {
      return false;
    }
    const v = (t || "").toLowerCase().trim();
    return v !== "importmap" && !/(?:application|text)\/(?:json|ld\+json)/.test(v);
  }

  // How a javascript: URL in this element/attribute runs (docs/reflection-gap-plan.md, Q3):
  // on load ("auto"), after one click or submit ("click"), or from a link with no content
  // that a user can hardly click ("clickHidden"). undefined: the attribute never runs it.
  private _schemeExecClass(el: any, attr: string): "auto" | "click" | "clickHidden" | undefined {
    const tag = String(el.rawTagName || "").toUpperCase();
    if ((tag === "IFRAME" || tag === "FRAME" || tag === "EMBED") && attr === "src") {
      return "auto";
    }
    if (tag === "OBJECT" && attr === "data") {
      return "auto";
    }
    if (
      (tag === "FORM" && attr === "action") ||
      ((tag === "BUTTON" || tag === "INPUT") && attr === "formaction")
    ) {
      return "click";
    }
    if ((tag === "ANIMATE" || tag === "SET") && ["values", "to", "from"].includes(attr)) {
      const target = String(
        el.getAttribute?.("attributeName") ?? el.getAttribute?.("attributename") ?? "",
      );
      return /^(xlink:)?href$/i.test(target) ? "click" : undefined;
    }
    if ((tag === "A" || tag === "AREA") && (attr === "href" || attr === "xlink:href")) {
      const text = this._textOf(el);
      const empty =
        tag === "A" &&
        (typeof text === "string" ? text : "").trim() === "" &&
        !(el.childNodes ?? []).some((c: any) => c?.nodeType === 1);
      return empty ? "clickHidden" : "click";
    }
    return undefined;
  }

  // Flags a reflection that starts a URL attribute able to run javascript:, for the scheme
  // ladder in probeRunner. A value behind any prefix ("/path?x=VAL") cannot set the scheme.
  private _noteSchemeTarget(
    el: any,
    attr: string,
    beforeRef: string,
    contextSet: Set<string>,
  ): void {
    if (beforeRef.trim() !== "") {
      return;
    }
    const cls = this._schemeExecClass(el, attr);
    if (cls) {
      contextSet.add("schemeTarget:" + cls);
    }
  }

  // True when an element attribute that can run a javascript: URL begins (as a browser
  // reads it) with javascript: right before the marker.
  public schemeExecutesAt(marker: string): boolean {
    for (const el of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string") {
          continue;
        }
        const idx = value.indexOf(marker);
        if (idx < 0 || !this._schemeExecClass(el, name.toLowerCase())) {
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
    for (const el of this._elsMaybeHolding(marker)) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string" || !value.includes(marker)) {
          continue;
        }
        const lower = name.toLowerCase();
        const sink = this._urlSinkOf(el, lower);
        if (sink) {
          out.push({ url: this._urlCarrying(el, lower, value, marker), sink });
        }
      }
    }
    return out;
  }

  // The single URL inside an attribute value that holds the marker: the url= part of a meta
  // refresh, one srcset candidate, one ping entry, else the whole value.
  private _urlCarrying(el: any, attr: string, value: string, marker: string): string {
    if (String(el.rawTagName || "").toUpperCase() === "META") {
      const m = /url\s*=\s*['"]?/i.exec(value);
      return m ? value.substring(m.index + m[0].length).replace(/['"]\s*$/, "") : value;
    }
    if (attr === "srcset" || attr === "ping") {
      const parts = attr === "srcset" ? value.split(/,\s+/) : value.split(/\s+/);
      const part = parts.find((s) => s.includes(marker)) ?? value;
      return part.trim().split(/\s+/)[0] ?? part;
    }
    return value;
  }

  // What a URL in this element attribute loads or navigates to; undefined when the browser
  // never fetches it (cite, longdesc, data-* ...).
  private _urlSinkOf(el: any, attr: string): UrlSink | undefined {
    const tag = String(el.rawTagName || "").toUpperCase();
    if (["srcset", "poster", "ping", "background", "lowsrc"].includes(attr)) {
      return "media";
    }
    if (tag === "META" && attr === "content") {
      const equiv = String(el.getAttribute?.("http-equiv") ?? "").toLowerCase();
      return equiv === "refresh" ? "meta-refresh" : undefined;
    }
    if (attr === "src") {
      return this._srcSink(tag);
    }
    if (tag === "OBJECT" && attr === "data") {
      return "frame";
    }
    if (tag === "FORM" && attr === "action") {
      return this._formSink(el);
    }
    if ((tag === "BUTTON" || tag === "INPUT") && attr === "formaction") {
      return this._formSink(this._enclosingForm(el));
    }
    if (attr === "href" || attr === "xlink:href") {
      return this._hrefSink(el, tag);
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

  private _hrefSink(el: any, tag: string): UrlSink | undefined {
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
      return this._hasRelativeScript() ? "base-script" : "base";
    }
    if (tag !== "LINK") {
      return undefined;
    }
    const rel = String(el.getAttribute?.("rel") ?? "")
      .toLowerCase()
      .split(/\s+/);
    if (rel.includes("modulepreload")) {
      return "script";
    }
    if (rel.includes("stylesheet") || rel.includes("import")) {
      return "stylesheet";
    }
    const fetched = ["icon", "apple-touch-icon", "manifest", "preload", "prefetch"];
    return rel.some((r) => fetched.includes(r)) ? "media" : undefined;
  }

  // A <base> host takes over every script whose src is relative.
  private _hasRelativeScript(): boolean {
    return this._select("script").some((s) => {
      const src = s.getAttribute?.("src");
      return (
        typeof src === "string" &&
        src.trim() !== "" &&
        !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src.trim())
      );
    });
  }

  private _enclosingForm(el: any): any {
    for (let node = el.parentNode; node; node = node.parentNode) {
      if (String(node.rawTagName || "").toUpperCase() === "FORM") {
        return node;
      }
    }
    return undefined;
  }

  // A form that posts a password or a token-like hidden field sends secrets to the host.
  private _formSink(form: any): UrlSink {
    const inputs: any[] = form?.querySelectorAll?.("input") ?? [];
    const sensitive = inputs.some((i) => {
      const type = String(i.getAttribute?.("type") ?? "").toLowerCase();
      if (type === "password") {
        return true;
      }
      const name = String(i.getAttribute?.("name") ?? i.getAttribute?.("id") ?? "");
      return type === "hidden" && /csrf|xsrf|token|nonce|auth|session|secret|key/i.test(name);
    });
    return sensitive ? "form-sensitive" : "form";
  }

  private _markerInDataBlockScript(marker: string): boolean {
    const markerLC = marker.toLowerCase();
    for (const el of this._select("script")) {
      if (!this._isDataBlockScriptType((el.getAttribute?.("type") || "").toString())) {
        continue;
      }
      const src: string = typeof el.rawText === "string" ? el.rawText : "";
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
    let found = false;
    let elsewhere = false;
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
        found = true;
      } else {
        elsewhere = true;
      }
      pos = bodyLC.indexOf(valueLC, pos + 1);
    }
    if (!found) {
      return;
    }
    for (const ch of [" ", "/", "\t", "\n", "=", ">", "<", '"', "'"]) {
      payloadSet.add(ch);
    }
    // Probe chars share one request, so after a surviving "=" or ">" the later markers of
    // the batch land in a value or in text. When the value reflects nowhere else, any
    // literal marker came from the name position and counts.
    if (!elsewhere) {
      contextSet.add("namePositionOnly");
    }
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

  private _variantsOf(s: string): string[] {
    const urlDec = safeDecodeURIComponent(s);
    const htmlDec = decodeHtmlEntities(urlDec);
    const jsDec = decodeJsEscapes(urlDec);
    const htmlJsDec = decodeJsEscapes(htmlDec);
    return this._uniq([s, urlDec, htmlDec, jsDec, htmlJsDec]);
  }

  /**
   * Escape a string so it can be safely embedded as a literal inside a RegExp pattern.
   */
  private static _escapeRegexLiteral(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private _getRawAttrDetail(el: HTMLElement, name: string): RawAttrDetail | null {
    let byName = this._rawAttrCache.get(el);
    if (!byName) {
      byName = new Map();
      this._rawAttrCache.set(el, byName);
    }
    let detail = byName.get(name);
    if (detail === undefined) {
      detail = this._parseRawAttrDetail(el, name);
      byName.set(name, detail);
    }
    return detail;
  }

  private _parseRawAttrDetail(el: HTMLElement, name: string): RawAttrDetail | null {
    const raw = (el as any).rawAttrs as string | undefined;
    if (!raw) {
      return null;
    }
    let re = this._rawAttrRegexes.get(name);
    if (!re) {
      re = new RegExp(
        `(?:^|\\s)${ResponseBodyPayloadGenerator._escapeRegexLiteral(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "i",
      );
      this._rawAttrRegexes.set(name, re);
    }
    const m = raw.match(re);
    if (!m) {
      return null;
    }
    if (m[1] !== undefined) {
      return { value: m[1], quote: '"' };
    }
    if (m[2] !== undefined) {
      return { value: m[2], quote: "'" };
    }
    return { value: m[3] ?? "", quote: "" };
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
      const open = table[index]!;
      if (open !== -1) {
        res.add(text[open]!);
      }
      startIndex = index + value.length;
    }
    return Array.from(res);
  }

  // Every place a client-side template probe `p{{a}}b(c<%s` landed (Q6/Q8/Q21): text and
  // attribute values entity-decoded, as a framework reads them; template scripts raw.
  public templateProbeHits(m: {
    p: string;
    a: string;
    b: string;
    c: string;
    s: string;
  }): TemplateHit[] {
    const hits: TemplateHit[] = [];
    const evidence = (v: string) => ({
      braces: v.includes(`${m.p}{{${m.a}}}${m.b}`),
      paren: v.includes(`${m.b}(${m.c}`),
      lt: v.includes(`${m.c}<`),
      erb: v.includes(`${m.c}<%${m.s}`),
    });
    for (const n of this._nodes()) {
      const isText = n.nodeType === 3 || n.constructor?.name === "TextNode";
      const parent = n.parentNode;
      const parentTag = String(parent?.rawTagName ?? "").toUpperCase();
      if (isText && parentTag !== "SCRIPT" && parentTag !== "STYLE") {
        const text = this._textOf(n);
        if (typeof text === "string" && text.includes(m.p)) {
          hits.push({ where: "text", name: "", ...evidence(text), ...this._templateScope(parent) });
        }
        continue;
      }
      if (isText) {
        continue;
      }
      const tag = String(n.rawTagName ?? "").toUpperCase();
      if (tag === "SCRIPT") {
        const type = String(n.getAttribute?.("type") ?? "")
          .trim()
          .toLowerCase();
        const raw = typeof n.rawText === "string" ? n.rawText : "";
        if (this._isDataBlockScriptType(type) && raw.includes(m.p)) {
          hits.push({ where: "script", name: type, ...evidence(raw), ...this._templateScope(n) });
        }
      }
      const rawAttrs: unknown = n.rawAttrs;
      if (typeof rawAttrs === "string" && !rawAttrs.includes(m.p) && !rawAttrs.includes("&")) {
        continue;
      }
      const attrs: Record<string, string> = this._attrsOf(n);
      for (const name in attrs) {
        const value = attrs[name];
        if (typeof value !== "string" || !value.includes(m.p)) {
          continue;
        }
        hits.push({
          where: "attr",
          name: name.toLowerCase(),
          ...evidence(value),
          ...this._templateScope(n),
        });
      }
    }
    return hits;
  }

  // Framework scope roots on `el` and its ancestors, and Bootstrap's data-html on `el`.
  // A ng-non-bindable or v-pre on the way up turns interpolation off below it.
  private _templateScope(el: any): { scopes: TemplateHit["scopes"]; dataHtml: boolean } {
    const scopes = this._scopeChain(el);
    if (scopes === null) {
      return { scopes: [], dataHtml: false };
    }
    const html = ["data-html", "data-bs-html"].some(
      (a) => String(el?.getAttribute?.(a) ?? "").toLowerCase() === "true",
    );
    return { scopes: [...scopes], dataHtml: html };
  }

  // Scope roots on `el` and its ancestors, nearest first, or null when a ng-non-bindable or
  // v-pre on the way up turns interpolation off. Cached per element: a probe that lands
  // hundreds of times would otherwise walk the same ancestors for every hit.
  private _scopeChain(el: any): TemplateHit["scopes"] | null {
    const has = (node: any, name: string) => node?.hasAttribute?.(name) === true;
    const path: any[] = [];
    let above: TemplateHit["scopes"] | null = [];
    for (let node = el; node && node.rawTagName; node = node.parentNode) {
      const cached = this._scopeChainCache.get(node);
      if (cached !== undefined) {
        above = cached;
        break;
      }
      path.push(node);
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const node = path[i];
      if (above !== null && (has(node, "ng-non-bindable") || has(node, "v-pre"))) {
        above = null;
      }
      if (above !== null) {
        const own: TemplateHit["scopes"] = [];
        if (["ng-app", "data-ng-app", "x-ng-app"].some((a) => has(node, a))) {
          own.push("AngularJS");
        }
        if (has(node, "v-scope")) {
          own.push("petite-vue");
        }
        if (has(node, "x-data")) {
          own.push("Alpine");
        }
        if (own.length > 0) {
          above = [...own, ...above];
        }
      }
      this._scopeChainCache.set(node, above);
    }
    return above;
  }

  // Template libraries the page loads, judged from script src and inline bootstrap calls.
  public pageLibraries(): PageLibraries {
    const srcs = this._select("script").map((s) =>
      String(s.getAttribute?.("src") ?? "").toLowerCase(),
    );
    const inline = this.executableScriptTexts().join("\n");
    return {
      vue:
        srcs.some((s) => /(?:^|[/@.-])vue(?:[@./-]|$)/.test(s)) ||
        /\b(?:Vue\.createApp|new Vue)\b/.test(inline),
      htmx: srcs.some((s) => s.includes("htmx")),
      knockout: srcs.some((s) => s.includes("knockout")) || inline.includes("ko.applyBindings"),
    };
  }

  // Source text of every inline script the browser runs.
  public executableScriptTexts(): string[] {
    return this._execScripts().map((el) => (typeof el.rawText === "string" ? el.rawText : ""));
  }

  isInScriptOutsideString(needle: string): boolean {
    for (const el of this._execScripts()) {
      const src: string =
        typeof el.rawText === "string" ? el.rawText : typeof el.text === "string" ? el.text : "";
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
    const open = this._quoteOpenTable(src)[Math.max(0, Math.min(idxStart, src.length))]!;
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
    let at = src.indexOf("//", lineStart);
    while (at !== -1 && at < idx) {
      if (this._jsQuoteOpenAt(src, at).quote === null) {
        return true;
      }
      at = src.indexOf("//", at + 1);
    }
    return false;
  }

  // Flags where a value sits in JS run from an attribute, for runProbes to drop the chars
  // trapped there: a // comment (only a line break ends it, so "\n" is probed) or a string
  // (only its delimiter ends it). The attribute's own breaker still ends the attribute.
  private _flagJsTrap(
    src: string,
    reflectedValue: string,
    kind: "eventHandler" | "jsUri",
    attrBreaker: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    const trap = this._jsTrapOf(src, reflectedValue);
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
  private static _percentDecoded(s: string): string {
    try {
      return decodeURIComponent(s);
    } catch {
      return s.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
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
    for (const el of this._execScripts()) {
      const src: string = typeof el.rawText === "string" ? el.rawText : "";
      let pos = src.indexOf(marker);
      while (pos !== -1) {
        const { quote: enclosing, open } = this._jsQuoteOpenAt(src, pos + prefix.length);
        const batchStart = src.lastIndexOf(batchStartPrefix, pos);
        const preExisting = batchStart !== -1 && open !== -1 && open < batchStart;
        if (enclosing === null || enclosing === quote || !preExisting) {
          return false;
        }
        sawInert = true;
        pos = src.indexOf(marker, pos + 1);
      }
    }
    return sawInert;
  }

  private _isPayloadInSpecifiedContext(tagName: string, marker: string, inquote: boolean): boolean {
    let nodes: any[] = [];
    const lower = tagName.toLowerCase();
    if (lower === "script") {
      nodes = this._execScripts();
    } else {
      nodes = this._select(tagName);
    }
    const variants = new Set<string>();
    const expandBackslashes = (s: string, depth: number) => {
      let out = s;
      for (let i = 0; i < depth; i++) {
        out = out.replace(/\\/g, "\\\\");
      }
      return out;
    };
    const addQuoteEscapes = (s: string) => {
      const out = new Set<string>([s]);
      for (const q of ['"', "'", "`"]) {
        if (s.includes(q)) {
          const esc = s.split(q).join("\\" + q);
          out.add(esc);
        }
      }
      return Array.from(out);
    };
    const seeds = addQuoteEscapes(marker);
    seeds.push(marker.replace(/\\/g, "\\\\"));
    for (const seed of seeds) {
      for (let d = 0; d <= 3; d++) {
        variants.add(expandBackslashes(seed, d));
      }
    }
    for (const el of nodes) {
      const src: string =
        typeof el.rawText === "string" ? el.rawText : typeof el.text === "string" ? el.text : "";
      if (!src) {
        continue;
      }
      const srcLC = this._lower(src);
      if (inquote) {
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
      } else {
        for (const cand of variants) {
          if (srcLC.includes(cand.toLowerCase())) {
            return true;
          }
        }
        if (lower === "template") {
          const inner = this._innerLower(el);
          if (inner) {
            for (const cand of variants) {
              if (inner.includes(cand.toLowerCase())) {
                return true;
              }
            }
          }
        }
      }
    }
    return false;
  }

  private _innerLower(el: any): string {
    let inner = this._innerLowerCache.get(el);
    if (inner === undefined) {
      inner = typeof el.innerHTML === "string" ? el.innerHTML.toLowerCase() : "";
      this._innerLowerCache.set(el, inner!);
    }
    return inner!;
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
    this._detectAttributeQuotePayload(sdk, context, prefix, payload, suffix, res);
    this._detectJsInQuote(sdk, context, prefix, payload, suffix, res);
    this._detectCssInQuote(sdk, context, prefix, payload, suffix, res);
    this._detectSlashSpaceGt(sdk, context, prefix, payload, suffix, res);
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
    for (const el of this._elsMaybeHolding(prefix) as HTMLElement[]) {
      for (const name in this._attrsOf(el)) {
        const raw = this._getRawAttrDetail(el, name);
        if (raw?.quote && raw.value.endsWith(prefix)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  // ------- detect() helper breakdown -------
  private _detectAttributeQuotePayload(
    sdk: any,
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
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
      quoteAttrContexts.some((c) => ctx.context.includes(c)) &&
      (payload === '"' || payload === "'")
    )) {
      return;
    }
    sdk.console.log(`\[Reflector++] checking [${payload}] is reflected in quoted attribute`);
    const marker = prefix + payload + suffix;
    const allEls = this._elsMaybeHolding(marker) as HTMLElement[];
    let found = false;
    for (let i = 0; i < allEls.length && !found; i++) {
      const el = allEls[i]!;
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const name in attrs) {
        const raw = this._getRawAttrDetail(el, name);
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
          found = true;
          break;
        }
        const decoded = attrs[name];
        if (typeof decoded === "string" && decoded.includes(marker)) {
          out.push({ char: payload, context: "attributeEscaped" });
        }
      }
    }
    // A quote that broke out ends the value early, so no attribute holds the marker: it
    // stands in the tag's markup. A raw copy in text elsewhere breaks nothing.
    if (!found && this._inTagMarkup(marker)) {
      out.push({ char: payload, context: "attributeInQuote" });
    }
  }

  // Whether some raw copy of `marker` stands between a tag's "<" and its ">". A "<" that
  // opens no tag ("<!--", "< ") leaves the copy in a comment or in text.
  private _inTagMarkup(marker: string): boolean {
    for (let at = this.body.indexOf(marker); at !== -1; at = this.body.indexOf(marker, at + 1)) {
      const lt = this.body.lastIndexOf("<", at);
      const opensTag = /[a-z/]/i.test(this.body[lt + 1] ?? "");
      if (lt > this.body.lastIndexOf(">", at) && opensTag) {
        return true;
      }
    }
    return false;
  }

  private _detectJsInQuote(
    sdk: any,
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (!ctx.context.includes("jsInQuote")) {
      return;
    }
    const marker = prefix + payload + suffix;
    try {
      sdk?.console?.log?.(
        `[Reflector++][detect] jsInQuote check: payload=${JSON.stringify(payload)} prefix=${JSON.stringify(
          prefix,
        )} suffix=${JSON.stringify(suffix)} marker=${JSON.stringify(marker)}`,
      );
    } catch {}
    const literalCandidates = new Set<string>();
    const escapedCandidates = new Set<string>();
    literalCandidates.add(marker);
    escapedCandidates.add(marker.replace(/\\/g, "\\\\"));
    for (const q of ['"', "'", "`"]) {
      if (marker.includes(q)) {
        const esc = marker.split(q).join("\\" + q);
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
    const execScripts = this._execScripts();
    let literalMatch = false;
    let escapedMatch = false;
    const searchCandidates = (cands: Set<string>, srcs: { src: string }[]): boolean => {
      for (const { src } of srcs) {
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
    };
    const scriptSrcs = execScripts
      .map((el) => ({
        src:
          typeof el.rawText === "string"
            ? el.rawText
            : (typeof el.text === "string" ? el.text : "") || "",
      }))
      .filter(({ src }) => src.length > 0);
    literalMatch = searchCandidates(literalCandidates, scriptSrcs);
    if (!literalMatch) {
      escapedMatch = searchCandidates(escapedCandidates, scriptSrcs);
    }
    if (!literalMatch && !escapedMatch) {
      for (const { src } of scriptSrcs) {
        const srcLC = this._lower(src);
        for (const cand of literalCandidates) {
          if (srcLC.includes(cand.toLowerCase())) {
            literalMatch = true;
            break;
          }
        }
        if (literalMatch) {
          break;
        }
        for (const cand of escapedCandidates) {
          if (srcLC.includes(cand.toLowerCase())) {
            escapedMatch = true;
            break;
          }
        }
        if (escapedMatch) {
          break;
        }
      }
    }
    sdk?.console?.log?.(
      `[Reflector++][detect] jsInQuote literal=${literalMatch} escaped=${escapedMatch}`,
    );
    if (literalMatch) {
      out.push({ char: payload, context: "jsInQuote" });
    } else if (escapedMatch) {
      out.push({ char: payload, context: "jsInQuoteEscaped" });
    }
  }

  private _detectCssInQuote(
    sdk: any,
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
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

  private _detectSlashSpaceGt(
    sdk: any,
    ctx: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
    out: Array<{ char: string; context: string }>,
  ) {
    if (!(payload === "/" || payload === " " || payload === ">")) {
      return;
    }
    sdk.console.log(`[Reflector++] checking [${payload}] is reflected`);
    const attrQuote = ctx.context.includes("attributeInQuote");
    const eventHandler = ctx.context.includes("eventHandler");
    const js = ctx.context.includes("js") || ctx.context.includes("jsInQuote");
    const css = ctx.context.includes("css") || ctx.context.includes("cssInQuote");
    const inquote = payload === "/";
    if (attrQuote) {
      sdk.console.log(`\[Reflector++] checking [${payload}] is reflected in quoted attribute`);
      const marker = prefix + payload + suffix;
      let aqFound = false;
      if (this._markerInAnyAttr(marker)) {
        out.push({ char: payload, context: "attributeInQuote" });
        aqFound = true;
      }
      if (!aqFound) {
        for (const el of this._elsMaybeHolding(marker)) {
          const attrs: Record<string, string> = this._attrsOf(el);
          for (const name in attrs) {
            const decoded = attrs[name];
            if (typeof decoded === "string" && decoded.includes(marker)) {
              out.push({ char: payload, context: "attributeEscaped" });
              aqFound = true;
              break;
            }
          }
          if (aqFound) {
            break;
          }
        }
      }
    }
    if (eventHandler) {
      const marker = prefix + payload + suffix;
      let ehFound = false;
      if (this._markerInEventHandler(marker, true) || this._markerInEventHandler(marker, false)) {
        out.push({ char: payload, context: "eventHandler" });
        ehFound = true;
      }
      if (!ehFound) {
        for (const el of this._elsMaybeHolding(marker)) {
          const attrs: Record<string, string> = this._attrsOf(el);
          for (const name in attrs) {
            if (!/^on/i.test(name)) {
              continue;
            }
            const decoded = attrs[name];
            if (typeof decoded === "string" && decoded.includes(marker)) {
              out.push({ char: payload, context: "eventHandlerEscaped" });
              ehFound = true;
              break;
            }
          }
          if (ehFound) {
            break;
          }
        }
      }
    }
    if (js) {
      if (this._isPayloadInSpecifiedContext("script", prefix + payload + suffix, inquote)) {
        out.push({ char: payload, context: inquote ? "jsInQuote" : "js" });
      }
    }
    if (css) {
      if (this._isPayloadInSpecifiedContext("style", prefix + payload + suffix, inquote)) {
        out.push({ char: payload, context: inquote ? "cssInQuote" : "css" });
      }
    }
    const jsonCtx = ctx.context.includes("jsonInQuote") || ctx.context.includes("json");
    if (jsonCtx) {
      const isQuoted = ctx.context.includes("jsonInQuote");
      const marker = prefix + payload + suffix;
      if (this._markerInJsonScriptBlock(marker, isQuoted)) {
        out.push({ char: payload, context: isQuoted ? "jsonInQuote" : "json" });
      }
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
    if (markers.some((m) => this._isPayloadInSpecifiedContext("script", m, false))) {
      out.push({ char: payload, context: "js" });
    }
    if (markers.some((m) => this._isPayloadInSpecifiedContext("style", m, false))) {
      out.push({ char: payload, context: "css" });
    }
    if (ctx.context.includes("srcdocHtmlInQuote")) {
      if (markers.some((m) => this._markerInSrcdoc(m, true))) {
        out.push({ char: payload, context: "srcdocHtmlInQuote" });
      }
    }
    if (ctx.context.includes("srcdocHtml")) {
      if (markers.some((m) => this._markerInSrcdoc(m, false))) {
        out.push({ char: payload, context: "srcdocHtml" });
      }
    }
    if (ctx.context.includes("templateHtml")) {
      const inTemplate =
        markers.some((m) => this._isPayloadInSpecifiedContext("template", m, false)) ||
        markers.some((m) => this._markerInTemplateRaw(m));
      if (inTemplate) {
        out.push({ char: payload, context: "templateHtml" });
      }
    }
    if (ctx.context.includes("jsonInQuote")) {
      if (markers.some((m) => this._markerInJsonScriptBlock(m, true))) {
        out.push({ char: payload, context: "jsonInQuote" });
      }
    }
    if (ctx.context.includes("json") && !ctx.context.includes("jsonInQuote")) {
      if (markers.some((m) => this._markerInJsonScriptBlock(m, false))) {
        out.push({ char: payload, context: "json" });
      }
    }
    if (ctx.context.includes("rawtextElement")) {
      if (markers.some((m) => this._containsTextOutsideTags(m, []))) {
        out.push({ char: payload, context: "rawtextElement" });
      }
    }
    if (ctx.context.includes("svgContext")) {
      if (markers.some((m) => this._containsTextOutsideTags(m, []))) {
        out.push({ char: payload, context: "svgContext" });
      }
    }
    if (ctx.context.includes("mathContext")) {
      if (markers.some((m) => this._containsTextOutsideTags(m, []))) {
        out.push({ char: payload, context: "mathContext" });
      }
    }
    if (ctx.context.includes("htmlComment")) {
      if (markers.some((m) => this._markerInComment(m))) {
        out.push({ char: payload, context: "htmlComment" });
      }
    }
    // A raw "<" in genuine HTML flow text is an html breakout, even when a looser
    // rawtext/comment check above already matched the same occurrence. Exclude the
    // rawtext elements (their content is not flow text) so a textarea/title-only "<"
    // stays rawtext and does not become a false html breakout.
    const flowTextExclude = ["SCRIPT", "STYLE", ...ResponseBodyPayloadGenerator._RAWTEXT_ELEMENTS];
    if (markers.some((m) => this._containsTextOutsideTags(m, flowTextExclude))) {
      out.push({ char: payload, context: "html" });
    }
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
    let matched = false;
    const alreadyHasJsInQuote = out.some(
      (r) => r.context === "jsInQuote" || r.context === "jsInQuoteEscaped",
    );
    if (!matched && !alreadyHasJsInQuote && ctx.context.includes("jsInQuote")) {
      if (
        this._isPayloadInSpecifiedContext("script", marker, true) ||
        this._isPayloadInSpecifiedContext("script", marker, false)
      ) {
        out.push({ char: payload, context: "jsInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("js")) {
      if (this._isPayloadInSpecifiedContext("script", marker, false)) {
        out.push({ char: payload, context: "js" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("cssInQuote")) {
      if (
        this._isPayloadInSpecifiedContext("style", marker, true) ||
        this._isPayloadInSpecifiedContext("style", marker, false)
      ) {
        out.push({ char: payload, context: "cssInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("css")) {
      if (this._isPayloadInSpecifiedContext("style", marker, false)) {
        out.push({ char: payload, context: "css" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("eventHandlerAttrInQuote")) {
      if (this._markerInEventHandler(marker, true)) {
        out.push({ char: payload, context: "eventHandlerAttrInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("eventHandlerAttr")) {
      if (this._markerInEventHandler(marker, false)) {
        out.push({ char: payload, context: "eventHandlerAttr" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("urlAttrInQuote")) {
      if (this._markerInUrlAttr(marker)) {
        out.push({ char: payload, context: "urlAttrInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("urlAttr")) {
      if (this._markerInUrlAttr(marker)) {
        out.push({ char: payload, context: "urlAttr" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("cssUrl")) {
      if (this._markerInCssUrl(marker)) {
        out.push({ char: payload, context: "cssUrl" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("styleAttrInQuote")) {
      if (this._markerInStyleAttr(marker)) {
        out.push({ char: payload, context: "styleAttrInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("styleAttr")) {
      if (this._markerInStyleAttr(marker)) {
        out.push({ char: payload, context: "styleAttr" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("srcsetUrlInQuote")) {
      if (this._markerInSrcsetAttr(marker)) {
        out.push({ char: payload, context: "srcsetUrlInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("srcsetUrl")) {
      if (this._markerInSrcsetAttr(marker)) {
        out.push({ char: payload, context: "srcsetUrl" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("metaRefresh")) {
      if (this._markerInMetaRefresh(marker)) {
        out.push({ char: payload, context: "metaRefresh" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("srcdocHtmlInQuote")) {
      if (this._markerInSrcdoc(marker, true)) {
        out.push({ char: payload, context: "srcdocHtmlInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("srcdocHtml")) {
      if (this._markerInSrcdoc(marker, false)) {
        out.push({ char: payload, context: "srcdocHtml" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("jsTemplateLiteral")) {
      if (this._isPayloadInSpecifiedContext("script", marker, true)) {
        out.push({ char: payload, context: "jsTemplateLiteral" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("importMapString")) {
      if (this._markerInImportMap(marker, true)) {
        out.push({ char: payload, context: "importMapString" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("importMap")) {
      if (this._markerInImportMap(marker, false)) {
        out.push({ char: payload, context: "importMap" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("jsonInQuote")) {
      if (this._markerInJsonScriptBlock(marker, true)) {
        out.push({ char: payload, context: "jsonInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("json")) {
      if (this._markerInJsonScriptBlock(marker, false)) {
        out.push({ char: payload, context: "json" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("attributeInQuote")) {
      if (this._markerInAnyAttr(marker)) {
        out.push({ char: payload, context: "attributeInQuote" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("attribute")) {
      if (this._markerInAnyAttr(marker)) {
        out.push({ char: payload, context: "attribute" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("rawtextElement")) {
      if (this._containsTextOutsideTags(marker, [])) {
        out.push({ char: payload, context: "rawtextElement" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("svgContext")) {
      if (this._containsTextOutsideTags(marker, [])) {
        out.push({ char: payload, context: "svgContext" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("mathContext")) {
      if (this._containsTextOutsideTags(marker, [])) {
        out.push({ char: payload, context: "mathContext" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("html")) {
      if (this._containsTextOutsideTags(marker)) {
        out.push({ char: payload, context: "html" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("htmlComment")) {
      if (this._markerInComment(marker)) {
        out.push({ char: payload, context: "htmlComment" });
        matched = true;
      }
    }
    if (!matched && ctx.context.includes("templateHtml")) {
      if (
        this._isPayloadInSpecifiedContext("template", marker, false) ||
        this._markerInTemplateRaw(marker)
      ) {
        out.push({ char: payload, context: "templateHtml" });
        matched = true;
      }
    }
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
    const _cssUrlChars = new Set([")", "(", "//", "http:", ";", "/", ":", " ", '"', "'"]);
    if (ctx.context.includes("cssUrl") && _cssUrlChars.has(payload)) {
      if (this._markerInCssUrl(marker)) {
        out.push({ char: payload, context: "cssUrl" });
      }
    }
    const _styleChars = new Set(["(", ")", ";", ":", "'", '"', " "]);
    if (ctx.context.includes("styleAttrInQuote") && _styleChars.has(payload)) {
      if (this._markerInStyleAttr(marker, true)) {
        out.push({ char: payload, context: "styleAttrInQuote" });
      }
    }
    if (
      ctx.context.includes("styleAttr") &&
      (_styleChars.has(payload)
        ? this._markerInStyleAttr(marker, true)
        : this._unquotedGtBreakout(payload, marker))
    ) {
      out.push({ char: payload, context: "styleAttr" });
    }
    const _srcsetChars = new Set(['"', "'", "/", ",", " "]);
    if (ctx.context.includes("srcsetUrlInQuote") || ctx.context.includes("srcsetUrl")) {
      const inSrcset = _srcsetChars.has(payload)
        ? this._markerInSrcsetAttr(marker)
        : ctx.context.includes("srcsetUrl") && this._unquotedGtBreakout(payload, marker);
      if (inSrcset) {
        const c =
          ctx.context.includes("srcsetUrlInQuote") && payload !== ">"
            ? "srcsetUrlInQuote"
            : "srcsetUrl";
        out.push({ char: payload, context: c });
      }
    }
    const _metaChars = new Set(["/", "//", "http:", ";", ":", "?", "#", '"', "<", ">"]);
    if (ctx.context.includes("metaRefresh") && _metaChars.has(payload)) {
      if (this._markerInMetaRefresh(marker)) {
        out.push({ char: payload, context: "metaRefresh" });
      }
    }
    const _srcdocChars = new Set(["<", ">", '"', "'", "&", " "]);
    for (const [context, quoted] of [
      ["srcdocHtmlInQuote", true],
      ["srcdocHtml", false],
    ] as const) {
      if (!ctx.context.includes(context) || !_srcdocChars.has(payload)) {
        continue;
      }
      if (
        this._markerInSrcdoc(marker, quoted) ||
        this._srcdocNestedQuoteEnds(prefix, payload, quoted)
      ) {
        out.push({ char: payload, context });
      }
    }
    const _jsonChars = new Set(['"', "'", ",", "}", "]", ":"]);
    if (ctx.context.includes("jsonInQuote") && _jsonChars.has(payload)) {
      if (this._markerInJsonScriptBlock(marker, true)) {
        out.push({ char: payload, context: "jsonInQuote" });
      }
    }
    if (ctx.context.includes("json") && _jsonChars.has(payload)) {
      if (this._markerInJsonScriptBlock(marker, false)) {
        out.push({ char: payload, context: "json" });
      }
    }
    const _handlerChars = new Set([";", '"', "'", "(", ")", "&", " ", "\n"]);
    if (ctx.context.includes("eventHandlerAttrInQuote") && _handlerChars.has(payload)) {
      if (this._markerInEventHandler(marker, true, true)) {
        out.push({ char: payload, context: "eventHandlerAttrInQuote" });
      }
    }
    // ">" ends an unquoted handler (and its tag), never a quoted one.
    if (
      ctx.context.includes("eventHandlerAttr") &&
      (_handlerChars.has(payload) || payload === ">")
    ) {
      if (this._markerInEventHandler(marker, false, true)) {
        out.push({ char: payload, context: "eventHandlerAttr" });
      }
    }
    const _urlChars = new Set([":", "//", "?", "#", "&", "=", "'", '"', " "]);
    if (ctx.context.includes("urlAttrInQuote") || ctx.context.includes("urlAttr")) {
      const inUrl = _urlChars.has(payload)
        ? this._markerInUrlAttr(marker)
        : ctx.context.includes("urlAttr") && this._unquotedGtBreakout(payload, marker);
      if (inUrl) {
        const c =
          ctx.context.includes("urlAttrInQuote") && payload !== ">" ? "urlAttrInQuote" : "urlAttr";
        out.push({ char: payload, context: c });
      }
    }
    const _htmlChars = new Set([">", '"', "'", "/", ";", "&"]);
    if (ctx.context.includes("html") && _htmlChars.has(payload)) {
      if (this._containsTextOutsideTags(marker)) {
        out.push({ char: payload, context: "html" });
      }
    }
    if (ctx.context.includes("htmlBaseInjection") && (payload === "<" || _htmlChars.has(payload))) {
      if (this._containsTextOutsideTags(marker)) {
        out.push({ char: payload, context: "htmlBaseInjection" });
      }
    }
    if (ctx.context.includes("domClobber")) {
      if (this._markerInAnyAttr(marker)) {
        out.push({ char: payload, context: "domClobber" });
      }
    }
    if (
      (ctx.context.includes("htmlComment") && _htmlChars.has(payload)) ||
      (ctx.context.includes("htmlComment") && payload === "-")
    ) {
      if (this._markerInComment(marker)) {
        out.push({ char: payload, context: "htmlComment" });
      }
    }
    if (ctx.context.includes("templateHtml") && _htmlChars.has(payload)) {
      if (
        this._isPayloadInSpecifiedContext("template", marker, false) ||
        this._markerInTemplateRaw(marker)
      ) {
        out.push({ char: payload, context: "templateHtml" });
      }
    }
    const _attrQuotedChars = new Set(["<", ">", "'", '"', "&"]);
    if (ctx.context.includes("attributeInQuote") && _attrQuotedChars.has(payload)) {
      if (this._markerInAnyAttr(marker)) {
        out.push({ char: payload, context: "attributeInQuote" });
      }
    }
    const _attrUnquotedChars = new Set([" ", '"', "'", ">", "<", ";", "="]);
    if (ctx.context.includes("attribute") && _attrUnquotedChars.has(payload)) {
      if (
        (this._markerInAnyAttr(marker) || this.body.includes(marker)) &&
        !this._markerOnlyInQuotedAttrValues(marker)
      ) {
        out.push({ char: payload, context: "attribute" });
      }
    }
    if (ctx.context.includes("rawtextElement")) {
      const isClosingTag = /^<\/[a-z]+>$/i.test(payload);
      const _rawtextChars = new Set([">", "/", '"', "'", ";"]);
      if (isClosingTag || _rawtextChars.has(payload)) {
        if (this.body.includes(marker)) {
          out.push({ char: payload, context: "rawtextElement" });
        }
      }
    }
    const _svgChars = new Set(["<", ">", "/", '"', "'", ";"]);
    if (ctx.context.includes("svgContext") && _svgChars.has(payload)) {
      if (this._containsTextOutsideTags(marker, [])) {
        out.push({ char: payload, context: "svgContext" });
      }
    }
    if (ctx.context.includes("mathContext") && _svgChars.has(payload)) {
      if (this._containsTextOutsideTags(marker, [])) {
        out.push({ char: payload, context: "mathContext" });
      }
    }
    if (
      ctx.context.includes("scriptDataBlock") &&
      ["<", "/", ">"].includes(payload) &&
      this._markerInDataBlockScript(marker)
    ) {
      out.push({ char: payload, context: "scriptDataBlock" });
    }
    const _jsUriChars = new Set(["(", ")", ";", "'", '"', "//", "\\", "\n"]);
    if (ctx.context.includes("jsUri") && _jsUriChars.has(payload)) {
      if (this._markerInJsUri(marker)) {
        out.push({ char: payload, context: "jsUri" });
      }
    }
    const _dataUriChars = new Set(["/", ",", ";", "<", ">", "'", '"']);
    if (ctx.context.includes("dataUri") && _dataUriChars.has(payload)) {
      if (this._markerInDataUri(marker)) {
        out.push({ char: payload, context: "dataUri" });
      }
    }
    const _templateLiteralChars = new Set([
      "$",
      "{",
      "}",
      "`",
      "\\",
      "<",
      ">",
      "/",
      ";",
      "(",
      ")",
      "*",
    ]);
    if (ctx.context.includes("jsTemplateLiteral") && _templateLiteralChars.has(payload)) {
      if (this._isPayloadInSpecifiedContext("script", marker, true)) {
        out.push({ char: payload, context: "jsTemplateLiteral" });
      }
    }
    const _importMapChars = new Set(['"', "'", ",", "}", "]", ":", "\\", "<", "/"]);
    if (ctx.context.includes("importMapString") && _importMapChars.has(payload)) {
      if (this._markerInImportMap(marker, true)) {
        out.push({ char: payload, context: "importMapString" });
      }
    }
    if (ctx.context.includes("importMap") && _importMapChars.has(payload)) {
      if (this._markerInImportMap(marker, false)) {
        out.push({ char: payload, context: "importMap" });
      }
    }
    const _jsChars = new Set(["<", ">", "/", ";", "'", '"', "`", "(", ")", "{", "}", "*"]);
    const alreadyHasJsInQuote = out.some(
      (r) => r.context === "jsInQuote" || r.context === "jsInQuoteEscaped",
    );
    if (!alreadyHasJsInQuote && ctx.context.includes("jsInQuote") && _jsChars.has(payload)) {
      if (this._isPayloadInSpecifiedContext("script", marker, true)) {
        out.push({ char: payload, context: "jsInQuote" });
      }
    }
    if (ctx.context.includes("js") && _jsChars.has(payload)) {
      if (this._isPayloadInSpecifiedContext("script", marker, false)) {
        out.push({ char: payload, context: "js" });
      }
    }
    const _cssChars = new Set(["<", ">", "/", ";", "(", ")", ":", "@"]);
    if (ctx.context.includes("cssInQuote") && _cssChars.has(payload)) {
      if (this._isPayloadInSpecifiedContext("style", marker, true)) {
        out.push({ char: payload, context: "cssInQuote" });
      }
    }
    if (ctx.context.includes("css") && _cssChars.has(payload)) {
      if (this._isPayloadInSpecifiedContext("style", marker, false)) {
        out.push({ char: payload, context: "css" });
      }
    }
  }

  // With `decoded`, a marker in the entity-decoded handler value counts as well.
  private _markerInEventHandler(marker: string, quoted: boolean, decoded = false): boolean {
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const [name, value] of Object.entries(attrs)) {
        if (!/^on/i.test(name)) {
          continue;
        }
        const raw = this._getRawAttrDetail(el, name);
        if (!raw || (raw.quote !== "") !== quoted) {
          continue;
        }
        if (raw.value.includes(marker)) {
          return true;
        }
        // The handler runs the entity-decoded value, so an encoded quote is live JS, and an
        // encoded line break ends a // comment. An encoded char cannot end the attribute,
        // and an encoded "&" starts no entity.
        if (
          decoded &&
          !/[<>&]|[^\S\n]/.test(marker) &&
          this._decodedJsCharLive(value, marker, raw.quote)
        ) {
          return true;
        }
      }
    }
    return ResponseBodyPayloadGenerator._spansContain(
      this._handlerSpans(),
      this.body,
      marker,
      true,
    );
  }

  // Whether a marker in the decoded JS of an attribute (a handler, a javascript: URL) carries
  // a live char. An encoded copy of the attribute's own quote cannot end the attribute: it
  // only acts where it ends the JS string around it (onclick="f(&quot;VAL&quot;)"), a string
  // the page opened before the probe.
  private _decodedJsCharLive(decodedValue: string, marker: string, attrQuote: string): boolean {
    const at = decodedValue.indexOf(marker);
    if (at === -1) {
      return false;
    }
    if (attrQuote === "" || !marker.includes(attrQuote)) {
      return true;
    }
    const { quote, open } = this._jsQuoteOpenAt(decodedValue, at);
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
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      for (const [name, value] of Object.entries(this._attrsOf(el))) {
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
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const [name, value] of Object.entries(attrs)) {
        if (!this._urlAttrs.has(name.toLowerCase())) {
          continue;
        }
        const raw = this._getRawAttrDetail(el, name);
        if (!raw) {
          continue;
        }
        if (rawLive && raw.value.includes(marker)) {
          return true;
        }
        if (!scheme.test(value.replace(/[\t\n\r]/g, ""))) {
          continue;
        }
        if (liveIn(value, raw.quote)) {
          return true;
        }
      }
    }
    return rawLive && this._markerInRawAttrFallback(marker);
  }

  private _markerInUrlAttr(marker: string): boolean {
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const name in attrs) {
        if (!this._urlAttrs.has(name.toLowerCase())) {
          continue;
        }
        const raw = this._getRawAttrDetail(el, name);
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
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      if (!("style" in attrs)) {
        continue;
      }
      const raw = this._getRawAttrDetail(el, "style");
      if (!raw) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (
        decoded &&
        !/[<>&\s]/.test(marker) &&
        this._decodedJsCharLive(attrs["style"] ?? "", marker, raw.quote)
      ) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private _markerInAnyAttr(marker: string): boolean {
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      for (const name in attrs) {
        const raw = this._getRawAttrDetail(el, name);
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
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      if (!("style" in attrs)) {
        continue;
      }
      const raw = this._getRawAttrDetail(el, "style");
      if (!raw) {
        continue;
      }
      if (/\burl\s*\(/i.test(raw.value) && raw.value.includes(marker)) {
        return true;
      }
      // The browser parses the entity-decoded value as CSS (see _markerInStyleAttr).
      const css = attrs["style"] ?? "";
      if (
        !/[<>&\s]/.test(marker) &&
        /\burl\s*\(/i.test(css) &&
        this._decodedJsCharLive(css, marker, raw.quote)
      ) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private _markerInSrcsetAttr(marker: string): boolean {
    for (const el of this._elsMaybeHolding(marker) as HTMLElement[]) {
      const attrs: Record<string, string> = this._attrsOf(el);
      if (!("srcset" in attrs)) {
        continue;
      }
      const raw = this._getRawAttrDetail(el, "srcset");
      if (raw && raw.value.includes(marker)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  private _markerInMetaRefresh(marker: string): boolean {
    for (const el of this._select("meta")) {
      const httpEquiv = (el.getAttribute?.("http-equiv") || "").toLowerCase();
      if (httpEquiv !== "refresh") {
        continue;
      }
      const raw = this._getRawAttrDetail(el, "content");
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
    for (const el of this._select("iframe")) {
      const raw = this._getRawAttrDetail(el, "srcdoc");
      if (!raw) {
        continue;
      }
      const isQuoted = raw.quote === '"' || raw.quote === "'";
      if (quoted !== isQuoted) {
        continue;
      }
      if (raw.value.includes(marker)) {
        return true;
      }
      if (marker.includes("<") && this._attrsOf(el)["srcdoc"]?.includes(marker)) {
        return true;
      }
    }
    return this._markerInRawAttrFallback(marker);
  }

  // Whether `quote`, after `prefix`, ends a quoted attribute value of a tag in the document a
  // srcdoc holds (<iframe srcdoc="<img alt='VAL'>">). The frame parses the entity-decoded
  // value, so an encoded quote does it as well as a raw one.
  private _srcdocNestedQuoteEnds(prefix: string, quote: string, quoted: boolean): boolean {
    if (quote !== '"' && quote !== "'") {
      return false;
    }
    for (const el of this._select("iframe")) {
      const raw = this._getRawAttrDetail(el, "srcdoc");
      if (!raw || (raw.quote !== "") !== quoted) {
        continue;
      }
      const doc = this._attrsOf(el)["srcdoc"];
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
    for (const el of inner._elsMaybeHolding(value) as HTMLElement[]) {
      for (const name in inner._attrsOf(el)) {
        const raw = inner._getRawAttrDetail(el, name);
        if (raw?.quote && raw.value.includes(value)) {
          return raw.quote;
        }
      }
    }
    return undefined;
  }

  private _markerInImportMap(marker: string, inquote: boolean): boolean {
    for (const el of this._select("script")) {
      const type = (el.getAttribute?.("type") || "").toLowerCase();
      if (type !== "importmap") {
        continue;
      }
      const src: string =
        typeof el.rawText === "string" ? el.rawText : typeof el.text === "string" ? el.text : "";
      if (!src) {
        continue;
      }
      if (inquote) {
        let pos = -1;
        while ((pos = src.indexOf(marker, pos + 1)) !== -1) {
          if (this._isInsideJsQuotedStringAt(src, pos)) {
            return true;
          }
        }
      } else {
        if (src.includes(marker)) {
          return true;
        }
      }
    }
    return false;
  }

  private _markerInJsonScriptBlock(marker: string, inquote: boolean): boolean {
    for (const el of this._select("script")) {
      const type = (el.getAttribute?.("type") || "").toLowerCase();
      if (!/(?:application|text)\/(?:json|ld\+json)/.test(type)) {
        continue;
      }
      const src: string =
        typeof el.rawText === "string" ? el.rawText : typeof el.text === "string" ? el.text : "";
      if (!src) {
        continue;
      }
      if (inquote) {
        let pos = -1;
        while ((pos = src.indexOf(marker, pos + 1)) !== -1) {
          if (this._isInsideJsQuotedStringAt(src, pos)) {
            return true;
          }
        }
        if (src.includes(marker)) {
          return true;
        }
      } else {
        if (src.includes(marker)) {
          return true;
        }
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
    for (const q of ["'", '"']) {
      if (q !== quoteChar) {
        set.add(q);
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
    for (const q of ["'", '"']) {
      if (q !== quote) {
        set.add(q);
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
    for (const q of ["'", '"']) {
      if (q !== quote) {
        set.add(q);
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
  private _hasAncestorTag(node: any, tagUpper: string): boolean {
    let p: any = node;
    while (p) {
      if (p.rawTagName && String(p.rawTagName).toUpperCase() === tagUpper) {
        return true;
      }
      p = p.parentNode;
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

  private _findAncestorTag(node: any, tagSet: Set<string>): string | null {
    let p: any = node;
    while (p) {
      if (p.rawTagName && tagSet.has(String(p.rawTagName).toUpperCase())) {
        return String(p.rawTagName).toUpperCase();
      }
      p = p.parentNode;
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
    node: any,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: any,
  ): boolean {
    const isElement = node?.nodeType === 1 && typeof node?.rawTagName === "string";
    if (!isElement) {
      return false;
    }
    const tag = (node.rawTagName || "").toUpperCase();
    if (!(tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE")) {
      return false;
    }
    const text = typeof node.rawText === "string" ? node.rawText : (node.text as string) || "";
    if (!text || !text.includes(reflectedValue)) {
      return false;
    }
    if (tag === "SCRIPT") {
      return this._handleScriptText(text, node, reflectedValue, payloadSet, contextSet, sdk);
    }
    if (tag === "STYLE") {
      return this._handleStyleText(text, reflectedValue, payloadSet, contextSet);
    }
    if (tag === "TEMPLATE") {
      contextSet.add("templateHtml");
      this._addHtmlProbes(payloadSet);
      return true;
    }
    return false;
  }

  private _handleScriptText(
    text: string,
    node: any,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: any,
  ): boolean {
    const typeAttr = (node.getAttribute?.("type") || "") as string;
    if (this._isJsExecutableScriptType(typeAttr)) {
      const quotes = this._getQuoteInfo(text, reflectedValue);
      const quote = quotes[0] || "";
      let ctx = "js";
      if (quote === "`") {
        ctx = "jsTemplateLiteral";
        payloadSet.add("`");
        payloadSet.add("\\");
        payloadSet.add("$");
        payloadSet.add("{");
        payloadSet.add("}");
        for (const q of ["'", '"']) {
          payloadSet.add(q);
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
        for (const q of ["'", '"', "`"]) {
          if (q !== quote) {
            payloadSet.add(q);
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
      try {
        sdk?.console?.log?.(
          `[Reflector++][gen] SCRIPT hit: type="${typeAttr}" exec=true ctx=${ctx} quote=${JSON.stringify(
            quote,
          )}`,
        );
      } catch {}
      return true;
    }
    const t = (typeAttr || "").toLowerCase();
    if (t === "importmap") {
      const quotes = this._getQuoteInfo(text, reflectedValue);
      const quote = quotes[0] || '"';
      contextSet.add(quotes.length ? "importMapString" : "importMap");
      payloadSet.add(quote);
      payloadSet.add("\\");
      payloadSet.add(",");
      payloadSet.add("}");
      payloadSet.add("]");
      payloadSet.add(":");
      // The HTML parser ends the map at "</script", whatever the JSON escaping.
      payloadSet.add("<");
      payloadSet.add("/");
      try {
        sdk?.console?.log?.(
          `[Reflector++][gen] SCRIPT hit: type="importmap" ctx=${quotes.length ? "importMapString" : "importMap"}`,
        );
      } catch {}
      return true;
    }
    if (/(?:application|text)\/(?:json|ld\+json)/.test(t)) {
      const quotes = this._getQuoteInfo(text, reflectedValue);
      const quote = quotes[0] || '"';
      contextSet.add(quotes.length ? "jsonInQuote" : "json");
      payloadSet.add(quote);
      payloadSet.add("\\");
      payloadSet.add(",");
      payloadSet.add("}");
      payloadSet.add("]");
      payloadSet.add(":");
      payloadSet.add("<");
      payloadSet.add("/");
      try {
        sdk?.console?.log?.(
          `[Reflector++][gen] SCRIPT hit: type="${typeAttr}" exec=false ctx=${quotes.length ? "jsonInQuote" : "json"} quote=${JSON.stringify(
            quote,
          )}`,
        );
      } catch {}
      return true;
    }
    // Any other type (text/x-template, text/plain, speculationrules, ...) is a data
    // block the browser never runs, but the HTML parser still ends it at "</script",
    // so a "</script>" breakout is a direct XSS whatever the type.
    contextSet.add("scriptDataBlock");
    // A template engine renders a templating type's body as HTML (Q8).
    if (_TEMPLATING_SCRIPT_TYPES.has(typeAttr.trim().toLowerCase())) {
      contextSet.add("scriptDataBlockTemplate");
    }
    payloadSet.add("<");
    payloadSet.add("/");
    payloadSet.add(">");
    return true;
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
      for (const q of ["'", '"']) {
        if (q !== quote) {
          payloadSet.add(q);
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
    node: any,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
    sdk: any,
  ): boolean {
    const isTextNode = node?.nodeType === 3 || node?.constructor?.name === "TextNode";
    const text = isTextNode ? this._textOf(node) : undefined;
    if (typeof text !== "string" || !text.includes(reflectedValue)) {
      return false;
    }
    const parent = node.parentNode;
    if (parent?.rawTagName) {
      const tag = parent.rawTagName.toUpperCase();
      if (tag === "SCRIPT") {
        return this._handleScriptText(text, parent, reflectedValue, payloadSet, contextSet, sdk);
      } else if (tag === "STYLE") {
        return this._handleStyleText(text, reflectedValue, payloadSet, contextSet);
      } else {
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
    } else {
      this._addHtmlProbes(payloadSet);
      contextSet.add("html");
      return true;
    }
  }

  // Whether a comment holds `marker`. The value may reflect in a comment and elsewhere (a
  // script string), or the comment may hold the baseline value only by chance: a copy
  // outside every comment breaks out of none.
  private _markerInComment(marker: string): boolean {
    if (!this.body.includes(marker)) {
      return false;
    }
    if (!this._commentTexts) {
      this._commentTexts = [];
      for (const node of this._nodes()) {
        if (node?.nodeType !== 8 && node?.constructor?.name !== "CommentNode") {
          continue;
        }
        const text = this._textOf(node);
        if (typeof text === "string") {
          this._commentTexts.push(text);
        }
      }
    }
    return this._commentTexts.some((text) => text.includes(marker)) || this.inOpenComment(marker);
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
    node: any,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): boolean {
    const isCommentNode = node?.nodeType === 8 || node?.constructor?.name === "CommentNode";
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
    node: any,
    reflectedValue: string,
    payloadSet: Set<string>,
    contextSet: Set<string>,
  ): void {
    const isElement = node?.nodeType === 1 && typeof node?.rawTagName === "string";
    if (!isElement) {
      return;
    }
    const el = node;
    const attrs: Record<string, string> = this._attrsOf(el);
    for (const name in attrs) {
      const decoded = attrs[name];
      if (!decoded || !decoded.includes(reflectedValue)) {
        continue;
      }
      const raw = this._getRawAttrDetail(el, name);
      const lower = name.toLowerCase();
      const tagName = (el.rawTagName || "").toUpperCase();
      if (/^on[a-z0-9_:-]+$/i.test(lower)) {
        const quoted = raw?.quote === '"' || raw?.quote === "'";
        if (quoted) {
          contextSet.add("eventHandlerAttrInQuote");
          this._addJsHandlerProbes(payloadSet, raw.quote);
        } else {
          contextSet.add("eventHandlerAttr");
          this._addJsHandlerProbes(payloadSet);
          payloadSet.add("");
        }
        // The handler runs the entity-decoded value, so a string delimited by &quot; or
        // &#39; is found there.
        if (raw) {
          this._flagJsTrap(
            decoded,
            reflectedValue,
            "eventHandler",
            quoted ? raw.quote : " ",
            payloadSet,
            contextSet,
          );
        }
        return;
      }
      if (lower === "style") {
        const quoted = raw?.quote === '"' || raw?.quote === "'";
        if (quoted) {
          contextSet.add("styleAttrInQuote");
          contextSet.add(raw.quote === '"' ? "attrInDQuote" : "attrInSQuote");
          this._addStyleAttrProbes(payloadSet, raw.quote);
        } else {
          contextSet.add("styleAttr");
          this._addStyleAttrProbes(payloadSet);
          payloadSet.add("");
        }
        if (/\burl\s*\(/i.test(decoded)) {
          contextSet.add("cssUrl");
          this._addCssUrlProbes(payloadSet);
        }
        return;
      }
      if (this._urlAttrs.has(lower)) {
        const attrVal = raw?.value ?? decoded;
        const refIdx = attrVal.indexOf(reflectedValue);
        const beforeRef = refIdx >= 0 ? attrVal.substring(0, refIdx) : "";
        const quoted = raw?.quote === '"' || raw?.quote === "'";
        if (/^\s*javascript\s*:/i.test(beforeRef)) {
          contextSet.add("jsUri");
          this._addJsUriProbes(payloadSet, quoted ? raw.quote : undefined);
          const src = ResponseBodyPayloadGenerator._jsUriSource(decoded);
          if (raw) {
            this._flagJsTrap(
              src,
              reflectedValue,
              "jsUri",
              quoted ? raw.quote : " ",
              payloadSet,
              contextSet,
            );
          }
          return;
        }
        if (/^\s*data\s*:/i.test(beforeRef)) {
          contextSet.add("dataUri");
          this._addDataUriProbes(payloadSet, quoted ? raw.quote : undefined);
          return;
        }
        this._noteSchemeTarget(el, lower, beforeRef, contextSet);
        if (quoted) {
          contextSet.add("urlAttrInQuote");
          contextSet.add(raw.quote === '"' ? "attrInDQuote" : "attrInSQuote");
          payloadSet.add(raw.quote);
          this._addUrlProbes(payloadSet, true, raw.quote);
        } else {
          contextSet.add("urlAttr");
          this._addUrlProbes(payloadSet, false);
          payloadSet.add("");
        }
        return;
      }
      if (lower === "srcset") {
        const quoted = raw?.quote === '"' || raw?.quote === "'";
        if (quoted) {
          contextSet.add("srcsetUrlInQuote");
          contextSet.add(raw.quote === '"' ? "attrInDQuote" : "attrInSQuote");
          payloadSet.add(raw.quote);
        } else {
          contextSet.add("srcsetUrl");
          payloadSet.add("");
          payloadSet.add(" ");
          payloadSet.add(">");
        }
        payloadSet.add("/");
        payloadSet.add(",");
        return;
      }
      if (tagName === "META" && lower === "content") {
        const httpEquiv = (el.getAttribute?.("http-equiv") || "").toLowerCase();
        if (httpEquiv === "refresh" && /url\s*=/.test(decoded)) {
          contextSet.add("metaRefresh");
          const metaQuote = raw?.quote === "'" ? "'" : '"';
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
          return;
        }
      }
      if (tagName === "IFRAME" && lower === "srcdoc") {
        const quoted = raw?.quote === '"' || raw?.quote === "'";
        if (quoted) {
          contextSet.add("srcdocHtmlInQuote");
          contextSet.add(raw.quote === '"' ? "attrInDQuote" : "attrInSQuote");
          payloadSet.add(raw.quote);
          for (const q of ["'", '"']) {
            if (q !== raw.quote) {
              payloadSet.add(q);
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
        const nested = ResponseBodyPayloadGenerator._srcdocNestedQuote(decoded, reflectedValue);
        if (nested) {
          contextSet.add(`srcdocNestedAttr:${nested}`);
          payloadSet.add(nested);
        }
        return;
      }
      if (
        (tagName === "ANIMATE" || tagName === "SET") &&
        ["values", "to", "from"].includes(lower)
      ) {
        const attrVal = raw?.value ?? decoded;
        this._noteSchemeTarget(
          el,
          lower,
          attrVal.substring(0, Math.max(0, attrVal.indexOf(reflectedValue))),
          contextSet,
        );
      }
      if (lower === "id" || lower === "name") {
        contextSet.add("domClobber");
      }
      if (!raw) {
        contextSet.add("attributeEscaped");
        return;
      }
      if (raw.value.includes(reflectedValue)) {
        this.addAttrValueContext(raw.quote, payloadSet, contextSet);
      } else {
        contextSet.add("attributeEscaped");
      }
      return;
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
  private _matchesIn(text: string, offset: number, [prefix, re]: [string, RegExp]): boolean {
    const lower = this._bodyLower();
    if (lower.length !== this.body.length) {
      return new RegExp(re.source, "i").test(text);
    }
    let at = lower.indexOf(prefix, offset);
    while (at !== -1 && at < offset + text.length) {
      re.lastIndex = at - offset;
      if (re.test(text)) {
        return true;
      }
      at = lower.indexOf(prefix, at + 1);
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
    if (contextSet.size === 0 && markers.some((m) => this._containsTextOutsideTags(m))) {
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
