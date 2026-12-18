import { TagPositions, isJsSpace } from "#payload/tagPositions";

const RAW_TEXT = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"];

// What closes the markup after a "<" that opens no tag: a comment, other markup, or nothing.
function markupEndOf(rest: string): string {
  if (rest.startsWith("!--")) {
    return "-->";
  }
  return /^[/!?]/.test(rest) ? ">" : "";
}

// Tag starts as a character loop: a "<" opens a start tag before a letter, an end tag before
// "/" and a letter; comments, other markup, quoted values and raw text open none.
function referenceTagStarts(body: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== "<") {
      i++;
      continue;
    }
    const rest = body.slice(i + 1);
    if (/^[a-z]/i.test(rest)) {
      out.push(i);
      let j = i + 1;
      let quote = "";
      let afterEq = false;
      for (; j < body.length; j++) {
        const ch = body[j] as string;
        if (quote) {
          if (ch === quote) {
            quote = "";
          }
          continue;
        }
        if (afterEq && /\s/.test(ch)) {
          continue;
        }
        if (afterEq && (ch === '"' || ch === "'")) {
          quote = ch;
          afterEq = false;
          continue;
        }
        afterEq = ch === "=";
        if (ch === ">") {
          break;
        }
      }
      if (j >= body.length) {
        return out;
      }
      const name = (/^[a-z][^\s/>]*/i.exec(rest)?.[0] ?? "").toLowerCase();
      if (!RAW_TEXT.includes(name)) {
        i = j + 1;
        continue;
      }
      const close = body.toLowerCase().indexOf(`</${name}`, j + 1);
      if (close === -1) {
        return out;
      }
      i = close;
      continue;
    }
    if (/^\/[a-z]/i.test(rest)) {
      out.push(i);
    }
    const end = markupEndOf(rest);
    if (!end) {
      i++;
      continue;
    }
    const close = body.indexOf(end, end === "-->" ? i + 2 : i + 1);
    if (close === -1) {
      return out;
    }
    i = close + end.length;
  }
  return out;
}

function referenceTagStart(body: string, pos: number): number {
  return (
    referenceTagStarts(body)
      .filter((s) => s <= pos)
      .pop() ?? -1
  );
}

// The per-offset rescans TagPositions replaces, kept as the reference its answers must match.
function referencePositionAt(body: string, pos: number): string {
  const tagStart = referenceTagStart(body, pos);
  if (tagStart === -1 || !/[a-z]/i.test(body[tagStart + 1] ?? "")) {
    return "text";
  }
  let quote: '"' | "'" | "" | null = null;
  for (let i = tagStart + 1; i < pos; i++) {
    const ch = body[i] as string;
    if (quote === '"' || quote === "'") {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === ">") {
      return "text";
    } else if (quote === "") {
      if (/\s/.test(ch)) {
        quote = null;
      }
    } else if (ch === "=") {
      let j = i + 1;
      while (j < pos && /\s/.test(body[j] as string)) {
        j++;
      }
      const q = body[j];
      if (j < pos && (q === '"' || q === "'")) {
        quote = q;
        i = j;
      } else {
        quote = "";
        i = j - 1;
      }
    }
  }
  if (quote === null) {
    return "tag";
  }
  return quote === "" ? "unquoted" : "quoted";
}

function referenceNamePositionAt(body: string, pos: number): string | undefined {
  const tagStart = referenceTagStart(body, pos);
  if (
    tagStart !== -1 &&
    body[tagStart + 1] === "/" &&
    /^[a-z][^\s/>]*$/i.test(body.slice(tagStart + 2, pos) || "a")
  ) {
    return "tagName";
  }
  if (referencePositionAt(body, pos) !== "tag") {
    return undefined;
  }
  const before = body.slice(tagStart + 1, pos);
  if (/^[^\s/>]*$/.test(before)) {
    return "tagName";
  }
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

const ALPHABET = [
  "<",
  ">",
  "=",
  '"',
  "'",
  " ",
  "\t",
  "\n",
  "/",
  "a",
  "b",
  "-",
  "1",
  "\u00a0",
  "x",
  "!",
  "?",
  "<!--",
  "-->",
  "<script>",
  "</script>",
  "<title>",
];

function randomBody(next: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHABET[Math.floor(next() * ALPHABET.length)];
  }
  return out;
}

function expectMatchesReference(body: string, order: number[]): void {
  const index = new TagPositions(body);
  for (const pos of order) {
    expect([body, pos, index.positionAt(pos)]).toEqual([body, pos, referencePositionAt(body, pos)]);
    expect([body, pos, index.namePositionAt(pos)]).toEqual([
      body,
      pos,
      referenceNamePositionAt(body, pos),
    ]);
  }
}

