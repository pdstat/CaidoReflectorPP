import { JsLexer, buildQuoteOpenTable, regexAllowedAt, regexEnd } from "#payload/jsQuoteTable";

function isQuoteChar(char: string | undefined): char is '"' | "'" | "`" {
  return char === '"' || char === "'" || char === "`";
}

function isCrlfAt(src: string, index: number): boolean {
  return src[index] === "\r" && src[index + 1] === "\n";
}

function closesString(src: string, open: number, char: string | undefined): boolean {
  return char === src[open] || (src[open] !== "`" && (char === "\n" || char === "\r"));
}

// The quote open after the unescaped char at `index`, or -1 when none is.
function nextOpen(src: string, index: number, open: number): number {
  const char = src[index];
  if (open === -1) {
    return isQuoteChar(char) ? index : -1;
  }
  return char !== "\\" && closesString(src, open, char) ? -1 : open;
}

// The character loop buildQuoteOpenTable replaced. A "..." or '...' string also ends at a
// line break, unless a backslash continues it (one before "\r\n" escapes both).
function reference(src: string): Int32Array {
  const table = new Int32Array(src.length + 1);
  let open = -1;
  let isEscaped = false;
  for (let i = 0; i < src.length; i++) {
    table[i] = open;
    const char = src[i];
    if (isEscaped) {
      isEscaped = false;
      if (isCrlfAt(src, i)) {
        table[++i] = open;
      }
      continue;
    }
    isEscaped = open !== -1 && char === "\\";
    open = nextOpen(src, i, open);
  }
  table[src.length] = open;
  return table;
}

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("buildQuoteOpenTable", () => {
  test.each([
    ["", "an empty script"],
    ['a = "x\\"y"; b', "an isEscaped quote inside a string"],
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
    for (let round = 0; round < 3000; round++) {
      const src = randomScript(next, alphabet);
      expect([src, Array.from(buildQuoteOpenTable(src))]).toEqual([
        src,
        Array.from(reference(src)),
      ]);
    }
  });
});

const LEX_STATES = ["", '"', "'", "`", "//", "/*"];

interface LexScan {
  body: string;
  table: Uint8Array;
  braces: number[];
  state: number;
  backslashes: number;
  i: number;
}

// How a step moves on: one char, a pair of chars, or "done" when the step moved itself.
type Advance = "one" | "pair" | "done";

function advanceScan(scan: LexScan, advance: Advance, char: string | undefined): void {
  if (advance === "pair") {
    scan.table[scan.i + 1] = scan.state;
    scan.backslashes = 0;
    scan.i += 2;
  } else if (advance === "one") {
    scan.backslashes = char === "\\" ? scan.backslashes + 1 : 0;
    scan.i += 1;
  }
}

function isLineTerminator(char: string | undefined): boolean {
  return char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";
}

function stepLineComment(scan: LexScan, char: string | undefined): Advance {
  if (isLineTerminator(char)) {
    scan.state = 0;
  }
  return "one";
}

function stepBlockComment(
  scan: LexScan,
  char: string | undefined,
  next: string | undefined,
): Advance {
  if (char === "*" && next === "/") {
    scan.state = 0;
    return "pair";
  }
  return "one";
}

function opensTemplateExpression(char: string | undefined, next: string | undefined): boolean {
  return char === "$" && next === "{";
}

function openTemplateExpression(scan: LexScan): Advance {
  scan.table[scan.i + 1] = 3;
  scan.braces.push(0);
  scan.state = 0;
  scan.backslashes = 0;
  scan.i += 2;
  return "done";
}

// A "..." or '...' string cannot hold a raw line break: it ends there.
function endsString(state: number, char: string | undefined, isEscaped: boolean): boolean {
  return (
    !isEscaped && (char === LEX_STATES[state] || (state < 3 && (char === "\n" || char === "\r")))
  );
}

function stepString(
  scan: LexScan,
  char: string | undefined,
  next: string | undefined,
  isEscaped: boolean,
): Advance {
  if (scan.state === 3 && !isEscaped && opensTemplateExpression(char, next)) {
    return openTemplateExpression(scan);
  }
  if (isEscaped && char === "\r" && next === "\n") {
    return "pair";
  }
  if (endsString(scan.state, char, isEscaped)) {
    scan.state = 0;
  }
  return "one";
}

