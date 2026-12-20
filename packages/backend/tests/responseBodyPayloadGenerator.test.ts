import { standardHooks } from "#core/hooks";
// __tests__/payloadGenerator.spec.ts
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";

function sdk() {
  return { hooks: standardHooks(vi.fn()) };
}

const SAMPLE_HTML = `
<script type="text/javascript">
s.channel = "saveandretrieve:hello";
s.prop1 = "saveandretrieve:hello:quote";
s.prop2 = "saveandretrieve:hello:quote";
s.prop3 = "saveandretrieve:hello:quote";
s.prop4 = "saveandretrieve:hello:quote";
s.prop12 = "logged out";
s.hier1 = "saveandretrieve:hello:quote";
s.eVar10 = "saveandretrieve:hello-quote";
s.pageName = "saveandretrieve:hello:quote:login";
</script>
`.trim();

function det(html: string, ctx: string[], prefix: string, payload: string, suffix: string) {
  const gen = new ResponseBodyPayloadGenerator(html);
  return gen.detect(sdk(), { context: ctx }, prefix, payload, suffix);
}

function gen(html: string, reflected = "REF") {
  return new ResponseBodyPayloadGenerator(html).generate(sdk(), reflected);
}

describe("PayloadGenerator.detect()", () => {
  describe("Attribute-in-quote checks (true breakout vs decoded-only)", () => {
    test("Case-folded reflection: uppercase wrappers still detected in quoted JS", () => {
      const html = `<script>var s="preabcxyzsuf";</script>`;
      const gen = new ResponseBodyPayloadGenerator(html);
      // Simulate server lowercasing: our wrappers are upper, response is lower
      const prefix = "ABC".toUpperCase(); // random upper
      const suffix = "XYZ".toUpperCase();
      // But the source contains lowercase (preabcxyzsuf)
      const res = gen.detect(
        { hooks: standardHooks(() => {}) },
        { context: ["jsInQuote"] },
        prefix,
        "",
        suffix,
      );
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
    });

    test("Entity-encoded quote in the attribute, raw only in page text → no breakout", () => {
      const body = `<input value="PRE&#034;SUF"><b>PRE"SUF</b>`;
      const res = det(body, ["attributeInQuote", "html"], "PRE", '"', "SUF");
      expect(res.map((entry) => entry.context)).not.toContain("attributeInQuote");
      expect(res.map((entry) => entry.context)).toContain("attributeEscaped");
    });

    test("Raw quote ending the attribute early, marker in the tag markup → breakout", () => {
      const body = `<input value="PRE"SUF"><b>x</b>`;
      const res = det(body, ["attributeInQuote"], "PRE", '"', "SUF");
      expect(res.map((entry) => entry.context)).toContain("attributeInQuote");
    });

    test("Quoted attr with '/' literal → attributeInQuote", () => {
      const res = det(`<img alt="PRE/SUF">`, ["attributeInQuote"], "PRE", "/", "SUF");
      expect(res.map((entry) => entry.context)).toContain("attributeInQuote");
      expect(res.map((entry) => entry.char)).toContain("/");
    });

    test("Quoted attr with space literal → attributeInQuote", () => {
      const res = det(`<img alt="PRE SUF">`, ["attributeInQuote"], "PRE", " ", "SUF");
      expect(res.map((entry) => entry.context)).toContain("attributeInQuote");
      expect(res.map((entry) => entry.char)).toContain(" ");
    });

    test("Quoted attr with '>' literal → attributeInQuote", () => {
      const res = det(`<img alt="PRE>SUF">`, ["attributeInQuote"], "PRE", ">", "SUF");
      expect(res.map((entry) => entry.context)).toContain("attributeInQuote");
      expect(res.map((entry) => entry.char)).toContain(">");
    });

    test("Quoted attr, only decoded contains marker for '\"' → attributeEscaped", () => {
      // RAW contains &quot; — decoded contains the actual quote.
      const res = det(`<img alt="PRE&quot;SUF">`, ["attributeInQuote"], "PRE", '"', "SUF");
      expect(res.map((entry) => entry.context)).toContain("attributeEscaped");
      expect(res.map((entry) => entry.char)).toContain('"');
    });

    test("Quoted attr, wrong quote payload → no result", () => {
      // Decoded has PRE"SUF, but payload is "'", so marker PRE'SUF doesn't occur.
      const res = det(`<img alt="PRE&quot;SUF">`, ["attributeInQuote"], "PRE", "'", "SUF");
      expect(res).toHaveLength(0);
    });
  });

  describe("JS/CSS quoted-string checks (jsInQuote/cssInQuote)", () => {
    test('JS: marker inside quoted string (payload = ")"', () => {
      const html = `<script>var s='PRE"SUF';</script>`;
      const res = det(html, ["jsInQuote"], "PRE", '"', "SUF");
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
      expect(res.map((entry) => entry.char)).toContain('"');
    });

    test("Real-world: injected word inside executable <script> strings → jsInQuote", () => {
      const html = `
<script type="text/javascript">
s.channel = "saveandretrieve:hello";
s.prop1 = "saveandretrieve:hello:quote";
s.prop2 = "saveandretrieve:hello:quote";
s.prop3 = "saveandretrieve:hello:quote";
s.prop4 = "saveandretrieve:hello:quote";
s.prop12 = "logged out";
s.hier1 = "saveandretrieve:hello:quote";
s.eVar10 = "saveandretrieve:hello-quote";
s.pageName = "saveandretrieve:hello:quote:login";
</script>`.trim();

      // Choose the 'h' from "...:hello" as the single-char payload:
      // "...:hello"  → prefix "saveandretrieve:", payload "h", suffix "ello"
      const res = det(html, ["jsInQuote"], "saveandretrieve:", "h", "ello");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
    });

    test("Real-world: injected word followed by descriptor inside JS string → jsInQuote", () => {
      const html = `
<script type="text/javascript">
s.prop1 = "saveandretrieve:hello:quote";
</script>`.trim();

      // Use the last 'o' in "hello" as the payload and keep suffix inside the quotes:
      // "...:hello:quote" → prefix "saveandretrieve:hell", payload "o", suffix ":quote"
      const res = det(html, ["jsInQuote"], "saveandretrieve:hell", "o", ":quote");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
    });

    test("PrevLocation=hello reflected into JS strings → jsInQuote", () => {
      const html = `
<script type="text/javascript">
s.channel = "saveandretrieve:hello";
s.prop1   = "saveandretrieve:hello:quote";
</script>`;
      // channel
      let res = det(html, ["jsInQuote"], "saveandretrieve:", "h", "ello");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");

      // prop1 (descriptor)
      res = det(html, ["jsInQuote"], "saveandretrieve:", "h", "ello:quote");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
    });

    test("CSS: marker inside quoted string (payload = ')", () => {
      const html = `<style>.x{content:"PRE'SUF"}</style>`;
      const res = det(html, ["cssInQuote"], "PRE", "'", "SUF");
      expect(res.map((entry) => entry.context)).toContain("cssInQuote");
      expect(res.map((entry) => entry.char)).toContain("'");
    });

    test("Non-executable script type: JS detector correctly skips", () => {
      const html = `<script type="application/json">{"k":"PRE'SUF"}</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "'", "SUF");
      expect(res).toHaveLength(0);
    });

    test("escaped backslash in JS string → jsInQuoteEscaped, not literal", () => {
      const html = `<script>var x = "PRE\\\\SUF";</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "\\", "SUF");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuoteEscaped");
      expect(res.map((entry) => entry.context)).not.toContain("jsInQuote");
    });

    test("literal backslash in JS string → jsInQuote", () => {
      const html = `<script>var x = "PRE\\SUF";</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "\\", "SUF");
      expect(res.length).toBeGreaterThan(0);
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
    });
  });

  describe("Other single-char probes: '/', ' ', '>' with context gating", () => {
    test("JS unquoted (payload=' ') → js", () => {
      const html = `<script>let a = PRE SUF;</script>`;
      const res = det(html, ["js"], "PRE", " ", "SUF");
      expect(res.map((entry) => entry.context)).toContain("js");
      expect(res.map((entry) => entry.char)).toContain(" ");
    });

    test("JS quoted (payload='/') → jsInQuote", () => {
      const html = `<script>const s='PRE/SUF';</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "/", "SUF");
      expect(res.map((entry) => entry.context)).toContain("jsInQuote");
      expect(res.map((entry) => entry.char)).toContain("/");
    });

    test("CSS unquoted (payload='>') → css", () => {
      const html = `<style>.x{--a:PRE>SUF}</style>`;
      const res = det(html, ["css"], "PRE", ">", "SUF");
      expect(res.map((entry) => entry.context)).toContain("css");
      expect(res.map((entry) => entry.char)).toContain(">");
    });

    test("Event handler raw contains marker → eventHandler", () => {
      const html = `<button onclick="doIt('PRE/SUF')">x</button>`;
      const res = det(html, ["eventHandler"], "PRE", "/", "SUF");
      expect(res.map((entry) => entry.context)).toContain("eventHandler");
      expect(res.map((entry) => entry.char)).toContain("/");
    });

    test("Event handler only decoded contains marker → eventHandlerEscaped", () => {
      // '&#x2f;' decodes to '/'
      const html = `<button onclick="doIt('PRE&#x2f;SUF')">x</button>`;
      const res = det(html, ["eventHandler"], "PRE", "/", "SUF");
      expect(res.map((entry) => entry.context)).toContain("eventHandlerEscaped");
      expect(res.map((entry) => entry.char)).toContain("/");
    });
  });

  describe("The '<' payload branch with normalization and fallback ordering", () => {
    test("JS: marker in <script> text → js", () => {
      const html = `<script>/*PRE<SUF*/</script>`;
      const res = det(html, [], "PRE", "<", "SUF");
      expect(res.map((entry) => entry.context)).toContain("js");
      expect(res.map((entry) => entry.char)).toContain("<");
    });

    test("CSS: marker in <style> text → css", () => {
      const html = `<style>/*PRE<SUF*/</style>`;
      const res = det(html, [], "PRE", "<", "SUF");
      expect(res.map((entry) => entry.context)).toContain("css");
      expect(res.map((entry) => entry.char)).toContain("<");
    });

    test("HTML: marker outside <script>/<style> → html", () => {
      // '<=' keeps the marker a text node rather than a start tag.
      const res = det(`<div>PRE<=SUF</div>`, [], "PRE", "<", "=");
      expect(res.map((entry) => entry.context)).toContain("html");
      expect(res.map((entry) => entry.char)).toContain("<");
    });

    test("Ordering: if found in JS and CSS, 'html' is not added", () => {
      const html = `<script>/*PRE<SUF*/</script><style>/*PRE<SUF*/</style><div>PRE<=SUF</div>`;
      const res = det(html, [], "PRE", "<", "SUF");
      const ctxs = res.map((entry) => entry.context);
      expect(ctxs).toEqual(expect.arrayContaining(["js", "css"]));
      expect(ctxs).not.toContain("html"); // only added when nothing else matched. :contentReference[oaicite:3]{index=3}
    });
  });

  describe("Backslash ('\\\\') and empty payload ('') probes (literal-only)", () => {
    test("Escaped backslash inside JS quoted string → jsInQuoteEscaped", () => {
      const html = `<script>const s='PRE\\\\SUF';</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "\\", "SUF");
      expect(res.map((entry) => entry.context)).toContain("jsInQuoteEscaped");
      expect(res.map((entry) => entry.char)).toContain("\\");
    });

    test("Empty payload in JS → js (matches PRESUF literally)", () => {
      const html = `<script>/*PRESUF*/</script>`;
      const res = det(html, ["js"], "PRE", "", "SUF");
      expect(res.map((entry) => entry.context)).toContain("js");
      expect(res.map((entry) => entry.char)).toContain("");
    });

    test("Empty payload in CSS → css", () => {
      const html = `<style>/*PRESUF*/</style>`;
      const res = det(html, ["css"], "PRE", "", "SUF");
      expect(res.map((entry) => entry.context)).toContain("css");
      expect(res.map((entry) => entry.char)).toContain("");
    });

    test("Context gating: only CSS requested → only cssInQuote returned", () => {
      const html = `
        <script>const s='PRE\\\\SUF';</script>
        <style>.x{content:'PRE\\\\SUF'}</style>
      `;
      const res = det(html, ["cssInQuote"], "PRE", "\\", "SUF");
      const ctxs = res.map((entry) => entry.context);
      expect(ctxs).toContain("cssInQuote");
      expect(ctxs).not.toContain("jsInQuote");
    });
  });

  describe("Negative / no-match cases", () => {
    test("No relevant contexts → empty", () => {
      const html = `<div>nothing here</div>`;
      const res = det(html, [], "PRE", "/", "SUF");
      expect(res).toHaveLength(0);
    });

    test("Contexts present but marker absent → empty", () => {
      const html = `<script>var s='nope';</script>`;
      const res = det(html, ["jsInQuote"], "PRE", "/", "SUF");
      expect(res).toHaveLength(0);
    });
  });
});

describe("PayloadGenerator.generate()", () => {
  test("HTML text context → html + '<' payload", () => {
    const { context, payload } = gen(`<div>Hello REF</div>`);
    expect(context).toContain("html");
    expect(payload).toContain("<");
  });

  test("HTML comment context → htmlComment + '<' payload", () => {
    const { context, payload } = gen(`<!-- before REF after -->`);
    expect(context).toContain("htmlComment");
    expect(payload).toContain("<");
  });

  describe("SCRIPT contexts (JS)", () => {
    test("Unquoted JS occurrence → js with full exploit probes", () => {
      // Not inside a string literal; just present in script text.
      const { context, payload } = gen(`<script>const x = REF; // raw</script>`);
      expect(context).toContain("js");
      expect(context).not.toContain("jsInQuote");
      expect(payload).toContain("");
      expect(payload).toContain("<");
      expect(payload).toContain(";");
      expect(payload).toContain("\\");
    });

    test("Single-quoted string → jsInQuote + ''' + '\\\\' payloads", () => {
      const { context, payload } = gen(`<script>const s = '...REF...';</script>`);
      expect(context).toContain("jsInQuote");
      expect(payload).toContain("'");
      expect(payload).toContain("\\");
    });

    test("Double-quoted string → jsInQuote + '\"' + '\\\\' payloads", () => {
      const { context, payload } = gen(`<script>const s = "...REF...";</script>`);
      expect(context).toContain("jsInQuote");
      expect(payload).toContain('"');
      expect(payload).toContain("\\");
    });

    test("Template-literal string → jsTemplateLiteral + '`' + '$' + '{' payloads", () => {
      const { context, payload } = gen("<script>const s = `...REF...`;</script>");
      expect(context).toContain("jsTemplateLiteral");
      expect(payload).toContain("`");
      expect(payload).toContain("\\");
      expect(payload).toContain("$");
      expect(payload).toContain("{");
      expect(payload).toContain("}");
    });

    test("Non-executable script type (JSON) → jsonInQuote", () => {
      const { context, payload } = gen(`<script type="application/json">{ "k": "REF" }</script>`);
      expect(context).toContain("jsonInQuote");
      expect(payload).toEqual(expect.arrayContaining(['"', "\\"]));
    });
  });

  describe("STYLE contexts (CSS)", () => {
    test("Unquoted CSS occurrence → css", () => {
      const { context, payload } = gen(`<style>.x{/* REF */}div{content:REF}</style>`);
      expect(context).toContain("css");
      expect(context).not.toContain("cssInQuote");
      expect(payload).toContain(""); // symmetry with non-quoted JS case
    });

    test("Quoted CSS string → cssInQuote + quote + '\\\\' payloads (double)", () => {
      const { context, payload } = gen(`<style>.x{content:"...REF...";}</style>`);
      expect(context).toContain("cssInQuote");
      expect(payload).toContain('"');
      expect(payload).toContain("\\");
    });

    test("Quoted CSS string → cssInQuote + quote + '\\\\' payloads (single)", () => {
      const { context, payload } = gen(`<style>.x{content:'...REF...';}</style>`);
      expect(context).toContain("cssInQuote");
      expect(payload).toContain("'");
      expect(payload).toContain("\\");
    });

    test("Template-like backtick in CSS (treated as quote if present) → cssInQuote", () => {
      const { context, payload } = gen(
        `<style>/* simulate unusual preprocessor */ .x{content:\`REF\`}</style>`,
      );
      expect(context).toContain("cssInQuote");
      expect(payload).toContain("`");
      expect(payload).toContain("\\");
    });
  });

  describe("Attribute contexts", () => {
    test("Unquoted attribute value → attribute + empty payload", () => {
      const { context, payload } = gen(`<img alt=REF>`);
      expect(context).toContain("attribute");
      expect(payload).toContain(""); // empty probe for unquoted attrs
    });

    test("Quoted attribute value → attributeInQuote + matching quote payload", () => {
      const { context, payload } = gen(`<img alt="REF">`);
      expect(context).toContain("attributeInQuote");
      expect(payload).toContain('"');
    });

    test("Quoted attribute with literal REF in RAW → attribute", () => {
      // RAW uses &quot; … &quot;, so library may not expose a quote char; treat as unquoted literal.
      const { context } = gen(`<img data-x=&quot;REF&quot;>`);
      expect(context).toContain("attribute");
    });

    test("Attribute value only after entity/escape decoding → attributeEscaped", () => {
      // RAW lacks literal 'REF'; decoded value contains it.
      const { context } = gen(`<img data-x="&#x52;&#x45;&#x46;">`);
      expect(context).toContain("attributeEscaped");
    });

    test("Quoted attribute with literal REF and detectable quote → attributeInQuote", () => {
      const { context, payload } = gen(`<img alt="REF">`);
      expect(context).toContain("attributeInQuote");
      expect(payload).toContain('"');
    });
  });

  describe("Decoding & fallback behavior", () => {
    test("Input is URL-encoded but DOM has decoded value → still matches", () => {
      const { context, payload } = gen(`<div><span><</span></div>`, "%3C");
      expect(context).toContain("html");
      expect(payload).toContain("<");
    });

    test("Only appears inside <script> non-exec or <style> is excluded from fallback (JSON case gets json)", () => {
      // Fallback excludes <style> by design.
      const { context } = gen(`<style>/* REF */</style>`);
      expect(context).toContain("css"); // handled by STYLE, not fallback

      // JSON in a non-exec script is classified as json/jsonInQuote
      const jsonOnly = gen(`<script type="application/json">REF</script>`);
      expect(jsonOnly.context).toContain("json");
      expect(jsonOnly.payload).toEqual(expect.arrayContaining(['"', "\\"]));
    });
  });
});

