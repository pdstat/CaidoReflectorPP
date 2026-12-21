import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { testEngine } from "#fakes/engine";

// Step 4a of docs/reflection-gap-plan.md: the javascript: scheme ladder for a value that
// starts a URL attribute (Q2) and its executability tiers (Q3), end-to-end.
function fixture(name: string, template: string, escape: EscapeSpec): ReplayFixture {
  return {
    name,
    request: { query: "q=refval123", host: `${name}.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

async function finding(replay: ReplayFixture) {
  const { body } = await runFixture(replay);
  return body.find((param) => param.name === "q");
}

// Quotes and angle brackets HTML-encoded: no attribute or tag breakout is possible.
const ENCODED: EscapeSpec = {
  default: "raw",
  map: { '"': "htmlentity", "'": "htmlentity", "<": "htmlentity", ">": "htmlentity" },
};
// Same, plus a naive filter that strips "javascript:" case-insensitively.
const FILTERED: EscapeSpec = { ...ENCODED, custom: (value) => value.replace(/javascript:/gi, "") };

afterEach(() => {
  testEngine.setOptions({ extendedProbes: true });
});

describe("scheme ladder", () => {
  test("full control of a link href with encoded quotes is a critical JavaScript URI", async () => {
    const found = required(
      await finding(
        fixture("href", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("JavaScript URI");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["javascript:"]);
  });

  test("a stripped javascript: is bypassed by a later variant", async () => {
    const found = required(
      await finding(
        fixture(
          "href-filtered",
          `<html><body><a href="__REFLECT__">go</a></body></html>`,
          FILTERED,
        ),
      ),
    );
    expect(found.context).toBe("JavaScript URI");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["java\tscript:"]);
  });

  test("every variant that runs is listed; the browser turns each back into javascript:", async () => {
    const found = required(
      await finding(
        fixture("href-forms", `<html><body><a href="__REFLECT__">go</a></body></html>`, FILTERED),
      ),
    );
    expect(found.variants?.["javascript:"]).toEqual([
      { form: "java\tscript:", via: "scheme-tab", layer: "browser" },
      { form: "java&#x09;script:", via: "scheme-entity-tab", layer: "browser" },
      { form: "&#x6a;avascript:", via: "scheme-entity-letter", layer: "browser" },
      { form: "javascript&colon;", via: "scheme-entity-colon", layer: "browser" },
      { form: "java\nscript:", via: "scheme-newline", layer: "browser" },
    ]);
  });

  test("a server that rewrites a variant into javascript: is the server layer", async () => {
    const found = required(
      await finding(
        fixture("href-server", `<html><body><a href="__REFLECT__">go</a></body></html>`, {
          ...ENCODED,
          custom: (value) =>
            /^javascript:/i.test(value)
              ? value.slice(11)
              : value.replace(/^java\tscript:/, "javascript:"),
        }),
      ),
    );
    expect(found.variants?.["javascript:"]?.[0]).toEqual({
      form: "java\tscript:",
      via: "scheme-tab",
      layer: "server",
    });
  });

  test("when plain javascript: runs, no other variant is sent or listed", async () => {
    const found = required(
      await finding(
        fixture("href-plain", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
      ),
    );
    expect(found.aggressive).toEqual(["javascript:"]);
    expect(found.variants).toBeUndefined();
  });

  test("an iframe src runs javascript: on load (critical)", async () => {
    const found = required(
      await finding(
        fixture("iframe", `<html><body><iframe src="__REFLECT__"></iframe></body></html>`, ENCODED),
      ),
    );
    expect(found.context).toBe("JavaScript URI");
    expect(found.severity).toBe("critical");
  });

  test("a link with no content is a hidden link (high)", async () => {
    const found = required(
      await finding(
        fixture("hidden", `<html><body><a href="__REFLECT__"></a></body></html>`, ENCODED),
      ),
    );
    expect(found.context).toBe("JavaScript URI (hidden link)");
    expect(found.severity).toBe("high");
  });

  test("an img src never runs javascript:, so no scheme finding", async () => {
    const found = await finding(
      fixture("img", `<html><body><img src="__REFLECT__"></body></html>`, ENCODED),
    );
    expect(found?.context ?? "").not.toMatch(/JavaScript URI/);
  });

  test("a value behind a path prefix cannot set the scheme", async () => {
    const found = await finding(
      fixture("prefixed", `<html><body><a href="/go?u=__REFLECT__">go</a></body></html>`, ENCODED),
    );
    expect(found?.context ?? "").not.toMatch(/JavaScript URI/);
  });

  test("with Extended probes off the ladder does not run", async () => {
    testEngine.setOptions({ extendedProbes: false });
    const found = await finding(
      fixture("href-off", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
    );
    expect(found?.context ?? "").not.toMatch(/JavaScript URI/);
  });
});
