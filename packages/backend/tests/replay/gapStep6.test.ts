import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { gadgetFor } from "#analysis/gadgets";

// Step 6 of docs/reflection-gap-plan.md: client-side template injection (Q6), templating
// script types (Q8) and the Knockout/Bootstrap data attributes (Q21), end-to-end.
function fixture(name: string, template: string, escape: EscapeSpec = ENCODED): ReplayFixture {
  return {
    name,
    request: { query: "q=refval123", host: `${name}.step6.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

async function finding(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "q");
}

// Quotes and angle brackets HTML-encoded: no tag or attribute breakout.
const ENCODED: EscapeSpec = {
  default: "raw",
  map: { '"': "htmlentity", "'": "htmlentity", "<": "htmlentity", ">": "htmlentity" },
};
// Braces encoded as well: the DOM still holds "{{" once the entities are decoded.
const BRACES_ENCODED: EscapeSpec = {
  custom: (v) => v.replace(/[{}"'<>]/g, (c) => `&#${c.charCodeAt(0)};`),
};
// Inside a script block only "</" is neutralised.
const NO_CLOSE: EscapeSpec = { custom: (v) => v.replace(/<\//g, "<\\/") };

const page = (body: string, head = "") => `<html><head>${head}</head><body>${body}</body></html>`;

describe("interpolation", () => {
  test("{{ }} in HTML text inside ng-app is critical AngularJS template injection", async () => {
    const f = required(
      await finding(
        fixture("ng-text", `<html><body ng-app><p>Hello __REFLECT__</p></body></html>`),
      ),
    );
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("Client-Side Template Injection (AngularJS)");
    expect(f.severity).toBe("critical");
    expect(f.aggressive).toEqual(["{{", "}}"]);
  });

  test("entity-encoded braces still reach AngularJS as {{ }}", async () => {
    const f = required(
      await finding(
        fixture(
          "ng-enc",
          `<html><body ng-app><p>Hello __REFLECT__</p></body></html>`,
          BRACES_ENCODED,
        ),
      ),
    );
    expect(f.context).toBe("Client-Side Template Injection (AngularJS)");
  });

  test("an attribute value inside ng-app is interpolated too", async () => {
    const f = required(
      await finding(
        fixture(
          "ng-attr",
          `<html><body><div data-ng-app=""><input value="__REFLECT__"></div></body></html>`,
        ),
      ),
    );
    expect(f.context).toBe("Client-Side Template Injection (AngularJS)");
  });

  test("petite-vue v-scope interpolates text", async () => {
    const f = required(
      await finding(fixture("pvue", page(`<div v-scope><p>__REFLECT__</p></div>`))),
    );
    expect(f.context).toBe("Client-Side Template Injection (petite-vue)");
  });

  test("ng-non-bindable switches interpolation off: a delimiter gadget", async () => {
    const f = required(
      await finding(
        fixture("ng-nb", `<html><body ng-app><p ng-non-bindable>__REFLECT__</p></body></html>`),
      ),
    );
    expect(f.context).toBe("Template Delimiters (no framework scope)");
    expect(f.severity).toBe("low");
    expect(gadgetFor(f)).toBe("template-delimiter");
  });

  test("{{ }} in text with no framework scope is a delimiter gadget", async () => {
    const f = required(await finding(fixture("noscope", page(`<p>Results for __REFLECT__</p>`))));
    expect(f.context).toBe("Template Delimiters (no framework scope)");
  });

  test("{{ }} in an attribute with no framework scope is not reported", async () => {
    const f = await finding(fixture("noscope-attr", page(`<input value="__REFLECT__">`)));
    expect(f?.context ?? "").not.toMatch(/Template|Directive|Data Attribute/);
  });

  test("a real tag breakout outranks a delimiter gadget", async () => {
    const f = required(
      await finding(fixture("raw-html", page(`<p>__REFLECT__</p>`), { default: "raw" })),
    );
    expect(f.context).not.toMatch(/Template|Delimiter/);
    expect(f.severity).toBe("high");
  });
});

describe("directives", () => {
  test("ng-click inside ng-app with ( arriving is critical", async () => {
    const f = required(
      await finding(
        fixture(
          "ng-click",
          `<html><body ng-app><button ng-click="__REFLECT__">go</button></body></html>`,
        ),
      ),
    );
    expect(f.context).toBe("Framework Directive (ng-click, AngularJS)");
    expect(f.severity).toBe("critical");
  });

  test("ng-click without ng-app is a library-data-attr gadget", async () => {
    const f = required(
      await finding(fixture("ng-click-off", page(`<button ng-click="__REFLECT__">go</button>`))),
    );
    expect(f.context).toBe("Library Data Attribute (ng-click)");
    expect(gadgetFor(f)).toBe("library-data-attr");
  });

  test("Alpine x-on:click inside x-data is critical", async () => {
    const f = required(
      await finding(
        fixture(
          "alpine",
          page(`<div x-data="{}"><button x-on:click="__REFLECT__">go</button></div>`),
        ),
      ),
    );
    expect(f.context).toBe("Framework Directive (x-on:click, Alpine)");
  });

  test("Knockout data-bind is critical when knockout is loaded", async () => {
    const f = required(
      await finding(
        fixture(
          "ko",
          page(
            `<span data-bind="__REFLECT__"></span>`,
            `<script src="/js/knockout-3.5.1.js"></script>`,
          ),
        ),
      ),
    );
    expect(f.context).toBe("Framework Directive (data-bind, Knockout)");
    expect(f.severity).toBe("critical");
  });

  test("data-bind without knockout is a gadget", async () => {
    const f = required(
      await finding(fixture("ko-off", page(`<span data-bind="__REFLECT__"></span>`))),
    );
    expect(f.context).toBe("Library Data Attribute (data-bind)");
  });
});

describe("Bootstrap data attributes", () => {
  test("data-content rendered as HTML with < arriving is high", async () => {
    const f = required(
      await finding(
        fixture(
          "bs-html",
          page(`<a data-toggle="popover" data-html="true" data-content="__REFLECT__">i</a>`),
        ),
      ),
    );
    expect(f.context).toBe("Bootstrap HTML Data Attribute (data-content)");
    expect(f.severity).toBe("high");
  });

  test("data-bs-content without data-bs-html is a gadget", async () => {
    const f = required(
      await finding(
        fixture("bs-text", page(`<a data-bs-toggle="popover" data-bs-content="__REFLECT__">i</a>`)),
      ),
    );
    expect(f.context).toBe("Library Data Attribute (data-bs-content)");
    expect(gadgetFor(f)).toBe("library-data-attr");
  });
});

describe("templating script types", () => {
  test("a Vue x-template on a page that loads Vue is critical", async () => {
    const f = required(
      await finding(
        fixture(
          "vue-xt",
          page(
            `<script type="text/x-template" id="t">hi __REFLECT__</script>`,
            `<script src="https://unpkg.com/vue@3/dist/vue.global.js"></script>`,
          ),
          NO_CLOSE,
        ),
      ),
    );
    expect(f.context).toBe("Client-Side Template Injection (Vue x-template)");
    expect(f.severity).toBe("critical");
  });

  test("an underscore text/template with <% arriving is critical", async () => {
    const f = required(
      await finding(
        fixture("us-tpl", page(`<script type="text/template">hi __REFLECT__</script>`), NO_CLOSE),
      ),
    );
    expect(f.context).toBe("Client-Side Template Injection (underscore/EJS template)");
    expect(f.aggressive).toEqual(["<%"]);
  });

  test("a handlebars template with < and > but no </script> is high", async () => {
    const strip = { custom: (v: string) => v.replace(/<\//g, "<\\/").replace(/[{}]/g, "") };
    const f = required(
      await finding(
        fixture(
          "hbs",
          page(`<script type="text/x-handlebars-template">hi __REFLECT__</script>`),
          strip,
        ),
      ),
    );
    expect(f.context).toBe("Script Data Block (template)");
    expect(f.severity).toBe("high");
    expect(f.aggressive).toEqual(["<", ">"]);
  });

  test("an x-template without Vue keeps its script data block finding", async () => {
    const f = required(
      await finding(
        fixture(
          "xt-novue",
          page(`<script type="text/x-template">hi __REFLECT__</script>`),
          NO_CLOSE,
        ),
      ),
    );
    expect(f.context).toBe("Script Data Block (template)");
  });
});

describe("template medium cap", () => {
  test("a JS template literal is not capped as if it were a <template> element", async () => {
    const f = required(
      await finding(
        fixture("tpl-literal", page("<script>const m = `Hello __REFLECT__`;</script>"), {
          default: "raw",
        }),
      ),
    );
    expect(f.context).toBe("JS Template Literal");
    expect(f.severity).toBe("critical");
  });
});
