import type { HookSdk } from "#core/hooks";
import { JsLexer } from "#payload/jsQuoteTable";
import type { EngineHooks } from "#core/hooks";
import { decodeJsHexUnicodeEscapes, safeDecodeURIComponent } from "#utils/decode";

// prepare() lexes for about this long per turn, checking the clock every LEX_STEPS steps
// (a step can jump a long string, so steps alone do not bound a turn).
const LEX_MS_PER_TURN = 50;
const LEX_STEPS = 2_000;

// A JsLexer state: the enclosing quote char, "//", "/*", "regex", or "" in code.
type LexState = "" | '"' | "'" | "`" | "//" | "/*" | "regex";

// Payload generator for standalone JavaScript responses (application/javascript,
// text/javascript, ...). The whole body is script, so -- unlike the HTML-aware
// ResponseBodyPayloadGenerator -- context is decided purely by JS string state:
// inside "..." / '...' is a string, inside `...` a template literal, otherwise
// executable code. Mirrors JsonResponseBodyPayloadGenerator's generate()/detect()
// contract so probeRunner can swap it in by content-type.
class JsResponseBodyPayloadGenerator {
  body: string;
  private lexer?: JsLexer;

  constructor(body: string) {
    this.body = body;
  }

  // Lexer states, indexed by the codes stored in the table.
  private static readonly STATES = ["", '"', "'", "`", "//", "/*", "regex"] as const;

  // Inert positions, with the chars that end them: a value there runs only when one of
  // them arrives and puts what follows back in code.
  private static readonly TERMINATORS: Record<string, string[]> = {
    "//": ["\n", "\u2028"],
    "/*": ["*/"],
    regex: ["/"],
  };

  // Lexical state before every body position (JsLexer), built once per body: by prepare()
  // a turn at a time, or here in one go when nothing prepared it.
  private lexStates(): Uint8Array {
    const lexer = this.lexerOf();
    lexer.advance(Infinity);
    return lexer.table;
  }

  private lexerOf(): JsLexer {
    this.lexer ??= new JsLexer(this.body);
    return this.lexer;
  }

  /**
   * Builds the lexer table over several turns, yielding between them: a dense
   * multi-megabyte bundle takes seconds to lex in QuickJS. Await it before generate(),
   * detect() or isInScriptOutsideString() on a large body.
   */
  public async prepare(hooks: EngineHooks): Promise<void> {
    const lexer = this.lexerOf();
    while (!lexer.done) {
      const until = hooks.now() + LEX_MS_PER_TURN;
      let isFinished = lexer.advance(LEX_STEPS);
      while (!isFinished && hooks.now() < until) {
        isFinished = lexer.advance(LEX_STEPS);
      }
      if (!isFinished) {
        await hooks.yieldToHost();
      }
    }
  }

  // Lexical state at `index`: the enclosing quote char, "//", "/*", "regex", or "" in code.
  private lexStateAt(index: number): LexState {
    const code = this.lexStates()[Math.max(0, Math.min(index, this.body.length))] ?? 0;
    return JsResponseBodyPayloadGenerator.STATES[code] ?? "";
  }

  // A comment or regex literal yields no context of its own: see TERMINATORS.
  private contextAt(index: number): string[] {
    const quote = this.lexStateAt(index);
    if (quote in JsResponseBodyPayloadGenerator.TERMINATORS) {
      return [];
    }
    if (quote === "`") {
      return ["jsTemplateLiteral"];
    }
    if (quote === "'") {
      return ["jsInQuote", "jsInSQuote"];
    }
    if (quote === '"') {
      return ["jsInQuote"];
    }
    return ["js"];
  }

  private variantsOf(value: string): string[] {
    const set = new Set<string>();
    const once = safeDecodeURIComponent(value);
    const twice = safeDecodeURIComponent(once);
    const jsEscaped = decodeJsHexUnicodeEscapes(twice);
    [value, once, twice, jsEscaped].forEach((variant) => set.add(variant));
    return Array.from(set);
  }

