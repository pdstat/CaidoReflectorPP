import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { contractsDir } from "./contractsDir";
import { MARKER, detectContext, type ResponseKind } from "./detectContext";

// The golden context corpus (docs/adr/0011-contract-tests.md), shared with param-repeater's
// Java port. When detection output changes, `pnpm --filter backend test -u` rewrites
// expected.json, and its diff is what param-repeater is told.
const CORPUS = new URL("context-corpus/", contractsDir());

interface CorpusCase {
  name: string;
  type: ResponseKind;
  body: string;
}

function detect(corpusCase: CorpusCase): Record<string, unknown> {
  const body = corpusCase.body.split("{{M}}").join(MARKER);
  const index = body.indexOf(MARKER);
  const { labels, expected } = detectContext(corpusCase.type, body, index);
  return { name: corpusCase.name, type: corpusCase.type, body, index, labels, expected };
}

test("context detection matches the golden corpus", async () => {
  const cases = JSON.parse(readFileSync(new URL("cases.json", CORPUS), "utf8")) as CorpusCase[];
  const output = { marker: MARKER, cases: cases.map((corpusCase) => detect(corpusCase)) };
  await expect(`${JSON.stringify(output, null, 2)}\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("expected.json", CORPUS)),
  );
});
