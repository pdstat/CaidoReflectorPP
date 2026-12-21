import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { testEngine } from "#fakes/engine";
import { gadgetFor } from "#analysis/gadgets";

// Step 5 of docs/reflection-gap-plan.md: script strings that feed an HTML, code or URL sink
// (Q17), end-to-end.
function fixture(
  name: string,
  script: string,
  escape: EscapeSpec,
  contentType = "text/html",
): ReplayFixture {
  const template =
    contentType === "text/html"
      ? `<html><body><div id="o"></div><script>${script}</script></body></html>`
      : script;
  return {
    name,
    request: { query: "q=refval123", host: `${name}.step5.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": contentType },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
    config: { checkJsResponseReflections: true },
  };
}

async function finding(replay: ReplayFixture) {
  const { body } = await runFixture(replay);
  return body.find((param) => param.name === "q");
}

// A server that JS-escapes a value for a double-quoted string: backslash, quotes, and
// "<"/">" as \x3c/\x3e. No string breakout, but "<" still arrives at runtime.
function jsEscape(value: string) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/'/g, "\\'")
    .replace(/</g, "\\x3c")
    .replace(/>/g, "\\x3e");
}
const JS_ESCAPED: EscapeSpec = { custom: jsEscape };
// Same, but "<" and ">" become HTML entities: inert in innerHTML.
const ENTITY_LT: EscapeSpec = {
  custom: (value) =>
    value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/'/g, "\\'")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;"),
};
const NO_JS_SCHEME: EscapeSpec = {
  custom: (value) => jsEscape(value.replace(/javascript:/gi, "")),
};
const NO_SCHEME: EscapeSpec = { custom: (value) => jsEscape(value.replace(/script/gi, "")) };

afterEach(() => {
  testEngine.setOptions({ extendedProbes: true });
});

describe("HTML sinks", () => {
  test("innerHTML with < arriving as \\x3c is critical", async () => {
    const found = required(
      await finding(
        fixture(
          "inner",
          `document.getElementById('o').innerHTML = "Results for __REFLECT__";`,
          JS_ESCAPED,
        ),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Script String into HTML Sink (innerHTML)");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["\\x3c"]);
  });

  test("innerHTML with < as &lt; is a low sink-fed-string gadget", async () => {
    const found = required(
      await finding(
        fixture(
          "inner-entity",
          `document.getElementById('o').innerHTML = "Results for __REFLECT__";`,
          ENTITY_LT,
        ),
      ),
    );
    expect(found.context).toBe("Script String into HTML Sink (innerHTML)");
    expect(found.severity).toBe("low");
    expect(gadgetFor(found)).toBe("sink-fed-string");
  });

  test("one hop: a variable later written with document.write", async () => {
    const found = required(
      await finding(
        fixture(
          "hop",
          `var term = "__REFLECT__";\nfunction show(){ document.write("<p>" + term + "</p>"); }\nshow();`,
          JS_ESCAPED,
        ),
      ),
    );
    expect(found.context).toBe("Script String into HTML Sink (document.write)");
    expect(found.severity).toBe("critical");
  });

  test("in a JS response, document.write with \\x3c is critical", async () => {
    const found = required(
      await finding(
        fixture(
          "jsresp",
          `document.write("<b>__REFLECT__</b>");`,
          JS_ESCAPED,
          "application/javascript",
        ),
      ),
    );
    expect(found.context).toBe("Script String into HTML Sink (document.write)");
    expect(found.severity).toBe("critical");
  });

  test("a quote breakout that ties with the sink is kept", async () => {
    const found = required(
      await finding(
        fixture(
          "inner-raw",
          `document.getElementById('o').innerHTML = "Results for __REFLECT__";`,
          {
            default: "raw",
          },
        ),
      ),
    );
    expect(found.context).not.toMatch(/Sink/);
    expect(found.severity).toBe("critical");
  });
});

describe("code sinks", () => {
  test("eval of the value with ( surviving is critical", async () => {
    const found = required(await finding(fixture("eval", `eval("__REFLECT__");`, JS_ESCAPED)));
    expect(found.context).toBe("Script String into Code Sink (eval)");
    expect(found.severity).toBe("critical");
  });

  test("setTimeout code with the value in a ' string: \\' arrives as '", async () => {
    const found = required(
      await finding(fixture("settimeout", `setTimeout("search('__REFLECT__')", 10);`, JS_ESCAPED)),
    );
    expect(found.context).toBe("Script String into Code Sink (setTimeout, quoted)");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["\\'", "("]);
  });
});

describe("URL sinks", () => {
  const nav = `location.href = "__REFLECT__";`;

  test("location.href the value starts: javascript: is critical", async () => {
    const found = required(await finding(fixture("loc", nav, JS_ESCAPED)));
    expect(found.context).toBe("Script String into URL Sink (location.href)");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["javascript:"]);
  });

  test("a stripped javascript: is bypassed by a later variant", async () => {
    const found = required(await finding(fixture("loc-filtered", nav, NO_JS_SCHEME)));
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["java\tscript:"]);
  });

  test("with every scheme blocked, host control of a navigation is high", async () => {
    const found = required(await finding(fixture("loc-host", nav, NO_SCHEME)));
    expect(found.context).toBe("Script String into URL Sink, host (location.href)");
    expect(found.severity).toBe("high");
  });

  test("a value after a fixed prefix is a low gadget", async () => {
    const found = required(
      await finding(fixture("loc-prefix", `location.href = "/go?u=" + "__REFLECT__";`, JS_ESCAPED)),
    );
    expect(found.context).toBe("Script String into URL Sink (location.href)");
    expect(found.severity).toBe("low");
    expect(gadgetFor(found)).toBe("sink-fed-string");
  });
});

describe("no sink", () => {
  test("a string that reaches no sink keeps its script-string finding", async () => {
    const found = await finding(
      fixture("nosink", `var q = "__REFLECT__"; console.log(q);`, JS_ESCAPED),
    );
    expect(found?.context ?? "").not.toMatch(/Sink/);
  });

  test("with Extended probes off the sink probe does not run", async () => {
    testEngine.setOptions({ extendedProbes: false });
    const found = await finding(
      fixture("inner-off", `document.getElementById('o').innerHTML = "x __REFLECT__";`, JS_ESCAPED),
    );
    expect(found?.context ?? "").not.toMatch(/Sink/);
  });
});
