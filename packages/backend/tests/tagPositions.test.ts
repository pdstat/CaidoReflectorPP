import { TagPositions, isJsSpace } from "../src/payload/tagPositions.js";

// The per-offset rescans TagPositions replaces, kept as the reference its answers must match.
function referencePositionAt(body: string, pos: number): string {
  const tagStart = body.lastIndexOf("<", pos);
  if (tagStart === -1 || !/[a-z]/i.test(body[tagStart + 1] ?? "")) return "text";
  let quote: '"' | "'" | "" | null = null;
  for (let i = tagStart + 1; i < pos; i++) {
    const ch = body[i] as string;
    if (quote === '"' || quote === "'") {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      return "text";
    } else if (quote === "") {
      if (/\s/.test(ch)) quote = null;
    } else if (ch === "=") {
      let j = i + 1;
      while (j < pos && /\s/.test(body[j] as string)) j++;
      const q = body[j];
      if (j < pos && (q === '"' || q === "'")) { quote = q; i = j; }
      else { quote = ""; i = j - 1; }
    }
  }
  if (quote === null) return "tag";
  return quote === "" ? "unquoted" : "quoted";
}

function referenceNamePositionAt(body: string, pos: number): string | undefined {
  const tagStart = body.lastIndexOf("<", pos);
  if (tagStart !== -1 && body[tagStart + 1] === "/"
    && /^[a-z][^\s/>]*$/i.test(body.slice(tagStart + 2, pos) || "a")) {
    return "tagName";
  }
  if (referencePositionAt(body, pos) !== "tag") return undefined;
  const before = body.slice(tagStart + 1, pos);
  if (/^[^\s/>]*$/.test(before)) return "tagName";
  return /[\s/]$/.test(before) ? "attrNameStart" : "attrNamePartial";
}

// Deterministic PRNG so a failure reproduces.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ALPHABET = ["<", ">", "=", '"', "'", " ", "\t", "\n", "/", "a", "b", "-", "1", " ", "x"];

function randomBody(next: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[Math.floor(next() * ALPHABET.length)];
  return out;
}

function expectMatchesReference(body: string, order: number[]): void {
  const index = new TagPositions(body);
  for (const pos of order) {
    expect([body, pos, index.positionAt(pos)]).toEqual([body, pos, referencePositionAt(body, pos)]);
    expect([body, pos, index.namePositionAt(pos)]).toEqual([body, pos, referenceNamePositionAt(body, pos)]);
  }
}

describe("TagPositions", () => {
  test.each([
    ['<a href="x y" b=c d>t', "quoted, unquoted and name offsets"],
    ["<a b= \"c\">", "whitespace between = and the quote"],
    ["<a b=   ", "whitespace to the end of the body"],
    ['<a b="never closed', "an unterminated quoted value"],
    ["</ab cd>", "an end tag"],
    ["x < y <3 <z", "a < that opens no tag"],
    ["", "an empty body"],
  ])("matches the per-offset rescan on %j (%s)", (body) => {
    const all = Array.from({ length: body.length + 1 }, (_, i) => i);
    expectMatchesReference(body, all);
  });

  test("matches the per-offset rescan on random bodies, offsets ascending", () => {
    const next = rng(1);
    for (let n = 0; n < 400; n++) {
      const body = randomBody(next, 1 + Math.floor(next() * 40));
      expectMatchesReference(body, Array.from({ length: body.length + 1 }, (_, i) => i));
    }
  });

  test("matches the per-offset rescan when offsets come in any order", () => {
    const next = rng(2);
    for (let n = 0; n < 400; n++) {
      const body = randomBody(next, 1 + Math.floor(next() * 40));
      const order = Array.from({ length: body.length * 2 }, () => Math.floor(next() * (body.length + 1)));
      expectMatchesReference(body, order);
    }
  });

  test("answers many offsets inside one long tag without rescanning it", () => {
    const value = "v".repeat(200_000);
    const body = `<div data-x="${value}">` + "<b>".repeat(1000);
    const index = new TagPositions(body);
    const started = Date.now();
    for (let pos = 14; pos < 200_000; pos += 100) expect(index.positionAt(pos)).toBe("quoted");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("isJsSpace matches the regex \\s class", () => {
    for (let c = 0; c <= 0xffff; c++) {
      expect([c, isJsSpace(c)]).toEqual([c, /\s/.test(String.fromCharCode(c))]);
    }
  });
});
