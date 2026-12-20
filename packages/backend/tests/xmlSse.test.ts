import { XmlResponseBodyPayloadGenerator } from "#payload/xmlResponseBodyPayloadGenerator";
import { xmlSeverity } from "#analysis/xmlSse";
import { bodyScannable, isXmlContentType } from "#utils/http";
import { gadgetFor } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { configStore } from "#stores/configStore";
import type { AnalyzedReflectedParameter } from "#core/types";
import {
  runFixture,
  type ReplayFixture,
  type EscapeSpec,
  DEFAULT_NO_SNIFF_CONTENT_TYPES,
} from "./replay/replayHarness.js";

describe("XML lexer", () => {
  function offset(body: string) {
    return new XmlResponseBodyPayloadGenerator(body).contextAt(body.indexOf("VAL"));
  }
  test.each([
    ['<?xml version="1.0"?><r><i>VAL</i></r>', "xmlText"],
    ['<r><i id="VAL"/></r>', "xmlAttrDQuote"],
    ["<r><i id='VAL'/></r>", "xmlAttrSQuote"],
    ["<r><VAL/></r>", "xmlTag"],
    ["<r><![CDATA[a<b VAL]]></r>", "xmlCdata"],
    ["<r><![CDATA[x]]>VAL</r>", "xmlText"],
    ["<r><!-- a > b VAL --></r>", "xmlComment"],
    ["<r><!-- x -->VAL</r>", "xmlText"],
    ['<?xml-stylesheet href="VAL"?><r/>', "xmlPi"],
    ['<!DOCTYPE r SYSTEM "VAL"><r/>', undefined],
    ['<r a="x>y">VAL</r>', "xmlText"],
  ])("%s → %s", (body, expected) => {
    expect(offset(body)).toBe(expected);
  });
});

describe("xmlSeverity", () => {
  const all = ["<", ">", "=", '"', "'", "]", "-", "?"];
  test.each([
    ["XML Text", all, "high"],
    ["XML Text", ["<", ">", "=", "'"], "high"],
    ["XML Text", ["<", ">", "="], "low"],
    ["XML Text", ["<", ">", '"'], "low"],
    ['XML Attribute (")', ["<", ">", "=", "'"], "low"],
    ['XML Attribute (")', ["<", ">", "=", '"'], "high"],
    ["XML CDATA", ["<", ">", "=", '"'], "low"],
    ["XML CDATA", ["<", ">", "=", '"', "]"], "high"],
    ["XML Comment", ["<", ">", "=", '"', "-"], "high"],
    ["XML Processing Instruction", ["<", ">", "=", '"'], "low"],
    ["XML Processing Instruction", ["<", ">", "=", '"', "?"], "high"],
  ])("%s with %j → %s", (label, chars, expected) => {
    expect(xmlSeverity(label, chars)).toBe(expected);
  });
});

describe("content types", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
  });
  test("XML types are read as XML; SVG and XHTML stay HTML", () => {
    for (const contentType of [
      "application/xml",
      "text/xml; charset=utf-8",
      "application/rss+xml",
      "application/atom+xml",
    ]) {
      expect(isXmlContentType(contentType)).toBe(true);
    }
    expect(isXmlContentType("image/svg+xml")).toBe(false);
    expect(isXmlContentType("application/xhtml+xml")).toBe(false);
  });

  test("an event stream is scanned though it is not in the content-type list", () => {
    expect(bodyScannable("text/event-stream", "nosniff", configStore.engineOptions())).toBe(true);
    expect(bodyScannable("text/plain", "nosniff", configStore.engineOptions())).toBe(false);
  });
});

function fixture(
  name: string,
  template: string,
  escape: EscapeSpec = {},
  contentType = "application/xml",
): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step12.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": contentType },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

async function finding(
  fixtureCase: ReplayFixture,
): Promise<AnalyzedReflectedParameter | undefined> {
  return (await runFixture(fixtureCase)).body[0];
}

async function definiteFinding(replay: ReplayFixture): Promise<AnalyzedReflectedParameter> {
  const found = await finding(replay);
  if (found === undefined) {
    throw new Error(`fixture ${replay.name} produced no body finding`);
  }
  return found;
}

