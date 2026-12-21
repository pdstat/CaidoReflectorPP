import {
  alternateInjection,
  alternatesFor,
  alternateText,
  takesAlternates,
} from "#analysis/transforms";
import { generateReport, buildStructuredDataBlock } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { AnalyzedReflectedParameter, ReflectedParameter, RequestParameter } from "#core/types";
import { runFixture, type ReplayFixture } from "./replay/replayHarness.js";
import { unescape as lenientUnescape } from "node:querystring";
function firstVia(finding: ReflectedParameter | undefined, char: string): string | undefined {
  return finding?.variants?.[char]?.[0]?.via;
}

function injectedForms(source: RequestParameter["source"]): Record<string, string | undefined> {
  return Object.fromEntries(
    alternatesFor("<").map((alternate) => [
      alternate.via,
      alternateInjection({ source }, alternate),
    ]),
  );
}

describe("alternatesFor", () => {
  test("< in every form, in catalogue order, as the application sees it", () => {
    expect(
      alternatesFor("<").map((alternate) => [alternate.via, alternate.value ?? alternate.wire]),
    ).toEqual([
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
    const wire = Object.fromEntries(
      alternatesFor("<").map((alternate) => [alternate.via, alternate.wire]),
    );
    expect(wire).toMatchObject({
      "double-url": "%253C",
      "html-entity": "%26%2360%3B",
      "js-hex": "%5Cx3c",
    });
  });

  test("only the forms with no terminator are flagged", () => {
    expect(
      alternatesFor("<")
        .filter((alternate) => alternate.unterminated)
        .map((alternate) => alternate.via),
    ).toEqual([
      "html-entity-named-nosemi",
      "html-entity-nosemi",
      "html-entity-hex-nosemi",
      "js-octal",
    ]);
  });

  test("a char with no named entity has no named form", () => {
    expect(alternatesFor("~").map((alternate) => alternate.via)).not.toContain("html-entity-named");
  });

  test("a named entity with no legacy form has no ;-less spelling", () => {
    expect(alternatesFor("'").map((alternate) => alternate.via)).not.toContain(
      "html-entity-named-nosemi",
    );
  });

  test("a three-digit octal code has one octal form", () => {
    expect(
      alternatesFor("\\")
        .filter((alternate) => alternate.via.startsWith("js-octal"))
        .map((alternate) => alternate.value),
    ).toEqual(["\\134"]);
  });

  test("a space also goes as + and as an ideographic space", () => {
    const forms = Object.fromEntries(
      alternatesFor(" ").map((alternate) => [alternate.via, alternate.value ?? alternate.wire]),
    );
    expect(forms).toMatchObject({ plus: "+", "fullwidth-nfkc": "\u3000", "html-entity": "&#32;" });
  });

  test("a line break has no fullwidth form but the others", () => {
    const forms = Object.fromEntries(
      alternatesFor("\n").map((alternate) => [alternate.via, alternate.value ?? alternate.wire]),
    );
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

  test.each([[""], ["</"], ["é"], ["\u0001"]])("%j has none", (char) => {
    expect(alternatesFor(char)).toEqual([]);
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
    expect(injectedForms("Cookie")).toMatchObject({
      "html-entity-named": "%26lt%3B",
      "overlong-utf8": "%C0%BC",
    });
    expect(injectedForms("Path")).toMatchObject({
      "html-entity-named": "&lt;",
      "double-url": "%3C",
      "overlong-utf8": undefined,
    });
  });

  test("a JSON-carried value gets the decoded form; wire-only forms are skipped", () => {
    expect(injectedForms("URL")["html-entity-named"]).toBe("%26lt%3B");
    expect(injectedForms("UrlJson")).toMatchObject({
      "fullwidth-nfkc": "\uFF1C",
      "overlong-utf8": undefined,
      "percent-u": "%u003C",
      "double-url": "%3C",
      "html-entity": "&#60;",
      "js-hex": "\\x3c",
    });
    expect(Object.values(injectedForms("Header")).every((form) => form === undefined)).toBe(true);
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

async function finding(
  fixtureCase: ReplayFixture,
): Promise<AnalyzedReflectedParameter | undefined> {
  const { body } = await runFixture(fixtureCase);
  return body[0];
}

async function definiteFinding(replay: ReplayFixture): Promise<AnalyzedReflectedParameter> {
  const found = await finding(replay);
  if (found === undefined) {
    throw new Error(`fixture ${replay.name} produced no body finding`);
  }
  return found;
}

function decodeEntities(value: string) {
  return value
    .replace(/&#(\d+);/g, (match, code: string) => String.fromCharCode(+code))
    .replace(/&lt;/g, "<");
}

describe("second pass through the body scan", () => {
  afterEach(() => {
    testEngine.setOptions({ extendedProbes: true });
  });

  test.each([
    ["nfkc", (value: string) => value.normalize("NFKC"), "fullwidth-nfkc"],
    ["double", (value: string) => lenientUnescape(value), "double-url"],
    ["entity", decodeEntities, "html-entity"],
    [
      "jshex",
      (value: string) =>
        value.replace(/\\x([0-9a-f]{2})/g, (match, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        ),
      "js-hex",
    ],
    ["overlong", (value: string) => value.replace(/��/g, "<"), "overlong-utf8"],
  ])("a server that turns %s back into < is high, via that form", async (name, transform, via) => {
    const result = await finding(fixture(name, transform));
    expect(result?.confirmed).toBe(true);
    expect(result?.aggressive).toContain("<");
    expect(result?.severity).toBe("high");
    expect(firstVia(result, "<")).toBe(via);
  });

  // "{{" still arrives raw (a template-delimiter gadget); "<" must not.
  test("a server that turns nothing back gets no <", async () => {
    const result = await finding(fixture("none", (value) => value));
    expect(result?.aggressive ?? []).not.toContain("<");
    expect(result?.variants).toBeUndefined();
  });

  test("with Extended probes off no alternate is tried", async () => {
    testEngine.setOptions({ extendedProbes: false });
    const result = await finding(fixture("off", (value) => value.normalize("NFKC")));
    expect(result?.aggressive ?? []).not.toContain("<");
    expect(result?.variants).toBeUndefined();
  });

  test("a request-header value takes no alternates", async () => {
    testEngine.setOptions({ checkRequestHeaderReflections: true });
    const sent: string[] = [];
    const fixtureCase = fixture(
      "hdr",
      (value) => {
        sent.push(value);
        return value.normalize("NFKC");
      },
      "Header",
    );
    const { body } = await runFixture(fixtureCase);
    expect(body.find((finding) => finding.source === "Header")?.variants).toBeUndefined();
    expect(sent.some((value) => value.includes("%EF%BC%9C"))).toBe(false);
  });

  test("a char that already arrives raw is not tried in other forms", async () => {
    const sent: string[] = [];
    const fixtureCase = fixture("raw", (value) => value);
    fixtureCase.reflection.escape = {
      default: "raw",
      custom: (value) => {
        sent.push(value);
        return value;
      },
    };
    expect((await finding(fixtureCase))?.aggressive).toContain("<");
    expect(sent.some((value) => value.includes("＜"))).toBe(false);
  });

  // KDP report shape: a raw tag start is refused, entities are decoded before output.
  test("a JSON body value whose entities are decoded is high, via an entity", async () => {
    const template = "<html><body><td>__REFLECT__</td></body></html>";
    const result = await finding({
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
    expect(result?.confirmed).toBe(true);
    expect(result?.aggressive).toContain("<");
    expect(result?.severity).toBe("high");
    expect(firstVia(result, "<")).toMatch(/^html-entity/);
  });

  // KDP report shape over a query param: "<" then a letter gets {"exception":true} for the
  // whole value, so the batch carrying "<" reflects nothing until its chars go alone.
  test("a value refused whole for one char is probed char by char, then via an entity", async () => {
    const template = "<html><body><td>__REFLECT__</td></body></html>";
    const result = await finding({
      name: "refused",
      request: { host: "refused.step10.example.com", path: "/p", query: "q=hello1234" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: template.replace("__REFLECT__", "hello1234"),
      },
      probeBody: (value) => (/<[a-z]/i.test(value) ? '{"exception":true}' : undefined),
      reflection: {
        source: "URL",
        param: "q",
        bodyTemplate: template,
        escape: { custom: decodeEntities },
      },
    });
    expect(result?.confirmed).toBe(true);
    expect(result?.aggressive).toEqual(expect.arrayContaining(["<", "'", '"']));
    expect(result?.severity).toBe("high");
    expect(firstVia(result, "<")).toMatch(/^html-entity/);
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
      probeBody: (value) => {
        sent.push(value);
        return "<html><body>nothing</body></html>";
      },
      reflection: { source: "URL", param: "q", bodyTemplate: template },
    });
    expect(sent.filter((value) => /^[a-z0-9]{8}$/.test(value))).toHaveLength(1);
    expect(sent.filter((value) => /^[a-z0-9]{5}<[a-z0-9]{5}$/.test(value))).toHaveLength(0);
  });

  test("the report's test payload writes < in the form that got through", async () => {
    const finding = await definiteFinding(fixture("payload", decodeEntities));
    expect(generateReport(finding)).toContain("Test: `&#60;img src=x onerror=alert(1)&#62;`");
  });

  test("the report and REFLECTOR_DATA say which form got through", async () => {
    const finding = await definiteFinding(fixture("report", (value) => value.normalize("NFKC")));
    const report = generateReport(finding);
    expect(report).toContain("**Encodings that got through:**");
    expect(report).toContain("| `<` | `\uFF1C` | fullwidth-nfkc | server |");
    expect(buildStructuredDataBlock([finding])).toContain(
      '"variants":{"<":[{"form":"\uFF1C","via":"fullwidth-nfkc","layer":"server"}],' +
        '">":[{"form":"\uFF1E","via":"fullwidth-nfkc","layer":"server"}]}',
    );
  });
});
