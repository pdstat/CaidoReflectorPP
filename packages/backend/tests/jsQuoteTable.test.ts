import { JsLexer, buildQuoteOpenTable } from "../src/payload/jsQuoteTable.js";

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
      const src = randomScript(next, alphabet);
      expect([src, Array.from(buildQuoteOpenTable(src))]).toEqual([src, Array.from(reference(src))]);
    }
  });
});

// The character loop JsLexer replaced (JsResponseBodyPayloadGenerator._lexStates).
function referenceLexStates(body: string): Uint8Array {
  const STATES = ["", '"', "'", "`", "//", "/*"];
  const n = body.length;
  const table = new Uint8Array(n + 1);
  let state = 0;
  let backslashes = 0;
  let i = 0;
  while (i < n) {
    table[i] = state;
    const ch = body[i];
    const next = body[i + 1];
    const escaped = backslashes % 2 === 1;
    let pair = false;
    if (state === 4) {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") state = 0;
    } else if (state === 5) {
      if (ch === "*" && next === "/") { state = 0; pair = true; }
    } else if (state !== 0) {
      if (ch === STATES[state] && !escaped) state = 0;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      if (!escaped) state = STATES.indexOf(ch);
    } else if (ch === "/" && (next === "/" || next === "*") && !escaped) {
      state = next === "/" ? 4 : 5;
      pair = true;
    }
    if (pair) {
      table[i + 1] = state;
      backslashes = 0;
      i += 2;
    } else {
      backslashes = ch === "\\" ? backslashes + 1 : 0;
      i += 1;
    }
  }
  table[n] = state;
  return table;
}

function lexAll(src: string): Uint8Array {
  const lexer = new JsLexer(src);
  lexer.advance(Infinity);
  return lexer.table;
}

function randomScript(next: () => number, alphabet: string[]): string {
  const length = Math.floor(next() * 30);
  return Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
}

describe("JsLexer", () => {
  test.each([
    ["", "an empty script"],
    ['a = "x\\"y"; b', "an escaped quote inside a string"],
    ["x = 1; // note 'q'\ny = '2'", "a line comment holding a quote"],
    ["/* a \"b */ c = `d`", "a block comment holding a quote"],
    ["/*/ still comment */ x", "a block comment opened by /*/"],
    ["a \\// b", "an escaped comment start"],
    ["// unterminated", "a line comment to the end"],
    ["/* unterminated", "a block comment to the end"],
    ["s = '\\\\' + 'x'", "an even run of backslashes before a quote"],
    ["c = 1 // x\u2028y = '1'", "a U+2028 line terminator"],
  ])("matches the character loop on %j (%s)", (src) => {
    expect(Array.from(lexAll(src))).toEqual(Array.from(referenceLexStates(src)));
  });

  test("matches the character loop on random scripts", () => {
    const next = rng(11);
    const alphabet = ['"', "'", "`", "\\", "/", "*", "\n", "\r", "\u2028", "a", " "];
    for (let n = 0; n < 5000; n++) {
      const src = randomScript(next, alphabet);
      expect([src, Array.from(lexAll(src))]).toEqual([src, Array.from(referenceLexStates(src))]);
    }
  });

  test("builds the same table when advanced a few transitions at a time", () => {
    const next = rng(13);
    const alphabet = ['"', "'", "`", "\\", "/", "*", "\n", "a", " "];
    for (let n = 0; n < 3000; n++) {
      const src = randomScript(next, alphabet);
      const lexer = new JsLexer(src);
      const steps = 1 + Math.floor(next() * 3);
      let rounds = 0;
      while (!lexer.advance(steps)) rounds++;
      expect(rounds).toBeLessThanOrEqual(src.length);
      expect(lexer.done).toBe(true);
      expect([src, Array.from(lexer.table)]).toEqual([src, Array.from(referenceLexStates(src))]);
    }
  });
});
