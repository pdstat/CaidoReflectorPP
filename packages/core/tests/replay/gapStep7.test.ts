import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { gadgetFor } from "#analysis/gadgets";
import { testEngine } from "#fakes/engine";

// Step 7 of docs/reflection-gap-plan.md: server-side template injection (Q7), end-to-end.
// Each fixture's `custom` transform plays a template engine over the injected value.
function fixture(
  name: string,
  escape: EscapeSpec,
  probeCode?: (v: string) => number,
): ReplayFixture {
  const template = "<html><body><p>Hello __REFLECT__</p></body></html>";
  return {
    name,
    request: { query: "q=refval123", host: `${name}.step7.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    probeCode,
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

function esc(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Replaces "<open> a*b <close>" with the product, as an engine evaluating that syntax would.
function evaluate(open: string, close: string): (v: string) => string {
  const pattern = new RegExp(`${esc(open)}\\s*(\\d+)\\*(\\d+)\\s*${esc(close)}`, "g");
  return (value) =>
    value.replace(pattern, (_match, left: string, right: string) =>
      String(Number(left) * Number(right)),
    );
}

function autoescape(value: string) {
  return value.replace(/[<>"'&]/g, (char) => `&#${String(char.charCodeAt(0))};`);
}

async function ssti(replay: ReplayFixture) {
  const { ssti: found } = await runFixture(replay);
  return found.find((param) => param.name === "q");
}

afterEach(() => {
  testEngine.setOptions({ extendedProbes: true });
});

describe("evaluated arithmetic", () => {
  test("{{ }} evaluated behind HTML autoescape is critical Jinja2-family SSTI", async () => {
    const jinja = evaluate("{{", "}}");
    const finding = required(
      await ssti(fixture("jinja", { custom: (value) => autoescape(jinja(value)) })),
    );
    expect(finding.confirmed).toBe(true);
    expect(finding.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
    expect(finding.severity).toBe("critical");
    expect(finding.aggressive).toEqual(["{{", "}}"]);
    expect(finding.evidence).toMatch(/Hello .*(?<!\d)\d{7,8}(?!\d)/);
  });

  test("a reflection the body scan cannot confirm still gets the template probe", async () => {
    const jinja = evaluate("{{", "}}");
    const replay = fixture("stripped", {
      custom: (value) => jinja(value).replace(/[^a-z0-9]/gi, ""),
    });
    const { body, ssti: found } = await runFixture(replay);
    // The page declares no charset: that gadget is not the finding under test.
    expect(body.filter((param) => !/charset/i.test(param.context))).toEqual([]);
    expect(found[0]?.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
  });

  test("an engine evaluating ${} and #{} is named by ${}", async () => {
    const dollar = evaluate("${", "}");
    const hash = evaluate("#{", "}");
    const finding = required(
      await ssti(fixture("freemarker", { custom: (value) => hash(dollar(value)) })),
    );
    expect(finding.context).toBe("Server-Side Template Injection (${ }, FreeMarker/Mako/EL)");
  });

  test("only [[${ }]] evaluated is Thymeleaf", async () => {
    const finding = required(await ssti(fixture("thymeleaf", { custom: evaluate("[[${", "}]]") })));
    expect(finding.context).toBe("Server-Side Template Injection ([[${ }]], Thymeleaf)");
  });

  test("<%= %> is ERB/EJS", async () => {
    const finding = required(await ssti(fixture("erb", { custom: evaluate("<%=", "%>") })));
    expect(finding.context).toBe("Server-Side Template Injection (<%= %>, ERB/EJS)");
  });

  test("@( ) is Razor", async () => {
    const finding = required(await ssti(fixture("razor", { custom: evaluate("@(", ")") })));
    expect(finding.context).toBe("Server-Side Template Injection (@( ), Razor)");
  });

  test("a plain reflection gives no SSTI finding", async () => {
    expect(await ssti(fixture("plain", { default: "raw" }))).toBeUndefined();
  });

  test("Extended probes off sends no template probe", async () => {
    testEngine.setOptions({ extendedProbes: false });
    const finding = await ssti(fixture("off", { custom: evaluate("{{", "}}") }));
    expect(finding).toBeUndefined();
  });
});

describe("errors split the polyglot", () => {
  test("an engine rejecting <% still evaluates ${} on its own probe", async () => {
    const dollar = evaluate("${", "}");
    function mako(value: string) {
      return value.includes("<%") ? "mako.exceptions.SyntaxException" : dollar(value);
    }
    const finding = required(
      await ssti(fixture("mako", { custom: mako }, (value) => (value.includes("<%") ? 500 : 200))),
    );
    expect(finding.context).toBe("Server-Side Template Injection (${ }, FreeMarker/Mako/EL)");
    expect(finding.severity).toBe("critical");
  });

  test("an engine error with no product is a low template-error gadget", async () => {
    function handlebars(value: string) {
      return /\{\{\d+\*/.test(value)
        ? "Parse error on line 1:\n{{12*34}}\n--^\nExpecting 'ID', got 'INVALID'"
        : value;
    }
    const finding = required(
      await ssti(
        fixture("handlebars", { custom: handlebars }, (value) =>
          /\{\{\d+\*/.test(value) ? 500 : 200,
        ),
      ),
    );
    expect(finding.context).toBe("Template Error (Handlebars)");
    expect(finding.severity).toBe("low");
    expect(finding.aggressive).toEqual(["{{", "}}"]);
    expect(gadgetFor(finding)).toBe("template-error");
  });

  test("a 5xx on some syntaxes but not others is a template-error gadget", async () => {
    const finding = required(
      await ssti(
        fixture("crash-some", { default: "raw" }, (value) => (value.includes("{{") ? 500 : 200)),
      ),
    );
    expect(finding.context).toBe("Template Error (HTTP 5xx on {{ }})");
    expect(gadgetFor(finding)).toBe("template-error");
  });

  test.each([502, 503, 504])(
    "a %i on some syntaxes is a gateway or rate limit, not a template",
    async (code) => {
      const finding = await ssti(
        fixture(`unavailable-${String(code)}`, { default: "raw" }, (value) =>
          /\$\{|#\{|@\(/.test(value) ? code : 200,
        ),
      );
      expect(finding).toBeUndefined();
    },
  );

  test("a 5xx on every syntax is not a template signal", async () => {
    const finding = await ssti(
      fixture("crash-all", { default: "raw" }, (value) => (/[{<@[]/.test(value) ? 500 : 200)),
    );
    expect(finding).toBeUndefined();
  });
});

describe("header reflections", () => {
  test("a value evaluated into a response header is found too", async () => {
    const jinja = evaluate("{{", "}}");
    const replay: ReplayFixture = {
      name: "header",
      request: { query: "q=refval123", host: "header.step7.example.com", path: "/p" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html", "X-Greeting": "Hello refval123" },
        body: "<html><body>static</body></html>",
      },
      reflection: {
        source: "URL",
        param: "q",
        headerTemplates: { "X-Greeting": "Hello __REFLECT__" },
        escape: { custom: jinja },
      },
    };
    const found = required(await ssti(replay));
    expect(found.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
    expect(found.evidence).toMatch(/Hello @\(.*z\d{7,8}z/);
  });
});