describe("TagPositions", () => {
  test.each([
    ['<a href="x y" b=c d>t', "quoted, unquoted and name offsets"],
    ['<a b= "c">', "whitespace between = and the quote"],
    ["<a b=   ", "whitespace to the end of the body"],
    ['<a b="never closed', "an unterminated quoted value"],
    ["</ab cd>", "an end tag"],
    ["x < y <3 <z", "a < that opens no tag"],
    ["", "an empty body"],
    ['<i title="<b c" d=e>', "a < in a quoted value"],
    ["<!-- <b c --><i d=e>", "a < in a comment"],
    ["<!--><i d=e>", "an empty comment <!-->"],
    ["<script>if(a<b c){}</script><i d>", "a < in raw text"],
    ["<!doctype html><?x <b c?><i d>", "a < in a doctype or processing instruction"],
  ])("matches the per-offset rescan on %j (%s)", (body) => {
    const all = Array.from({ length: body.length + 1 }, (_, i) => i);
    expectMatchesReference(body, all);
  });

  test("matches the per-offset rescan on random bodies, offsets ascending", () => {
    const next = rng(1);
    for (let n = 0; n < 400; n++) {
      const body = randomBody(next, 1 + Math.floor(next() * 40));
      expectMatchesReference(
        body,
        Array.from({ length: body.length + 1 }, (_, i) => i),
      );
    }
  });

  test("matches the per-offset rescan when offsets come in any order", () => {
    const next = rng(2);
    for (let n = 0; n < 400; n++) {
      const body = randomBody(next, 1 + Math.floor(next() * 40));
      const order = Array.from({ length: body.length * 2 }, () =>
        Math.floor(next() * (body.length + 1)),
      );
      expectMatchesReference(body, order);
    }
  });

  test("answers many offsets inside one long tag without rescanning it", () => {
    const value = "v".repeat(200_000);
    const body = `<div data-x="${value}">` + "<b>".repeat(1000);
    const index = new TagPositions(body);
    const started = Date.now();
    for (let pos = 14; pos < 200_000; pos += 100) {
      expect(index.positionAt(pos)).toBe("quoted");
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("isJsSpace matches the regex \\s class", () => {
    for (let c = 0; c <= 0xffff; c++) {
      expect([c, isJsSpace(c)]).toEqual([c, /\s/.test(String.fromCharCode(c))]);
    }
  });
});

describe("TagPositions: a < that starts no tag", () => {
  const at = (body: string, mark: string) =>
    new TagPositions(body).namePositionAt(body.indexOf(mark));
  test.each([
    ['<input title="<b VAL">', "a quoted attribute value"],
    ["<!-- <b VAL -->", "a comment"],
    ['<script>var s = "<b VAL";</script>', "a script"],
    ["<textarea><b VAL</textarea>", "a textarea"],
  ])("%j: the value is no attribute name (%s)", (body) => {
    expect(at(body, "VAL")).toBeUndefined();
  });

  test("a real tag after them still is", () => {
    expect(at('<i title="<b"><a VAL>', "VAL")).toBe("attrNameStart");
  });
});

describe("TagPositions.markupAt", () => {
  function markupOf(body: string): string | undefined {
    return new TagPositions(body).markupAt(body.indexOf("M"));
  }

  test.each([
    ["<!--a M-->", "comment"],
    ["<!--<Mscript>", "comment"],
    ["</${<scriptM>", "bogusComment"],
    ["<!DOCTYPE M>", "bogusComment"],
    ["<?xml M?>", "bogusComment"],
    ["<title><scriptM>", "title"],
    ["<textarea>a M</textarea>", "textarea"],
  ])("%s is in a %s", (body, kind) => {
    expect(markupOf(body)).toBe(kind);
  });

  test.each(["<p>M</p>", "<!--a-->M", "<a href=M>", "</aM>", "<title>x</title>M"])(
    "%s is in no markup",
    (body) => {
      expect(markupOf(body)).toBeUndefined();
    },
  );
});

describe("TagPositions.valueQuoteAt", () => {
  function quoteOf(body: string): string | undefined {
    return new TagPositions(body).valueQuoteAt(body.indexOf("M"));
  }

  test.each([
    ['<a href="x M">', '"'],
    ["<a href='M", "'"],
    ["<a href=xM>", ""],
  ])("%s is in a value quoted with [%s]", (body, quote) => {
    expect(quoteOf(body)).toBe(quote);
  });

  test.each(["<a M>", "<aM>", "M"])("%s is in no value", (body) => {
    expect(quoteOf(body)).toBeUndefined();
  });
});
