import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";

// A value trapped in a quoted string of the JS a javascript: URL runs, end-to-end. Modelled on
// the PortSwigger lab "Reflected XSS in a JavaScript URL with some characters blocked": the
// page writes the URL percent-encoded into fetch(..., {body:'...'}), strips parens and
// backticks, and turns a space into "+". The browser percent-decodes the URL, so "%27" ends
// the string.
function labEncode(v: string): string {
  return v
    .replace(/[()`]/g, "")
    .replace(/ /g, "+")
    .replace(/[?&=;<>'#%]/g, (c) => "%" + c.charCodeAt(0).toString(16));
}
const LAB_ENCODE: EscapeSpec = { custom: labEncode };
const WITH_PARENS: EscapeSpec = {
  custom: (v) =>
    v.replace(/ /g, "+").replace(/[?&=;<>'#%"]/g, (c) => "%" + c.charCodeAt(0).toString(16)),
};
const NO_ARROW: EscapeSpec = {
  custom: (v) =>
    v
      .replace(/[()`>{}]/g, "")
      .replace(/ /g, "+")
      .replace(/[?&=;<'#%"]/g, (c) => "%" + c.charCodeAt(0).toString(16)),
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

async function finding(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "q");
}

describe("trapped javascript: URL values", () => {
  test("parens blocked: the paren-free chars are probed and the trap recorded", async () => {
    const f = required(await finding(fixture("lab", LAB_ENCODE)));
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("JavaScript URI");
    expect(f.severity).toBe("critical");
    expect(f.jsTrap).toBe("'");
    expect(f.aggressive).toEqual(expect.arrayContaining(["'", "=", ">", "{", "}", ",", "+"]));
    expect(f.aggressive).not.toContain("(");
  });

  test("parens arrive: no paren-free probe is needed", async () => {
    const f = required(await finding(fixture("parens", WITH_PARENS)));
    expect(f.jsTrap).toBe("'");
    expect(f.aggressive).toEqual(expect.arrayContaining(["'", "("]));
    expect(f.aggressive).not.toContain(">");
  });

  test("parens and arrow chars blocked: the trap is recorded without them", async () => {
    const f = required(await finding(fixture("noarrow", NO_ARROW)));
    expect(f.jsTrap).toBe("'");
    expect(f.aggressive).not.toContain(">");
    expect(f.aggressive).not.toContain("{");
  });
});

describe("the layer of an encoded form", () => {
  // The server drops a literal ";", decodes %u escapes, then percent-encodes the URL: %u003B
  // comes back as %3b, which the browser decodes in the javascript: URL.
  const DECODES_PERCENT_U: EscapeSpec = {
    custom: (v) =>
      labEncode(
        v
          .replace(/;/g, "")
          .replace(/%u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))),
      ),
  };

  test("a form the server decoded is not reported as decoded by the browser", async () => {
    const f = await finding(fixture("percent-u", DECODES_PERCENT_U));
    const percentU = f?.variants?.[";"]?.find((v: { via: string }) => v.via === "percent-u");
    expect(percentU).toEqual({ form: "%u003B", via: "percent-u", layer: "server" });
  });
});
