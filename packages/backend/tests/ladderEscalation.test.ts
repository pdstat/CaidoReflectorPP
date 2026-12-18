import type { AnalyzedReflectedParameter } from "#core/types";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

// The ladder picks the script string, sealed here, as the finding's context. A quote that
// ends an attribute value elsewhere on the page must still decide the finding.
function found(
  name: string,
  template: string,
  escape: EscapeSpec,
  attrEscape?: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.ladder.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT(_ATTR)?__/g, "refval123"),
    },
    reflection: {
      source: "URL",
      param: "q",
      bodyTemplate: template,
      escape,
      ...(attrEscape ? { extraSentinels: { __REFLECT_ATTR__: attrEscape } } : {}),
    },
  }).then((response) => response.body);
}

const sealedJs: EscapeSpec = {
  custom: (value) =>
    JSON.stringify(value).slice(1, -1).replace(/</g, "\\u003c").replace(/'/g, "\\u0027"),
};
function entCompatText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
const entCompat: EscapeSpec = { custom: entCompatText };
function confirmed(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined {
  return out.find((finding) => finding.confirmed);
}

describe("sealed script string beside a live attribute", () => {
  test("single-quoted attribute with a raw ' is a high attribute breakout", async () => {
    const out = await found(
      "sq",
      `<script>var a="__REFLECT__";</script><input value='__REFLECT_ATTR__'>`,
      sealedJs,
      entCompat,
    );
    expect(confirmed(out)?.context).toBe("Tag Attribute (') Value");
    expect(confirmed(out)?.aggressive).toEqual(["'"]);
    expect(confirmed(out)?.severity).toBe("high");
  });

  test("a raw ' inside a double-quoted attribute ends nothing", async () => {
    const out = await found(
      "dq",
      `<script>var a="__REFLECT__";</script><input value="__REFLECT_ATTR__">`,
      sealedJs,
      entCompat,
    );
    expect(out.some((finding) => finding.confirmed && finding.severity === "high")).toBe(false);
  });

  test("a raw ' in the script string alone is no attribute breakout", async () => {
    const jsOnlyQuote: EscapeSpec = {
      custom: (value) => JSON.stringify(value).slice(1, -1).replace(/</g, "\\u003c"),
    };
    const entQuotes: EscapeSpec = {
      custom: (value) => entCompatText(value).replace(/'/g, "&#039;"),
    };
    const out = await found(
      "jsq",
      `<script>var a="__REFLECT__";</script><input value="__REFLECT_ATTR__">`,
      jsOnlyQuote,
      entQuotes,
    );
    expect(out.some((finding) => /Tag Attribute/.test(finding.context))).toBe(false);
  });
});
