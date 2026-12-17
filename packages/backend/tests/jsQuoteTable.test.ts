import { JsLexer, buildQuoteOpenTable, regexAllowedAt, regexEnd } from "#payload/jsQuoteTable";

// The character loop buildQuoteOpenTable replaced. A "..." or '...' string also ends at a
// line break, unless a backslash continues it (one before "\r\n" escapes both).
function reference(src: string): Int32Array {
  const table = new Int32Array(src.length + 1);
  let open = -1;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    table[i] = open;
    const ch = src[i];
    if (escaped) {
      escaped = false;
      if (ch === "\r" && src[i + 1] === "\n") {
        table[++i] = open;
      }
      continue;
    }
    if (open !== -1) {
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === src[open]) {
        open = -1;
      } else if (src[open] !== "`" && (ch === "\n" || ch === "\r")) {
        open = -1;
      }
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
    ['t = `a${b}c` + "d', "a template literal then an unterminated string"],
    ["x\\'y", "a backslash in code position"],
    [')]}\'\n["v"]', "a quote that a line break ends"],
    ["s = 'a\\\nb' + \"c\\\r\nd\"", "strings a backslash continues over a line break"],
    ["t = `a\nb'c` + 'd\re'", "a line break in a template, then in a string"],
  ])("matches the character loop on %j (%s)", (src) => {
    expect(Array.from(buildQuoteOpenTable(src))).toEqual(Array.from(reference(src)));
  });

  test("matches the character loop on random scripts", () => {
    const next = rng(5);
    const alphabet = ['"', "'", "`", "\\", "\n", "\r", "a", " ", ";"];
    for (let n = 0; n < 3000; n++) {
      const src = randomScript(next, alphabet);
      expect([src, Array.from(buildQuoteOpenTable(src))]).toEqual([
        src,
        Array.from(reference(src)),
      ]);
    }
  });
});

// JsLexer as a character loop: the spec its native-search version must match.
function referenceLexStates(body: string): Uint8Array {
  const STATES = ["", '"', "'", "`", "//", "/*"];
  const n = body.length;
  const table = new Uint8Array(n + 1);
  const braces: number[] = [];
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
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        state = 0;
      }
    } else if (state === 5) {
      if (ch === "*" && next === "/") {
        state = 0;
        pair = true;
      }
    } else if (state === 3 && ch === "$" && next === "{" && !escaped) {
      table[i + 1] = 3;
      braces.push(0);
      state = 0;
      backslashes = 0;
      i += 2;
      continue;
    } else if (state !== 0) {
      if (escaped && ch === "\r" && next === "\n") {
        pair = true;
      } else if (ch === STATES[state] && !escaped) {
        state = 0;
      }
      // A "..." or '...' string cannot hold a raw line break: it ends there.
      else if (state < 3 && (ch === "\n" || ch === "\r") && !escaped) {
        state = 0;
      }
    } else if (escaped) {
      // An escaped char in code opens nothing.
    } else if (ch === '"' || ch === "'" || ch === "`") {
      state = STATES.indexOf(ch);
    } else if (ch === "/" && (next === "/" || next === "*")) {
      state = next === "/" ? 4 : 5;
      pair = true;
    } else if (ch === "/" && regexAllowedAt(body, i) && regexEnd(body, i) !== -1) {
      const end = regexEnd(body, i);
      table.fill(6, i + 1, end + 1);
      backslashes = 0;
      i = end + 1;
      continue;
    } else if (ch === "{" && braces.length) {
      braces[braces.length - 1]! += 1;
    } else if (ch === "}" && braces.length) {
      if (braces[braces.length - 1]! > 0) {
        braces[braces.length - 1]! -= 1;
      } else {
        braces.pop();
        state = 3;
      }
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
    ['/* a "b */ c = `d`', "a block comment holding a quote"],
    ["/*/ still comment */ x", "a block comment opened by /*/"],
    ["a \\// b", "an escaped comment start"],
    ["// unterminated", "a line comment to the end"],
    ["/* unterminated", "a block comment to the end"],
    ["s = '\\\\' + 'x'", "an even run of backslashes before a quote"],
    ["c = 1 // x\u2028y = '1'", "a U+2028 line terminator"],
    ["t = `a${f(\"b\")}c` + 'd'", "a string inside a template expression"],
    ["t = `a${ {k: `in${x}`}.k }b`; y", "nested braces and a nested template"],
    ["t = `a\\${b}c`", "an escaped ${ stays template text"],
    ["r = /[/']+/g.test(s); u = 'x'", "a regex literal holding a quote and a / in a class"],
    ["a = b / c / d; e = 'f'", "division, not a regex"],
    ["return /x\\/y/.source", "a regex after a keyword with an escaped /"],
    ["i++ / 2 / 3", "division after ++"],
  ])("matches the character loop on %j (%s)", (src) => {
    expect(Array.from(lexAll(src))).toEqual(Array.from(referenceLexStates(src)));
  });

  // State at the offset of the first `mark`, as JsResponseBodyPayloadGenerator reads it.
  const stateAt = (src: string, mark: string): number => lexAll(src)[src.indexOf(mark) + 1]!;

  test.each([
    ['t = `a${f("VAL")}b`', 1],
    ["t = `a${VAL}b`", 0],
    ["t = `a${x}VAL`", 3],
    ["t = `a${ {k:1}.k }VAL`", 3],
    ["r = /[']VAL/; s = 1", 6],
    ["r = /[']/; s = 'VAL'", 2],
    ["x = 1 /* VAL */", 5],
    ["x = a / VAL / 2", 0],
    [')]}\'\n["VAL",[]]', 1],
    ["s = 'a\nVAL'", 0],
    ["s = 'a\\\nVAL'", 2],
    ['s = "a\\\r\nVAL"', 1],
    ["s = 'a\u2028VAL'", 2],
    ["t = `a\nVAL`", 3],
  ])("%j: the value is in state %i", (src, state) => {
    expect(stateAt(src, "VAL")).toBe(state);
  });

  test("a / with no closing / on its line is division", () => {
    expect(regexEnd("x = (/ab\ncd/)", 5)).toBe(-1);
    expect(regexAllowedAt("x = a /b/", 6)).toBe(false);
    expect(regexAllowedAt("x = (/b/)", 5)).toBe(true);
  });

  test("matches the character loop on random scripts", () => {
    const next = rng(11);
    const alphabet = [
      '"',
      "'",
      "`",
      "\\",
      "/",
      "*",
      "\n",
      "\r",
      "\u2028",
      "a",
      " ",
      "$",
      "{",
      "}",
      "(",
      "[",
      "]",
      "=",
    ];
    for (let n = 0; n < 5000; n++) {
      const src = randomScript(next, alphabet);
      expect([src, Array.from(lexAll(src))]).toEqual([src, Array.from(referenceLexStates(src))]);
    }
  });

  test("builds the same table when advanced a few transitions at a time", () => {
    const next = rng(13);
    const alphabet = ['"', "'", "`", "\\", "/", "*", "\n", "a", " ", "$", "{", "}", "(", "["];
    for (let n = 0; n < 3000; n++) {
      const src = randomScript(next, alphabet);
      const lexer = new JsLexer(src);
      const steps = 1 + Math.floor(next() * 3);
      let rounds = 0;
      while (!lexer.advance(steps)) {
        rounds++;
      }
      expect(rounds).toBeLessThanOrEqual(src.length);
      expect(lexer.done).toBe(true);
      expect([src, Array.from(lexer.table)]).toEqual([src, Array.from(referenceLexStates(src))]);
    }
  });
});
