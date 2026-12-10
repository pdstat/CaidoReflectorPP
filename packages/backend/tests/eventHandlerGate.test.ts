import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

const QUOTED = `<html><body><button onclick="doSomething('__REFLECT__')">x</button></body></html>`;
const UNQUOTED = `<html><body><button onclick=doSomething('__REFLECT__')>x</button></body></html>`;
const ARROW = `<html><body><button onclick="items.forEach(i => track('__REFLECT__'))">x</button></body></html>`;

const strip = (re: RegExp): EscapeSpec => ({ custom: (v) => v.replace(re, "") });
const entities = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// PHP htmlspecialchars(ENT_QUOTES): the JS engine runs the decoded value, where &#039; is '.
const HTMLSPECIALCHARS: EscapeSpec = { custom: (v) => entities(v).replace(/'/g, "&#039;") };

function found(name: string, template: string, escape: EscapeSpec): Promise<any[]> {
  return runFixture({
    name,
    request: { host: `${name}.nested.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200, headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((r) => r.body);
}

const charsOf = (out: any[]): string[] | undefined => out.find((p: any) => p.confirmed)?.aggressive;

describe("event handler nested-string gate", () => {
  test("a value that can close its string is confirmed", async () => {
    const out = await found("open", QUOTED, {});
    expect(out.some((p: any) => p.confirmed)).toBe(true);
  });

  test("with the quotes and & stripped, the chars that survive are trapped in the string", async () => {
    const out = await found("stripped", QUOTED, strip(/['"<>&]/g));
    expect(out.some((p: any) => p.confirmed)).toBe(false);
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
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });

  test("a lone < does not end an unquoted handler attribute", async () => {
    const out = await found("unquotedlt", UNQUOTED, strip(/['"> &]/g));
    expect(out.some((p: any) => p.confirmed)).toBe(false);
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
    const out = await found("encodedattrquote", QUOTED, { custom: (v) => entities(v.replace(/'/g, "")).replace(/&amp;/g, "") });
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });

  test("a > in the handler's own JS does not end the handler early", async () => {
    const out = await found("arrow", ARROW, strip(/['<>]/g));
    expect(charsOf(out)).toContain('"');
  });

  test("a raw > in a quoted handler's string is not a breakout", async () => {
    const out = await found("quotedgt", QUOTED, strip(/['"&]/g));
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });
});
