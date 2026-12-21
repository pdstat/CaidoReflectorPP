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
async function body(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter | undefined> {
  return (await run(name, template, escape)).body.find((param) => param.confirmed);
}

function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
// PHP htmlspecialchars ENT_COMPAT: ' stays raw.
const ENT_COMPAT: EscapeSpec = {
  custom: (value) =>
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;"),
};
const JSON_ESCAPED: EscapeSpec = {
  custom: (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'),
};

describe("style attribute breakout", () => {
  test("the enclosing quote ends the attribute -> high", async () => {
    const param = await body("styleq", `<div style='color:__REFLECT__'>x</div>`, ENT_COMPAT);
    expect(param?.context).toBe("Style Attribute (')");
    expect(param?.severity).toBe("high");
  });

  test("the other quote stays in the CSS -> medium", async () => {
    const param = await body(
      "styleother",
      `<div style="color:__REFLECT__">x</div>`,
      strip(/["<>]/g),
    );
    expect(param?.severity).toBe("medium");
  });

  test("a space ends an unquoted style attribute -> high", async () => {
    const param = await body("styleu", `<div style=color:__REFLECT__>x</div>`, strip(/['"<>]/g));
    expect(param?.severity).toBe("high");
  });

  test("a > ends an unquoted style attribute -> high", async () => {
    const param = await body("styleugt", `<div style=color:__REFLECT__>x</div>`, strip(/['" ]/g));
    expect(param?.severity).toBe("high");
  });
});

describe("RCDATA element breakout", () => {
  test("</title> then a tag -> high", async () => {
    const param = await body("title", `<title>__REFLECT__</title><body>x</body>`, {});
    expect(param?.severity).toBe("high");
  });
});

describe("import map", () => {
  const importMapPage = `<script type="importmap">{"imports":{"a":"/m/__REFLECT__.js"}}</script>`;
  test("</script> ends the map even with the string sealed -> critical", async () => {
    const param = await body("importmap", importMapPage, JSON_ESCAPED);
    expect(param?.aggressive).toEqual(expect.arrayContaining(["<", "/"]));
    expect(param?.severity).toBe("critical");
  });

  test("an escaped </ (<\\/) leaves a lone < inert -> not critical", async () => {
    const param = await body("importmapesc", importMapPage, {
      custom: (value) =>
        (JSON_ESCAPED.custom as (s: string) => string)(value).replace(/<\//g, "<\\/"),
    });
    expect(param?.severity).not.toBe("critical");
  });
});

describe("Location header", () => {
  function redirect(name: string, location: string) {
    return runFixture({
      name,
      request: { host: `${name}.sev.example.com`, path: "/login", query: "next=dashboard123" },
      baseline: {
        code: 302,
        body: "",
        headers: { Location: location.replace("__REFLECT__", "dashboard123") },
      },
      reflection: { source: "URL", param: "next", headerTemplates: { Location: location } },
    }).then((result) => result.header[0]);
  }

  test("a value right after the leading / -> //evil.com is host control -> high", async () => {
    expect((await redirect("locroot", "/__REFLECT__"))?.severity).toBe("high");
  });

  test("a value deeper in the path stays on the site -> low", async () => {
    expect((await redirect("locdeep", "/app/__REFLECT__"))?.severity).toBe("low");
  });

  test("a value that ends the host is host-suffix -> high", async () => {
    const finding = await redirect("lochost", "https://shop.example.com__REFLECT__/home");
    expect(finding?.redirectPosition).toBe("host-suffix");
    expect(finding?.severity).toBe("high");
  });

  test("a host filtered to [a-z0-9.-] still confirms and is host-suffix", async () => {
    const finding = await runFixture({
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
        escape: { custom: (value) => value.toLowerCase().replace(/[^a-z0-9.-]/g, "") },
      },
    }).then((result) => result.header[0]);
    expect(finding?.redirectPosition).toBe("host-suffix");
    expect(finding?.severity).toBe("high");
  });

  // Audit 2026-12-11 (barker-social /go): the target must start with the site's own origin,
  // else 403. A probe that replaces the value is refused; one appended to it gets through.
  function allowlisted(name: string, original: string, allow: (v: string) => boolean) {
    return runFixture({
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
        escape: { custom: (value) => (allow(value) ? value : "") },
      },
    }).then((result) => result.header[0]);
  }

  test("a prefix-checked redirect target is found by appending to the value -> high", async () => {
    const finding = await allowlisted("prefixallow", "https://site.example", (value) =>
      value.startsWith("https://site.example"),
    );
    expect(finding?.confirmed).toBe(true);
    expect(finding?.redirectPosition).toBe("host-suffix");
    expect(finding?.severity).toBe("high");
  });

  test("a prefix-checked target ending in a path stays on the site -> low", async () => {
    const finding = await allowlisted("prefixpath", "https://site.example/home", (value) =>
      value.startsWith("https://site.example/"),
    );
    expect(finding?.redirectPosition).toBe("path");
    expect(finding?.severity).toBe("low");
  });

  test("an exact-match allowlist refuses the appended probe too: no finding", async () => {
    const finding = await allowlisted(
      "exactallow",
      "https://site.example",
      (value) => value === "https://site.example",
    );
    expect(finding).toBeUndefined();
  });

  test("a value in front of the host's own labels stays a subdomain", async () => {
    const finding = await redirect("locsub", "https://__REFLECT__.shop.example.com/home");
    expect(finding?.redirectPosition).toBe("subdomain");
  });
});
