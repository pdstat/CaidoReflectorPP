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

async function finding(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "q");
}

// Quotes and angle brackets HTML-encoded: no attribute or tag breakout is possible.
const ENCODED: EscapeSpec = {
  default: "raw",
  map: { '"': "htmlentity", "'": "htmlentity", "<": "htmlentity", ">": "htmlentity" },
};
// Same, and every javascript: variant broken: a form target or link can only be re-hosted.
const NO_SCRIPT: EscapeSpec = { ...ENCODED, custom: (v) => v.replace(/script/gi, "") };
const page = (inner: string) => `<html><head></head><body>${inner}</body></html>`;

describe("URL host control", () => {
  test("the full src of a script is critical host control", async () => {
    const f = required(
      await finding(fixture("script-full", page(`<script src="__REFLECT__"></script>`))),
    );
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("URL Host Control (script source)");
    expect(f.severity).toBe("critical");
    expect(f.aggressive).toEqual(["//"]);
  });

  test("a host position after https:// is host control", async () => {
    const f = required(
      await finding(
        fixture("script-host", page(`<script src="https://__REFLECT__/app.js"></script>`)),
      ),
    );
    expect(f.context).toBe("URL Host Control (script source)");
    expect(f.severity).toBe("critical");
  });

  test("a subdomain position is taken over when / survives", async () => {
    const f = required(
      await finding(
        fixture(
          "script-sub",
          page(`<script src="https://__REFLECT__.cdn.example.com/app.js"></script>`),
        ),
      ),
    );
    expect(f.context).toBe("URL Host Control (script source)");
  });

  test("a subdomain position with / encoded stays a subdomain, one tier lower", async () => {
    const noSlash: EscapeSpec = { ...ENCODED, map: { ...ENCODED.map, "/": "percent" } };
    const f = required(
      await finding(
        fixture(
          "script-sub-enc",
          page(`<script src="https://__REFLECT__.cdn.example.com/app.js"></script>`),
          noSlash,
        ),
      ),
    );
    expect(f.context).toBe("URL Subdomain Control (script source)");
    expect(f.severity).toBe("high");
  });

  test("a path in a script src on a fixed host stays high", async () => {
    const f = required(
      await finding(
        fixture(
          "script-path",
          page(`<script src="https://cdn.example.com/js/__REFLECT__"></script>`),
        ),
      ),
    );
    expect(f.context).toBe("URL Path Control (script source)");
    expect(f.severity).toBe("high");
  });

  test("a base href with a relative script after it is critical", async () => {
    const f = required(
      await finding(
        fixture(
          "base-script",
          `<html><head><base href="__REFLECT__"><script src="app.js"></script></head><body>x</body></html>`,
        ),
      ),
    );
    expect(f.context).toBe("URL Host Control (base URL, relative scripts follow)");
    expect(f.severity).toBe("critical");
  });

  test("a base href without relative scripts is high", async () => {
    const f = required(
      await finding(
        fixture("base", `<html><head><base href="__REFLECT__"></head><body>x</body></html>`),
      ),
    );
    expect(f.context).toBe("URL Host Control (base URL)");
    expect(f.severity).toBe("high");
  });

  test("a stylesheet link is high", async () => {
    const f = required(
      await finding(fixture("css", page(`<link rel="stylesheet" href="__REFLECT__">`))),
    );
    expect(f.context).toBe("URL Host Control (stylesheet)");
    expect(f.severity).toBe("high");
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
    const f = required(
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
    expect(f.context).toBe("URL Host Control (form target, password or token)");
  });

  test("a meta refresh URL is high", async () => {
    const f = required(
      await finding(
        fixture(
          "meta",
          `<html><head><meta http-equiv="refresh" content="0;url=__REFLECT__"></head><body>x</body></html>`,
        ),
      ),
    );
    expect(f.context).toBe("URL Host Control (meta refresh)");
    expect(f.severity).toBe("high");
  });

  test("an img src host is a low external-resource-host gadget", async () => {
    const f = required(await finding(fixture("img", page(`<img src="__REFLECT__">`))));
    expect(f.context).toBe("URL Host Control (media/resource)");
    expect(f.severity).toBe("low");
    expect(gadgetFor(f)).toBe("external-resource-host");
  });

  test("a link href is medium when javascript: is blocked", async () => {
    const f = required(
      await finding(fixture("link", page(`<a href="__REFLECT__">go</a>`), NO_SCRIPT)),
    );
    expect(f.context).toBe("URL Host Control (link)");
    expect(f.severity).toBe("medium");
  });

  test("a link href whose javascript: runs stays a JavaScript URI", async () => {
    const f = required(await finding(fixture("link-js", page(`<a href="__REFLECT__">go</a>`))));
    expect(f.context).toBe("JavaScript URI");
  });

  test("a value in the query string controls nothing", async () => {
    const f = await finding(
      fixture("query", page(`<script src="/app.js?v=__REFLECT__"></script>`)),
    );
    expect(f?.context ?? "").not.toMatch(/URL .* Control/);
  });

  test("a quote breakout that ties with host control is kept", async () => {
    const f = required(
      await finding(
        fixture(
          "meta-quote",
          `<html><head><meta http-equiv="refresh" content="0;url=__REFLECT__"></head><body>x</body></html>`,
          { default: "raw" },
        ),
      ),
    );
    expect(f.context).not.toMatch(/URL .* Control/);
    expect(f.severity).toBe("high");
  });

  test("a quote breakout that outranks host control is kept", async () => {
    const f = required(
      await finding(fixture("img-quote", page(`<img src="__REFLECT__">`), { default: "raw" })),
    );
    expect(f.context).not.toMatch(/URL .* Control/);
    expect(f.severity).toBe("high");
  });
});
