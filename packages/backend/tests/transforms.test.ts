import {
  alternateInjection,
  alternatesFor,
  alternateText,
  takesAlternates,
} from "#analysis/transforms";
import { generateReport, buildStructuredDataBlock } from "#analysis/reporting";
import { configStore } from "#stores/configStore";
import type { AnalyzedReflectedParameter, ReflectedParameter } from "#core/types";
import { runFixture, type ReplayFixture } from "./replay/replayHarness.js";
import { unescape as lenientUnescape } from "node:querystring";
const firstVia = (f: ReflectedParameter | undefined, ch: string): string | undefined =>
  f?.variants?.[ch]?.[0]?.via;

describe("alternatesFor", () => {
  test("< in every form, in catalogue order, as the application sees it", () => {
    expect(alternatesFor("<").map((a) => [a.via, a.value ?? a.wire])).toEqual([
      ["double-url", "%3C"],
      ["triple-url", "%253C"],
      ["fullwidth-nfkc", "\uFF1C"],
      ["html-entity", "&#60;"],
      ["html-entity-named", "&lt;"],
      ["html-entity-named-nosemi", "&lt"],
      ["html-entity-padded", "&#0060;"],
      ["html-entity-nosemi", "&#60"],
      ["html-entity-hex", "&#x3c;"],
      ["html-entity-hex-upper", "&#X3C;"],
      ["html-entity-hex-padded", "&#x003c;"],
      ["html-entity-hex-nosemi", "&#x3c"],
      ["html-entity-percent", "&#37;3C"],
      ["js-hex", "\\x3c"],
      ["js-unicode", "\\u003c"],
      ["js-unicode-braced", "\\u{3c}"],
      ["js-octal", "\\74"],
      ["js-octal3", "\\074"],
      ["css-escape", "\\3c "],
      ["percent-u", "%u003C"],
      ["overlong-utf8", "%C0%BC"],
    ]);
  });

  test("forms go on the wire URL-encoded once", () => {
    const wire = Object.fromEntries(alternatesFor("<").map((a) => [a.via, a.wire]));
    expect(wire).toMatchObject({
      "double-url": "%253C",
      "html-entity": "%26%2360%3B",
      "js-hex": "%5Cx3c",
    });
  });

  test("only the forms with no terminator are flagged", () => {
    expect(
      alternatesFor("<")
        .filter((a) => a.unterminated)
        .map((a) => a.via),
    ).toEqual([
      "html-entity-named-nosemi",
      "html-entity-nosemi",
      "html-entity-hex-nosemi",
      "js-octal",
    ]);
  });

  test("a char with no named entity has no named form", () => {
    expect(alternatesFor("~").map((a) => a.via)).not.toContain("html-entity-named");
  });

  test("a named entity with no legacy form has no ;-less spelling", () => {
    expect(alternatesFor("'").map((a) => a.via)).not.toContain("html-entity-named-nosemi");
  });

  test("a three-digit octal code has one octal form", () => {
    expect(
      alternatesFor("\\")
        .filter((a) => a.via.startsWith("js-octal"))
        .map((a) => a.value),
    ).toEqual(["\\134"]);
  });

  test("a space also goes as + and as an ideographic space", () => {
    const forms = Object.fromEntries(alternatesFor(" ").map((a) => [a.via, a.value ?? a.wire]));
    expect(forms).toMatchObject({ plus: "+", "fullwidth-nfkc": "\u3000", "html-entity": "&#32;" });
  });

  test("a line break has no fullwidth form but the others", () => {
    const forms = Object.fromEntries(alternatesFor("\n").map((a) => [a.via, a.value ?? a.wire]));
    expect(forms).not.toHaveProperty("fullwidth-nfkc");
    expect(forms).toMatchObject({
      "double-url": "%0A",
      "html-entity-named": "&NewLine;",
      "js-octal": "\\12",
    });
  });

  test("a form is written as its decoded value, else its wire bytes", () => {
    expect(alternateText("<", "html-entity-named")).toBe("&lt;");
    expect(alternateText("<", "overlong-utf8")).toBe("%C0%BC");
    expect(alternateText("<", "</SCRIPT>")).toBeUndefined();
  });

  test.each([[""], ["</"], ["é"], ["\u0001"]])("%j has none", (ch) => {
    expect(alternatesFor(ch)).toEqual([]);
  });

  test("values URL-decoded once, carried in JSON, or in a cookie or path segment take them", () => {
    expect(takesAlternates({ source: "URL" })).toBe(true);
    expect(takesAlternates({ source: "Body" })).toBe(true);
    expect(takesAlternates({ source: "UrlJson" })).toBe(true);
    expect(takesAlternates({ source: "BodyJsonRaw" })).toBe(true);
    expect(takesAlternates({ source: "Cookie" })).toBe(true);
    expect(takesAlternates({ source: "Path" })).toBe(true);
    expect(takesAlternates({ source: "Header" })).toBe(false);
    expect(takesAlternates({ source: "RawUrl" })).toBe(false);
    expect(takesAlternates({ source: "UrlB64" })).toBe(false);
  });

  test("a cookie gets the wire form; a path segment the decoded one, wire-only forms skipped", () => {
    const forms = (source: "Cookie" | "Path") =>
      Object.fromEntries(alternatesFor("<").map((a) => [a.via, alternateInjection({ source }, a)]));
    expect(forms("Cookie")).toMatchObject({
      "html-entity-named": "%26lt%3B",
      "overlong-utf8": "%C0%BC",
    });
    expect(forms("Path")).toMatchObject({
      "html-entity-named": "&lt;",
      "double-url": "%3C",
      "overlong-utf8": undefined,
    });
  });

  test("a JSON-carried value gets the decoded form; wire-only forms are skipped", () => {
    const forms = (source: "URL" | "UrlJson" | "Header") =>
      Object.fromEntries(alternatesFor("<").map((a) => [a.via, alternateInjection({ source }, a)]));
    expect(forms("URL")["html-entity-named"]).toBe("%26lt%3B");
    expect(forms("UrlJson")).toMatchObject({
      "fullwidth-nfkc": "\uFF1C",
      "overlong-utf8": undefined,
      "percent-u": "%u003C",
      "double-url": "%3C",
      "html-entity": "&#60;",
      "js-hex": "\\x3c",
    });
    expect(Object.values(forms("Header")).every((f) => f === undefined)).toBe(true);
  });
});

