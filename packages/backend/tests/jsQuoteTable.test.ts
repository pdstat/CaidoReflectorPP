import { buildQuoteOpenTable } from "../src/payload/jsQuoteTable.js";

// The character loop buildQuoteOpenTable replaced.
function reference(src: string): Int32Array {
  const table = new Int32Array(src.length + 1);
  let open = -1;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    table[i] = open;
    const ch = src[i];
    if (escaped) { escaped = false; continue; }
    if (open !== -1) {
      if (ch === "\\") { escaped = true; continue; }
      if (ch === src[open]) open = -1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      open = i;
    }
  }
  table[src.length] = open;
  return table;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("buildQuoteOpenTable", () => {
  test.each([
    ["", "an empty script"],
    ['a = "x\\"y"; b', "an escaped quote inside a string"],
    ["s = 'ends with \\", "a backslash at the end"],
    ["t = `a${b}c` + \"d", "a template literal then an unterminated string"],
    ["x\\'y", "a backslash in code position"],
  ])("matches the character loop on %j (%s)", (src) => {
    expect(Array.from(buildQuoteOpenTable(src))).toEqual(Array.from(reference(src)));
  });

  test("matches the character loop on random scripts", () => {
    const next = rng(5);
    const alphabet = ['"', "'", "`", "\\", "a", " ", ";"];
    for (let n = 0; n < 3000; n++) {
      const src = Array.from({ length: Math.floor(next() * 30) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
      expect([src, Array.from(buildQuoteOpenTable(src))]).toEqual([src, Array.from(reference(src))]);
    }
  });
});
