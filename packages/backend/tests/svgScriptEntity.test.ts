import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";
import { decodeHtmlEntitiesOnce } from "#utils/decode";

// A <script> inside <svg> is foreign content: the HTML parser decodes its entities before
// the script runs, so an HTML-encoded quote still ends a JS string there.
function found(
  name: string,
  page: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.svgscript.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: page.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: page, escape },
  }).then((result) => result.body);
}

const htmlEscaped: EscapeSpec = {
  map: {
    "<": "htmlentity",
    ">": "htmlentity",
    '"': "htmlentity",
    "'": "htmlentity",
    "&": "htmlentity",
  },
};
function svg(script: string) {
  return `<html><body><svg><script>${script}</script></svg></body></html>`;
}
function html(script: string) {
  return `<html><body><script>${script}</script></body></html>`;
}

describe("HTML-encoded value in a script string", () => {
  test("inside <svg>: the encoded quote breaks the string (critical)", async () => {
    const finding = (await found("svgsq", svg("var a = '__REFLECT__';"), htmlEscaped))[0];
    expect(finding?.context).toBe("Script String (')");
    expect(finding?.severity).toBe("critical");
    expect(finding?.aggressive).toContain("'");
  });

  test('inside a double-quoted string in <svg>: the encoded " breaks it', async () => {
    const finding = (await found("svgdq", svg('var a = "__REFLECT__";'), htmlEscaped))[0];
    expect(finding?.severity).toBe("critical");
    expect(finding?.aggressive).toContain('"');
  });

  test("an HTML <script> does not decode entities: stays low", async () => {
    const finding = (await found("htmlsq", html("var a = '__REFLECT__';"), htmlEscaped))[0];
    expect(finding?.severity).toBe("low");
    expect(finding?.aggressive ?? []).not.toContain("'");
  });

  test("in <svg> with the quote JS-escaped as well: no breakout", async () => {
    const both: EscapeSpec = { map: { ...htmlEscaped.map, "'": "backslash", "\\": "backslash" } };
    const finding = (await found("svgjsesc", svg("var a = '__REFLECT__';"), both))[0];
    expect(finding?.aggressive ?? []).not.toContain("'");
  });
});

describe("decodeHtmlEntitiesOnce", () => {
  test.each([
    ["&#39;", "'"],
    ["&#x27;", "'"],
    ["&#39", "'"],
    ["&quot;", '"'],
    ["&apos;", "'"],
    ["&apos", "&apos"],
    ["&amp;#39;", "&#39;"],
    ["&lt;b&gt;", "<b>"],
    ["&copy;", "&copy;"],
  ])("%j -> %j", (input, out) => {
    expect(decodeHtmlEntitiesOnce(input)).toBe(out);
  });
});

test("htmlspecialchars output (&quot; / &#039;) in an <svg> script is decoded too", async () => {
  const php: EscapeSpec = {
    custom: (value) =>
      value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;"),
  };
  const finding = (await found("svgphp", svg('var a = "__REFLECT__";'), php))[0];
  expect(finding?.aggressive).toContain('"');
});
