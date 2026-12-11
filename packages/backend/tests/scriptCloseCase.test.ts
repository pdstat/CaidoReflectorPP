import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import { generateReport } from "../src/analysis/reporting.js";
const firstVia = (f: any, ch: string): string | undefined => f?.variants?.[ch]?.[0]?.via;

// The HTML parser ends a script on "</SCRIPT>" as well as "</script>": an escaper that only
// matches the lowercase sequence still lets the value out of the script.
function found(name: string, escape: EscapeSpec): Promise<any[]> {
  const template = `<script>var a="__REFLECT__";</script>`;
  return runFixture({
    name,
    request: { host: `${name}.close.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200, headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((r) => r.body);
}

const json = (v: string): string => JSON.stringify(v).slice(1, -1);
const confirmed = (out: any[]): any => out.find((p: any) => p.confirmed);

describe("script-close probe", () => {
  test("a lowercase-only </script escape leaves < live, as </SCRIPT>", async () => {
    const out = await found("lower", { custom: (v) => json(v).replace(/<\/script/g, "<\\/script") });
    const f = confirmed(out);
    expect(f?.aggressive).toContain("<");
    expect(f.variants["<"]).toEqual([{ form: "</SCRIPT>", via: "script-close-uppercase", layer: "server" }]);
    const report = generateReport(f);
    expect(report).toContain("| `<` | `</SCRIPT>` | script-close-uppercase | server |");
    expect(report).toContain("</SCRIPT><svg onload=alert(1)>");
  });

  test("a case-insensitive </script escape drops <", async () => {
    const out = await found("anycase", { custom: (v) => json(v).replace(/<\/(script)/gi, "<\\/$1") });
    expect(confirmed(out)?.aggressive ?? []).not.toContain("<");
  });

  test("a raw </script> keeps < with no case note", async () => {
    const out = await found("raw", { custom: json });
    const f = confirmed(out);
    expect(f?.aggressive).toContain("<");
    expect(firstVia(f, "<")).toBeUndefined();
  });
});
