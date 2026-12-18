import type { AnalyzedReflectedParameter } from "#core/types";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

const QUOTED = `<html><body><button onclick="doSomething('__REFLECT__')">x</button></body></html>`;
const UNQUOTED = `<html><body><button onclick=doSomething('__REFLECT__')>x</button></body></html>`;
const ARROW = `<html><body><button onclick="items.forEach(i => track('__REFLECT__'))">x</button></body></html>`;

function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
function entities(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
// PHP htmlspecialchars(ENT_QUOTES): the JS engine runs the decoded value, where &#039; is '.
function htmlspecialchars(value: string): string {
  return entities(value).replace(/'/g, "&#039;");
}
const HTMLSPECIALCHARS: EscapeSpec = { custom: htmlspecialchars };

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

function charsOf(out: AnalyzedReflectedParameter[]): string[] | undefined {
  return out.find((param) => param.confirmed)?.aggressive;
}

describe("event handler nested-string gate", () => {
  test("a value that can close its string is confirmed", async () => {
    const out = await found("open", QUOTED, {});
    expect(out.some((param) => param.confirmed)).toBe(true);
  });

  test("with the quotes and & stripped, the chars that survive are trapped in the string", async () => {
    const out = await found("stripped", QUOTED, strip(/['"<>&]/g));
    expect(out.some((param) => param.confirmed)).toBe(false);
  });

  test("the attribute's own quote closes the attribute even inside the string", async () => {
    const out = await found("attrquote", QUOTED, strip(/['<>]/g));
    expect(charsOf(out)).toContain('"');
  });

  test("a space closes an unquoted handler attribute even inside the string", async () => {
    const out = await found("unquoted", UNQUOTED, strip(/['"<>]/g));
    expect(charsOf(out)).toContain(" ");
  });

  test("a > closes an unquoted handler attribute even inside the string", async () => {
    const out = await found("unquotedgt", UNQUOTED, strip(/['" &]/g));
    expect(charsOf(out)).toContain(">");
  });

  test("with the quotes, space, & and > stripped, an unquoted handler's string is sealed", async () => {
    const out = await found("unquotedsealed", UNQUOTED, strip(/['"<> &]/g));
    expect(out.some((param) => param.confirmed)).toBe(false);
  });

  test("a lone < does not end an unquoted handler attribute", async () => {
    const out = await found("unquotedlt", UNQUOTED, strip(/['"> &]/g));
    expect(out.some((param) => param.confirmed)).toBe(false);
  });

  test("a raw & survives the gate: &#39 decodes to the string's quote", async () => {
    const out = await found("amp", QUOTED, strip(/['"<>]/g));
    expect(charsOf(out)).toContain("&");
  });

  test("an entity-encoded string quote is live in the handler's JS", async () => {
    const out = await found("htmlspecialchars", QUOTED, HTMLSPECIALCHARS);
    expect(charsOf(out)).toContain("'");
  });

  test("an entity-encoded attribute quote cannot close the attribute", async () => {
    const out = await found("encodedattrquote", QUOTED, {
      custom: (value) => entities(value.replace(/'/g, "")).replace(/&amp;/g, ""),
    });
    expect(out.some((param) => param.confirmed)).toBe(false);
  });

  test("a > in the handler's own JS does not end the handler early", async () => {
    const out = await found("arrow", ARROW, strip(/['<>]/g));
    expect(charsOf(out)).toContain('"');
  });

  test("a raw > in a quoted handler's string is not a breakout", async () => {
    const out = await found("quotedgt", QUOTED, strip(/['"&]/g));
    expect(out.some((param) => param.confirmed)).toBe(false);
  });
});

// The handler's own JS string is delimited by an entity: the JS engine runs the decoded value.
const QUOT_DELIMITED = `<html><body><button onclick="show(&quot;__REFLECT__&quot;)">x</button></body></html>`;
const APOS_DELIMITED = `<html><body><button onclick='show(&#39;__REFLECT__&#39;)'>x</button></body></html>`;

describe("event handler string delimited by an entity", () => {
  test('an encoded " closes a &quot;-delimited string and is reported', async () => {
    const out = await found("quotdelim", QUOT_DELIMITED, HTMLSPECIALCHARS);
    expect(charsOf(out)).toContain('"');
  });

  test("with \" stripped, a ' cannot end a &quot;-delimited string: not confirmed", async () => {
    const out = await found("quotdelimsealed", QUOT_DELIMITED, {
      custom: (value) => htmlspecialchars(value.replace(/"/g, "")),
    });
    expect(out.some((param) => param.confirmed)).toBe(false);
  });

  test("an encoded ' closes a &#39;-delimited string in a '-quoted attribute", async () => {
    const out = await found("aposdelim", APOS_DELIMITED, HTMLSPECIALCHARS);
    expect(charsOf(out)).toContain("'");
  });

  test("an encoded attribute quote in code position stays inert", async () => {
    const codePage = `<html><body><button onclick="run(__REFLECT__)">x</button></body></html>`;
    const out = await found("codeattrquote", codePage, {
      custom: (value) => entities(value.replace(/['();\\\s]/g, "")),
    });
    expect(charsOf(out) ?? []).not.toContain('"');
  });
});
