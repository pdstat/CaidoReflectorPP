import { standardHooks } from "#core/hooks";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { classifySeverity } from "#analysis/scoring";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";

function sdk() {
  return { hooks: standardHooks((): void => undefined) };
}
function contextOf(html: string): string[] {
  return new ResponseBodyPayloadGenerator(html).generate(sdk(), "VAL").context;
}
function detected(html: string, ctx: string[], char: string): string[] {
  return new ResponseBodyPayloadGenerator(html)
    .detect(sdk(), { context: ctx }, "AAAAA", char, "BBBBB")
    .map((detection) => detection.context);
}

describe("a srcdoc value in a quoted attribute of the frame's document", () => {
  test("flags the inner attribute's quote", () => {
    expect(contextOf(`<iframe srcdoc="<img src=x alt='VAL'>"></iframe>`)).toContain(
      "srcdocNestedAttr:'",
    );
  });

  test("reads an entity-quoted inner attribute decoded", () => {
    expect(contextOf(`<iframe srcdoc="<img alt=&quot;VAL&quot;>"></iframe>`)).toContain(
      `srcdocNestedAttr:"`,
    );
  });

  test("is not flagged in an unquoted inner attribute", () => {
    expect(
      contextOf(`<iframe srcdoc="<img alt=VAL>"></iframe>`).some((context) =>
        context.startsWith("srcdocNestedAttr"),
      ),
    ).toBe(false);
  });

  test("an unquoted srcdoc probes the inner attribute's quote", () => {
    expect(
      new ResponseBodyPayloadGenerator(`<iframe srcdoc=<img&#32;alt='VAL'>></iframe>`).generate(
        sdk(),
        "VAL",
      ).payload,
    ).toContain("'");
  });

  test("is not flagged in the frame's text", () => {
    expect(
      contextOf(`<iframe srcdoc="<p>VAL</p>"></iframe>`).some((context) =>
        context.startsWith("srcdocNestedAttr"),
      ),
    ).toBe(false);
  });

  test("an encoded quote that ends the inner attribute is live", () => {
    expect(
      detected(
        `<iframe srcdoc="<img alt='AAAAA&#39;BBBBB'>"></iframe>`,
        ["srcdocHtmlInQuote"],
        "'",
      ),
    ).toContain("srcdocHtmlInQuote");
  });

  test("an encoded quote in the frame's text is not", () => {
    expect(
      detected(`<iframe srcdoc="<p>AAAAA&#39;BBBBB</p>"></iframe>`, ["srcdocHtmlInQuote"], "'"),
    ).toEqual([]);
  });

  test("an encoded quote of the other kind does not end the inner attribute", () => {
    expect(
      detected(
        `<iframe srcdoc="<img alt='AAAAA&quot;BBBBB'>"></iframe>`,
        ["srcdocHtmlInQuote"],
        '"',
      ),
    ).toEqual([]);
  });

  test("a quoted srcdoc's inner breakout is not reported as an unquoted srcdoc", () => {
    expect(
      detected(`<iframe srcdoc="<img alt='AAAAA&#39;BBBBB'>"></iframe>`, ["srcdocHtml"], "'"),
    ).toEqual([]);
  });

  test("in an unquoted srcdoc, an encoded quote ends the inner attribute", () => {
    expect(
      detected(`<iframe srcdoc=<img&#32;alt='AAAAA&#39;BBBBB'>></iframe>`, ["srcdocHtml"], "'"),
    ).toContain("srcdocHtml");
  });

  test("a nested attribute breakout scores high", () => {
    function sev(context: string, chars: string[]) {
      return classifySeverity({ confirmed: true, context, allowedChars: chars });
    }
    expect(sev("Iframe Srcdoc nested attribute (')", ["'"])).toBe("high");
    expect(sev(`Iframe Srcdoc (")`, ["'"])).not.toBe("high");
  });
});

