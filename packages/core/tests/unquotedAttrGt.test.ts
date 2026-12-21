import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";

// A raw ">" ends an unquoted attribute and its tag ("x><svg/onload=alert(1)>"), even where
// the server strips spaces.
function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.gt.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((result) => result.body);
}

function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
function confirmed(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined {
  return out.find((param) => param.confirmed);
}

describe("unquoted attributes with spaces stripped", () => {
  test("URL attribute", async () => {
    const out = await found("url", `<a href=/s?q=__REFLECT__>x</a>`, strip(/ /g));
    expect(confirmed(out)?.aggressive).toContain(">");
    expect(confirmed(out)?.severity).toBe("high");
  });

  test("srcset attribute", async () => {
    const out = await found("srcset", `<img srcset=/i/__REFLECT__.png>`, strip(/ /g));
    expect(confirmed(out)?.aggressive).toContain(">");
    expect(confirmed(out)?.severity).toBe("high");
  });

  test("style attribute", async () => {
    const out = await found("style", `<div style=color:__REFLECT__>x</div>`, strip(/['" ]/g));
    expect(confirmed(out)?.aggressive).toContain(">");
  });

  test("a > inside a quoted URL attribute ends nothing", async () => {
    const out = await found("quotedurl", `<a href="/s?q=__REFLECT__">x</a>`, strip(/['" ]/g));
    expect(out.some((param) => param.confirmed && param.severity === "high")).toBe(false);
  });
});
