import { attributeControlAt } from "#analysis/attributeControl";
import { gadgetFor } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { configStore } from "#stores/configStore";
import {
  runFixture,
  type ReplayFixture,
  type EscapeSpec,
  DEFAULT_NO_SNIFF_CONTENT_TYPES,
} from "./replay/replayHarness.js";

describe("attributeControlAt", () => {
  const at = (body: string) =>
    attributeControlAt(body, [[body.indexOf("VAL"), body.indexOf("VAL") + 3]]);
  test.each([
    ['<a href="/x" target="VAL">x</a>', "target"],
    ["<button formtarget=VAL>x</button>", "formtarget"],
    ['<link rel="VAL" href="/s.css">', "rel"],
    ['<script nonce="abc VAL" src="/a.js"></script>', "nonce"],
    ['<script src="/a.js" integrity="sha384-VAL"></script>', "integrity"],
    ["<img src=/a.png crossorigin='VAL'>", "crossorigin"],
    ['<iframe src="/f" sandbox="allow-forms VAL"></iframe>', "sandbox"],
    ['<iframe src="/f" allow="VAL"></iframe>', "allow"],
    ['<button type="VAL">go</button>', "type"],
    ['<input form="VAL" name="a">', "form"],
    ['<button formmethod="VAL">go</button>', "formmethod"],
    ['<button popovertarget="VAL">menu</button>', "popovertarget"],
    ['<button commandfor="VAL" command="show-modal">x</button>', "commandfor"],
    ['<a href="/" accesskey="VAL">x</a>', "accesskey"],
  ])("%s → %s", (body, expected) => {
    expect(at(body)).toBe(expected);
  });

  test.each([
    ['<script type="VAL">x</script>'],
    ['<div rel="VAL"></div>'],
    ['<div sandbox="VAL"></div>'],
    ['<a href="/x" title="VAL">x</a>'],
    ['<a target="_blank">VAL</a>'],
    ['<input value="VAL" type="text">'],
  ])("%s → none", (body) => {
    expect(at(body)).toBeUndefined();
  });
});

function fixture(
  name: string,
  template: string,
  escape: EscapeSpec,
  ct = "text/html",
): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step14.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": ct },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

const htmlEscape: EscapeSpec = {
  map: { "<": "htmlentity", ">": "htmlentity", '"': "htmlentity", "'": "htmlentity" },
};
const page = (inner: string) => `<html><body>${inner}</body></html>`;

describe("attribute gadgets in the body scan", () => {
  beforeAll(() => configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES));

  test.each([
    ["target", '<a href="/next" target="__REFLECT__">next</a>', "target-control"],
    ["rel", '<a href="/next" rel="__REFLECT__">next</a>', "rel-control"],
    ["nonce", '<script nonce="__REFLECT__" src="/a.js"></script>', "nonce-reflect"],
    ["integrity", '<script src="/a.js" integrity="__REFLECT__"></script>', "sri-control"],
    ["sandbox", '<iframe src="/f" sandbox="__REFLECT__"></iframe>', "iframe-policy"],
    [
      "formmethod",
      '<form action="/s"><button formmethod="__REFLECT__">go</button></form>',
      "form-control",
    ],
    ["popovertarget", '<button popovertarget="__REFLECT__">menu</button>', "invoker-control"],
    ["accesskey", '<a href="/" accesskey="__REFLECT__">home</a>', "accesskey-control"],
  ])("an escaped value in %s is a low gadget", async (attr, inner, gadget) => {
    const [f] = (await runFixture(fixture(`gadget-${attr}`, page(inner), htmlEscape))).body;
    expect(f?.context).toBe(`Attribute Control (${attr})`);
    expect(f?.severity).toBe("low");
    expect(f?.confirmed).toBe(true);
    expect(f?.aggressive).toBeUndefined();
    if (!f) {
      throw new Error(`no finding for ${attr}`);
    }
    expect(gadgetFor(f)).toBe(gadget);
  });

  test("the report says what the attribute controls", async () => {
    const [f] = (
      await runFixture(
        fixture(
          "report-sandbox",
          page('<iframe src="/f" sandbox="__REFLECT__"></iframe>'),
          htmlEscape,
        ),
      )
    ).body;
    if (!f) {
      throw new Error("no finding for the sandbox attribute");
    }
    expect(generateReport(f)).toContain("sandbox or permissions policy");
    expect(generateReport(f)).toContain("allow-scripts allow-same-origin");
  });

  test("a quote that breaks out keeps the attribute finding", async () => {
    const [f] = (
      await runFixture(
        fixture("breakout", page('<a href="/next" target="__REFLECT__">next</a>'), {}),
      )
    ).body;
    expect(f?.context).not.toMatch(/^Attribute Control/);
    expect(["high", "critical"]).toContain(f?.severity);
  });

  test("markup inside a script response is not an attribute", async () => {
    const f = fixture(
      "jsresp",
      'var h = \'<a href="/" target="__REFLECT__">x</a>\';',
      { map: { "'": "backslash", "\\": "backslash" } },
      "application/javascript",
    );
    const [found] = (await runFixture(f)).body;
    expect(found?.context ?? "").not.toMatch(/^Attribute Control/);
  });

  test("a value that only occurs inside a static gadget attribute is not a gadget", async () => {
    const template = page(
      '<iframe src="/3ds" sandbox="allow-forms allow-scripts"></iframe>' +
        '<script type="application/json">{"policy":"__REFLECT__"}</script>',
    );
    const f: ReplayFixture = {
      name: "static-sandbox",
      request: { host: "static-sandbox.step14.example.com", path: "/p", query: "q=all" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: template.replace(/__REFLECT__/g, "all"),
      },
      reflection: { source: "URL", param: "q", bodyTemplate: template, escape: htmlEscape },
    };
    const found = (await runFixture(f)).body;
    expect(found.map((r) => r.context)).not.toContainEqual(
      expect.stringMatching(/^Attribute Control/),
    );
  });

  test("an attribute outside the table stays as it was", async () => {
    const [f] = (
      await runFixture(
        fixture("title", page('<a href="/next" title="__REFLECT__">next</a>'), htmlEscape),
      )
    ).body;
    expect(f?.context ?? "").not.toMatch(/^Attribute Control/);
  });
});
