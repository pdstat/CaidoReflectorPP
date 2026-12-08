import {
  randomValue, findMatches, encVariants, computeKeywordCounts, matchTags,
} from '../src/utils/text.js';

describe('text utilities', () => {
  describe('randomValue', () => {
    test('produces string of requested length and allowed charset', () => {
      const v = randomValue(32);
      expect(v).toHaveLength(32);
      expect(/^[a-z0-9]+$/.test(v)).toBe(true);
    });

    test('always starts with a letter, so a marker in a tag-name position opens a tag', () => {
      for (let i = 0; i < 200; i++) expect(/^[a-z]/.test(randomValue(5))).toBe(true);
    });

    test('different calls are likely different (statistical)', () => {
      const a = randomValue(16);
      const b = randomValue(16);
      // Very small chance of collision; acceptable for unit test heuristic
      expect(a).not.toBe(b);
    });

    test('default length is 8', () => {
      expect(randomValue().length).toBe(8);
    });
  });

  describe('findMatches', () => {
    test('finds non-overlapping sequential matches', () => {
      const res = findMatches('abc xx abc yy abc', 'abc', false);
      expect(res).toEqual([[0,3],[7,10],[14,17]]);
    });

    test('returns empty when substring absent', () => {
      expect(findMatches('abcdef', 'zzz', false)).toEqual([]);
    });

    test('returns empty when text undefined', () => {
      expect(findMatches(undefined, 'a', false)).toEqual([]);
    });

    test('handles single-character repeated pattern', () => {
      const res = findMatches('aaaa', 'a', false);
      expect(res).toEqual([[0,1],[1,2],[2,3],[3,4]]);
    });
  });

  describe('encVariants', () => {
    test('encodes URL and HTML entities', () => {
      const { url, html } = encVariants("<a&>");
      expect(url).toBe(encodeURIComponent('<a&>'));
      expect(html).toBe('&lt;a&amp;&gt;');
    });
  });

  describe('computeKeywordCounts', () => {
    test('counts occurrences for multiple distinct keywords', () => {
      const text = 'alpha beta alpha gamma beta beta';
      const counts = computeKeywordCounts(text, ['alpha', 'beta', 'gamma', 'delta']);
      expect(counts).toEqual([2, 3, 1, 0]);
    });

    test('returns zeros when keywords absent', () => {
      const text = 'zzz yyy xxx';
      const counts = computeKeywordCounts(text, ['nope', 'missing']);
      expect(counts).toEqual([0, 0]);
    });

    test('empty keyword list returns empty array', () => {
      const counts = computeKeywordCounts('anything here', []);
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
  const pieces = ["<", ">", "<meta", "<META ", "<Meta-x", "<metab", "<script", "<SCRIPT ",
    " type='application/json'", ' type="application/json"', "</script>", "</SCRIPT>",
    "x", " ", "\n",
    "<meta<meta>", "<scriptx>"];
  const body = () => Array.from({ length: Math.floor(next() * 16) },
    () => pieces[Math.floor(next() * pieces.length)]).join("");

  const cases: Array<[RegExp, string]> = [[META, "meta"], [JSON_SCRIPT, "script"]];
  test.each(cases)("matches matchAll on random bodies (%s)", (re, name) => {
    for (let n = 0; n < 4000; n++) {
      const b = body();
      expect([b, shape(matchTags(b, name, sticky(re)))])
        .toEqual([b, shape([...b.matchAll(re)])]);
    }
  });
});
