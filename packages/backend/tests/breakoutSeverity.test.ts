import type { AnalyzedReflectedParameter } from "#core/types";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

function run(name: string, template: string, escape: EscapeSpec) {
  return runFixture({
    name,
    request: { host: `${name}.sev.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  });
}
const body = async (
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter | undefined> =>
  (await run(name, template, escape)).body.find((p) => p.confirmed);

const strip = (re: RegExp): EscapeSpec => ({ custom: (v) => v.replace(re, "") });
// PHP htmlspecialchars ENT_COMPAT: ' stays raw.
const ENT_COMPAT: EscapeSpec = {
  custom: (v) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
};
const JSON_ESCAPED: EscapeSpec = { custom: (v) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') };

describe("style attribute breakout", () => {
  test("the enclosing quote ends the attribute -> high", async () => {
    const p = await body("styleq", `<div style='color:__REFLECT__'>x</div>`, ENT_COMPAT);
    expect(p?.context).toBe("Style Attribute (')");
    expect(p?.severity).toBe("high");
  });

  test("the other quote stays in the CSS -> medium", async () => {
    const p = await body("styleother", `<div style="color:__REFLECT__">x</div>`, strip(/["<>]/g));
    expect(p?.severity).toBe("medium");
  });

  test("a space ends an unquoted style attribute -> high", async () => {
    const p = await body("styleu", `<div style=color:__REFLECT__>x</div>`, strip(/['"<>]/g));
    expect(p?.severity).toBe("high");
  });

  test("a > ends an unquoted style attribute -> high", async () => {
    const p = await body("styleugt", `<div style=color:__REFLECT__>x</div>`, strip(/['" ]/g));
    expect(p?.severity).toBe("high");
  });
});

describe("RCDATA element breakout", () => {
  test("</title> then a tag -> high", async () => {
    const p = await body("title", `<title>__REFLECT__</title><body>x</body>`, {});
    expect(p?.severity).toBe("high");
  });
});

describe("import map", () => {
  const MAP = `<script type="importmap">{"imports":{"a":"/m/__REFLECT__.js"}}</script>`;
  test("</script> ends the map even with the string sealed -> critical", async () => {
    const p = await body("importmap", MAP, JSON_ESCAPED);
    expect(p?.aggressive).toEqual(expect.arrayContaining(["<", "/"]));
    expect(p?.severity).toBe("critical");
  });

  test("an escaped </ (<\\/) leaves a lone < inert -> not critical", async () => {
    const p = await body("importmapesc", MAP, {
      custom: (v) => (JSON_ESCAPED.custom as (s: string) => string)(v).replace(/<\//g, "<\\/"),
    });
    expect(p?.severity).not.toBe("critical");
  });
});

describe("Location header", () => {
  const redirect = (name: string, location: string) =>
    runFixture({
      name,
      request: { host: `${name}.sev.example.com`, path: "/login", query: "next=dashboard123" },
      baseline: {
        code: 302,
        body: "",
        headers: { Location: location.replace("__REFLECT__", "dashboard123") },
      },
      reflection: { source: "URL", param: "next", headerTemplates: { Location: location } },
    }).then((r) => r.header[0]);

  test("a value right after the leading / -> //evil.com is host control -> high", async () => {
    expect((await redirect("locroot", "/__REFLECT__"))?.severity).toBe("high");
  });

  test("a value deeper in the path stays on the site -> low", async () => {
    expect((await redirect("locdeep", "/app/__REFLECT__"))?.severity).toBe("low");
  });

  test("a value that ends the host is host-suffix -> high", async () => {
    const f = await redirect("lochost", "https://shop.example.com__REFLECT__/home");
    expect(f?.redirectPosition).toBe("host-suffix");
    expect(f?.severity).toBe("high");
  });

  test("a host filtered to [a-z0-9.-] still confirms and is host-suffix", async () => {
    const f = await runFixture({
      name: "lochostfilter",
      request: {
        host: "lochostfilter.sev.example.com",
        path: "/login",
        query: "next=dashboard123",
      },
      baseline: {
        code: 302,
        body: "",
        headers: { Location: "https://shop.example.comdashboard123/home" },
      },
      reflection: {
        source: "URL",
        param: "next",
        headerTemplates: { Location: "https://shop.example.com__REFLECT__/home" },
        escape: { custom: (v) => v.toLowerCase().replace(/[^a-z0-9.-]/g, "") },
      },
    }).then((r) => r.header[0]);
    expect(f?.redirectPosition).toBe("host-suffix");
    expect(f?.severity).toBe("high");
  });

  // Audit 2026-12-11 (barker-social /go): the target must start with the site's own origin,
  // else 403. A probe that replaces the value is refused; one appended to it gets through.
  const allowlisted = (name: string, original: string, allow: (v: string) => boolean) =>
    runFixture({
      name,
      request: {
        host: `${name}.sev.example.com`,
        path: "/go",
        query: `target=${encodeURIComponent(original)}`,
      },
      baseline: { code: 302, body: "", headers: { Location: original } },
      reflection: {
        source: "URL",
        param: "target",
        headerTemplates: { Location: "__REFLECT__" },
        escape: { custom: (v) => (allow(v) ? v : "") },
      },
    }).then((r) => r.header[0]);

  test("a prefix-checked redirect target is found by appending to the value -> high", async () => {
    const f = await allowlisted("prefixallow", "https://site.example", (v) =>
      v.startsWith("https://site.example"),
    );
    expect(f?.confirmed).toBe(true);
    expect(f?.redirectPosition).toBe("host-suffix");
    expect(f?.severity).toBe("high");
  });

  test("a prefix-checked target ending in a path stays on the site -> low", async () => {
    const f = await allowlisted("prefixpath", "https://site.example/home", (v) =>
      v.startsWith("https://site.example/"),
    );
    expect(f?.redirectPosition).toBe("path");
    expect(f?.severity).toBe("low");
  });

  test("an exact-match allowlist refuses the appended probe too: no finding", async () => {
    const f = await allowlisted(
      "exactallow",
      "https://site.example",
      (v) => v === "https://site.example",
    );
    expect(f).toBeUndefined();
  });

  test("a value in front of the host's own labels stays a subdomain", async () => {
    const f = await redirect("locsub", "https://__REFLECT__.shop.example.com/home");
    expect(f?.redirectPosition).toBe("subdomain");
  });
});
