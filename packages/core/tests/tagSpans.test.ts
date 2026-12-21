import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";

// A ">" inside an earlier quoted attribute value does not end the start tag, so a breakout
// in a later attribute of the same tag still counts.
function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.spans.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((result) => result.body);
}

const stripQuoteAndAngles: EscapeSpec = { custom: (value) => value.replace(/['<>]/g, "") };
function charsOf(out: AnalyzedReflectedParameter[]): string[] | undefined {
  return out.find((param) => param.confirmed)?.aggressive;
}

describe("start tags with a > in an earlier attribute value", () => {
  test("style attribute", async () => {
    const out = await found(
      "style",
      `<div title="a > b" style="color:__REFLECT__">x</div>`,
      stripQuoteAndAngles,
    );
    expect(charsOf(out)).toContain('"');
  });

  test("CSS url() in a style attribute", async () => {
    const out = await found(
      "cssurl",
      `<div title="a>b" style="background:url('__REFLECT__')">x</div>`,
      stripQuoteAndAngles,
    );
    expect(charsOf(out)).toContain('"');
  });

  test("javascript: URL", async () => {
    const out = await found("jsuri", `<a title="a>b" href="javascript:go('__REFLECT__')">x</a>`, {
      custom: (value) => value.replace(/['<>();]/g, ""),
    });
    expect(charsOf(out)).toContain('"');
  });
});