// A server that drops a raw "<" and ">", then transforms what is left.
function fixture(
  name: string,
  transform: (v: string) => string,
  source: "URL" | "Header" = "URL",
): ReplayFixture {
  const template = "<html><body><p>Result: __REFLECT__</p></body></html>";
  return {
    name,
    request:
      source === "URL"
        ? { host: `${name}.step10.example.com`, path: "/p", query: "q=hello1234" }
        : {
            host: `${name}.step10.example.com`,
            path: "/p",
            headers: { "X-Debug-Token": "hello1234" },
          },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace("__REFLECT__", "hello1234"),
    },
    reflection: {
      source,
      param: source === "URL" ? "q" : "X-Debug-Token",
      bodyTemplate: template,
      escape: { map: { "<": "drop", ">": "drop" }, custom: transform },
    },
  };
}

async function finding(f: ReplayFixture): Promise<AnalyzedReflectedParameter | undefined> {
  const { body } = await runFixture(f);
  return body[0];
}

async function definiteFinding(replay: ReplayFixture): Promise<AnalyzedReflectedParameter> {
  const found = await finding(replay);
  if (found === undefined) {
    throw new Error(`fixture ${replay.name} produced no body finding`);
  }
  return found;
}

const decodeEntities = (v: string) =>
  v.replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(+n)).replace(/&lt;/g, "<");

