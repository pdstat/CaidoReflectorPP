import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { configStore } from "#stores/configStore";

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

async function finding(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "q");
}

// Quotes and angle brackets HTML-encoded: no attribute or tag breakout is possible.
const ENCODED: EscapeSpec = {
  default: "raw",
  map: { '"': "htmlentity", "'": "htmlentity", "<": "htmlentity", ">": "htmlentity" },
};
// Same, plus a naive filter that strips "javascript:" case-insensitively.
const FILTERED: EscapeSpec = { ...ENCODED, custom: (v) => v.replace(/javascript:/gi, "") };

afterEach(() => configStore.set("extendedProbes", true));

describe("scheme ladder", () => {
  test("full control of a link href with encoded quotes is a critical JavaScript URI", async () => {
    const f = required(
      await finding(
        fixture("href", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
      ),
    );
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("JavaScript URI");
    expect(f.severity).toBe("critical");
    expect(f.aggressive).toEqual(["javascript:"]);
  });

  test("a stripped javascript: is bypassed by a later variant", async () => {
    const f = required(
      await finding(
        fixture(
          "href-filtered",
          `<html><body><a href="__REFLECT__">go</a></body></html>`,
          FILTERED,
        ),
      ),
    );
    expect(f.context).toBe("JavaScript URI");
    expect(f.severity).toBe("critical");
    expect(f.aggressive).toEqual(["java\tscript:"]);
  });

  test("every variant that runs is listed; the browser turns each back into javascript:", async () => {
    const f = required(
      await finding(
        fixture("href-forms", `<html><body><a href="__REFLECT__">go</a></body></html>`, FILTERED),
      ),
    );
    expect(f.variants?.["javascript:"]).toEqual([
      { form: "java\tscript:", via: "scheme-tab", layer: "browser" },
      { form: "java&#x09;script:", via: "scheme-entity-tab", layer: "browser" },
      { form: "&#x6a;avascript:", via: "scheme-entity-letter", layer: "browser" },
      { form: "javascript&colon;", via: "scheme-entity-colon", layer: "browser" },
      { form: "java\nscript:", via: "scheme-newline", layer: "browser" },
    ]);
  });

  test("a server that rewrites a variant into javascript: is the server layer", async () => {
    const f = required(
      await finding(
        fixture("href-server", `<html><body><a href="__REFLECT__">go</a></body></html>`, {
          ...ENCODED,
          custom: (v) =>
            /^javascript:/i.test(v) ? v.slice(11) : v.replace(/^java\tscript:/, "javascript:"),
        }),
      ),
    );
    expect(f.variants?.["javascript:"]?.[0]).toEqual({
      form: "java\tscript:",
      via: "scheme-tab",
      layer: "server",
    });
  });

  test("when plain javascript: runs, no other variant is sent or listed", async () => {
    const f = required(
      await finding(
        fixture("href-plain", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
      ),
    );
    expect(f.aggressive).toEqual(["javascript:"]);
    expect(f.variants).toBeUndefined();
  });

  test("an iframe src runs javascript: on load (critical)", async () => {
    const f = required(
      await finding(
        fixture("iframe", `<html><body><iframe src="__REFLECT__"></iframe></body></html>`, ENCODED),
      ),
    );
    expect(f.context).toBe("JavaScript URI");
    expect(f.severity).toBe("critical");
  });

  test("a link with no content is a hidden link (high)", async () => {
    const f = required(
      await finding(
        fixture("hidden", `<html><body><a href="__REFLECT__"></a></body></html>`, ENCODED),
      ),
    );
    expect(f.context).toBe("JavaScript URI (hidden link)");
    expect(f.severity).toBe("high");
  });

  test("an img src never runs javascript:, so no scheme finding", async () => {
    const f = await finding(
      fixture("img", `<html><body><img src="__REFLECT__"></body></html>`, ENCODED),
    );
    expect(f?.context ?? "").not.toMatch(/JavaScript URI/);
  });

  test("a value behind a path prefix cannot set the scheme", async () => {
    const f = await finding(
      fixture("prefixed", `<html><body><a href="/go?u=__REFLECT__">go</a></body></html>`, ENCODED),
    );
    expect(f?.context ?? "").not.toMatch(/JavaScript URI/);
  });

  test("with Extended probes off the ladder does not run", async () => {
    configStore.set("extendedProbes", false);
    const f = await finding(
      fixture("href-off", `<html><body><a href="__REFLECT__">go</a></body></html>`, ENCODED),
    );
    expect(f?.context ?? "").not.toMatch(/JavaScript URI/);
  });
});
