import {
  randomValue,
  findMatches,
  encVariants,
  computeKeywordCounts,
  matchTags,
  findBaselineMatches,
} from "#utils/text";

describe("text utilities", () => {
  describe("randomValue", () => {
    test("produces string of requested length and allowed charset", () => {
      const v = randomValue(32);
      expect(v).toHaveLength(32);
      expect(/^[a-z0-9]+$/.test(v)).toBe(true);
    });

    test("always starts with a letter, so a marker in a tag-name position opens a tag", () => {
      for (let i = 0; i < 200; i++) {
        expect(/^[a-z]/.test(randomValue(5))).toBe(true);
      }
    });

    test("different calls are likely different (statistical)", () => {
      const a = randomValue(16);
      const b = randomValue(16);
      // Very small chance of collision; acceptable for unit test heuristic
      expect(a).not.toBe(b);
    });

    test("default length is 8", () => {
      expect(randomValue().length).toBe(8);
    });
  });

  describe("findMatches", () => {
    test("finds non-overlapping sequential matches", () => {
      const res = findMatches("abc xx abc yy abc", "abc", false);
      expect(res).toEqual([
        [0, 3],
        [7, 10],
        [14, 17],
      ]);
    });

    test("returns empty when substring absent", () => {
      expect(findMatches("abcdef", "zzz", false)).toEqual([]);
    });

    test("returns empty when text undefined", () => {
      expect(findMatches(undefined, "a", false)).toEqual([]);
    });

    test("handles single-character repeated pattern", () => {
      const res = findMatches("aaaa", "a", false);
      expect(res).toEqual([
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 4],
      ]);
    });
  });

  describe("encVariants", () => {
    test("encodes URL and HTML entities", () => {
      const { url, html } = encVariants("<a&>");
      expect(url).toBe(encodeURIComponent("<a&>"));
      expect(html).toBe("&lt;a&amp;&gt;");
    });
  });

  describe("computeKeywordCounts", () => {
    test("counts occurrences for multiple distinct keywords", () => {
      const text = "alpha beta alpha gamma beta beta";
      const counts = computeKeywordCounts(text, ["alpha", "beta", "gamma", "delta"]);
      expect(counts).toEqual([2, 3, 1, 0]);
    });

    test("returns zeros when keywords absent", () => {
      const text = "zzz yyy xxx";
      const counts = computeKeywordCounts(text, ["nope", "missing"]);
      expect(counts).toEqual([0, 0]);
    });

    test("empty keyword list returns empty array", () => {
      const counts = computeKeywordCounts("anything here", []);
      expect(counts).toEqual([]);
    });
  });
});

describe("matchTags", () => {
  const META = /<meta\b[^>]*>/gi;
  const JSON_SCRIPT = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const sticky = (re: RegExp) => new RegExp(re.source, "iy");
  const shape = (ms: RegExpExecArray[] | RegExpMatchArray[]) => ms.map((m) => [m.index, ...m]);

  // Deterministic PRNG so a failure reproduces.
  let seed = 3;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pieces = [
    "<",
    ">",
    "<meta",
    "<META ",
    "<Meta-x",
    "<metab",
    "<script",
    "<SCRIPT ",
    " type='application/json'",
    ' type="application/json"',
    "</script>",
    "</SCRIPT>",
    "x",
    " ",
    "\n",
    "<meta<meta>",
    "<scriptx>",
  ];
  const body = () =>
    Array.from(
      { length: Math.floor(next() * 16) },
      () => pieces[Math.floor(next() * pieces.length)],
    ).join("");

  const cases: Array<[RegExp, string]> = [
    [META, "meta"],
    [JSON_SCRIPT, "script"],
  ];
  test.each(cases)("matches matchAll on random bodies (%s)", (re, name) => {
    for (let n = 0; n < 4000; n++) {
      const b = body();
      expect([b, shape(matchTags(b, name, sticky(re)))]).toEqual([b, shape([...b.matchAll(re)])]);
    }
  });
});

