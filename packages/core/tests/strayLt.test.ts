import type { AnalyzedReflectedParameter } from "#core/types";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

// A "<" that starts no tag (in a quoted value, a comment, raw text) does not make the text
// after it a tag: a sealed value there is no attribute name.
function found(
  name: string,
  page: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.straylt.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: page.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: page, escape },
  }).then((response) => response.body);
}

const sealed: EscapeSpec = {
  map: {
    "<": "htmlentity",
    ">": "htmlentity",
    '"': "htmlentity",
    "'": "htmlentity",
    "&": "htmlentity",
  },
};

describe("a stray < before a sealed value", () => {
  test.each([
    ["inattr", `<html><body><input title="<b __REFLECT__"></body></html>`],
    ["incomment", `<html><body><!-- <b __REFLECT__ --></body></html>`],
  ])("%s: no attribute-name finding", async (name, page) => {
    const out = await found(name, page, sealed);
    expect(out.filter((finding) => finding.context === "Attribute Name")).toEqual([]);
    expect(out.filter((finding) => finding.confirmed && finding.severity !== "info")).toEqual([]);
  });

  test("a real attribute-name reflection after one is still found", async () => {
    const page = `<html><body><i title="<b"></i><input __REFLECT__></body></html>`;
    const out = await found("realname", page, { map: { "<": "htmlentity", ">": "htmlentity" } });
    expect(out[0]?.context).toBe("Attribute Name");
  });
});
