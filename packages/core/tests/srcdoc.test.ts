import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";

// An iframe srcdoc value is both an attribute of the iframe and the frame's own HTML.
function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.srcdoc.example.com`, path: "/p", query: "q=refval123" },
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
function encode(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
// PHP htmlspecialchars: ENT_COMPAT leaves ' raw, ENT_QUOTES encodes it too.
const ENT_COMPAT: EscapeSpec = { custom: encode };
const ENT_QUOTES: EscapeSpec = { custom: (value) => encode(value).replace(/'/g, "&#039;") };
function confirmedHigh(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined {
  return out.find((param) => param.confirmed && param.severity === "high");
}

describe("iframe srcdoc", () => {
  test("the enclosing double quote ends the attribute", async () => {
    const out = await found("dq", `<iframe srcdoc="<p>__REFLECT__</p>"></iframe>`, strip(/['<>]/g));
    expect(confirmedHigh(out)?.aggressive).toContain('"');
  });

  test("the enclosing single quote ends the attribute (ENT_COMPAT leaves it raw)", async () => {
    const out = await found("sq", `<iframe srcdoc='<p>__REFLECT__</p>'></iframe>`, ENT_COMPAT);
    expect(confirmedHigh(out)?.aggressive).toContain("'");
  });

  test("an entity-encoded < opens a tag in the frame's HTML", async () => {
    const out = await found(
      "entquotes",
      `<iframe srcdoc="<p>__REFLECT__</p>"></iframe>`,
      ENT_QUOTES,
    );
    expect(confirmedHigh(out)?.aggressive).toContain("<");
  });

  test("a space ends an unquoted srcdoc attribute", async () => {
    const out = await found("unquoted", `<iframe srcdoc=__REFLECT__></iframe>`, strip(/['"<>&]/g));
    expect(confirmedHigh(out)?.aggressive).toContain(" ");
  });

  test("the other quote does not end the attribute", async () => {
    const out = await found(
      "otherquote",
      `<iframe srcdoc="<p>__REFLECT__</p>"></iframe>`,
      strip(/["<>&]/g),
    );
    expect(confirmedHigh(out)).toBeUndefined();
  });

  test("a double-encoded < stays text in the frame", async () => {
    const out = await found("double", `<iframe srcdoc="<p>__REFLECT__</p>"></iframe>`, {
      custom: (value) => encode(encode(value)).replace(/'/g, ""),
    });
    expect(confirmedHigh(out)).toBeUndefined();
  });

  test("an entity-encoded quote does not end the attribute", async () => {
    const out = await found("encodedquote", `<iframe srcdoc="<p>__REFLECT__</p>"></iframe>`, {
      custom: (value) => value.replace(/[<>&']/g, "").replace(/"/g, "&quot;"),
    });
    expect(confirmedHigh(out)).toBeUndefined();
  });
});
