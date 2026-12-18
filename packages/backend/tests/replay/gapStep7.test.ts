import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { gadgetFor } from "#analysis/gadgets";
import { configStore } from "#stores/configStore";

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

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Replaces "<open> a*b <close>" with the product, as an engine evaluating that syntax would.
function evaluate(open: string, close: string): (v: string) => string {
  const re = new RegExp(`${esc(open)}\\s*(\\d+)\\*(\\d+)\\s*${esc(close)}`, "g");
  return (v) => v.replace(re, (_m, a: string, b: string) => String(Number(a) * Number(b)));
}

const autoescape = (v: string) => v.replace(/[<>"'&]/g, (c) => `&#${c.charCodeAt(0)};`);

async function ssti(f: ReplayFixture) {
  const { ssti: found } = await runFixture(f);
  return found.find((p) => p.name === "q");
}

afterEach(() => configStore.set("extendedProbes", true));

describe("evaluated arithmetic", () => {
  test("{{ }} evaluated behind HTML autoescape is critical Jinja2-family SSTI", async () => {
    const jinja = evaluate("{{", "}}");
    const f = required(await ssti(fixture("jinja", { custom: (v) => autoescape(jinja(v)) })));
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
    expect(f.severity).toBe("critical");
    expect(f.aggressive).toEqual(["{{", "}}"]);
    expect(f.evidence).toMatch(/Hello .*(?<!\d)\d{7,8}(?!\d)/);
  });

  test("a reflection the body scan cannot confirm still gets the template probe", async () => {
    const jinja = evaluate("{{", "}}");
    const f = fixture("stripped", { custom: (v) => jinja(v).replace(/[^a-z0-9]/gi, "") });
    const { body, ssti: found } = await runFixture(f);
    // The page declares no charset: that gadget is not the finding under test.
    expect(body.filter((p) => !/charset/i.test(p.context))).toEqual([]);
    expect(found[0]?.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
  });

  test("an engine evaluating ${} and #{} is named by ${}", async () => {
    const dollar = evaluate("${", "}");
    const hash = evaluate("#{", "}");
    const f = required(await ssti(fixture("freemarker", { custom: (v) => hash(dollar(v)) })));
    expect(f.context).toBe("Server-Side Template Injection (${ }, FreeMarker/Mako/EL)");
  });

  test("only [[${ }]] evaluated is Thymeleaf", async () => {
    const f = required(await ssti(fixture("thymeleaf", { custom: evaluate("[[${", "}]]") })));
    expect(f.context).toBe("Server-Side Template Injection ([[${ }]], Thymeleaf)");
  });

  test("<%= %> is ERB/EJS", async () => {
    const f = required(await ssti(fixture("erb", { custom: evaluate("<%=", "%>") })));
    expect(f.context).toBe("Server-Side Template Injection (<%= %>, ERB/EJS)");
  });

  test("@( ) is Razor", async () => {
    const f = required(await ssti(fixture("razor", { custom: evaluate("@(", ")") })));
    expect(f.context).toBe("Server-Side Template Injection (@( ), Razor)");
  });

  test("a plain reflection gives no SSTI finding", async () => {
    expect(await ssti(fixture("plain", { default: "raw" }))).toBeUndefined();
  });

  test("Extended probes off sends no template probe", async () => {
    configStore.set("extendedProbes", false);
    const f = await ssti(fixture("off", { custom: evaluate("{{", "}}") }));
    expect(f).toBeUndefined();
  });
});

describe("errors split the polyglot", () => {
  test("an engine rejecting <% still evaluates ${} on its own probe", async () => {
    const dollar = evaluate("${", "}");
    const mako = (v: string) => (v.includes("<%") ? "mako.exceptions.SyntaxException" : dollar(v));
    const f = required(
      await ssti(fixture("mako", { custom: mako }, (v) => (v.includes("<%") ? 500 : 200))),
    );
    expect(f.context).toBe("Server-Side Template Injection (${ }, FreeMarker/Mako/EL)");
    expect(f.severity).toBe("critical");
  });

  test("an engine error with no product is a low template-error gadget", async () => {
    const handlebars = (v: string) =>
      /\{\{\d+\*/.test(v)
        ? "Parse error on line 1:\n{{12*34}}\n--^\nExpecting 'ID', got 'INVALID'"
        : v;
    const f = required(
      await ssti(
        fixture("handlebars", { custom: handlebars }, (v) => (/\{\{\d+\*/.test(v) ? 500 : 200)),
      ),
    );
    expect(f.context).toBe("Template Error (Handlebars)");
    expect(f.severity).toBe("low");
    expect(f.aggressive).toEqual(["{{", "}}"]);
    expect(gadgetFor(f)).toBe("template-error");
  });

  test("a 5xx on some syntaxes but not others is a template-error gadget", async () => {
    const f = required(
      await ssti(fixture("crash-some", { default: "raw" }, (v) => (v.includes("{{") ? 500 : 200))),
    );
    expect(f.context).toBe("Template Error (HTTP 5xx on {{ }})");
    expect(gadgetFor(f)).toBe("template-error");
  });

  test.each([502, 503, 504])(
    "a %i on some syntaxes is a gateway or rate limit, not a template",
    async (code) => {
      const f = await ssti(
        fixture(`unavailable-${code}`, { default: "raw" }, (v) =>
          /\$\{|#\{|@\(/.test(v) ? code : 200,
        ),
      );
      expect(f).toBeUndefined();
    },
  );

  test("a 5xx on every syntax is not a template signal", async () => {
    const f = await ssti(
      fixture("crash-all", { default: "raw" }, (v) => (/[{<@[]/.test(v) ? 500 : 200)),
    );
    expect(f).toBeUndefined();
  });
});

describe("header reflections", () => {
  test("a value evaluated into a response header is found too", async () => {
    const jinja = evaluate("{{", "}}");
    const f: ReplayFixture = {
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
    const found = required(await ssti(f));
    expect(found.context).toBe("Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)");
    expect(found.evidence).toMatch(/Hello @\(.*z\d{7,8}z/);
  });
});