describe("an encoded char in a style attribute", () => {
  function style(html: string, char: string) {
    return detected(html, ["styleAttrInQuote", "cssUrl"], char);
  }

  test("an encoded quote that ends a CSS string is live", () => {
    expect(style(`<div style="background:url('AAAAA&#39;BBBBB')">x</div>`, "'")).toEqual(
      expect.arrayContaining(["styleAttrInQuote", "cssUrl"]),
    );
  });

  test("an encoded attribute quote ends a CSS string it delimits", () => {
    expect(style(`<div style="font-family:&quot;AAAAA&quot;BBBBB&quot;">x</div>`, '"')).toContain(
      "styleAttrInQuote",
    );
  });

  test("an encoded attribute quote outside a CSS string ends nothing", () => {
    expect(style(`<div style="color:AAAAA&quot;BBBBB">x</div>`, '"')).toEqual([]);
  });

  test("an encoded attribute quote closing a string the probe itself opened ends nothing", () => {
    const html = `<div style="color:PPPPP&#34;x AAAAA&quot;BBBBB">x</div>`;
    function detect(probeStart?: string) {
      const generator = new ResponseBodyPayloadGenerator(html);
      if (probeStart) {
        generator.probeStart = probeStart;
      }
      return generator.detect(sdk(), { context: ["styleAttrInQuote"] }, "AAAAA", '"', "BBBBB");
    }
    expect(detect()).not.toEqual([]);
    expect(detect("PPPPP")).toEqual([]);
  });

  test("an encoded space in a url() ends nothing", () => {
    expect(
      detected(`<div style="background:url('AAAAA&#32;BBBBB')">x</div>`, ["cssUrl"], " "),
    ).toEqual([]);
  });

  test("an encoded quote in a style without url() is not a CSS url() char", () => {
    const html = `<div style="background:url(a)">x</div><p style="content:'AAAAA&#39;BBBBB'">y</p>`;
    expect(detected(html, ["cssUrl"], "'")).toEqual([]);
  });

  test("an encoded space ends nothing", () => {
    expect(detected(`<div style=color:AAAAA&#32;BBBBB>x</div>`, ["styleAttr"], " ")).toEqual([]);
  });
});

// < and > stripped, then HTML-escaped (the /srcdoc-nested-quote and /style-attr-entity servers).
const ESCAPED = {
  custom: (value: string) =>
    value
      .replace(/[<>]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;"),
} satisfies EscapeSpec;
function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
function page(inner: string) {
  return `<html><head><meta charset="utf-8"></head><body>${inner}</body></html>`;
}

function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.nested.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((result) => result.body);
}

describe("end to end", () => {
  const srcdocPage = page(`<iframe srcdoc="<img src=x alt='__REFLECT__'>"></iframe>`);

  test("an HTML-escaped ' in a srcdoc's nested attribute is a high attribute breakout", async () => {
    const out = (await found("srcdocnested", srcdocPage, ESCAPED)).find((param) => param.confirmed);
    expect(out).toMatchObject({ context: "Iframe Srcdoc nested attribute (')", severity: "high" });
    expect(out?.aggressive).toContain("'");
  });

  test("with ' stripped, the nested attribute holds", async () => {
    const escape = { custom: (value: string) => ESCAPED.custom(value.replace(/'/g, "")) };
    const out = await found("srcdocsealed", srcdocPage, escape);
    expect(out.some((param) => param.confirmed && param.severity === "high")).toBe(false);
  });

  test("with ' and & stripped and \" raw, the srcdoc attribute itself is the breakout", async () => {
    const escape = { custom: (value: string) => value.replace(/['<>&]/g, "") };
    const out = (await found("srcdocouter", srcdocPage, escape)).find((param) => param.confirmed);
    expect(out).toMatchObject({ context: 'Iframe Srcdoc (")', severity: "high" });
  });

  test("a srcdoc breakout does not rename a finding in another context", async () => {
    const bothPage = page(
      `<script>var a = '__REFLECT__';</script><iframe srcdoc="<img alt='__REFLECT__'>"></iframe>`,
    );
    const escape = strip(/"/g);
    const out = (await found("srcdocother", bothPage, escape)).find((param) => param.confirmed);
    expect(out?.context).not.toMatch(/^Iframe Srcdoc/);
  });

  test("an HTML-escaped ' in a style url() string is listed", async () => {
    const stylePage = page(`<div style="background:url('__REFLECT__')">x</div>`);
    const out = (await found("styleentity", stylePage, ESCAPED)).find((param) => param.confirmed);
    expect(out?.aggressive).toContain("'");
  });
});
