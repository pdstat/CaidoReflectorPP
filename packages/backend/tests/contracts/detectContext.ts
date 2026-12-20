import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";
import { toCanonical } from "#analysis/contextMap";
import { EVENT_STREAM, xmlLabel } from "#analysis/xmlSse";
import { standardHooks, type HookSdk } from "#core/hooks";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { XmlResponseBodyPayloadGenerator } from "#payload/xmlResponseBodyPayloadGenerator";

export const MARKER = "FUZZ_pAr1tY7q";
const SILENT: HookSdk = { hooks: standardHooks(() => undefined) };

export type ResponseKind = "html" | "js" | "xml" | "sse";

export interface DetectedContext {
  /** Every context label the payload generator found at the marker. */
  labels: string[];
  /** The best context, as bodyReflection.ts picks it, in its canonical name. */
  expected: string | null;
}

/** The contexts of the marker at index in body, picked as bodyReflection.ts picks them. */
export function detectContext(kind: ResponseKind, body: string, index: number): DetectedContext {
  let labels: string[] = [];
  let best: string;
  switch (kind) {
    case "xml":
      labels = new XmlResponseBodyPayloadGenerator(body).generate(SILENT, MARKER).context;
      best = xmlLabel(labels);
      break;
    case "sse":
      best = EVENT_STREAM;
      break;
    case "html":
    case "js": {
      const generator =
        kind === "js"
          ? new JsResponseBodyPayloadGenerator(body)
          : new ResponseBodyPayloadGenerator(body);
      labels = generator.generate(SILENT, MARKER).context;
      best = resolveBestContext([[index, index + MARKER.length]], body, undefined, {
        context: labels,
      });
      break;
    }
  }
  return { labels, expected: toCanonical(best) ?? null };
}
