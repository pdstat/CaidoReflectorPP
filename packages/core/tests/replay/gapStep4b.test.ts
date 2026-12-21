import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { gadgetFor } from "#analysis/gadgets";

// Step 4b of docs/reflection-gap-plan.md: host, subdomain and path control of body URL
// attributes and the per-sink severity matrix (Q4), end-to-end.
function fixture(name: string, template: string, escape: EscapeSpec = ENCODED): ReplayFixture {
  return {
    name,
    request: { query: "q=refval123", host: `${name}.step4b.example.com`, path: "/p" },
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
// Same, and every javascript: variant broken: a form target or link can only be re-hosted.
const NO_SCRIPT: EscapeSpec = { ...ENCODED, custom: (value) => value.replace(/script/gi, "") };
function page(inner: string) {
  return `<html><head></head><body>${inner}</body></html>`;
}

describe("URL host control", () => {
  test("the full src of a script is critical host control", async () => {
    const found = required(
      await finding(fixture("script-full", page(`<script src="__REFLECT__"></script>`))),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("URL Host Control (script source)");
    expect(found.severity).toBe("critical");
    expect(found.aggressive).toEqual(["//"]);
  });

  test("a host position after https:// is host control", async () => {
    const found = required(
      await finding(
        fixture("script-host", page(`<script src="https://__REFLECT__/app.js"></script>`)),
      ),
    );
    expect(found.context).toBe("URL Host Control (script source)");
    expect(found.severity).toBe("critical");
  });

  test("a subdomain position is taken over when / survives", async () => {
    const found = required(
      await finding(
        fixture(
          "script-sub",
          page(`<script src="https://__REFLECT__.cdn.example.com/app.js"></script>`),
        ),
      ),
    );
    expect(found.context).toBe("URL Host Control (script source)");
  });

  test("a subdomain position with / encoded stays a subdomain, one tier lower", async () => {
    const noSlash: EscapeSpec = { ...ENCODED, map: { ...ENCODED.map, "/": "percent" } };
    const found = required(
      await finding(
        fixture(
          "script-sub-enc",
          page(`<script src="https://__REFLECT__.cdn.example.com/app.js"></script>`),
          noSlash,
        ),
      ),
    );
    expect(found.context).toBe("URL Subdomain Control (script source)");
    expect(found.severity).toBe("high");
  });

  test("a path in a script src on a fixed host stays high", async () => {
    const found = required(
      await finding(
        fixture(
          "script-path",
          page(`<script src="https://cdn.example.com/js/__REFLECT__"></script>`),
        ),
      ),
    );
    expect(found.context).toBe("URL Path Control (script source)");
    expect(found.severity).toBe("high");
  });

  test("a base href with a relative script after it is critical", async () => {
    const found = required(
      await finding(
        fixture(
          "base-script",
          `<html><head><base href="__REFLECT__"><script src="app.js"></script></head><body>x</body></html>`,
        ),
      ),
    );
    expect(found.context).toBe("URL Host Control (base URL, relative scripts follow)");
    expect(found.severity).toBe("critical");
  });

  test("a base href without relative scripts is high", async () => {
    const found = required(
      await finding(
        fixture("base", `<html><head><base href="__REFLECT__"></head><body>x</body></html>`),
      ),
    );
    expect(found.context).toBe("URL Host Control (base URL)");
    expect(found.severity).toBe("high");
  });

  test("a stylesheet link is high", async () => {
    const found = required(
      await finding(fixture("css", page(`<link rel="stylesheet" href="__REFLECT__">`))),
    );
    expect(found.context).toBe("URL Host Control (stylesheet)");
    expect(found.severity).toBe("high");
  });

  test("a login form action is high, a plain form action medium", async () => {
    const login = required(
      await finding(
        fixture(
          "form-login",
          page(
            `<form action="__REFLECT__"><input name="u"><input type="password" name="p"></form>`,
          ),
          NO_SCRIPT,
        ),
      ),
    );
    expect(login.context).toBe("URL Host Control (form target, password or token)");
    expect(login.severity).toBe("high");
    const plain = required(
      await finding(
        fixture(
          "form-plain",
          page(`<form action="__REFLECT__"><input name="s"></form>`),
          NO_SCRIPT,
        ),
      ),
    );
    expect(plain.context).toBe("URL Host Control (form target)");
    expect(plain.severity).toBe("medium");
  });

  test("a button formaction takes the sensitivity of its form", async () => {
    const found = required(
      await finding(
        fixture(
          "formaction",
          page(
            `<form><input type="hidden" name="csrf_token" value="x"><button formaction="__REFLECT__">go</button></form>`,
          ),
          NO_SCRIPT,
        ),
      ),
    );
    expect(found.context).toBe("URL Host Control (form target, password or token)");
  });

  test("a meta refresh URL is high", async () => {
    const found = required(
      await finding(
        fixture(
          "meta",
          `<html><head><meta http-equiv="refresh" content="0;url=__REFLECT__"></head><body>x</body></html>`,
        ),
      ),
    );
    expect(found.context).toBe("URL Host Control (meta refresh)");
    expect(found.severity).toBe("high");
  });

  test("an img src host is a low external-resource-host gadget", async () => {
    const found = required(await finding(fixture("img", page(`<img src="__REFLECT__">`))));
    expect(found.context).toBe("URL Host Control (media/resource)");
    expect(found.severity).toBe("low");
    expect(gadgetFor(found)).toBe("external-resource-host");
  });

  test("a link href is medium when javascript: is blocked", async () => {
    const found = required(
      await finding(fixture("link", page(`<a href="__REFLECT__">go</a>`), NO_SCRIPT)),
    );
    expect(found.context).toBe("URL Host Control (link)");
    expect(found.severity).toBe("medium");
  });

  test("a link href whose javascript: runs stays a JavaScript URI", async () => {
    const found = required(await finding(fixture("link-js", page(`<a href="__REFLECT__">go</a>`))));
    expect(found.context).toBe("JavaScript URI");
  });

  test("a value in the query string controls nothing", async () => {
    const found = await finding(
      fixture("query", page(`<script src="/app.js?v=__REFLECT__"></script>`)),
    );
    expect(found?.context ?? "").not.toMatch(/URL .* Control/);
  });

  test("a quote breakout that ties with host control is kept", async () => {
    const found = required(
      await finding(
        fixture(
          "meta-quote",
          `<html><head><meta http-equiv="refresh" content="0;url=__REFLECT__"></head><body>x</body></html>`,
          { default: "raw" },
        ),
      ),
    );
    expect(found.context).not.toMatch(/URL .* Control/);
    expect(found.severity).toBe("high");
  });

  test("a quote breakout that outranks host control is kept", async () => {
    const found = required(
      await finding(fixture("img-quote", page(`<img src="__REFLECT__">`), { default: "raw" })),
    );
    expect(found.context).not.toMatch(/URL .* Control/);
    expect(found.severity).toBe("high");
  });
});
