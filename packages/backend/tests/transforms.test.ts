import { alternatesFor, takesAlternates } from "../src/analysis/transforms.js";
import { generateReport, buildStructuredDataBlock } from "../src/analysis/reporting.js";
import { ConfigStore } from "../src/stores/configStore.js";
import { runFixture, type ReplayFixture } from "./replay/replayHarness.js";
import { unescape as lenientUnescape } from "node:querystring";

describe("alternatesFor", () => {
  test("< in every form, as sent on the wire", () => {
    expect(Object.fromEntries(alternatesFor("<").map((a) => [a.via, a.wire]))).toEqual({
      "fullwidth-nfkc": "%EF%BC%9C",
      "overlong-utf8": "%C0%BC",
      "percent-u": "%u003C",
      "double-url": "%253C",
      "html-entity": "%26%2360%3B",
      "js-hex": "%5Cx3c",
      "js-unicode": "%5Cu003c",
      "html-entity-named": "%26lt%3B",
    });
  });

  test("a char with no named entity has no named form", () => {
    expect(alternatesFor("(").map((a) => a.via)).not.toContain("html-entity-named");
  });

  test.each([[" "], ["\n"], [""], ["</"], ["é"]])("%j has none", (ch) => {
    expect(alternatesFor(ch)).toEqual([]);
  });

  test("only values URL-decoded once take them", () => {
    expect(takesAlternates({ source: "URL" })).toBe(true);
    expect(takesAlternates({ source: "Body" })).toBe(true);
    expect(takesAlternates({ source: "Header" })).toBe(false);
    expect(takesAlternates({ source: "Cookie" })).toBe(false);
  });
});

// A server that drops a raw "<" and ">", then transforms what is left.
function fixture(name: string, transform: (v: string) => string, source: "URL" | "Header" = "URL"): ReplayFixture {
  const template = "<html><body><p>Result: __REFLECT__</p></body></html>";
  return {
    name,
    request: source === "URL"
      ? { host: `${name}.step10.example.com`, path: "/p", query: "q=hello1234" }
      : { host: `${name}.step10.example.com`, path: "/p", headers: { "X-Debug-Token": "hello1234" } },
    baseline: { code: 200, headers: { "Content-Type": "text/html" }, body: template.replace("__REFLECT__", "hello1234") },
    reflection: {
      source, param: source === "URL" ? "q" : "X-Debug-Token", bodyTemplate: template,
      escape: { map: { "<": "drop", ">": "drop" }, custom: transform },
    },
  };
}

async function finding(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body[0];
}

const decodeEntities = (v: string) => v.replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(+n)).replace(/&lt;/g, "<");

describe("second pass through the body scan", () => {
  afterEach(() => ConfigStore.setExtendedProbes(true));

  test.each([
    ["nfkc", (v: string) => v.normalize("NFKC"), "fullwidth-nfkc"],
    ["double", (v: string) => lenientUnescape(v), "double-url"],
    ["entity", decodeEntities, "html-entity"],
    ["jshex", (v: string) => v.replace(/\\x([0-9a-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16))), "js-hex"],
    ["overlong", (v: string) => v.replace(/��/g, "<"), "overlong-utf8"],
  ])("a server that turns %s back into < is high, via that form", async (name, transform, via) => {
    const f = await finding(fixture(name, transform));
    expect(f?.confirmed).toBe(true);
    expect(f!.aggressive).toContain("<");
    expect(f!.severity).toBe("high");
    expect(f!.via?.["<"]).toBe(via);
  });

  // "{{" still arrives raw (a template-delimiter gadget); "<" must not.
  test("a server that turns nothing back gets no <", async () => {
    const f = await finding(fixture("none", (v) => v));
    expect(f?.aggressive ?? []).not.toContain("<");
    expect(f?.via).toBeUndefined();
  });

  test("with Extended probes off no alternate is tried", async () => {
    ConfigStore.setExtendedProbes(false);
    const f = await finding(fixture("off", (v) => v.normalize("NFKC")));
    expect(f?.aggressive ?? []).not.toContain("<");
    expect(f?.via).toBeUndefined();
  });

  test("a request-header value takes no alternates", async () => {
    ConfigStore.setCheckRequestHeaderReflections(true);
    const sent: string[] = [];
    const f = fixture("hdr", (v) => { sent.push(v); return v.normalize("NFKC"); }, "Header");
    const { body } = await runFixture(f);
    expect(body.find((p) => p.source === "Header")?.via).toBeUndefined();
    expect(sent.some((v) => v.includes("%EF%BC%9C"))).toBe(false);
  });

  test("a char that already arrives raw is not tried in other forms", async () => {
    const sent: string[] = [];
    const f = fixture("raw", (v) => v);
    f.reflection.escape = { default: "raw", custom: (v) => { sent.push(v); return v; } };
    expect((await finding(f))?.aggressive).toContain("<");
    expect(sent.some((v) => v.includes("＜"))).toBe(false);
  });

  test("the report and REFLECTOR_DATA say which form got through", async () => {
    const f = (await finding(fixture("report", (v) => v.normalize("NFKC"))))!;
    expect(generateReport(f)).toContain("`<` (as fullwidth-nfkc)");
    expect(buildStructuredDataBlock([f])).toContain('"via":{"<":"fullwidth-nfkc"}');
  });
});
