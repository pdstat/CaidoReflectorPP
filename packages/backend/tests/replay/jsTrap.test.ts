import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";

// A value trapped in a quoted string of the JS a javascript: URL runs, end-to-end. Modelled on
// the PortSwigger lab "Reflected XSS in a JavaScript URL with some characters blocked": the
// page writes the URL percent-encoded into fetch(..., {body:'...'}), strips parens and
// backticks, and turns a space into "+". The browser percent-decodes the URL, so "%27" ends
// the string.
function labEncode(value: string): string {
  return value
    .replace(/[()`]/g, "")
    .replace(/ /g, "+")
    .replace(/[?&=;<>'#%]/g, (char) => "%" + char.charCodeAt(0).toString(16));
}
const LAB_ENCODE: EscapeSpec = { custom: labEncode };
const WITH_PARENS: EscapeSpec = {
  custom: (value) =>
    value
      .replace(/ /g, "+")
      .replace(/[?&=;<>'#%"]/g, (char) => "%" + char.charCodeAt(0).toString(16)),
};
const NO_ARROW: EscapeSpec = {
  custom: (value) =>
    value
      .replace(/[()`>{}]/g, "")
      .replace(/ /g, "+")
      .replace(/[?&=;<'#%"]/g, (char) => "%" + char.charCodeAt(0).toString(16)),
};

function fixture(name: string, escape: EscapeSpec): ReplayFixture {
  const template =
    `<html><body><a href="javascript:fetch('/analytics', {method:'post',` +
    `body:'/post%3fpostId%3d1%26q%3d__REFLECT__'}).finally(_ => window.location = '/')">` +
    `Back to Blog</a></body></html>`;
  return {
    name,
    request: { query: "postId=1&q=refval123", host: `${name}.jstrap.example.com`, path: "/post" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

async function finding(replay: ReplayFixture) {
  const { body } = await runFixture(replay);
  return body.find((param) => param.name === "q");
}

describe("trapped javascript: URL values", () => {
  test("parens blocked: the paren-free chars are probed and the trap recorded", async () => {
    const found = required(await finding(fixture("lab", LAB_ENCODE)));
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("JavaScript URI");
    expect(found.severity).toBe("critical");
    expect(found.jsTrap).toBe("'");
    expect(found.aggressive).toEqual(expect.arrayContaining(["'", "=", ">", "{", "}", ",", "+"]));
    expect(found.aggressive).not.toContain("(");
  });

  test("parens arrive: no paren-free probe is needed", async () => {
    const found = required(await finding(fixture("parens", WITH_PARENS)));
    expect(found.jsTrap).toBe("'");
    expect(found.aggressive).toEqual(expect.arrayContaining(["'", "("]));
    expect(found.aggressive).not.toContain(">");
  });

  test("parens and arrow chars blocked: the trap is recorded without them", async () => {
    const found = required(await finding(fixture("noarrow", NO_ARROW)));
    expect(found.jsTrap).toBe("'");
    expect(found.aggressive).not.toContain(">");
    expect(found.aggressive).not.toContain("{");
  });
});

describe("the layer of an encoded form", () => {
  // The server drops a literal ";", decodes %u escapes, then percent-encodes the URL: %u003B
  // comes back as %3b, which the browser decodes in the javascript: URL.
  const DECODES_PERCENT_U: EscapeSpec = {
    custom: (value) =>
      labEncode(
        value
          .replace(/;/g, "")
          .replace(/%u([0-9a-f]{4})/gi, (_match, hex: string) =>
            String.fromCharCode(parseInt(hex, 16)),
          ),
      ),
  };

  test("a form the server decoded is not reported as decoded by the browser", async () => {
    const found = await finding(fixture("percent-u", DECODES_PERCENT_U));
    const percentU = found?.variants?.[";"]?.find(
      (variant: { via: string }) => variant.via === "percent-u",
    );
    expect(percentU).toEqual({ form: "%u003B", via: "percent-u", layer: "server" });
  });
});
