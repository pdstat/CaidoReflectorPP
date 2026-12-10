import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

describe("event handler nested-string gate", () => {
  const template = `<html><body><button onclick="doSomething('__REFLECT__')">x</button></body></html>`;
  const found = (name: string, escape: EscapeSpec) => runFixture({
    name,
    request: { host: `${name}.nested.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200, headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((r) => r.body);

  test("a value that can close its string is confirmed", async () => {
    const out = await found("open", {});
    expect(out.some((p: any) => p.confirmed)).toBe(true);
  });

  test("with the quotes stripped, the chars that survive are trapped in the string", async () => {
    const out = await found("stripped", { custom: (v) => v.replace(/['"<>]/g, "") });
    expect(out.some((p: any) => p.confirmed)).toBe(false);
  });
});