function stepSlash(scan: LexScan, next: string | undefined): Advance {
  if (next === "/" || next === "*") {
    scan.state = next === "/" ? 4 : 5;
    return "pair";
  }
  if (regexAllowedAt(scan.body, scan.i) && regexEnd(scan.body, scan.i) !== -1) {
    const end = regexEnd(scan.body, scan.i);
    scan.table.fill(6, scan.i + 1, end + 1);
    scan.backslashes = 0;
    scan.i = end + 1;
    return "done";
  }
  return "one";
}

function stepBrace(scan: LexScan, char: string | undefined): void {
  const { braces } = scan;
  if (!braces.length) {
    return;
  }
  const top = braces.length - 1;
  const depth = braces[top] ?? 0;
  if (char === "{") {
    braces[top] = depth + 1;
  } else if (char === "}") {
    if (depth > 0) {
      braces[top] = depth - 1;
    } else {
      braces.pop();
      scan.state = 3;
    }
  }
}

function stepCode(scan: LexScan, char: string | undefined, next: string | undefined): Advance {
  if (isQuoteChar(char)) {
    scan.state = LEX_STATES.indexOf(char);
    return "one";
  }
  if (char === "/") {
    return stepSlash(scan, next);
  }
  stepBrace(scan, char);
  return "one";
}

function lexStep(scan: LexScan, char: string | undefined): Advance {
  const next = scan.body[scan.i + 1];
  const isEscaped = scan.backslashes % 2 === 1;
  if (scan.state === 4) {
    return stepLineComment(scan, char);
  }
  if (scan.state === 5) {
    return stepBlockComment(scan, char, next);
  }
  if (scan.state !== 0) {
    return stepString(scan, char, next, isEscaped);
  }
  // An isEscaped char in code opens nothing.
  if (isEscaped) {
    return "one";
  }
  return stepCode(scan, char, next);
}

// JsLexer as a character loop: the spec its native-search version must match.
function referenceLexStates(body: string): Uint8Array {
  const scan: LexScan = {
    body,
    table: new Uint8Array(body.length + 1),
    braces: [],
    state: 0,
    backslashes: 0,
    i: 0,
  };
  while (scan.i < body.length) {
    scan.table[scan.i] = scan.state;
    const char = body[scan.i];
    advanceScan(scan, lexStep(scan, char), char);
  }
  scan.table[body.length] = scan.state;
  return scan.table;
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
    ['a = "x\\"y"; b', "an isEscaped quote inside a string"],
    ["x = 1; // note 'q'\ny = '2'", "a line comment holding a quote"],
    ['/* a "b */ c = `d`', "a block comment holding a quote"],
    ["/*/ still comment */ x", "a block comment opened by /*/"],
    ["a \\// b", "an isEscaped comment start"],
    ["// unterminated", "a line comment to the end"],
    ["/* unterminated", "a block comment to the end"],
    ["s = '\\\\' + 'x'", "an even run of backslashes before a quote"],
    ["c = 1 // x\u2028y = '1'", "a U+2028 line terminator"],
    ["t = `a${f(\"b\")}c` + 'd'", "a string inside a template expression"],
    ["t = `a${ {k: `in${x}`}.k }b`; y", "nested braces and a nested template"],
    ["t = `a\\${b}c`", "an isEscaped ${ stays template text"],
    ["r = /[/']+/g.test(s); u = 'x'", "a regex literal holding a quote and a / in a class"],
    ["a = b / c / d; e = 'f'", "division, not a regex"],
    ["return /x\\/y/.source", "a regex after a keyword with an isEscaped /"],
    ["i++ / 2 / 3", "division after ++"],
  ])("matches the character loop on %j (%s)", (src) => {
    expect(Array.from(lexAll(src))).toEqual(Array.from(referenceLexStates(src)));
  });

  // State at the offset of the first `mark`, as JsResponseBodyPayloadGenerator reads it.
  function stateAt(src: string, mark: string): number {
    return lexAll(src)[src.indexOf(mark) + 1] ?? -1;
  }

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
    for (let round = 0; round < 5000; round++) {
      const src = randomScript(next, alphabet);
      expect([src, Array.from(lexAll(src))]).toEqual([src, Array.from(referenceLexStates(src))]);
    }
  });

  test("builds the same table when advanced a few transitions at a time", () => {
    const next = rng(13);
    const alphabet = ['"', "'", "`", "\\", "/", "*", "\n", "a", " ", "$", "{", "}", "(", "["];
    for (let round = 0; round < 3000; round++) {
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
