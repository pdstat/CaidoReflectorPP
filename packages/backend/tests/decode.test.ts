import {
  decodeBasicHtmlEntities,
  decodeCssEscapes,
  decodeHtmlEntities,
  decodeJsEscapes,
  decodeJsHexUnicodeEscapes,
  decodePercentU,
  safeDecodeURIComponent,
} from "../src/utils/decode.js";

describe("safeDecodeURIComponent", () => {
  test("decodes percent-encoding", () => {
    expect(safeDecodeURIComponent("%3Cb%3E")).toBe("<b>");
  });
  test("returns malformed input unchanged", () => {
    expect(safeDecodeURIComponent("100%")).toBe("100%");
    expect(safeDecodeURIComponent("%E2%82")).toBe("%E2%82");
  });
  test("decodes one layer only", () => {
    expect(safeDecodeURIComponent("%253C")).toBe("%3C");
  });
});

describe("decodeBasicHtmlEntities", () => {
  test("decodes lt, gt and amp case-insensitively", () => {
    expect(decodeBasicHtmlEntities("&LT;a&gt;&Amp;")).toBe("<a>&");
  });
  test("leaves numeric entities alone", () => {
    expect(decodeBasicHtmlEntities("&#60;&#x3c;")).toBe("&#60;&#x3c;");
  });
  test("decodes &amp; once, so a double-encoded entity keeps one layer", () => {
    expect(decodeBasicHtmlEntities("&amp;lt;")).toBe("&lt;");
  });
});

describe("decodeHtmlEntities", () => {
  test("decodes named, decimal and hex entities", () => {
    expect(decodeHtmlEntities("&lt;&#62;&#x22;&#X27;")).toBe("<>\"'");
  });
  test("decodes numeric entities revealed by decoding &amp;", () => {
    expect(decodeHtmlEntities("&amp;#60;")).toBe("<");
  });
  test("leaves an entity without its semicolon alone", () => {
    expect(decodeHtmlEntities("&#60 &lt")).toBe("&#60 &lt");
  });
});

describe("decodeJsHexUnicodeEscapes", () => {
  test("decodes \\x, \\u and \\u{} escapes", () => {
    expect(decodeJsHexUnicodeEscapes("\\x3c\\u003E\\u{22}")).toBe("<>\"");
  });
  test("decodes a \\u{} escape above U+FFFF to a surrogate pair", () => {
    expect(decodeJsHexUnicodeEscapes("\\u{1F600}")).toBe("\u{1F600}");
  });
  test("leaves octal escapes alone", () => {
    expect(decodeJsHexUnicodeEscapes("\\74")).toBe("\\74");
  });
  test("leaves a \\u{} escape above U+10FFFF alone", () => {
    expect(decodeJsHexUnicodeEscapes("a\\u{110000}\\u{3c}")).toBe("a\\u{110000}<");
    expect(decodeJsHexUnicodeEscapes("\\u{10FFFF}")).toBe("\u{10FFFF}");
  });
});

describe("decodeJsEscapes", () => {
  test("decodes octal escapes as well as hex and unicode", () => {
    expect(decodeJsEscapes("\\74\\x3e\\u0022")).toBe("<>\"");
  });
  test("reads at most three octal digits up to \\377", () => {
    expect(decodeJsEscapes("\\0")).toBe("\0");
    expect(decodeJsEscapes("\\377")).toBe("\u00ff");
    expect(decodeJsEscapes("\\477")).toBe("\u00277");
  });
  test("leaves a short \\x escape alone", () => {
    expect(decodeJsEscapes("\\xg1")).toBe("\\xg1");
  });
});

describe("decodeCssEscapes", () => {
  test("decodes hex escapes and eats one terminating whitespace", () => {
    expect(decodeCssEscapes("a\\3c b\\22\tc")).toBe("a<b\"c");
  });
  test("decodes up to six hex digits", () => {
    expect(decodeCssEscapes("\\00003c")).toBe("<");
  });
  test("keeps an escape above U+10FFFF as text", () => {
    expect(decodeCssEscapes("\\ffffff")).toBe("\\ffffff");
  });
  test("leaves non-hex escapes alone", () => {
    expect(decodeCssEscapes("\\g")).toBe("\\g");
  });
});

describe("decodePercentU", () => {
  test("decodes %uXXXX in either case", () => {
    expect(decodePercentU("a%u003Cb%U003ec")).toBe("a<b>c");
  });
  test("leaves short or non-hex escapes alone", () => {
    expect(decodePercentU("%u3C %u00zz %3C")).toBe("%u3C %u00zz %3C");
  });
});