  public generate(sdk: HookSdk, reflectedValue: string): { payload: string[]; context: string[] } {
    // Dangerous-only probe set: string/template breakout, code injection, and the
    // "<" + "/" pair used to detect a "</script>" escape (scored high, not critical,
    // for an external script). No benign chars -- any survivor is a real breakout, so
    // the confirmed-breakout gate stays meaningful on noisy ad traffic.
    const payloadSet = new Set<string>([
      '"',
      "'",
      "`",
      "\\",
      "(",
      ")",
      ";",
      "<",
      "/",
      "{",
      "}",
      "$",
    ]);
    const contextSet = new Set<string>();
    const markerBase = safeDecodeURIComponent(safeDecodeURIComponent(reflectedValue));
    // Servers often echo the value still percent-encoded (e.g. "%2C" inside a URL in a
    // string); without the encoded forms nothing matches and the context falls back to
    // code position ("js") -- the most severe one -- with no evidence for it.
    const candidates = new Set([
      ...this.variantsOf(markerBase),
      reflectedValue,
      encodeURIComponent(markerBase),
    ]);
    for (const marker of candidates) {
      if (marker) {
        this.collectAt(marker, contextSet, payloadSet);
      }
    }
    if (contextSet.size === 0) {
      contextSet.add("js");
    }
    sdk.hooks.log(
      `[Reflector++] JS payload generation contexts: ${Array.from(contextSet).join(", ")}`,
    );
    return { payload: Array.from(payloadSet), context: Array.from(contextSet) };
  }

  // Adds the context and terminators of every occurrence of `marker` in the body.
  private collectAt(marker: string, contextSet: Set<string>, payloadSet: Set<string>): void {
    let idx = -1;
    while ((idx = this.body.indexOf(marker, idx + 1)) !== -1) {
      for (const context of this.contextAt(idx)) {
        contextSet.add(context);
      }
      const ends = JsResponseBodyPayloadGenerator.TERMINATORS[this.lexStateAt(idx)];
      for (const terminator of ends ?? []) {
        payloadSet.add(terminator);
      }
    }
  }

  public detect(
    sdk: HookSdk,
    _context: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
  ): Array<{ char: string; context: string }> {
    const resultContexts = new Set<string>();
    const marker = `${prefix}${payload}${suffix}`;
    if (!marker) {
      return [];
    }
    for (const variant of this.variantsOf(marker)) {
      if (!variant) {
        continue;
      }
      let idx = -1;
      while ((idx = this.body.indexOf(variant, idx + 1)) !== -1) {
        // Classify at the payload char itself, not the prefix.
        for (const context of this.contextAt(idx + prefix.length)) {
          resultContexts.add(context);
        }
        if (this.endsInertAt(idx + prefix.length, idx + variant.length - suffix.length)) {
          resultContexts.add("js");
        }
      }
    }
    sdk.hooks.log(
      `[Reflector++] JS detect payload=${payload} contexts=${Array.from(resultContexts).join(", ")}`,
    );
    return Array.from(resultContexts).map((ctx) => ({ char: payload, context: ctx }));
  }

  // The payload char at `payloadAt` sits in a comment or regex literal and the suffix at
  // `suffixAt` is back in code: the char ended it.
  private endsInertAt(payloadAt: number, suffixAt: number): boolean {
    return (
      this.lexStateAt(payloadAt) in JsResponseBodyPayloadGenerator.TERMINATORS &&
      this.lexStateAt(suffixAt) === ""
    );
  }

  // Used by the combo (\ + quote) escalation probe: did the marker land in code
  // position (outside any string)?
  public isInScriptOutsideString(marker: string): boolean {
    const idx = this.body.indexOf(marker);
    if (idx === -1) {
      return false;
    }
    return this.lexStateAt(idx) === "";
  }
}

/** @public param-repeater's scripts/reflector-parity imports this. */
export default JsResponseBodyPayloadGenerator;