describe("findBaselineMatches (server-decoded values, gap plan E6)", () => {
  const page = (inner: string) => `<html><body><p>${inner}</p></body></html>`;

  test("a literal reflection keeps the value as the needle, with no decoder", () => {
    const r = findBaselineMatches(page("hello"), "hello", "URL");
    expect(r.matches).toHaveLength(1);
    expect(r.needle).toBe("hello");
    expect(r.decodedBy).toBeUndefined();
  });

  // Found by tests/textMatches.property.test.ts: the needle stayed "%22" while the body held '"'.
  test.each([
    ["URL", "#1<3#%22C", '#1<3#"C'],
    ["Header", "a%2522b", 'a"b'],
  ] as const)("a %s value matched URL-decoded has the decoded needle", (source, value, echo) => {
    const found = findBaselineMatches(page(echo), value, source);
    expect(found.matches).toHaveLength(1);
    expect(found.needle).toBe(echo);
  });

  test('"+" reflected as a space', () => {
    const r = findBaselineMatches(page("two words"), "two+words", "URL");
    expect(r).toMatchObject({ needle: "two words", decodedBy: "plus" });
    expect(r.matches).toHaveLength(1);
  });

  test("a third URL decode", () => {
    expect(findBaselineMatches(page("ab<cd"), "ab%25253Ccd", "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "url3",
    });
  });

  test.each([
    ["ab%26lt%3Bcd", "named"],
    ["ab%26%2360cd", 'decimal without ";"'],
    ["ab%26%23x3C%3Bcd", "hex"],
    ["ab%26%23x0003c%3Bcd", "padded hex"],
  ])("HTML entity %s (%s)", (value) => {
    expect(findBaselineMatches(page("ab<cd"), value, "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "entity",
    });
  });

  test.each([
    ["ab%5Cx3ccd", "hex"],
    ["ab%5Cu%7B3c%7Dcd", "braced unicode"],
    ["ab%5C74cd", "octal"],
    ["ab%5C074cd", "three-digit octal"],
  ])("JS escape %s (%s)", (value) => {
    expect(findBaselineMatches(page("ab<cd"), value, "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "js",
    });
  });

  test("CSS escape, tried after JS escapes", () => {
    expect(findBaselineMatches(page("ab<cd"), "ab%5C3c%20cd", "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "css",
    });
  });

  test('NFKC: a fullwidth "<" reflected as "<"', () => {
    expect(findBaselineMatches(page("ab<cd"), "ab%EF%BC%9Ccd", "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "nfkc",
    });
  });

  test.each([
    ["ab%25u003Ccd", "sent as %25u"],
    ["ab%u003ccd", "sent raw, lower case"],
  ])("percent-u escape %s (%s)", (value) => {
    expect(findBaselineMatches(page("ab<cd"), value, "URL")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "percentU",
    });
  });

  test("a %u with fewer than four hex digits is not decoded", () => {
    expect(findBaselineMatches(page("ab<cd"), "ab%25u3Ccd", "URL").matches).toHaveLength(0);
  });

  test('a JSON leaf value is not URL-decoded and "+" stays a plus', () => {
    expect(findBaselineMatches(page("a b c"), "a+b+c", "UrlJson").matches).toHaveLength(0);
    expect(findBaselineMatches(page("ab<cd"), "ab&lt;cd", "BodyJson")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "entity",
    });
  });

  test('a Cookie value is URL-decoded first, its "+" kept unless decoding it as a space matches', () => {
    expect(findBaselineMatches(page("ab<cd"), "ab%26lt%3Bcd", "Cookie")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "entity",
    });
    expect(findBaselineMatches(page("a+b<cd"), "a+b%26lt%3Bcd", "Cookie")).toMatchObject({
      needle: "a+b<cd",
      decodedBy: "entity",
    });
    expect(findBaselineMatches(page("two words"), "two+words", "Cookie")).toMatchObject({
      needle: "two words",
      decodedBy: "plus",
    });
  });

  test('a Path value is stored decoded: searched as it is, "+" a plus', () => {
    expect(findBaselineMatches(page("ab<cd"), "ab&lt;cd", "Path")).toMatchObject({
      needle: "ab<cd",
      decodedBy: "entity",
    });
    expect(findBaselineMatches(page("ab<cd"), "ab%26lt%3Bcd", "Path").matches).toHaveLength(0);
    expect(findBaselineMatches(page("two words"), "two+words", "Path").matches).toHaveLength(0);
  });

  test.each(["Header", "RawUrl", "UrlB64"] as const)(
    "a %s value is only matched literally and URL-decoded",
    (source) => {
      expect(findBaselineMatches(page("two words"), "two+words", source).matches).toHaveLength(0);
      expect(findBaselineMatches(page("ab<cd"), "ab&lt;cd", source).matches).toHaveLength(0);
    },
  );

  test("a decoded text shorter than 4 chars is not matched (chance)", () => {
    expect(findBaselineMatches(page("a<b"), "a%26lt%3Bb", "URL").matches).toHaveLength(0);
  });

  test("a value with no escape syntax finds nothing when absent", () => {
    expect(findBaselineMatches(page("other"), "hello", "URL")).toEqual({
      matches: [],
      needle: "hello",
    });
  });

  test("a malformed escape does not throw", () => {
    expect(findBaselineMatches(page("x"), "100%+%E2%82", "URL").matches).toHaveLength(0);
  });
});
