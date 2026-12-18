import type { LogSdk } from "#core/types";
import {
  decodeBasicHtmlEntities,
  decodeHtmlEntities,
  decodeJsEscapes,
  safeDecodeURIComponent,
} from "#utils/decode";

const QUOTE = '"';
const BACKSLASH = "\\";

type JsonContext = "jsonString" | "jsonStructure";

class JsonResponseBodyPayloadGenerator {
  body: string;
  private inStringTable?: Uint8Array;

  constructor(body: string) {
    this.body = body;
  }

  // For every body position, whether it is inside a JSON string: each '"' not preceded by
  // an odd run of backslashes toggles the state. Computed once per body.
  private inStringStates(): Uint8Array {
    if (this.inStringTable) {
      return this.inStringTable;
    }
    const body = this.body;
    const table = new Uint8Array(body.length + 1);
    let inString = 0;
    let backslashes = 0;
    for (let i = 0; i < body.length; i += 1) {
      table[i] = inString;
      const char = body[i];
      if (char === QUOTE && backslashes % 2 === 0) {
        inString ^= 1;
      }
      backslashes = char === BACKSLASH ? backslashes + 1 : 0;
    }
    table[body.length] = inString;
    this.inStringTable = table;
    return table;
  }

  private isInsideJsonString(index: number): boolean {
    return this.inStringStates()[Math.max(0, Math.min(index, this.body.length))] === 1;
  }

  // Whether `text` occurs in the body and every occurrence sits inside a JSON string.
  public isOnlyInsideString(text: string): boolean {
    if (!text) {
      return false;
    }
    let hasMatch = false;
    let idx = -1;
    while ((idx = this.body.indexOf(text, idx + 1)) !== -1) {
      if (!this.isInsideJsonString(idx)) {
        return false;
      }
      hasMatch = true;
    }
    return hasMatch;
  }

  private variantsOf(value: string): string[] {
    const set = new Set<string>();
    const once = safeDecodeURIComponent(value);
    const twice = safeDecodeURIComponent(once);
    const htmlDecoded = decodeHtmlEntities(twice);
    const jsEscaped = decodeJsEscapes(twice);
    const htmlJsDecoded = decodeBasicHtmlEntities(jsEscaped);
    [value, once, twice, htmlDecoded, jsEscaped, htmlJsDecoded].forEach((variant) =>
      set.add(variant),
    );
    return Array.from(set);
  }

  private recordContext(index: number, contextSet: Set<JsonContext>): void {
    const ctx = this.isInsideJsonString(index) ? "jsonString" : "jsonStructure";
    contextSet.add(ctx);
  }

  public generate(sdk: LogSdk, reflectedValue: string): { payload: string[]; context: string[] } {
    /**
     * Analyze the stored JSON body for the supplied reflected value.
     * Input: the original response body and the value that appeared back in it.
     * We decode the value twice and consider HTML/JS encoded variants so matches
     * work even when the server normalizes or escapes characters.
     * Output: a list of payload characters (quotes, commas, braces, etc.)
     * and contexts ("jsonString" when inside "..." or "jsonStructure" otherwise)
     * that downstream probing can use to attempt context breakouts.
     * Example: body `{ "key": "REF" }` + reflectedValue "REF" returns
     * payloads like `"` and `\` with context `jsonString`.
     */
    const payloadSet = new Set<string>(['"', ",", "}", "]", ":"]);
    const contextSet = new Set<JsonContext>();
    const markerBase = safeDecodeURIComponent(safeDecodeURIComponent(reflectedValue));
    for (const marker of this.variantsOf(markerBase)) {
      if (!marker) {
        continue;
      }
      let idx = -1;
      while ((idx = this.body.indexOf(marker, idx + 1)) !== -1) {
        this.recordContext(idx, contextSet);
      }
    }
    if (contextSet.has("jsonString")) {
      payloadSet.add("\\");
    }
    if (contextSet.size === 0) {
      contextSet.add("jsonStructure");
    }
    sdk.console.log?.(
      `[Reflector++] Json payload generation contexts: ${Array.from(contextSet).join(", ")}`,
    );
    return { payload: Array.from(payloadSet), context: Array.from(contextSet) };
  }

  public detect(
    sdk: LogSdk,
    context: { context: string[] },
    prefix: string,
    payload: string,
    suffix: string,
  ): Array<{ char: string; context: string }> {
    /**
     * Try to find the specific prefix+payload+suffix marker within the JSON body.
     * Input: the desired contexts to check (e.g. ["jsonString"]), and the joined
     * string that represents how a probe would appear when reflected (`prefix+payload+suffix`).
     * Output: each matching context with the payload character so the caller knows
     * whether `payload` landed inside a JSON string or in the structural JSON text.
     * Example: body `{ "count": REF }` with prefix "", payload "REF", suffix "}"
     * returns { context: "jsonStructure", char: "REF" }.
     */
    sdk.console.log?.(
      `[Reflector++] Json detect looking for payload=${payload} with prefix=${prefix} and suffix=${suffix}`,
    );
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
        const ctx = this.isInsideJsonString(idx) ? "jsonString" : "jsonStructure";
        resultContexts.add(ctx);
      }
    }
    sdk.console.log?.(
      `[Reflector++] Json detect payload=${payload} contexts=${Array.from(resultContexts).join(", ")}`,
    );
    return Array.from(resultContexts).map((ctx) => ({ char: payload, context: ctx }));
  }
}

export default JsonResponseBodyPayloadGenerator;