function doc(inner: string) {
  return `<?xml version="1.0"?><feed>${inner}</feed>`;
}
function encode(...chars: string[]): EscapeSpec {
  return {
    map: Object.fromEntries(chars.map((char) => [char, "htmlentity"])),
  };
}

describe("XML responses", () => {
  test.each([
    ["text", doc("<title>__REFLECT__</title>"), "XML Text", "<x:script"],
    ["attr", doc('<link href="__REFLECT__"/>'), 'XML Attribute (")', '"><x:script'],
    ["cdata", doc("<![CDATA[__REFLECT__]]>"), "XML CDATA", "]]><x:script"],
    ["comment", doc("<!-- __REFLECT__ -->"), "XML Comment", "--><x:script"],
    [
      "pi",
      '<?xml version="1.0"?><?app __REFLECT__?><feed/>',
      "XML Processing Instruction",
      "?><x:script",
    ],
  ])("%s: everything raw is high", async (name, template, label, payload) => {
    const finding = await definiteFinding(fixture(`raw-${name}`, template));
    expect(finding.context).toBe(label);
    expect(finding.severity).toBe("high");
    expect(generateReport(finding)).toContain(payload);
  });

  test("RSS is read as XML", async () => {
    const result = await finding(
      fixture("rss", doc("<title>__REFLECT__</title>"), {}, "application/rss+xml"),
    );
    expect(result?.context).toBe("XML Text");
  });

  test.each([
    ["text, both quotes encoded", doc("<title>__REFLECT__</title>"), encode('"', "'")],
    ["text, < encoded (an entity is never markup)", doc("<title>__REFLECT__</title>"), encode("<")],
    ["attr, its quote encoded", doc('<link href="__REFLECT__"/>'), encode('"')],
    [
      "cdata, ] dropped",
      doc("<![CDATA[__REFLECT__]]>"),
      { map: { "]": "drop" } } satisfies EscapeSpec,
    ],
    [
      "comment, - dropped",
      doc("<!-- __REFLECT__ -->"),
      { map: { "-": "drop" } } satisfies EscapeSpec,
    ],
  ])("%s: no confirmed finding", async (name, template, escape) => {
    const result = await finding(fixture(`sealed-${String(name.split(",")[0])}`, template, escape));
    expect(result?.confirmed ?? false).toBe(false);
  });

  test("an xml-stylesheet host is host control", async () => {
    const result = await finding(
      fixture(
        "sheethost",
        '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="https://__REFLECT__/s.xsl"?><feed/>',
      ),
    );
    expect(result?.context).toBe("XML Stylesheet Host Control");
    expect(result?.severity).toBe("high");
  });

  test("an xml-stylesheet href needs a raw / to set the host", async () => {
    const template =
      '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="__REFLECT__"?><feed/>';
    expect((await finding(fixture("sheetfull", template)))?.context).toBe(
      "XML Stylesheet Host Control",
    );
    const sealed = await finding(fixture("sheetslash", template, { map: { "/": "drop" } }));
    expect(sealed?.context).toBe("XML Processing Instruction");
  });

  test("an HTML page is still read as HTML", async () => {
    const result = await finding(
      fixture("html", "<html><body><p>__REFLECT__</p></body></html>", {}, "text/html"),
    );
    expect(result?.context).toBe("html");
  });
});

describe("event streams", () => {
  const stream = 'event: update\ndata: {"q":"__REFLECT__"}\n\n';

  test("a raw line break is an sse-injection gadget", async () => {
    const finding = await definiteFinding(fixture("sse", stream, {}, "text/event-stream"));
    expect(finding.context).toBe("Event Stream");
    expect(finding.severity).toBe("low");
    expect(finding.aggressive).toEqual(expect.arrayContaining(["\n", "\r"]));
    expect(gadgetFor(finding)).toBe("sse-injection");
    expect(generateReport(finding)).toContain("%0Aevent: x");
  });

  test("CR alone is enough", async () => {
    const finding = await definiteFinding(
      fixture("sse-cr", stream, { map: { "\n": "drop" } }, "text/event-stream"),
    );
    expect(gadgetFor(finding)).toBe("sse-injection");
  });

  test("no raw line break: no confirmed finding", async () => {
    const result = await finding(
      fixture("sse-sealed", stream, { map: { "\n": "drop", "\r": "drop" } }, "text/event-stream"),
    );
    expect(result?.confirmed ?? false).toBe(false);
  });
});