describe("PayloadGenerator.generate() – extended contexts", () => {
  test("event handler attribute (quoted) → eventHandlerAttrInQuote", () => {
    const { context, payload } = gen(`<button onclick="doIt('REF')">x</button>`);
    expect(context).toContain("eventHandlerAttrInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "\\", ";"]));
  });

  test("event handler attribute (unquoted) → eventHandlerAttr", () => {
    const { context, payload } = gen(`<button onclick=REF>x</button>`);
    expect(context).toContain("eventHandlerAttr");
    expect(payload).toEqual(expect.arrayContaining(["", "\\", ";"]));
  });

  test("URL attribute (quoted) → urlAttrInQuote", () => {
    const { context, payload } = gen(`<a href="REF">x</a>`);
    expect(context).toContain("urlAttrInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', ":", "//"]));
  });

  test("URL attribute (unquoted) → urlAttr", () => {
    const { context, payload } = gen(`<img src=REF>`);
    expect(context).toContain("urlAttr");
    expect(payload).toEqual(expect.arrayContaining(["", ":", "//"]));
  });

  test("srcset attribute → srcsetUrlInQuote + probes", () => {
    const { context, payload } = gen(`<img srcset="REF 1x">`);
    expect(context).toContain("srcsetUrlInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "/", ","]));
  });

  test("style attribute (unquoted) → styleAttr (+ cssUrl if url(...))", () => {
    const { context, payload } = gen(`<div style=background:url(REF)>x</div>`);
    expect(context).toContain("styleAttr");
    expect(context).toContain("cssUrl");
    expect(payload).toEqual(expect.arrayContaining(["", "\\", "(", ")", "//", "http:"]));
  });

  test("style attribute (quoted) → styleAttrInQuote", () => {
    const { context, payload } = gen(`<div style="color:red;content:'REF'">x</div>`);
    expect(context).toContain("styleAttrInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "\\", "(", ")"]));
  });

  test("meta refresh → metaRefresh", () => {
    const { context, payload } = gen(`<meta http-equiv="refresh" content="0;url=REF">`);
    expect(context).toContain("metaRefresh");
    expect(payload).toEqual(expect.arrayContaining(["//", "http:"]));
  });

  test("iframe srcdoc (quoted) → srcdocHtmlInQuote + '<' probe", () => {
    const { context, payload } = gen(`<iframe srcdoc="<p>REF</p>"></iframe>`);
    expect(context).toContain("srcdocHtmlInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "<"]));
  });

  test("template HTML → templateHtml", () => {
    const { context, payload } = gen(`<template><p>REF</p></template>`);
    expect(context).toContain("templateHtml");
    expect(payload).toContain("<");
  });

  test("JSON sink in non-exec script → jsonInQuote", () => {
    const { context, payload } = gen(`<script type="application/ld+json">{"k":"REF"}</script>`);
    expect(context).toContain("jsonInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "\\"]));
  });

  // Regression: attributeEscaped must not hit when RAW contains literal REF
  test("Quoted attribute with literal REF in RAW → attributeInQuote", () => {
    const { context, payload } = gen(`<img alt="REF">`);
    expect(context).toContain("attributeInQuote");
    expect(payload).toContain('"');
  });

  // attributeEscaped positive: RAW lacks literal REF but decoded includes it
  test("Attribute value only after entity/escape decoding → attributeEscaped", () => {
    const { context } = gen(`<img data-x="&#x52;&#x45;&#x46;">`); // "REF"
    expect(context).toContain("attributeEscaped");
  });
});

describe("Bug #4: empty baseline payload always included", () => {
  test("html context includes empty baseline", () => {
    const { payload } = gen(`<div>Hello REF</div>`);
    expect(payload).toContain("");
  });

  test("htmlComment context includes empty baseline", () => {
    const { payload } = gen(`<!-- before REF after -->`);
    expect(payload).toContain("");
  });

  test("attributeInQuote context includes empty baseline", () => {
    const { payload } = gen(`<img alt="REF">`);
    expect(payload).toContain("");
  });

  test("jsInQuote context includes empty baseline", () => {
    const { payload } = gen(`<script>const s = "...REF...";</script>`);
    expect(payload).toContain("");
  });

  test("cssInQuote context includes empty baseline", () => {
    const { payload } = gen(`<style>.x{content:"...REF...";}</style>`);
    expect(payload).toContain("");
  });

  test("eventHandlerAttrInQuote context includes empty baseline", () => {
    const { payload } = gen(`<button onclick="doIt('REF')">x</button>`);
    expect(payload).toContain("");
  });

  test("urlAttrInQuote context includes empty baseline", () => {
    const { payload } = gen(`<a href="REF">x</a>`);
    expect(payload).toContain("");
  });

  test("templateHtml context includes empty baseline", () => {
    const { payload } = gen(`<template><p>REF</p></template>`);
    expect(payload).toContain("");
  });

  test("metaRefresh context includes empty baseline", () => {
    const { payload } = gen(`<meta http-equiv="refresh" content="0;url=REF">`);
    expect(payload).toContain("");
  });
});

describe("Bug #5: detect backslash/empty for attribute contexts", () => {
  test("empty payload in eventHandlerAttr → eventHandlerAttr", () => {
    const html = `<button onclick=PRESUF>x</button>`;
    const res = det(html, ["eventHandlerAttr"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("eventHandlerAttr");
  });

  test("empty payload in urlAttr → urlAttr", () => {
    const html = `<img src=PRESUF>`;
    const res = det(html, ["urlAttr"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("urlAttr");
  });

  test("empty payload in styleAttr → styleAttr", () => {
    const html = `<div style=PRESUF>x</div>`;
    const res = det(html, ["styleAttr"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("styleAttr");
  });

  test("empty payload in attributeInQuote → attributeInQuote", () => {
    const html = `<img alt="PRESUF">`;
    const res = det(html, ["attributeInQuote"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("attributeInQuote");
  });

  test("empty payload in html context → html", () => {
    const html = `<div>PRESUF</div>`;
    const res = det(html, ["html"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("html");
  });
});

describe("PayloadGenerator.generate() – PrevLocation=hello reflected into JS strings", () => {
  test("Produces jsInQuote with full exploit probes", () => {
    const { context, payload } = gen(SAMPLE_HTML, "hello");

    // Context classification
    expect(context).toContain("jsInQuote");
    expect(context).not.toContain("js");
    expect(context).not.toContain("css");
    expect(context).not.toContain("html");

    // Full probe set for quoted JS strings
    expect(payload).toEqual(expect.arrayContaining(['"', "\\", "<", ">", "/", ";"]));

    // Dedupe sanity
    expect(new Set(payload).size).toBe(payload.length);
    expect(new Set(context).size).toBe(context.length);
  });

  test("URL-encoded input decodes and yields the same jsInQuote + probes", () => {
    const { context, payload } = gen(SAMPLE_HTML, "%68%65%6C%6C%6F"); // "hello"
    expect(context).toContain("jsInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "\\"]));
  });

  test("Multi-occurrence still yields a single jsInQuote context and deduped probes", () => {
    const { context, payload } = gen(SAMPLE_HTML, "hello");
    // There are many occurrences, but we still only expect one jsInQuote context label.
    expect(context.filter((char) => char === "jsInQuote").length).toBe(1);
    // Full probe set now includes exploit chars + "" baseline
    expect(payload).toEqual(expect.arrayContaining(["", '"', "\\", "<"]));
    expect(new Set(payload).size).toBe(payload.length);
  });

  test("Changing the reflected token (e.g., a single char of 'hello') keeps jsInQuote", () => {
    // Use single-char reflected value (the code inspects quoted context, not the token length)
    const { context, payload } = gen(SAMPLE_HTML, "h");
    expect(context).toContain("jsInQuote");
    expect(payload).toEqual(expect.arrayContaining(['"', "\\"]));
  });
});

describe("detect() — specialized context handlers", () => {
  test("cssUrl: ) detected in style url()", () => {
    const markup = `<div style="background: url(PRE)SUF)">x</div>`;
    const res = det(markup, ["cssUrl"], "PRE", ")", "SUF");
    expect(res.map((entry) => entry.context)).toContain("cssUrl");
  });

  test("cssUrl: // detected in style url()", () => {
    const markup = `<div style="background: url(PRE//SUF)">x</div>`;
    const res = det(markup, ["cssUrl"], "PRE", "//", "SUF");
    expect(res.map((entry) => entry.context)).toContain("cssUrl");
  });

  test("cssUrl: empty payload via detectBackslashOrEmpty", () => {
    const markup = `<div style="background: url(PRESUF)">x</div>`;
    const res = det(markup, ["cssUrl"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("cssUrl");
  });

  test("srcsetUrlInQuote: / detected in srcset", () => {
    const markup = `<img srcset="PRE/SUF 1x">`;
    const res = det(markup, ["srcsetUrlInQuote"], "PRE", "/", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcsetUrlInQuote");
  });

  test("srcsetUrl: empty payload in unquoted srcset", () => {
    const markup = `<img srcset=PRESUF>`;
    const res = det(markup, ["srcsetUrl"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcsetUrl");
  });

  test("metaRefresh: // detected in meta refresh", () => {
    const markup = `<meta http-equiv="refresh" content="0;url=PRE//SUF">`;
    const res = det(markup, ["metaRefresh"], "PRE", "//", "SUF");
    expect(res.map((entry) => entry.context)).toContain("metaRefresh");
  });

  test("metaRefresh: empty payload via detectBackslashOrEmpty", () => {
    const markup = `<meta http-equiv="refresh" content="0;url=PRESUF">`;
    const res = det(markup, ["metaRefresh"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("metaRefresh");
  });

  test("srcdocHtmlInQuote: < detected in srcdoc", () => {
    const markup = `<iframe srcdoc="PRE<SUF"></iframe>`;
    const res = det(markup, ["srcdocHtmlInQuote"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcdocHtmlInQuote");
  });

  test("srcdocHtml: empty payload in unquoted srcdoc", () => {
    const markup = `<iframe srcdoc=PRESUF></iframe>`;
    const res = det(markup, ["srcdocHtml"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcdocHtml");
  });

  test("jsonInQuote: quote detected in JSON script block", () => {
    const markup = `<script type="application/json">{"key":"PRE"SUF"}</script>`;
    const res = det(markup, ["jsonInQuote"], "PRE", '"', "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsonInQuote");
  });

  test("jsonInQuote: backslash via detectBackslashOrEmpty", () => {
    const markup = `<script type="application/json">{"key":"PRE\\SUF"}</script>`;
    const res = det(markup, ["jsonInQuote"], "PRE", "\\", "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsonInQuote");
  });

  test("json: empty payload in JSON script block structure", () => {
    const markup = `<script type="application/json">{PRESUF: 1}</script>`;
    const res = det(markup, ["json"], "PRE", "", "SUF");
    expect(res.map((entry) => entry.context)).toContain("json");
  });

  test("styleAttrInQuote: ( detected in style attr", () => {
    const markup = `<div style="color: PRE(SUF">x</div>`;
    const res = det(markup, ["styleAttrInQuote"], "PRE", "(", "SUF");
    expect(res.map((entry) => entry.context)).toContain("styleAttrInQuote");
  });

  test("eventHandlerAttrInQuote: ; detected in event handler", () => {
    const markup = `<div onclick="PRE;SUF">x</div>`;
    const res = det(markup, ["eventHandlerAttrInQuote"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("eventHandlerAttrInQuote");
  });

  test("urlAttrInQuote: : detected in URL attr", () => {
    const markup = `<a href="PRE:SUF">x</a>`;
    const res = det(markup, ["urlAttrInQuote"], "PRE", ":", "SUF");
    expect(res.map((entry) => entry.context)).toContain("urlAttrInQuote");
  });

  test("urlAttrInQuote: ? detected", () => {
    const markup = `<a href="PRE?SUF">x</a>`;
    const res = det(markup, ["urlAttrInQuote"], "PRE", "?", "SUF");
    expect(res.map((entry) => entry.context)).toContain("urlAttrInQuote");
  });

  test("metaRefresh: ; detected", () => {
    const markup = `<meta http-equiv="refresh" content="0;url=PRE;SUF">`;
    const res = det(markup, ["metaRefresh"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("metaRefresh");
  });

  test("metaRefresh: / detected", () => {
    const markup = `<meta http-equiv="refresh" content="0;url=PRE/SUF">`;
    const res = det(markup, ["metaRefresh"], "PRE", "/", "SUF");
    expect(res.map((entry) => entry.context)).toContain("metaRefresh");
  });

  test("srcdocHtmlInQuote: > detected", () => {
    const markup = `<iframe srcdoc="PRE>SUF"></iframe>`;
    const res = det(markup, ["srcdocHtmlInQuote"], "PRE", ">", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcdocHtmlInQuote");
  });

  test("jsonInQuote: , detected in JSON script block", () => {
    const markup = `<script type="application/json">{"key":"PRE,SUF"}</script>`;
    const res = det(markup, ["jsonInQuote"], "PRE", ",", "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsonInQuote");
  });

  test("jsonInQuote: } detected in JSON script block", () => {
    const markup = `<script type="application/json">{"key":"PRE}SUF"}</script>`;
    const res = det(markup, ["jsonInQuote"], "PRE", "}", "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsonInQuote");
  });

  test("json: , detected in JSON script block structure", () => {
    const markup = `<script type="application/json">{PRE,SUF}</script>`;
    const res = det(markup, ["json"], "PRE", ",", "SUF");
    expect(res.map((entry) => entry.context)).toContain("json");
  });

  test("eventHandlerAttrInQuote: ( detected", () => {
    const markup = `<div onclick="PRE(SUF">x</div>`;
    const res = det(markup, ["eventHandlerAttrInQuote"], "PRE", "(", "SUF");
    expect(res.map((entry) => entry.context)).toContain("eventHandlerAttrInQuote");
  });

  test("eventHandlerAttr: ; detected in unquoted handler", () => {
    const markup = `<div onclick=PRE;SUF>x</div>`;
    const res = det(markup, ["eventHandlerAttr"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("eventHandlerAttr");
  });

  test("html: > detected in text", () => {
    const markup = `<div>PRE>SUF</div>`;
    const res = det(markup, ["html"], "PRE", ">", "SUF");
    expect(res.map((entry) => entry.context)).toContain("html");
  });

  test("html: ; detected in text", () => {
    const markup = `<div>PRE;SUF</div>`;
    const res = det(markup, ["html"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("html");
  });

  test("htmlComment: - detected", () => {
    const markup = `<!-- PRE-SUF -->`;
    const res = det(markup, ["htmlComment"], "PRE", "-", "SUF");
    expect(res.map((entry) => entry.context)).toContain("htmlComment");
  });

  // vuln-reflector /comment-unclosed: a comment the page never closes holds the probe.
  test.each(["-", ">", "<"])("htmlComment: %s detected in a comment never closed", (char) => {
    const html = `<p>Saved</p><!-- debug: <PRE${char}SUF> saved by worker 3`;
    const found = det(html, ["htmlComment"], "PRE", char, "SUF");
    expect(found).toContainEqual(expect.objectContaining({ context: "htmlComment" }));
  });

  test("htmlComment: > detected", () => {
    const markup = `<!-- PRE>SUF -->`;
    const res = det(markup, ["htmlComment"], "PRE", ">", "SUF");
    expect(res.map((entry) => entry.context)).toContain("htmlComment");
  });

  test("templateHtml: > detected", () => {
    const markup = `<template>PRE>SUF</template>`;
    const res = det(markup, ["templateHtml"], "PRE", ">", "SUF");
    expect(res.map((entry) => entry.context)).toContain("templateHtml");
  });

  test("templateHtml: < detected via detectLessThanPayload", () => {
    const markup = `<template><div>PRE<SUF</div></template>`;
    const res = det(markup, ["templateHtml"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).toContain("templateHtml");
  });

  test("js: ; detected in unquoted script", () => {
    const markup = `<script>var x=PRE;SUF</script>`;
    const res = det(markup, ["js"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("js");
  });

  test("css: ; detected in style", () => {
    const markup = `<style>body{color:PRE;SUF}</style>`;
    const res = det(markup, ["css"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("css");
  });

  test("attribute: = detected in unquoted attr", () => {
    const markup = `<div class=PRE=SUF>x</div>`;
    const res = det(markup, ["attribute"], "PRE", "=", "SUF");
    expect(res.map((entry) => entry.context)).toContain("attribute");
  });

  test("styleAttrInQuote: ; detected", () => {
    const markup = `<div style="color:PRE;SUF">x</div>`;
    const res = det(markup, ["styleAttrInQuote"], "PRE", ";", "SUF");
    expect(res.map((entry) => entry.context)).toContain("styleAttrInQuote");
  });

  test("srcsetUrl: , detected in unquoted srcset", () => {
    const markup = `<img srcset=PRE,SUF>`;
    const res = det(markup, ["srcsetUrl"], "PRE", ",", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcsetUrl");
  });

  test("an entity-encoded < in srcdoc confirms: the frame parses the decoded value", () => {
    const markup = `<iframe srcdoc="PRE&lt;SUF"></iframe>`;
    const res = det(markup, ["srcdocHtmlInQuote"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).toContain("srcdocHtmlInQuote");
  });

  test("a double-encoded < in srcdoc does NOT confirm", () => {
    const markup = `<iframe srcdoc="PRE&amp;lt;SUF"></iframe>`;
    const res = det(markup, ["srcdocHtmlInQuote"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).not.toContain("srcdocHtmlInQuote");
  });

  test("escaped json script does NOT confirm", () => {
    const markup = `<script type="application/json">{"key":"PRE\\u003cSUF"}</script>`;
    const res = det(markup, ["jsonInQuote"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).not.toContain("jsonInQuote");
  });
});

describe("generate() — expanded payload coverage", () => {
  test("js unquoted: probes all critical chars", () => {
    const { payload } = gen(`<script>const x = REF;</script>`);
    for (const char of ["<", ">", "/", ";", "'", '"', "\\", "`"]) {
      expect(payload).toContain(char);
    }
  });

  test("jsInQuote: probes breakout + script escape chars", () => {
    const { payload } = gen(`<script>var s="REF";</script>`);
    for (const char of ['"', "\\", "<", ">", "/", ";"]) {
      expect(payload).toContain(char);
    }
  });

  test("css unquoted: probes all critical chars", () => {
    const { payload } = gen(`<style>body{color:REF}</style>`);
    for (const char of ["<", ">", "/", ";", "(", ")", "\\", ":"]) {
      expect(payload).toContain(char);
    }
  });

  test("cssInQuote: probes breakout chars", () => {
    const { payload } = gen(`<style>body{font:"REF"}</style>`);
    for (const char of ['"', "\\", "<", ">", ";", "(", ")"]) {
      expect(payload).toContain(char);
    }
  });

  test("html text: probes tag injection chars", () => {
    const { payload } = gen(`<div>REF</div>`);
    for (const char of ["<", ">", '"', "'", "/", ";"]) {
      expect(payload).toContain(char);
    }
  });

  test("htmlComment: probes breakout chars", () => {
    const { payload } = gen(`<!-- REF -->`);
    for (const char of ["<", ">", "-", '"', "'"]) {
      expect(payload).toContain(char);
    }
  });

  test("template: probes html injection chars", () => {
    const { payload } = gen(`<template>REF</template>`);
    for (const char of ["<", ">", '"', "'", "/", ";"]) {
      expect(payload).toContain(char);
    }
  });

  test("attribute unquoted: probes breakout chars", () => {
    const { payload } = gen(`<div class=REF>`);
    for (const char of [" ", '"', "'", ">", "<", ";", "="]) {
      expect(payload).toContain(char);
    }
  });

  test("attributeInQuote: probes quote + tag chars", () => {
    const { payload } = gen(`<div class="REF">`);
    for (const char of ['"', "<", ">", "&"]) {
      expect(payload).toContain(char);
    }
  });

  test("eventHandler quoted: probes call chars", () => {
    const { payload } = gen(`<div onclick="REF">x</div>`);
    for (const char of ['"', "\\", ";", "(", ")", "&"]) {
      expect(payload).toContain(char);
    }
  });

  test("eventHandler unquoted: probes all handler chars", () => {
    const { payload } = gen(`<div onclick=REF>x</div>`);
    for (const char of ["\\", ";", "(", ")", "&", " "]) {
      expect(payload).toContain(char);
    }
  });

  test("urlAttr quoted: probes protocol + query chars", () => {
    const { payload } = gen(`<a href="REF">x</a>`);
    for (const char of ['"', ":", "//", "?", "#", "&", "="]) {
      expect(payload).toContain(char);
    }
  });

  test("urlAttr unquoted: probes + space", () => {
    const { payload } = gen(`<a href=REF>x</a>`);
    for (const char of [":", "//", "?", "#", "&", "=", " "]) {
      expect(payload).toContain(char);
    }
  });

  test("styleAttr quoted: probes injection chars", () => {
    const { payload } = gen(`<div style="REF">x</div>`);
    for (const char of ['"', "\\", "(", ")", ";", ":"]) {
      expect(payload).toContain(char);
    }
  });

  test("cssUrl: probes url breakout", () => {
    const { payload } = gen(`<div style="background:url(REF)">x</div>`);
    for (const char of [")", "(", ";", "\\"]) {
      expect(payload).toContain(char);
    }
  });

  test("srcset quoted: probes descriptor chars", () => {
    const { payload } = gen(`<img srcset="REF 1x">`);
    for (const char of ['"', "/", ","]) {
      expect(payload).toContain(char);
    }
  });

  test("metaRefresh: probes url chars", () => {
    const { payload } = gen(`<meta http-equiv="refresh" content="0;url=REF">`);
    for (const char of ["/", "//", ";", ":", "?", "#"]) {
      expect(payload).toContain(char);
    }
  });

  test("srcdoc quoted: probes html injection chars", () => {
    const { payload } = gen(`<iframe srcdoc="REF"></iframe>`);
    for (const char of ['"', "<", ">", "&"]) {
      expect(payload).toContain(char);
    }
  });

  test("jsonScript string: probes structure chars", () => {
    const { payload } = gen(`<script type="application/json">{"k":"REF"}</script>`);
    for (const char of ['"', "\\", ",", "}", "]", ":"]) {
      expect(payload).toContain(char);
    }
  });

  test("jsonScript structure: probes same chars", () => {
    const { payload } = gen(`<script type="application/json">{REF}</script>`);
    for (const char of ['"', "\\", ",", "}", "]", ":"]) {
      expect(payload).toContain(char);
    }
  });
});

describe("detect() — raw body fallback for DOM-breaking chars", () => {
  test('quoted attr: " breaks DOM but body fallback confirms', () => {
    // Server reflects " inside quoted attr, breaking HTML structure
    const markup = `<div class="PRE"SUF">rest</div>`;
    const res = det(markup, ["attributeInQuote"], "PRE", '"', "SUF");
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]?.context).toBe("attributeInQuote");
  });

  test("event handler quoted: ( breaks DOM but body fallback confirms", () => {
    const markup = `<div onclick="PRE(SUF">x</div>`;
    const res = det(markup, ["eventHandlerAttrInQuote"], "PRE", "(", "SUF");
    expect(res.length).toBeGreaterThan(0);
  });

  test("html: < in text — body fallback confirms", () => {
    // < creates a new tag in parser, containsTextOutsideTags fails
    const markup = `<div>PRE<SUF</div>`;
    const res = det(markup, ["html"], "PRE", "<", "SUF");
    expect(res.length).toBeGreaterThan(0);
  });

  test("template: < in template — body fallback confirms", () => {
    const markup = `<template>PRE<SUF</template>`;
    const res = det(markup, ["templateHtml"], "PRE", "<", "SUF");
    expect(res.length).toBeGreaterThan(0);
  });

  test("srcdoc quoted: < reflected — body fallback confirms", () => {
    const markup = `<iframe srcdoc="PRE<SUF">x</iframe>`;
    const res = det(markup, ["srcdocHtmlInQuote"], "PRE", "<", "SUF");
    expect(res.length).toBeGreaterThan(0);
  });

  test("no fallback if marker not in body (entity-escaped)", () => {
    // Marker is NOT in body literally (server entity-encoded it)
    // detectAttributeQuotePayload correctly detects as escaped
    const markup = `<div class="PRE&quot;SUF">rest</div>`;
    const res = det(markup, ["attributeInQuote"], "PRE", '"', "SUF");
    expect(res[0]?.context).toBe("attributeEscaped");
    expect(res.map((entry) => entry.context)).not.toContain("attributeInQuote");
  });

  test("multi-context fallback pushes all contexts (cssUrl + styleAttrInQuote)", () => {
    // When " in batch breaks the style attr, fallback pushes both contexts
    const markup = `<div style="background: url(PRE)SUF)">x</div>`;
    // Simulate DOM-breaking: parser sees style="background: url(PRE)" then garbage
    // If DOM detection fails, body fallback should push ALL contexts
    const res = det(markup, ["styleAttrInQuote", "cssUrl"], "PRE", ")", "SUF");
    const ctxs = res.map((entry) => entry.context);
    // DOM-based detection may work for ) (doesn't break HTML quotes),
    // but if it fails, fallback should include cssUrl
    expect(ctxs.length).toBeGreaterThan(0);
  });
});

describe("Feature 1: RAWTEXT/RCDATA element detection", () => {
  test("textarea → rawtextElement context", () => {
    const { context, payload } = gen(`<textarea>REF</textarea>`);
    expect(context).toContain("rawtextElement");
    expect(context).not.toContain("html");
    expect(payload).toContain("</textarea>");
    expect(payload).toContain("<");
  });

  test("title → rawtextElement context", () => {
    const { context, payload } = gen(`<title>REF</title>`);
    expect(context).toContain("rawtextElement");
    expect(payload).toContain("</title>");
  });

  test("noscript → rawtextElement context", () => {
    const { context } = gen(`<noscript>REF</noscript>`);
    expect(context).toContain("rawtextElement");
  });

  test("xmp → rawtextElement context", () => {
    const { context } = gen(`<xmp>REF</xmp>`);
    expect(context).toContain("rawtextElement");
  });

  test("detect closing tag probe in rawtextElement", () => {
    const markup = `<textarea>PRE</textarea>SUF</textarea>`;
    const res = det(markup, ["rawtextElement"], "PRE", "</textarea>", "SUF");
    expect(res.map((entry) => entry.context)).toContain("rawtextElement");
  });
});

describe("Feature 2: javascript: URI scheme detection", () => {
  test("href=javascript: → jsUri context", () => {
    const { context, payload } = gen(`<a href="javascript:REF">link</a>`);
    expect(context).toContain("jsUri");
    expect(context).not.toContain("urlAttrInQuote");
    expect(payload).toContain("(");
    expect(payload).toContain(")");
  });

  test("href=https: → urlAttrInQuote (not jsUri)", () => {
    const { context } = gen(`<a href="https://example.com/REF">link</a>`);
    expect(context).toContain("urlAttrInQuote");
    expect(context).not.toContain("jsUri");
  });

  test("detect ( in jsUri context", () => {
    const markup = `<a href="javascript:PRE(SUF">x</a>`;
    const res = det(markup, ["jsUri"], "PRE", "(", "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsUri");
  });
});

describe("Feature 3: SVG/MathML namespace detection", () => {
  test("text inside svg → svgContext", () => {
    const { context, payload } = gen(`<svg><text>REF</text></svg>`);
    expect(context).toContain("svgContext");
    expect(context).not.toContain("html");
    expect(payload).toContain("<");
  });

  test("text inside math → mathContext", () => {
    const { context } = gen(`<math><mtext>REF</mtext></math>`);
    expect(context).toContain("mathContext");
  });

  test("detect < in svgContext", () => {
    const markup = `<svg><text>PRE<SUF</text></svg>`;
    const res = det(markup, ["svgContext"], "PRE", "<", "SUF");
    expect(res.map((entry) => entry.context)).toContain("svgContext");
  });
});

describe("Feature 4: JS template literal expression holes", () => {
  test("backtick-quoted JS → jsTemplateLiteral + $ { } probes", () => {
    const { context, payload } = gen("<script>var x = `Hello REF`;</script>");
    expect(context).toContain("jsTemplateLiteral");
    expect(payload).toContain("$");
    expect(payload).toContain("{");
    expect(payload).toContain("}");
    expect(payload).toContain("`");
  });

  test("detect $ in jsTemplateLiteral", () => {
    const markup = `<script>var x = \`PRE$SUF\`;</script>`;
    const res = det(markup, ["jsTemplateLiteral"], "PRE", "$", "SUF");
    expect(res.map((entry) => entry.context)).toContain("jsTemplateLiteral");
  });
});

describe("Feature 5: base tag injection potential", () => {
  test("early HTML reflection before relative script → htmlBaseInjection", () => {
    const { context } = gen(`<div>REF</div><script src="app.js"></script>`);
    expect(context).toContain("htmlBaseInjection");
    expect(context).toContain("html");
  });

  test("HTML reflection with only absolute scripts → no htmlBaseInjection", () => {
    const { context } = gen(`<div>REF</div><script src="https://cdn.example.com/app.js"></script>`);
    expect(context).not.toContain("htmlBaseInjection");
  });

  test("HTML reflection before rooted-path form action → no htmlBaseInjection", () => {
    const { context } = gen(
      `<h1>XSS REF</h1><form action="/brutelogic/gym.php" method="POST"></form>`,
    );
    expect(context).toContain("html");
    expect(context).not.toContain("htmlBaseInjection");
  });

  test("HTML reflection before relative form action → htmlBaseInjection", () => {
    const { context } = gen(`<h1>XSS REF</h1><form action="submit.php" method="POST"></form>`);
    expect(context).toContain("htmlBaseInjection");
  });
});

describe("Feature 6: DOM clobbering via id/name attributes", () => {
  test("reflection in name attribute → domClobber", () => {
    const { context } = gen(`<input name="REF">`);
    expect(context).toContain("domClobber");
  });

  test("reflection in id attribute → domClobber", () => {
    const { context } = gen(`<div id="REF">x</div>`);
    expect(context).toContain("domClobber");
  });

  test("reflection in class attribute → no domClobber", () => {
    const { context } = gen(`<div class="REF">x</div>`);
    expect(context).not.toContain("domClobber");
  });
});

describe("Feature 8: Import map detection", () => {
  test("importmap script block string → importMapString", () => {
    const { context, payload } = gen(
      `<script type="importmap">{"imports":{"lodash":"REF"}}</script>`,
    );
    expect(context).toContain("importMapString");
    expect(payload).toContain('"');
    expect(payload).toContain("\\");
  });

  test("importmap structure → importMap", () => {
    const { context } = gen(`<script type="importmap">{REF}</script>`);
    expect(context).toContain("importMap");
  });

  test("detect , in importMapString", () => {
    const markup = `<script type="importmap">{"imports":{"x":"PRE,SUF"}}</script>`;
    const res = det(markup, ["importMapString"], "PRE", ",", "SUF");
    expect(res.map((entry) => entry.context)).toContain("importMapString");
  });
});

describe("Feature 9: data: URI scheme detection", () => {
  test("src=data: → dataUri context", () => {
    const { context, payload } = gen(`<iframe src="data:text/html,REF"></iframe>`);
    expect(context).toContain("dataUri");
    expect(context).not.toContain("urlAttrInQuote");
    expect(payload).toContain("<");
    expect(payload).toContain(">");
  });

  test("src=https: → urlAttrInQuote (not dataUri)", () => {
    const { context } = gen(`<iframe src="https://example.com/REF"></iframe>`);
    expect(context).not.toContain("dataUri");
  });
});

describe("Feature 10: CSS exploitation primitives", () => {
  test("CSS unquoted probes include @", () => {
    const { payload } = gen(`<style>body{color:REF}</style>`);
    expect(payload).toContain("@");
  });

  test("CSS quoted probes include @", () => {
    const { payload } = gen(`<style>body{font:"REF"}</style>`);
    expect(payload).toContain("@");
  });

  test("detect @ in css context", () => {
    const markup = `<style>PRE@SUF</style>`;
    const res = det(markup, ["css"], "PRE", "@", "SUF");
    expect(res.map((entry) => entry.context)).toContain("css");
  });
});

describe("isInScriptOutsideString", () => {
  test("needle in raw JS code returns true", () => {
    const generator = new ResponseBodyPayloadGenerator(`<script>var x = NEEDLE + 1;</script>`);
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(true);
  });

  test("needle inside JS string returns false", () => {
    const generator = new ResponseBodyPayloadGenerator(`<script>var x = "NEEDLE";</script>`);
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(false);
  });

  test("needle after quote breakout returns true", () => {
    const generator = new ResponseBodyPayloadGenerator(
      `<script>var x = "prefix\\\\"NEEDLE";</script>`,
    );
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(true);
  });

  test("needle in non-JS script type returns false", () => {
    const generator = new ResponseBodyPayloadGenerator(
      `<script type="application/json">{"k": NEEDLE}</script>`,
    );
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(false);
  });

  test("needle outside script returns false", () => {
    const generator = new ResponseBodyPayloadGenerator(`<div>NEEDLE</div>`);
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(false);
  });
});
describe("entity-encoded HTML text is not a literal reflection", () => {
  // Raw marker survives only inside a script JSON string; the HTML text copy is
  // entity-encoded. The parser's decoded `.text` must not count as a raw "<".
  function page(pre: string, char: string, enc: string, suf: string) {
    return (
      `<p>Results for <span>${pre}${enc}${suf}</span></p>` +
      `<script>var q={"k":"${pre}${char}${suf}"};</script>`
    );
  }

  test("&lt; in flow text does not yield an html context for <", () => {
    const detected = det(
      page("AAAAA", "<", "&lt;", "BBBBB"),
      ["html", "jsInQuote"],
      "AAAAA",
      "<",
      "BBBBB",
    );
    expect(detected.map((x) => x.context)).not.toContain("html");
  });

  test("&amp; in flow text does not yield an html context for &", () => {
    const detected = det(
      page("AAAAA", "&", "&amp;", "BBBBB"),
      ["html", "jsInQuote"],
      "AAAAA",
      "&",
      "BBBBB",
    );
    expect(detected.map((x) => x.context)).not.toContain("html");
  });

  test("a raw < in flow text still yields an html context", () => {
    const detected = det(
      page("AAAAA", "<", "<", "BBBBB"),
      ["html", "jsInQuote"],
      "AAAAA",
      "<",
      "BBBBB",
    );
    expect(detected.map((x) => x.context)).toContain("html");
  });

  test("&lt; inside textarea does not yield rawtextElement", () => {
    const body = `<textarea>AAAAA&lt;BBBBB</textarea><script>var q="AAAAA<BBBBB";</script>`;
    const detected = det(body, ["rawtextElement", "jsInQuote"], "AAAAA", "<", "BBBBB");
    expect(detected.map((x) => x.context)).not.toContain("rawtextElement");
  });
});

describe("unquoted attribute: the reflection must stay unquoted", () => {
  const ctx = ["attribute"];

  test("space surviving in an unquoted value is detected", () => {
    const detected = det(
      `<input type=hidden id=_a value=AAAAA BBBBB><p>x</p>`,
      ctx,
      "AAAAA",
      " ",
      "BBBBB",
    );
    expect(detected.map((x) => x.context)).toContain("attribute");
  });

  test("> surviving mid-value in an unquoted value is detected", () => {
    const detected = det(`<input value=zzAAAAA>BBBBB>`, ctx, "AAAAA", ">", "BBBBB");
    expect(detected.map((x) => x.context)).toContain("attribute");
  });

  test("value re-quoted by the server once it contains a space is not a breakout", () => {
    const detected = det(
      `<input type=hidden id=_a value="AAAAA BBBBB"><form action=/x></form>`,
      ctx,
      "AAAAA",
      " ",
      "BBBBB",
    );
    expect(detected.map((x) => x.context)).not.toContain("attribute");
  });

  test("single-quoted re-quoting is not a breakout either", () => {
    const detected = det(`<input value='AAAAA BBBBB'>`, ctx, "AAAAA", " ", "BBBBB");
    expect(detected.map((x) => x.context)).not.toContain("attribute");
  });

  test("re-quoted attribute copy plus a page-text copy is still not a breakout", () => {
    const body = `<b>Reference ID: </b>AAAAA BBBBB<input type=hidden id=_iid value="AAAAA BBBBB">`;
    const detected = det(body, ctx, "AAAAA", " ", "BBBBB");
    expect(detected.map((x) => x.context)).not.toContain("attribute");
  });

  test("a batch marker landing in text after a real > breakout is still counted", () => {
    const body = `<input value=PPPPP SSSSSAAAAA>BBBBBCCCCC;DDDDD><p>x</p>`;
    const detected = det(body, ctx, "CCCCC", ";", "DDDDD");
    expect(detected.map((x) => x.context)).toContain("attribute");
  });

  test("an earlier quoted attribute in the same tag does not confuse the state", () => {
    const detected = det(`<a title="x=y z" href=AAAAA BBBBB>t</a>`, ctx, "AAAAA", " ", "BBBBB");
    expect(detected.map((x) => x.context)).toContain("attribute");
  });
});

describe("raw < inside an attribute value is not HTML text", () => {
  const ctx = ["html", "attributeInQuote", "attribute"];
  function ctxs(body: string) {
    return det(body, ctx, "AAAAA", "<", "BBBBB").map((x) => x.context);
  }

  test("double-quoted attribute value", () => {
    expect(ctxs(`<p>x</p><input type=hidden value="AAAAA<BBBBB"><p>y</p>`)).not.toContain("html");
  });

  test("single-quoted attribute value", () => {
    expect(ctxs(`<p>x</p><input value='AAAAA<BBBBB'><p>y</p>`)).not.toContain("html");
  });

  test("unquoted attribute value", () => {
    expect(ctxs(`<p>x</p><input type=hidden value=AAAAA<BBBBB><p>y</p>`)).not.toContain("html");
  });

  test("a raw < in flow text is still html", () => {
    expect(ctxs(`<p>AAAAA<BBBBB</p>`)).toContain("html");
  });

  test("a batch marker after an earlier raw < (bogus tag) is still html", () => {
    const body = `<p>PPPPP<QQQQQAAAAA<BBBBB</p>`;
    expect(ctxs(body)).toContain("html");
  });

  test("a text copy still counts when another copy sits in an attribute", () => {
    expect(ctxs(`<input value="AAAAA<BBBBB"><p>AAAAA<BBBBB</p>`)).toContain("html");
  });
});

describe("quote inside an attribute value keeps counting", () => {
  test('a raw " ending a quoted style value is still detected', () => {
    const body = `<div class="theme" style="color: AAAAA"BBBBB">Themed</div>`;
    const detected = det(body, ["html", "attributeInQuote"], "AAAAA", '"', "BBBBB").map(
      (x) => x.context,
    );
    expect(detected).toContain("html");
  });
});

describe("isQuoteInertInScript", () => {
  function inert(body: string, start: string, char: string) {
    return new ResponseBodyPayloadGenerator(body).isQuoteInertInScript(
      start,
      "AAAAA",
      char,
      "BBBBB",
    );
  }

  test("' inside a pre-existing double-quoted string is inert", () => {
    expect(
      inert(
        `<script>var h = "<a href=\\"/s?oq=PPPPPxAAAAA'BBBBB\\">x</a>";</script>`,
        "PPPPP",
        "'",
      ),
    ).toBe(true);
  });

  test("a double quote inside a pre-existing single-quoted string is inert", () => {
    expect(inert(`<script>var h = 'PPPPPAAAAA"BBBBB';</script>`, "PPPPP", '"')).toBe(true);
  });

  test("' closing its own single-quoted string is not inert", () => {
    expect(inert(`<script>var q = 'PPPPPAAAAA'BBBBB';</script>`, "PPPPP", "'")).toBe(false);
  });

  test("a string opened by the probe batch itself does not make the quote inert", () => {
    // code position: an earlier batch marker's ' opened the string around the " marker
    expect(inert(`<script>var x = PPPPP'QQQQQAAAAA"BBBBB;</script>`, "PPPPP", '"')).toBe(false);
  });

  test("code position is not inert", () => {
    expect(inert(`<script>var x = PPPPPAAAAA'BBBBB;</script>`, "PPPPP", "'")).toBe(false);
  });

  test("one same-quote occurrence keeps it live", () => {
    const body = `<script>var a = "PPPPPAAAAA'BBBBB"; var b = 'PPPPPAAAAA'BBBBB';</script>`;
    expect(inert(body, "PPPPP", "'")).toBe(false);
  });

  test("no script occurrence is not inert", () => {
    expect(inert(`<p>AAAAA'BBBBB</p>`, "AAAAA", "'")).toBe(false);
  });
});

describe("event handler nested-string flag", () => {
  function ctxOf(html: string, value = "VAL"): string[] {
    return new ResponseBodyPayloadGenerator(html).generate(sdk(), value).context;
  }

  test("a value inside a nested single-quoted string flags the delimiter", () => {
    const char = ctxOf(`<button onclick="doSomething('VAL')">x</button>`);
    expect(char).toContain("eventHandlerAttrInQuote");
    expect(char).toContain(`eventHandlerNestedString:'"`);
  });

  test("a value inside a nested double-quoted string flags the delimiter", () => {
    const char = ctxOf(`<button onclick='doSomething("VAL")'>x</button>`);
    expect(char).toContain(`eventHandlerNestedString:"'`);
  });

  test("an unquoted handler flags a space as the attribute breaker", () => {
    const char = ctxOf(`<button onclick=doSomething('VAL')>x</button>`);
    expect(char).toContain("eventHandlerNestedString:' ");
  });

  test("a value in code position within the handler is not flagged", () => {
    const char = ctxOf(`<button onclick="doSomething(VAL)">x</button>`);
    expect(char).toContain("eventHandlerAttrInQuote");
    expect(char.some((x) => x.startsWith("eventHandlerNestedString"))).toBe(false);
  });

  test("a value inside a template literal is not flagged (${} holes execute)", () => {
    const char = ctxOf('<button onclick="doSomething(`x${y}VAL`)">z</button>');
    expect(char.some((x) => x.startsWith("eventHandlerNestedString"))).toBe(false);
  });
});

describe("a raw < in contexts the parser keeps as text", () => {
  function contextsOf(markup: string, ctx: string) {
    return det(markup, [ctx], "PRE", "<", "SUF").map((entry) => entry.context);
  }

  test("unquoted srcdoc", () => {
    expect(contextsOf(`<iframe srcdoc=PRE<SUF></iframe>`, "srcdocHtml")).toContain("srcdocHtml");
  });
  test("template content", () => {
    expect(contextsOf(`<template>PRE<SUF</template>`, "templateHtml")).toContain("templateHtml");
  });
  test("JSON script block", () => {
    expect(contextsOf(`<script type="application/json">{"a":PRE<SUF}</script>`, "json")).toEqual([
      "json",
    ]);
  });
  test("MathML, reported ahead of html", () => {
    expect(contextsOf(`<math>PRE<SUF</math>`, "mathContext")[0]).toBe("mathContext");
  });
  test("HTML comment", () => {
    expect(contextsOf(`<!-- PRE<SUF -->`, "htmlComment")).toContain("htmlComment");
  });
  test("template content inside an attribute", () => {
    expect(contextsOf(`<template><img alt="PRE<SUF"></template>`, "templateHtml")).toEqual([
      "templateHtml",
    ]);
  });
  test("template content inside an attribute, beside template text", () => {
    expect(contextsOf(`<template>hello<img alt="PRE<SUF"></template>`, "templateHtml")).toEqual([
      "templateHtml",
    ]);
  });
  test("a context the marker is not in is not reported", () => {
    expect(contextsOf(`<p>PRE<SUF</p>`, "srcdocHtml")).not.toContain("srcdocHtml");
  });
});

// node-html-parser 9.0.7 read attributes through a plain object, so an attribute named after
// an Object.prototype method threw and the page went unscanned.
test.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
  "an attribute named %s does not stop detection",
  (name) => {
    const html = `<div ${name}><p>MRK123</p></div>`;
    const generated = new ResponseBodyPayloadGenerator(html).generate(sdk(), "MRK123");
    expect(generated.context).toEqual(["html"]);
  },
);

describe("a reflection no element holds", () => {
  test("falls back to html when it sits in text outside tags", () => {
    const generated = new ResponseBodyPayloadGenerator(`<!DOCTYPE PRE<SUF>`).generate(
      sdk(),
      "PRE<SUF",
    );
    expect(generated.context).toEqual(["html"]);
    expect(generated.payload).toContain("<");
  });

  // Found by tests/contextDetection.property.test.ts: the parser misreads markup left open,
  // so no node held the value and the generator returned no context.
  test.each([
    ["<!--<Mscript>", ["htmlComment"]],
    ["<p><!--<Mb>", ["htmlComment"]],
    ["</${<scriptM>", ["html"]],
    ["<title><scriptM>", ["rawtextElement"]],
    ["<textarea><M></textarea>", ["rawtextElement"]],
    ['<a href="<script></Mtextarea>', ["attributeInQuote", "attrInDQuote"]],
    ["<input value= <!--M</p>", ["attribute"]],
  ])("%s left open reads as the tokenizer reads it", (body, expected) => {
    const generated = new ResponseBodyPayloadGenerator(body).generate(sdk(), "M");
    expect(generated.context).toEqual(expected);
  });
});

describe("javascript: links and URL sinks", () => {
  const probeMarker = "MRK123";
  function contexts(markup: string) {
    return new ResponseBodyPayloadGenerator(markup).generate(sdk(), probeMarker).context;
  }

  test("a link with an element inside is clickable", () => {
    expect(contexts(`<a href="${probeMarker}"><img src=x></a>`)).toContain("schemeTarget:click");
  });
  test("a link with nothing inside is hard to click", () => {
    expect(contexts(`<a href="${probeMarker}"></a>`)).toContain("schemeTarget:clickHidden");
  });
  test("the srcset candidate and ping entry holding the marker", () => {
    function sinks(markup: string) {
      return new ResponseBodyPayloadGenerator(markup).urlSinksWith(probeMarker);
    }
    expect(sinks(`<img srcset="a.png 1x, //${probeMarker}/b.png 2x">`)).toEqual([
      { url: `//${probeMarker}/b.png`, sink: "media" },
    ]);
    expect(sinks(`<a href="/x" ping="/p //${probeMarker}/q">x</a>`)).toEqual([
      { url: `//${probeMarker}/q`, sink: "media" },
    ]);
  });
  test("a link rel the browser fetches is a media sink; other rels are not sinks", () => {
    function sinks(markup: string) {
      return new ResponseBodyPayloadGenerator(markup).urlSinksWith(probeMarker);
    }
    expect(sinks(`<link rel="icon" href="//${probeMarker}/f.ico">`)).toEqual([
      { url: `//${probeMarker}/f.ico`, sink: "media" },
    ]);
    expect(sinks(`<link rel="alternate" href="//${probeMarker}/f">`)).toEqual([]);
  });
});

describe("generate() with a \\u{} escape above U+10FFFF in the reflected value", () => {
  test("still generates payloads", () => {
    const value = "x\\u{110000}y";
    const { context } = gen(`<script>var a = "${value}";</script>`, value);
    expect(context).toContain("jsInQuote");
  });
});

describe("detect() — a backslash or empty payload is reported in its first matching context", () => {
  test.each([
    {
      html: '<script>var s="PRESUF";</script>',
      contexts: ["jsInQuote", "js"],
      payload: "",
      expected: ["jsInQuote", "js"],
    },
    {
      html: '<script>var s="PRE\\SUF";</script>',
      contexts: ["jsInQuote", "js"],
      payload: "\\",
      expected: ["jsInQuote", "js"],
    },
    {
      html: "<script>var a=PRESUF;</script>",
      contexts: ["jsInQuote", "js", "html"],
      payload: "",
      expected: ["jsInQuote", "js"],
    },
    {
      html: '<style>a{content:"PRESUF"}</style>',
      contexts: ["cssInQuote", "css"],
      payload: "",
      expected: ["cssInQuote", "cssInQuote"],
    },
    {
      html: "<style>a{color:PRESUF}</style>",
      contexts: ["cssInQuote", "css", "html"],
      payload: "",
      expected: ["cssInQuote", "cssInQuote"],
    },
    {
      html: '<div onclick="PRESUF">x</div>',
      contexts: ["eventHandlerAttrInQuote", "eventHandlerAttr"],
      payload: "",
      expected: ["eventHandlerAttrInQuote"],
    },
    {
      html: "<div onclick=PRESUF>x</div>",
      contexts: ["eventHandlerAttrInQuote", "eventHandlerAttr"],
      payload: "",
      expected: ["eventHandlerAttrInQuote"],
    },
    {
      html: '<a href="PRESUF">x</a>',
      contexts: ["urlAttrInQuote", "urlAttr"],
      payload: "",
      expected: ["urlAttrInQuote"],
    },
    {
      html: '<div style="color:PRESUF">x</div>',
      contexts: ["styleAttrInQuote", "styleAttr"],
      payload: "",
      expected: ["styleAttrInQuote"],
    },
    {
      html: '<img srcset="PRESUF 1x">',
      contexts: ["srcsetUrlInQuote", "srcsetUrl"],
      payload: "",
      expected: ["srcsetUrlInQuote"],
    },
    {
      html: '<iframe srcdoc="PRESUF"></iframe>',
      contexts: ["srcdocHtmlInQuote", "srcdocHtml"],
      payload: "",
      expected: ["srcdocHtmlInQuote"],
    },
    {
      html: "<iframe srcdoc=PRESUF></iframe>",
      contexts: ["srcdocHtmlInQuote", "srcdocHtml"],
      payload: "",
      expected: ["srcdocHtmlInQuote"],
    },
    {
      html: "<script>var s=`PRESUF`;</script>",
      contexts: ["jsTemplateLiteral", "importMap"],
      payload: "",
      expected: ["jsTemplateLiteral"],
    },
    {
      html: '<script type="importmap">{"imports":{"a":"PRESUF"}}</script>',
      contexts: ["importMapString", "importMap"],
      payload: "",
      expected: ["importMapString"],
    },
    {
      html: '<script type="importmap">{PRESUF:1}</script>',
      contexts: ["importMapString", "importMap"],
      payload: "",
      expected: ["importMap"],
    },
    {
      html: '<script type="application/json">{"a":"PRESUF"}</script>',
      contexts: ["jsonInQuote", "json"],
      payload: "",
      expected: ["jsonInQuote"],
    },
    {
      html: '<script type="application/json">{PRESUF:1}</script>',
      contexts: ["jsonInQuote", "json"],
      payload: "",
      expected: ["jsonInQuote"],
    },
    {
      html: '<div title="PRESUF">x</div>',
      contexts: ["attributeInQuote", "attribute"],
      payload: "",
      expected: ["attributeInQuote"],
    },
    {
      html: "<div title=PRESUF>x</div>",
      contexts: ["attribute", "html"],
      payload: "",
      expected: ["attribute"],
    },
    {
      html: "<textarea>PRESUF</textarea>",
      contexts: ["rawtextElement", "html"],
      payload: "",
      expected: ["rawtextElement"],
    },
    {
      html: "<svg><text>PRESUF</text></svg>",
      contexts: ["svgContext", "html"],
      payload: "",
      expected: ["svgContext"],
    },
    {
      html: "<math><mi>PRESUF</mi></math>",
      contexts: ["mathContext", "html"],
      payload: "",
      expected: ["mathContext"],
    },
    {
      html: "<p>PRESUF</p>",
      contexts: ["html", "htmlComment"],
      payload: "",
      expected: ["html"],
    },
    {
      html: "<!-- PRESUF -->",
      contexts: ["htmlComment", "templateHtml"],
      payload: "",
      expected: ["htmlComment"],
    },
    {
      html: "<template><p>PRESUF</p></template>",
      contexts: ["templateHtml"],
      payload: "",
      expected: ["templateHtml"],
    },
    {
      html: "<p>PRESUF</p>",
      contexts: ["templateHtml"],
      payload: "",
      expected: [],
    },
  ])("$contexts in $html", ({ html, contexts, payload, expected }) => {
    const res = det(html, contexts, "PRE", payload, "SUF");
    expect(res).toEqual(expected.map((context) => ({ char: payload, context })));
  });
});
