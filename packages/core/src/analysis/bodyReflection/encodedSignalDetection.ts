// Encoded-only reflection detection logic extracted from bodyReflection.ts
// Identifies URL-encoded, HTML-entity, or JSON (\uXXXX) reflected variants when no literal echo is present.

import { encVariants, findMatches, matchTags } from "#utils/text";
import { addEncodedSignal } from "#analysis/encodedSignalsStore";
import { CONTEXT } from "#analysis/contextMap";
import type { HookSdk } from "#core/hooks";

// Decodes JSON \uXXXX escapes. An escaped backslash (\\) is kept as is, so "\\u0041" stays
// the literal text \u0041 rather than becoming "A".
function decodeJsonUnicodeEscapes(text: string): string {
  return text.replace(/\\(\\|u([0-9a-fA-F]{4}))/g, (escape: string, _esc: string, hex?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : escape,
  );
}

const JSON_SCRIPT = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/iy;

/** The param whose value is looked for in encoded form. */
export interface EchoedParam {
  key: string;
  source: string;
  value: string;
}

interface EncodedHits {
  url: number;
  html: number;
  jsonUnicode: number;
}

function jsonUnicodeHitCount(sdk: HookSdk, value: string, bodyText: string): number {
  let count = 0;
  for (const tag of matchTags(bodyText, "script", JSON_SCRIPT)) {
    // The value has no literal echo anywhere in the body (the caller checked), so a match
    // in the unescaped JSON is an echo that went through at least one \uXXXX escape.
    const txt = tag[1] || "";
    const decoded = decodeJsonUnicodeEscapes(txt);
    if (decoded !== txt) {
      count += findMatches(decoded, value, false, sdk).length;
    }
  }
  return count;
}

function recordEncodedHits(
  sdk: HookSdk,
  input: object,
  param: EchoedParam,
  hits: EncodedHits,
): void {
  const contexts: string[] = [];
  const evidence: string[] = [];
  if (hits.url) {
    contexts.push(CONTEXT.ATTRIBUTE_ESCAPED);
    evidence.push("%xx");
  }
  if (hits.html) {
    contexts.push(CONTEXT.ATTRIBUTE_ESCAPED);
    evidence.push("&quot/&lt/&gt/&amp");
  }
  if (hits.jsonUnicode) {
    contexts.push(CONTEXT.JSON_ESCAPED);
    evidence.push("\\uXXXX");
  }
  addEncodedSignal(input, {
    name: param.key,
    source: param.source,
    contexts,
    evidence,
    count: hits.url + hits.html + hits.jsonUnicode,
  });
  sdk.hooks.log(
    `[Reflector++] Encoded-only echo recorded for "${param.key}" (${contexts.join(", ")})`,
  );
}

/** Records an encoded-only signal, and returns true, when the body echoes the value only encoded. */
export function detectEncodedOnly(
  sdk: HookSdk,
  input: object,
  param: EchoedParam,
  bodyText: string,
): boolean {
  const { url, html } = encVariants(param.value);
  const hits: EncodedHits = {
    url: findMatches(bodyText, url, false, sdk).length,
    html: findMatches(bodyText, html, false, sdk).length,
    jsonUnicode: jsonUnicodeHitCount(sdk, param.value, bodyText),
  };
  if (hits.url || hits.html || hits.jsonUnicode) {
    recordEncodedHits(sdk, input, param, hits);
    return true;
  }
  return false;
}
