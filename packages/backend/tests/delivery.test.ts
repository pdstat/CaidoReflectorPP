import { applyRequestHeaderDelivery } from "#analysis/delivery";
import { gadgetFor, selectReportable } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import type { AnalyzedReflectedParameter } from "#core/types";

function finding(over: Partial<AnalyzedReflectedParameter>): AnalyzedReflectedParameter {
  return {
    name: "header:Referer",
    source: "Header",
    matches: [[1, 2]],
    context: "html",
    confirmed: true,
    severity: "high",
    aggressive: ["<", ">"],
    ...over,
  };
}

// The one finding delivery returns for `f`.
function deliveredOne(input: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  const [delivered] = applyRequestHeaderDelivery([input]);
  if (!delivered) {
    throw new Error("applyRequestHeaderDelivery returned no finding");
  }
  return delivered;
}

describe("Referer", () => {
  test("chars a browser percent-encodes are dropped and the finding re-scored", () => {
    const p = deliveredOne(finding({ aggressive: ["<", ">", '"'] }));
    expect(p.aggressive).toBeUndefined();
    expect(p.severity).toBe("low");
  });

  test("a backtick arrives raw, so a template literal breakout stays critical", () => {
    const p = deliveredOne(
      finding({
        context: "JS Template Literal",
        severity: "critical",
        aggressive: ["`", "<", "/"],
      }),
    );
    expect(p.aggressive).toEqual(["`", "/"]);
    expect(p.severity).toBe("critical");
  });

  test("a single quote arrives raw in the path, so a single-quoted string breakout stays critical", () => {
    const p = deliveredOne(
      finding({
        context: "Script String (')",
        severity: "critical",
        aggressive: ["'", "<", ";"],
      }),
    );
    expect(p.aggressive).toEqual(["'", ";"]);
    expect(p.severity).toBe("critical");
  });

  test("a javascript: scheme never arrives in a Referer", () => {
    const p = deliveredOne(
      finding({
        context: "Script String into URL Sink (location)",
        severity: "critical",
        aggressive: ["javascript:"],
      }),
    );
    expect(p.severity).toBe("low");
  });

  test("re-scoring never raises a capped severity", () => {
    const p = deliveredOne(
      finding({
        context: "JS Template Literal",
        severity: "medium",
        aggressive: ["`", "<"],
      }),
    );
    expect(p.severity).toBe("medium");
  });

  test("nothing dropped leaves the finding as it is", () => {
    const f = finding({ aggressive: ["(", ")"] });
    expect(applyRequestHeaderDelivery([f])[0]).toBe(f);
  });
});

describe("other request headers", () => {
  test("a User-Agent finding above low is capped as a header-source gadget", () => {
    const p = deliveredOne(finding({ name: "header:User-Agent", severity: "critical" }));
    expect(p.severity).toBe("low");
    expect(gadgetFor(p)).toBe("header-source");
    expect(selectReportable([p], { logLow: false, logGadgets: true })).toHaveLength(1);
  });

  test("the gadget survives a context that has its own low gadget", () => {
    const p = deliveredOne(
      finding({
        name: "header:X-Forwarded-For",
        context: "Script Data Block",
        severity: "critical",
      }),
    );
    expect(gadgetFor(p)).toBe("header-source");
  });

  test("a low finding stays as it is", () => {
    const f = finding({ name: "header:User-Agent", severity: "low" });
    expect(applyRequestHeaderDelivery([f])[0]).toBe(f);
  });

  test("server-side template injection is exempt: the attacker sends that request", () => {
    const f = finding({
      name: "header:User-Agent",
      context: "Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)",
      severity: "critical",
    });
    expect(applyRequestHeaderDelivery([f])[0]).toBe(f);
  });

  test("Origin is scored as it stands", () => {
    const f = finding({
      name: "header:Origin",
      context: "Response Header",
      severity: "critical",
      headers: ["Access-Control-Allow-Origin"],
    });
    expect(applyRequestHeaderDelivery([f])[0]).toBe(f);
  });

  test("URL and cookie sources are untouched", () => {
    const f = finding({ name: "q", source: "URL", severity: "critical" });
    expect(applyRequestHeaderDelivery([f])[0]).toBe(f);
  });

  test("the report says the header is not sent by a victim's browser", () => {
    const p = deliveredOne(finding({ name: "header:User-Agent", severity: "high" }));
    expect(generateReport(p)).toContain(
      "A victim's browser does not send a chosen value in this request header",
    );
  });
});
