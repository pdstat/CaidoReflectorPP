import { getTags, inQuotes, getReflectionContext } from "#analysis/bodyReflection/context";

// Helper to locate first occurrence of substring and return match tuple
function locate(body: string, substr: string): [number, number] {
  const idx = body.indexOf(substr);
  if (idx === -1) {
    throw new Error(`substring ${substr} not found in test body`);
  }
  return [idx, idx + substr.length];
}

describe("context utilities", () => {
  describe("getTags", () => {
    test("extracts simple tags in order", () => {
      const body = '<div>Hi<script>var a=1;</script><SPAN attr="x">text</SPAN>';
      const tags = getTags(body).map((tag) => tag.name);
      // Closing tags are prefixed with '/' by current implementation
      expect(tags).toEqual(["div", "script", "/script", "span", "/span"]);
    });

    test("handles attributes and different spacing", () => {
      const body = '<img src="x" alt="y"/> <a  href="#">link</a>';
      const tags = getTags(body);
      expect(tags[0]?.name).toBe("img");
      expect(tags[1]?.name).toBe("a");
    });
  });

  describe("inQuotes", () => {
    test("detects inside double quotes in tag attribute", () => {
      const body = '<div data-x="HELLO"></div>';
      const tags = getTags(body);
      const match = locate(body, "HELLO");
      const tag = tags.find((tag) => tag.name === "div");
      if (!tag) {
        throw new Error(`getTags found no div in ${body}`);
      }
      expect(inQuotes(body, match[0], match[1], tag, '"')).toBe(true);
    });

    test("returns false when outside quotes", () => {
      const body = "<div>HELLO</div>";
      const tag = getTags(body)[0];
      if (!tag) {
        throw new Error(`getTags found no tag in ${body}`);
      }
      const match = locate(body, "HELLO");
      expect(inQuotes(body, match[0], match[1], tag, '"')).toBe(false);
    });
  });

  describe("getReflectionContext", () => {
    // The heuristic does not classify inside <script> contents specially: it returns HTML.
    test.each([
      ["HTML outside of any tag → HTML", "HELLO<div></div>", "HTML"],
      ["inside tag unquoted attribute value", "<div class=HELLO></div>", "Tag"],
      [
        "inside tag quoted attribute value (double)",
        '<div data-x="HELLO"></div>',
        'Tag Attribute (") Value',
      ],
      [
        "inside tag quoted attribute value (single)",
        "<div data-x='HELLO'></div>",
        "Tag Attribute (') Value",
      ],
      [
        "inside script raw (no quotes) currently treated as HTML",
        "<script>var X=HELLO;</script>",
        "HTML",
      ],
      [
        "inside script quoted double currently treated as HTML",
        '<script>var X="HELLO";</script>',
        "HTML",
      ],
      [
        "inside script quoted single currently treated as HTML",
        "<script>var X='HELLO';</script>",
        "HTML",
      ],
    ])("%s", (_name, body, expected) => {
      const match = locate(body, "HELLO");
      expect(getReflectionContext([match], body)).toBe(expected);
    });

    test("fallback BODY when no matches passed", () => {
      const body = "<div>nothing</div>";
      expect(getReflectionContext([], body)).toBe("BODY");
    });
  });
});

describe("getTags matches the split-based tag name reading", () => {
  function reference(body: string) {
    const tags: Array<{ start: number; end: number; name: string }> = [];
    let start = 0;
    for (;;) {
      start = body.indexOf("<", start);
      if (start === -1) {
        break;
      }
      const end = body.indexOf(">", start);
      if (end === -1) {
        break;
      }
      tags.push({
        start,
        end: end + 1,
        name:
          body
            .slice(start + 1, end)
            .split(/\s+/)[0]
            ?.toLowerCase() ?? "",
      });
      start = end + 1;
    }
    return tags;
  }
  const pieces = ["<", ">", " ", "\t", "\n", " ", "DIV", "a", "/", "=", '"x"', " ", "İ"];
  let seed = 11;
  function next() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  test("on random bodies", () => {
    for (let round = 0; round < 2000; round++) {
      const body = Array.from(
        { length: Math.floor(next() * 14) },
        () => pieces[Math.floor(next() * pieces.length)],
      ).join("");
      expect([body, getTags(body)]).toEqual([body, reference(body)]);
    }
  });
});
