import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";
import { toCanonical } from "#analysis/contextMap";
import { EVENT_STREAM, xmlLabel } from "#analysis/xmlSse";
import type { LogSdk } from "#core/types";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { XmlResponseBodyPayloadGenerator } from "#payload/xmlResponseBodyPayloadGenerator";

// The golden context corpus (docs/adr/0011-contract-tests.md), shared with param-repeater's
// Java port. When detection output changes, `pnpm --filter backend test -u` rewrites
// expected.json, and its diff is what param-repeater is told.
const CORPUS = new URL("../../../../contracts/context-corpus/", import.meta.url);
const MARKER = "FUZZ_pAr1tY7q";
const SILENT: LogSdk = { console: { log: () => undefined } };

interface CorpusCase {
  name: string;
  type: "html" | "js" | "xml" | "sse";
  body: string;
}

/** The labels and best context of one case, picked as bodyReflection.ts picks them. */
function detect(corpusCase: CorpusCase): Record<string, unknown> {
  const body = corpusCase.body.split("{{M}}").join(MARKER);
  const index = body.indexOf(MARKER);
  let labels: string[] = [];
  let best: string;
  switch (corpusCase.type) {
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
        corpusCase.type === "js"
          ? new JsResponseBodyPayloadGenerator(body)
          : new ResponseBodyPayloadGenerator(body);
      labels = generator.generate(SILENT, MARKER).context;
      best = resolveBestContext([[index, index + MARKER.length]], body, undefined, {
        context: labels,
      });
      break;
    }
  }
  return {
    name: corpusCase.name,
    type: corpusCase.type,
    body,
    index,
    labels,
    expected: toCanonical(best) ?? null,
  };
}

test("context detection matches the golden corpus", async () => {
  const cases = JSON.parse(readFileSync(new URL("cases.json", CORPUS), "utf8")) as CorpusCase[];
  const output = { marker: MARKER, cases: cases.map((corpusCase) => detect(corpusCase)) };
  await expect(`${JSON.stringify(output, null, 2)}\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("expected.json", CORPUS)),
  );
});
