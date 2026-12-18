import type { AnalyzedReflectedParameter } from "#core/types";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import { generateReport } from "#analysis/reporting";
function firstVia(
  finding: AnalyzedReflectedParameter | undefined,
  char: string,
): string | undefined {
  return finding?.variants?.[char]?.[0]?.via;
}

// The HTML parser ends a script on "</SCRIPT>" as well as "</script>": an escaper that only
// matches the lowercase sequence still lets the value out of the script.
function found(name: string, escape: EscapeSpec): Promise<AnalyzedReflectedParameter[]> {
  const template = `<script>var a="__REFLECT__";</script>`;
  return runFixture({
    name,
    request: { host: `${name}.close.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((response) => response.body);
}

function json(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
function confirmed(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined {
  return out.find((finding) => finding.confirmed);
}

function confirmedOrFail(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter {
  const finding = confirmed(out);
  if (!finding) {
    throw new Error("expected a confirmed finding");
  }
  return finding;
}

describe("script-close probe", () => {
  test("a lowercase-only </script escape leaves < live, as </SCRIPT>", async () => {
    const out = await found("lower", {
      custom: (value) => json(value).replace(/<\/script/g, "<\\/script"),
    });
    const finding = confirmedOrFail(out);
    expect(finding.aggressive).toContain("<");
    expect(finding.variants?.["<"]).toEqual([
      { form: "</SCRIPT>", via: "script-close-uppercase", layer: "server" },
    ]);
    const report = generateReport(finding);
    expect(report).toContain("| `<` | `</SCRIPT>` | script-close-uppercase | server |");
    expect(report).toContain("</SCRIPT><svg onload=alert(1)>");
  });

  // Audit 2026-12-11 (barker-social userLang): only the exact "</script>" tag is encoded, in
  // any case; "</script >" still ends the script.
  test("an exact-tag escape of </script> in any case leaves < live, as </script >", async () => {
    const out = await found("exacttag", {
      custom: (value) => value.replace(/"/g, "&quot;").replace(/<\/script>/gi, "&lt;/script&gt;"),
    });
    const finding = confirmedOrFail(out);
    expect(finding.aggressive).toContain("<");
    expect(finding.variants?.["<"]).toEqual([
      { form: "</script >", via: "script-close-space", layer: "server" },
    ]);
    expect(finding.severity).toBe("critical");
    const report = generateReport(finding);
    expect(report).toContain("| `<` | `</script >` | script-close-space | server |");
    expect(report).toContain("</script ><svg onload=alert(1)>");
  });

  test('an escape of </script> and "</script " still leaves </script/>', async () => {
    const out = await found("slashonly", {
      custom: (value) => json(value).replace(/<\/script([> ])/gi, "<\\/script$1"),
    });
    const finding = confirmed(out);
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBe("script-close-slash");
  });

  test("a case-insensitive </script escape drops <", async () => {
    const out = await found("anycase", {
      custom: (value) => json(value).replace(/<\/(script)/gi, "<\\/$1"),
    });
    expect(confirmed(out)?.aggressive ?? []).not.toContain("<");
  });

  test("a raw </script> keeps < with no case note", async () => {
    const out = await found("raw", { custom: json });
    const finding = confirmed(out);
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBeUndefined();
  });
});