describe("second pass through the body scan", () => {
  afterEach(() => configStore.set("extendedProbes", true));

  test.each([
    ["nfkc", (v: string) => v.normalize("NFKC"), "fullwidth-nfkc"],
    ["double", (v: string) => lenientUnescape(v), "double-url"],
    ["entity", decodeEntities, "html-entity"],
    [
      "jshex",
      (v: string) =>
        v.replace(/\\x([0-9a-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
      "js-hex",
    ],
    ["overlong", (v: string) => v.replace(/��/g, "<"), "overlong-utf8"],
  ])("a server that turns %s back into < is high, via that form", async (name, transform, via) => {
    const f = await finding(fixture(name, transform));
    expect(f?.confirmed).toBe(true);
    expect(f?.aggressive).toContain("<");
    expect(f?.severity).toBe("high");
    expect(firstVia(f, "<")).toBe(via);
  });

  // "{{" still arrives raw (a template-delimiter gadget); "<" must not.
  test("a server that turns nothing back gets no <", async () => {
    const f = await finding(fixture("none", (v) => v));
    expect(f?.aggressive ?? []).not.toContain("<");
    expect(f?.variants).toBeUndefined();
  });

  test("with Extended probes off no alternate is tried", async () => {
    configStore.set("extendedProbes", false);
    const f = await finding(fixture("off", (v) => v.normalize("NFKC")));
    expect(f?.aggressive ?? []).not.toContain("<");
    expect(f?.variants).toBeUndefined();
  });

  test("a request-header value takes no alternates", async () => {
    configStore.setCheckRequestHeaderReflections(true);
    const sent: string[] = [];
    const f = fixture(
      "hdr",
      (v) => {
        sent.push(v);
        return v.normalize("NFKC");
      },
      "Header",
    );
    const { body } = await runFixture(f);
    expect(body.find((p) => p.source === "Header")?.variants).toBeUndefined();
    expect(sent.some((v) => v.includes("%EF%BC%9C"))).toBe(false);
  });

  test("a char that already arrives raw is not tried in other forms", async () => {
    const sent: string[] = [];
    const f = fixture("raw", (v) => v);
    f.reflection.escape = {
      default: "raw",
      custom: (v) => {
        sent.push(v);
        return v;
      },
    };
    expect((await finding(f))?.aggressive).toContain("<");
    expect(sent.some((v) => v.includes("＜"))).toBe(false);
  });

  // KDP report shape: a raw tag start is refused, entities are decoded before output.
  test("a JSON body value whose entities are decoded is high, via an entity", async () => {
    const template = "<html><body><td>__REFLECT__</td></body></html>";
    const f = await finding({
      name: "jsonentity",
      request: {
        host: "jsonentity.step10.example.com",
        path: "/p",
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ t: [{ id: "hello1234" }] }),
      },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: template.replace("__REFLECT__", "hello1234"),
      },
      reflection: {
        source: "BodyJsonRaw",
        param: "id",
        jsonPath: ["t", "0", "id"],
        bodyTemplate: template,
        escape: { map: { "<": "drop", ">": "drop" }, custom: decodeEntities },
      },
    });
    expect(f?.confirmed).toBe(true);
    expect(f?.aggressive).toContain("<");
    expect(f?.severity).toBe("high");
    expect(firstVia(f, "<")).toMatch(/^html-entity/);
  });

  // KDP report shape over a query param: "<" then a letter gets {"exception":true} for the
  // whole value, so the batch carrying "<" reflects nothing until its chars go alone.
  test("a value refused whole for one char is probed char by char, then via an entity", async () => {
    const template = "<html><body><td>__REFLECT__</td></body></html>";
    const f = await finding({
      name: "refused",
      request: { host: "refused.step10.example.com", path: "/p", query: "q=hello1234" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: template.replace("__REFLECT__", "hello1234"),
      },
      probeBody: (v) => (/<[a-z]/i.test(v) ? '{"exception":true}' : undefined),
      reflection: {
        source: "URL",
        param: "q",
        bodyTemplate: template,
        escape: { custom: decodeEntities },
      },
    });
    expect(f?.confirmed).toBe(true);
    expect(f?.aggressive).toEqual(expect.arrayContaining(["<", "'", '"']));
    expect(f?.severity).toBe("high");
    expect(firstVia(f, "<")).toMatch(/^html-entity/);
  });

  test("a value no probe reflects gets one plain check, not a probe per char", async () => {
    const sent: string[] = [];
    const template = "<html><body><td>__REFLECT__</td></body></html>";
    await runFixture({
      name: "silent",
      request: { host: "silent.step10.example.com", path: "/p", query: "q=hello1234" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: template.replace("__REFLECT__", "hello1234"),
      },
      probeBody: (v) => {
        sent.push(v);
        return "<html><body>nothing</body></html>";
      },
      reflection: { source: "URL", param: "q", bodyTemplate: template },
    });
    expect(sent.filter((v) => /^[a-z0-9]{8}$/.test(v))).toHaveLength(1);
    expect(sent.filter((v) => /^[a-z0-9]{5}<[a-z0-9]{5}$/.test(v))).toHaveLength(0);
  });

  test("the report's test payload writes < in the form that got through", async () => {
    const f = await definiteFinding(fixture("payload", decodeEntities));
    expect(generateReport(f)).toContain("Test: `&#60;img src=x onerror=alert(1)&#62;`");
  });

  test("the report and REFLECTOR_DATA say which form got through", async () => {
    const f = await definiteFinding(fixture("report", (v) => v.normalize("NFKC")));
    const report = generateReport(f);
    expect(report).toContain("**Encodings that got through:**");
    expect(report).toContain("| `<` | `\uFF1C` | fullwidth-nfkc | server |");
    expect(buildStructuredDataBlock([f])).toContain(
      '"variants":{"<":[{"form":"\uFF1C","via":"fullwidth-nfkc","layer":"server"}],' +
        '">":[{"form":"\uFF1E","via":"fullwidth-nfkc","layer":"server"}]}',
    );
  });
});
