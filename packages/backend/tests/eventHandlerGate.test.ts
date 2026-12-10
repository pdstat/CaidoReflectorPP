import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

const QUOTED = `<html><body><button onclick="doSomething('__REFLECT__')">x</button></body></html>`;
const UNQUOTED = `<html><body><button onclick=doSomething('__REFLECT__')>x</button></body></html>`;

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

describe("event handler nested-string gate", () => {
  test("a value that can close its string is confirmed", async () => {
    const out = await found("open", QUOTED, {});
    expect(out.some((p: any) => p.confirmed)).toBe(true);
  });

  test("with the quotes stripped, the chars that survive are trapped in the string", async () => {
    const out = await found("stripped", QUOTED, { custom: (v) => v.replace(/['"<>]/g, "") });
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });

  test("the attribute's own quote closes the attribute even inside the string", async () => {
    const out = await found("attrquote", QUOTED, { custom: (v) => v.replace(/['<>]/g, "") });
    expect(out.find((p: any) => p.confirmed)?.aggressive).toContain('"');
  });

  test("a space closes an unquoted handler attribute even inside the string", async () => {
    const out = await found("unquoted", UNQUOTED, { custom: (v) => v.replace(/['"<>]/g, "") });
    expect(out.find((p: any) => p.confirmed)?.aggressive).toContain(" ");
  });

  test("with the quotes, space and > stripped, an unquoted handler's string is sealed", async () => {
    const out = await found("unquotedsealed", UNQUOTED, { custom: (v) => v.replace(/['"<> ]/g, "") });
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });
});
