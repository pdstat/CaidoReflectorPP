import { createScan } from "#core/scan";
import {
  buildSstiProbe,
  checkSsti,
  evaluatedSyntax,
  sstiLabel,
  templateErrorEngine,
  TEMPLATE_SYNTAXES,
} from "#analysis/ssti";
import { CONTEXT, toCanonical } from "#analysis/contextMap";
import { classifySeverity } from "#analysis/scoring";
import { gadgetFor } from "#analysis/gadgets";
import { testEngine } from "#fakes/engine";
import type { Exchange } from "#core/http";
import type { RequestParameter } from "#core/types";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

const ALL = TEMPLATE_SYNTAXES.map((_syntax, i) => i);

// A fixed sequence, so every factor is the same and products would collide without the bump.
function fixed() {
  return 0.5;
}

describe("buildSstiProbe", () => {
  test("one expression per syntax, Razor first, separated by a letter", () => {
    const probe = buildSstiProbe(ALL, fixed);
    expect(probe.value).toBe(
      "@(5505*5500)z{{5500*5500}}z${5501*5500}z<%= 5502*5500 %>z#{5503*5500}z[[${5504*5500}]]",
    );
  });

  test("products are unique even when the factors repeat", () => {
    const probe = buildSstiProbe(ALL, fixed);
    expect(new Set(probe.products.values()).size).toBe(ALL.length);
    expect(probe.products.get(0)).toBe(String(5500 * 5500));
  });

  test("a single-syntax probe carries only that expression", () => {
    const probe = buildSstiProbe([2], fixed);
    expect(probe.value).toBe("<%= 5500*5500 %>");
    expect([...probe.products.keys()]).toEqual([2]);
  });
});

describe("evaluatedSyntax", () => {
  const probe = buildSstiProbe(ALL, fixed);
  function product(i: number) {
    return probe.products.get(i) as string;
  }

  test("finds the product of the syntax the server evaluated", () => {
    expect(evaluatedSyntax(probe, `Hello ${product(3)}!`, "Hello x")).toBe(3);
  });

  test("the first syntax in priority order wins", () => {
    expect(evaluatedSyntax(probe, `${product(4)} ${product(1)}`, "")).toBe(1);
  });

  test("a product already in the baseline is not evidence", () => {
    expect(evaluatedSyntax(probe, `id=${product(0)}`, `id=${product(0)}`)).toBeUndefined();
  });

  test("a product inside a longer number is not a match", () => {
    expect(evaluatedSyntax(probe, `9${product(0)}1`, "")).toBeUndefined();
  });

  test("a product at the start or end of the body is a match", () => {
    expect(evaluatedSyntax(probe, product(0), "")).toBe(0);
    expect(evaluatedSyntax(probe, `x ${product(0)}`, "")).toBe(0);
  });

  test("a later standalone occurrence matches after one inside a longer number", () => {
    expect(evaluatedSyntax(probe, `9${product(0)} ${product(0)}`, "")).toBe(0);
  });
});

describe("templateErrorEngine", () => {
  test("names the engine from its error text", () => {
    expect(templateErrorEngine("jinja2.exceptions.TemplateSyntaxError: unexpected '*'", "")).toBe(
      "Jinja2",
    );
    expect(templateErrorEngine("FreeMarker template error (DEBUG mode)", "")).toBe("FreeMarker");
    expect(templateErrorEngine("Liquid syntax error: Unknown tag", "")).toBe("Liquid");
  });

  test.each([
    ["jinja2.exceptions.UndefinedError", "Jinja2"],
    ["UndefinedError: 'x' is undefined", "Jinja2"],
    ["Twig_Error_Syntax", "Twig"],
    ["Twig\\Error\\SyntaxError", "Twig"],
    ["Template render error: (unknown path)", "Nunjucks"],
    ["freemarker.core.ParseException", "FreeMarker"],
    ["mako.exceptions.SyntaxException", "Mako"],
    ["mako.runtime.Undefined", "Mako"],
    ["org.thymeleaf.exceptions", "Thymeleaf"],
    ["org.apache.velocity.exception.ParseErrorException", "Velocity"],
    ["javax.el.ELException", "EL"],
    ["jakarta.el.PropertyNotFoundException", "EL"],
    ["ActionView::Template::Error", "ERB"],
    ["(erb):1: syntax error", "ERB"],
    ["SyntaxError: ejs:3", "EJS"],
    ["Parse error on line 1:\n{{a*b}}\n--^\nExpecting 'ID'", "Handlebars"],
    ["SmartyCompilerException", "Smarty"],
    ['Syntax error in template "string:x"', "Smarty"],
    ["Liquid error: undefined", "Liquid"],
    ["tornado.template.ParseError", "Tornado"],
    ["RazorEngine.Templating.TemplateCompilationException", "Razor"],
    ["Microsoft.AspNetCore.Razor.Language", "Razor"],
    ["template: page:1: unexpected", "Go template"],
  ])("names %j as %s", (text, engine) => {
    expect(templateErrorEngine(text, "")).toBe(engine);
  });

  test("an error already in the baseline is not new", () => {
    const err = "org.thymeleaf.exceptions.TemplateProcessingException";
    expect(templateErrorEngine(err, err)).toBeUndefined();
  });

  test("a generic SQL syntax error is not a template error", () => {
    expect(
      templateErrorEngine("You have an error in your SQL syntax near '{{'", ""),
    ).toBeUndefined();
  });
});

describe("labels", () => {
  test("an SSTI label is the ssti context, critical", () => {
    const label = sstiLabel(0);
    expect(label).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
    expect(toCanonical(label)).toBe(CONTEXT.SSTI);
    expect(classifySeverity({ confirmed: true, context: label, allowedChars: ["{{", "}}"] })).toBe(
      "critical",
    );
  });

  test("a template error is a low template-error gadget", () => {
    const context = "Template Error (HTTP 5xx on {{ }})";
    expect(toCanonical(context)).toBe(CONTEXT.SSTI);
    const severity = classifySeverity({ confirmed: true, context, allowedChars: ["{{", "}}"] });
    expect(severity).toBe("low");
    expect(gadgetFor({ name: "q", matches: [[0, 0]], context, severity, confirmed: true })).toBe(
      "template-error",
    );
  });

  test("the CSTI delimiter label stays CSTI", () => {
    expect(toCanonical("Template Delimiters (no framework scope)")).toBe(CONTEXT.CSTI);
  });
});

describe("checkSsti", () => {
  test("probes each param once, and again after the scan that probed it is aborted", async () => {
    testEngine.setOptions({ extendedProbes: true });
    const response = fakeResponse({ body: "" });
    const request = fakeRequest({ url: "http://ssti.test/abort?q=1" });
    let sends = 0;
    const sdk = fakeScanSdk((): Promise<Exchange> => {
      sends++;
      return Promise.resolve(fakeExchange(response));
    });
    const { scan } = sdk;
    const params: RequestParameter[] = [
      { key: "q", value: "1", source: "URL", method: "GET", code: 200 },
    ];
    await checkSsti(request, response, sdk, params);
    expect(sends).toBe(1);
    await checkSsti(request, response, sdk, params);
    expect(sends).toBe(1);
    scan.abort("test");
    await checkSsti(request, response, { ...sdk, scan: createScan(2, 0, () => undefined) }, params);
    expect(sends).toBe(2);
  });
});
