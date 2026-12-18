import type { LogSdk } from "#core/types";
import { safeDecodeURIComponent } from "#utils/decode";

// Payload generator for XML responses (application/xml, text/xml, RSS, Atom; Q16). The body
// is parsed as XML, not HTML: a reflection is in text, a tag, a quoted attribute value,
// CDATA, a comment or a processing instruction, and only raw chars count (an entity is
// never markup in XML). Same generate()/detect() contract as the JSON and JS generators.

export type XmlContext =
  "xmlText" | "xmlTag" | "xmlAttrDQuote" | "xmlAttrSQuote" | "xmlCdata" | "xmlComment" | "xmlPi";

const STATES: XmlContext[] = [
  "xmlText",
  "xmlTag",
  "xmlAttrDQuote",
  "xmlAttrSQuote",
  "xmlCdata",
  "xmlComment",
  "xmlPi",
];
const TEXT = 0,
  TAG = 1,
  ATTR_DQUOTE = 2,
  ATTR_SQUOTE = 3,
  CDATA = 4,
  COMMENT = 5,
  PROC_INSTRUCTION = 6,
  DECL = 7;

// Each construct and the text that ends it, from text state.
const OPENERS: Array<[string, number, string]> = [
  ["<![CDATA[", CDATA, "]]>"],
  ["<!--", COMMENT, "-->"],
  ["<?", PROC_INSTRUCTION, "?>"],
  ["<!", DECL, ">"],
];

// The chars that leave each position, beyond the "<", ">", "=" and quote that build an
// element in the XHTML namespace.
export const XML_CLOSERS: Record<XmlContext, string[]> = {
  xmlText: [],
  xmlTag: [],
  xmlAttrDQuote: ['"'],
  xmlAttrSQuote: ["'"],
  xmlCdata: ["]", ">"],
  xmlComment: ["-", ">"],
  xmlPi: ["?", ">"],
};

// The lexer state, and the text that ends the construct it is in.
interface XmlLex {
  state: number;
  closer: string;
}

// Moves `lex` past body[i], a "<" when in text; returns how many chars that read.
function xmlStep(lex: XmlLex, body: string, i: number): number {
  const char = body[i];
  if (lex.state === TEXT) {
    return enterMarkup(lex, body, i);
  }
  if (lex.state === TAG) {
    lex.state = tagStateAfter(char);
    return 1;
  }
  if (lex.state === ATTR_DQUOTE || lex.state === ATTR_SQUOTE) {
    lex.state = quotedStateAfter(lex.state, char);
    return 1;
  }
  if (!body.startsWith(lex.closer, i)) {
    return 1;
  }
  lex.state = TEXT;
  return lex.closer.length;
}

// After a "<" in text: the construct it opens, or a tag.
function enterMarkup(lex: XmlLex, body: string, i: number): number {
  const opener = OPENERS.find(([open]) => body.startsWith(open, i));
  if (!opener) {
    lex.state = TAG;
    return 1;
  }
  [, lex.state, lex.closer] = opener;
  return opener[0].length;
}

function tagStateAfter(char: string | undefined): number {
  if (char === '"') {
    return ATTR_DQUOTE;
  }
  if (char === "'") {
    return ATTR_SQUOTE;
  }
  return char === ">" ? TEXT : TAG;
}

function quotedStateAfter(state: number, char: string | undefined): number {
  const quote = state === ATTR_DQUOTE ? '"' : "'";
  return char === quote ? TAG : state;
}

export const XmlResponseBodyPayloadGenerator = class {
  body: string;
  private _table?: Uint8Array;

  constructor(body: string) {
    this.body = body;
  }

  // The lexer state before every body position, in one pass.
  private _states(): Uint8Array {
    if (this._table) {
      return this._table;
    }
    const body = this.body;
    const table = new Uint8Array(body.length + 1);
    const lex: XmlLex = { state: TEXT, closer: "" };
    let i = 0;
    while (i < body.length) {
      const state = lex.state;
      table[i] = state;
      const step = state === TEXT && body[i] !== "<" ? 1 : xmlStep(lex, body, i);
      for (let k = 1; k < step && i + k < body.length; k++) {
        table[i + k] = state;
      }
      i += step;
    }
    table[body.length] = lex.state;
    this._table = table;
    return table;
  }

  // A doctype or other declaration is not a reflection context.
  public contextAt(index: number): XmlContext | undefined {
    const state = this._states()[Math.max(0, Math.min(index, this.body.length))] ?? DECL;
    return state === DECL ? undefined : STATES[state];
  }

  private _contextsOf(needle: string, offset: number): Set<XmlContext> {
    const out = new Set<XmlContext>();
    if (!needle) {
      return out;
    }
    let idx = -1;
    while ((idx = this.body.indexOf(needle, idx + 1)) !== -1) {
      const ctx = this.contextAt(idx + offset);
      if (ctx) {
        out.add(ctx);
      }
    }
    return out;
  }

  public generate(sdk: LogSdk, reflectedValue: string): { payload: string[]; context: string[] } {
    const decoded = safeDecodeURIComponent(reflectedValue);
    const contexts = new Set([
      ...this._contextsOf(reflectedValue, 0),
      ...this._contextsOf(decoded, 0),
    ]);
    if (contexts.size === 0) {
      contexts.add("xmlText");
    }
    const payload = new Set(["<", ">", "=", '"', "'", "/", ":"]);
    for (const context of contexts) {
      for (const char of XML_CLOSERS[context]) {
        payload.add(char);
      }
    }
    sdk.console.log?.(`[Reflector++] XML payload generation contexts: ${[...contexts].join(", ")}`);
    return { payload: [...payload], context: [...contexts] };
  }

  public detect(
    sdk: LogSdk,
    _context: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
  ): Array<{ char: string; context: string }> {
    const found = this._contextsOf(`${prefix}${payload}${suffix}`, prefix.length);
    sdk.console.log?.(
      `[Reflector++] XML detect payload=${payload} contexts=${[...found].join(", ")}`,
    );
    return [...found].map((context) => ({ char: payload, context }));
  }
};

// Server-sent events (text/event-stream; Q16). A raw line break in a field value starts a
// new field: the value can add its own event, id, retry or data lines.
export const SseResponseBodyPayloadGenerator = class {
  body: string;

  constructor(body: string) {
    this.body = body;
  }

  public generate(sdk: LogSdk, _reflectedValue: string): { payload: string[]; context: string[] } {
    sdk.console.log?.("[Reflector++] Event stream payload generation");
    return { payload: ["\n", "\r"], context: ["eventStream"] };
  }

  public detect(
    _sdk: LogSdk,
    _context: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
  ): Array<{ char: string; context: string }> {
    return this.body.includes(`${prefix}${payload}${suffix}`)
      ? [{ char: payload, context: "eventStream" }]
      : [];
  }
};
