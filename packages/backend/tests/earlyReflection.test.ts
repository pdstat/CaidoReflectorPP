import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";

// The unanchored search the sticky candidate scan replaced.
function referenceIsEarly(body: string, value: string): boolean {
  const refIdx = body.indexOf(value);
  if (refIdx < 0) {
    return false;
  }
  const before = body.substring(0, refIdx);
  const after = body.substring(refIdx);
  const script = /<script[^>]+src\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/i;
  const link = /<link[^>]+href\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/i;
  const form = /<form[^>]+action\s*=\s*["'](?!(?:https?:)?\/\/|\/[^/])/i;
  return (script.test(after) || link.test(after) || form.test(after)) && !script.test(before);
}

const FRAGMENTS = [
  "<script src='a.js'>",
  '<SCRIPT SRC="//cdn/x.js">',
  '<script src="/abs.js">',
  "<Script type=module src='m.js'>",
  "<link href='s.css'>",
  '<LINK rel=x href="https://h/s.css">',
  '<form action="p">',
  "<form action='/p'>",
  "<p>",
  "text",
  "VAL",
  "<scrip",
  ">",
  " src='",
  "İ",
  "<script>",
  "</script>",
];

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("early reflection (relative resource after the value)", () => {
  test("matches the unanchored regex search on random bodies", () => {
    const next = rng(3);
    for (let run = 0; run < 2000; run++) {
      const body = Array.from(
        { length: 1 + Math.floor(next() * 10) },
        () => FRAGMENTS[Math.floor(next() * FRAGMENTS.length)],
      ).join("");
      const generator = new ResponseBodyPayloadGenerator(body);
      expect([body, generator["_isEarlyReflection"]("VAL")]).toEqual([
        body,
        referenceIsEarly(body, "VAL"),
      ]);
    }
  });
});
