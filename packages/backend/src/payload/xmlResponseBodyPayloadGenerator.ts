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
  DQ = 2,
  SQ = 3,
  CDATA = 4,
  COMMENT = 5,
  PI = 6,
  DECL = 7;

// Each construct and the text that ends it, from text state.
const OPENERS: Array<[string, number, string]> = [
  ["<![CDATA[", CDATA, "]]>"],
  ["<!--", COMMENT, "-->"],
  ["<?", PI, "?>"],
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
    let state = TEXT;
    let closer = "";
    let i = 0;
    while (i < body.length) {
      table[i] = state;
      const ch = body[i];
      let step = 1;
      if (state === TEXT && ch === "<") {
        const opener = OPENERS.find(([open]) => body.startsWith(open, i));
        if (opener) {
          [, state, closer] = opener;
          step = opener[0].length;
        } else {
          state = TAG;
        }
      } else if (state === TAG) {
        if (ch === '"') {
          state = DQ;
        } else if (ch === "'") {
          state = SQ;
        } else if (ch === ">") {
          state = TEXT;
        }
      } else if ((state === DQ && ch === '"') || (state === SQ && ch === "'")) {
        state = TAG;
      } else if (state >= CDATA && body.startsWith(closer, i)) {
        state = TEXT;
        step = closer.length;
      }
      for (let k = 1; k < step && i + k < body.length; k++) {
        table[i + k] = table[i]!;
      }
      i += step;
    }
    table[body.length] = state;
    this._table = table;
    return table;
  }

  // A doctype or other declaration is not a reflection context.
  public contextAt(index: number): XmlContext | undefined {
    const state = this._states()[Math.max(0, Math.min(index, this.body.length))]!;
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
    for (const c of contexts) {
      for (const ch of XML_CLOSERS[c]) {
        payload.add(ch);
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
