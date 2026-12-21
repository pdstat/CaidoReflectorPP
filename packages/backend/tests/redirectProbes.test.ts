import { checkHeaderReflections } from "#analysis/headerReflection";
import { engineStateStore } from "#stores/engineStateStore";
import { redirectShapes } from "#analysis/redirectShapes";
import type { ProbeSpec } from "#core/http";
import type { ParamSource, RequestParameter } from "#core/types";
import { CAIDO_CAPABILITIES } from "#core/transport";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

// Servers that check a redirect target before they redirect, and one that copies its path.
// The plain probe (a canary and test chars) is no URL, so each refuses it.

type Server = (value: string) => Record<string, string>;

function request(query: string, path = "/go", isTls = true) {
  return fakeRequest({ url: `${isTls ? "https" : "http"}://shop.example${path}?${query}` });
}

function response(headers: Record<string, string>) {
  return fakeResponse({ code: 302, headers, body: "" });
}

function queryValue(spec: ProbeSpec): string {
  const pair = spec
    .getQuery()
    .split("&")
    .find((pair) => pair.startsWith("next="));
  return decodeURIComponent((pair ?? "next=").slice(5).replace(/\+/g, " "));
}

function serving(server: Server, sent: string[] = []) {
  return fakeScanSdk((spec) => {
    sent.push(queryValue(spec));
    return Promise.resolve(fakeExchange(response(server(queryValue(spec)))));
  });
}

async function scan(original: string, server: Server, sent: string[] = [], isTls = true) {
  const query = `next=${encodeURIComponent(original)}`;
  const out = await checkHeaderReflections(
    request(query, "/go", isTls),
    response(server(original)),
    serving(server, sent),
  );
  return out.find((finding) => finding.name === "next");
}

function isUrl(value: string) {
  return /^https?:\/\/[^\s<>"'\\]+$/.test(value);
}

beforeEach(() => {
  engineStateStore.reset();
});

describe("a redirect that refuses the plain probe", () => {
  test("a server that takes only a URL: host control, high", async () => {
    const finding = await scan("https://shop.example/cart", (value) => ({
      Location: isUrl(value) ? value : "/",
    }));
    expect(finding).toMatchObject({
      headers: ["Location"],
      redirectPosition: "host",
      severity: "high",
    });
    expect(finding?.redirectTest).toBe("https://evil.com/");
  });

  test("a server that takes only a relative path takes /\\host: high", async () => {
    function relative(value: string) {
      return value.startsWith("/") && !value.startsWith("//") && !/[\s<>"']/.test(value);
    }
    const finding = await scan("/account", (value) => ({
      Location: relative(value) ? value : "/",
    }));
    expect(finding).toMatchObject({ redirectPosition: "host", severity: "high" });
    expect(finding?.redirectTest).toBe("/\\evil.com/");
  });

  test("an allowlist that checks how the value starts: host-suffix, high", async () => {
    function allowed(value: string) {
      return value.startsWith("https://shop.example") && !/[\s<>"']/.test(value);
    }
    const finding = await scan("https://shop.example/cart", (value) => ({
      Location: allowed(value) ? value : "https://shop.example/",
    }));
    expect(finding).toMatchObject({ redirectPosition: "host-suffix", severity: "high" });
    expect(finding?.redirectTest).toBe("https://shop.example.evil.com/");
  });

  test("an allowlist on the exact host stays in the path: low", async () => {
    function allowed(value: string) {
      try {
        return new URL(value).host === "shop.example";
      } catch {
        return false;
      }
    }
    const sent: string[] = [];
    const finding = await scan(
      "https://shop.example/cart",
      (value) => ({ Location: allowed(value) ? value : "https://shop.example/" }),
      sent,
    );
    expect(finding).toMatchObject({ redirectPosition: "path", severity: "low" });
    expect(finding?.redirectTest).toBeUndefined();
    expect(
      sent.some(
        (value) => value.startsWith("https://shop.example/cart") && value.includes("hdrcanary"),
      ),
    ).toBe(true);
  });

  test("the value also set in a cookie keeps the redirect", async () => {
    const finding = await scan("https://shop.example/cart", (value) => ({
      "Set-Cookie": `next=${encodeURIComponent(value)}; Path=/`,
      Location: isUrl(value) ? value : "/",
    }));
    expect(finding?.headers).toEqual(expect.arrayContaining(["Location", "Set-Cookie"]));
    expect(finding).toMatchObject({ redirectPosition: "host", severity: "high" });
  });

  // "https://host" comes back as "https:/host": a browser on an https page reads that as the
  // path "/host" on the same site, on an http page as the host.
  function collapsing(value: string) {
    return {
      Location: /^(?:\/|https?:\/\/)[^\s<>"'\\]*$/.test(value)
        ? value.replace(/\/{2,}/g, "/")
        : "/",
    };
  }

  test("a server that collapses // keeps an https page's own-scheme URL on the site", async () => {
    const finding = await scan("/account", collapsing);
    expect(finding).toMatchObject({ headers: ["Location"], redirectPosition: "path-root" });
    expect(finding?.severity).not.toBe("high");
    expect(finding?.redirectTest).toBeUndefined();
  });

  test("the same server on an http page lets https:/host leave: high", async () => {
    const finding = await scan("/account", collapsing, [], false);
    expect(finding).toMatchObject({ redirectPosition: "host", severity: "high" });
    expect(finding?.redirectTest).toBe("https://evil.com/");
  });

  test("stops at the first target that leaves the site", async () => {
    const sent: string[] = [];
    await scan(
      "https://shop.example/cart",
      (value) => ({ Location: isUrl(value) ? value : "/" }),
      sent,
    );
    expect(sent.filter((value) => value.includes("hdrcanary"))).toHaveLength(2);
  });
});

describe("a probe that starts the redirect URL", () => {
  test("an unchecked redirect stays full-url, with a target that leaves as its test", async () => {
    const finding = await scan("https://shop.example/cart", (value) => ({ Location: value }));
    expect(finding).toMatchObject({
      redirectPosition: "full-url",
      severity: "high",
      redirectTest: "https://evil.com/",
    });
  });

  test("a filter on schemes lets // through: that is the test", async () => {
    function blocked(value: string) {
      return /^(https:\/|http:\/\/)/i.test(value);
    }
    const finding = await scan("/account", (value) => ({ Location: blocked(value) ? "/" : value }));
    expect(finding).toMatchObject({ severity: "high", redirectTest: "//evil.com/" });
  });

  test("a filter on schemes and // lets the other scheme with one / through", async () => {
    function blocked(value: string) {
      return /^(https:\/|http:\/\/|[/\\]{2})/i.test(value);
    }
    const finding = await scan("/account", (value) => ({ Location: blocked(value) ? "/" : value }));
    expect(finding).toMatchObject({ severity: "high", redirectTest: "http:/evil.com/" });
  });

  test("nothing else leaves the site: the generic test stays", async () => {
    const finding = await scan("/account", (value) => ({
      Location: /[/\\]{2}|:\//.test(value) ? "/" : value,
    }));
    expect(finding).toMatchObject({ redirectPosition: "full-url", severity: "high" });
    expect(finding?.redirectTest).toBeUndefined();
  });
});

describe("a filter on the host a URL names", () => {
  test("a check on the host after the last @ takes host\\@own: high", async () => {
    // Reads the authority up to the first "/" and the host after its last "@".
    function own(value: string) {
      return /^https?:\/\/([^/?#]*)/i.exec(value)?.[1]?.split("@").pop() === "shop.example";
    }
    const finding = await scan("https://shop.example/cart", (value) => ({
      Location: own(value) ? value : "https://shop.example/",
    }));
    expect(finding).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "https://evil.com\\@shop.example/",
    });
  });

  test("the same check on a server that encodes the backslash: a user name, low", async () => {
    // As above, but the target is re-serialised: a backslash in the user name comes back as %5C,
    // which ends nothing, so the browser still goes to the site.
    function own(value: string) {
      return /^https?:\/\/([^/?#]*)/i.exec(value)?.[1]?.split("@").pop() === "shop.example";
    }
    const finding = await scan("https://shop.example/cart", (value) => ({
      Location: own(value) ? value.replace(/\\/g, "%5C") : "https://shop.example/",
    }));
    // The probe appended to the original value (in its path) is as low, with more chars.
    expect(finding).toMatchObject({ redirectPosition: "path", severity: "low" });
    expect(finding?.redirectTest).toBeUndefined();
  });

  test("a check that the value contains the site's host, on a relative value: high", async () => {
    const finding = await scan("/home?from=shop.example", (value) => ({
      Location: value.includes("shop.example") ? value : "/",
    }));
    expect(finding).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "https://evil.com/?shop.example",
    });
  });
});

test("a value already in a fixed site's query is not probed further", async () => {
  const sent: string[] = [];
  const finding = await scan(
    "1",
    (value) => ({ Location: `https://shop.example/p?page=${value}` }),
    sent,
  );
  expect(finding).toMatchObject({ redirectPosition: "query", severity: "low" });
  expect(sent.filter((value) => value.includes("hdrcanary"))).toHaveLength(1);
});

describe("a redirect that copies the path and adds a trailing /", () => {
  // A static-site function: no extension in the last segment, so redirect to path + "/".
  function trailingSlash(path: string): Record<string, string> {
    return /\.[a-z0-9]+$/i.test(path) ? {} : { Location: `${path}/` };
  }
  function pathServer(sent: string[]) {
    return fakeScanSdk((spec) => {
      sent.push(spec.getPath());
      return Promise.resolve(fakeExchange(response(trailingSlash(spec.getPath()))));
    });
  }
  function onScheme(isHttps: boolean) {
    return request("", "/about", isHttps);
  }

  test("over HTTPS a path starting // leaves the site: host, high", async () => {
    const sent: string[] = [];
    const out = await checkHeaderReflections(
      onScheme(true),
      response(trailingSlash("/about")),
      pathServer(sent),
    );
    expect(out.find((finding) => finding.source === "Path")).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "/evil%2ecom",
    });
    expect(sent.some((path) => /^\/\/hdrcanary[a-z0-9]+$/.test(path))).toBe(true);
  });

  test("over plain HTTP no // path is sent", async () => {
    const sent: string[] = [];
    const out = await checkHeaderReflections(
      onScheme(false),
      response(trailingSlash("/about")),
      pathServer(sent),
    );
    expect(out.find((finding) => finding.source === "Path")).toMatchObject({ severity: "low" });
    expect(sent.some((path) => path.startsWith("//"))).toBe(false);
  });

  test("over plain HTTP a transport that can send a // path is sent one", async () => {
    const sent: string[] = [];
    const sdk = pathServer(sent);
    sdk.capabilities = { ...CAIDO_CAPABILITIES, sendsDoubleSlashPathOverHttp: true };
    const out = await checkHeaderReflections(
      onScheme(false),
      response(trailingSlash("/about")),
      sdk,
    );
    expect(out.find((finding) => finding.source === "Path")).toMatchObject({ severity: "high" });
    expect(sent.some((path) => /^\/\/hdrcanary[a-z0-9]+$/.test(path))).toBe(true);
  });
});

describe("a redirect confirmed below high", () => {
  // Relative paths go through as they are; an absolute URL only on the site's own origin.
  function allowed(value: string) {
    return (
      (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) ||
      (value.startsWith("https://shop.example") && !/[\s<>"']/.test(value))
    );
  }
  function server(value: string): Record<string, string> {
    return { Location: allowed(value) ? value : "/" };
  }

  test("is probed again for another kind of value, not for the same kind", async () => {
    expect(await scan("/account", server)).toMatchObject({ severity: "low" });
    const absolute = await scan("https://shop.example/cart", server);
    expect(absolute).toMatchObject({ redirectPosition: "host-suffix", severity: "high" });
    const sent: string[] = [];
    expect(await scan("/orders", server, sent)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  test("a high redirect is deduped by name", async () => {
    await scan("https://shop.example/cart", server);
    const sent: string[] = [];
    expect(await scan("/orders", server, sent)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });
});

const SITE = { https: true, host: "shop.example", canSendDoubleSlashPath: true };

describe("redirectShapes", () => {
  function param(source: ParamSource): RequestParameter {
    return {
      key: "next",
      value: "x",
      source,
      method: "GET",
      code: 302,
    };
  }

  test("a relative value tries // and /\\ first, then forms a filter on // lets through", () => {
    const values = redirectShapes(param("URL"), "/account", "C", SITE).map((shape) => shape.value);
    expect(values).toEqual([
      "//C.invalid/",
      "/\\C.invalid/",
      "https://C.invalid/",
      "http:/C.invalid/",
      "https://C.invalid/?shop.example",
    ]);
  });

  test("the single-slash form takes the scheme the page does not use", () => {
    const values = redirectShapes(param("URL"), "/account", "C", {
      ...SITE,
      https: false,
    }).map((shape) => shape.value);
    expect(values).toContain("https:/C.invalid/");
    expect(values).not.toContain("http:/C.invalid/");
  });

  test("an absolute value adds its origin with . and @", () => {
    const values = redirectShapes(param("URL"), "https://shop.example/cart", "C", SITE).map(
      (shape) => shape.value,
    );
    expect(values).toEqual([
      "https://C.invalid/",
      "//C.invalid/",
      "http:/C.invalid/",
      "https://shop.example.C.invalid/",
      "https://shop.example@C.invalid/",
      "https://C.invalid\\@shop.example/",
    ]);
  });

  test("each test puts an attacker's host where the canary's was", () => {
    const tests = redirectShapes(param("URL"), "https://shop.example/cart", "C", SITE).map(
      (shape) => shape.test,
    );
    expect(tests).toContain("https://evil.com\\@shop.example/");
    expect(tests).toContain("http:/evil.com/");
  });

  test("a short value with no / or : gets none; / alone still does", () => {
    expect(redirectShapes(param("URL"), "1", "C", SITE)).toEqual([]);
    expect(redirectShapes(param("URL"), "/", "C", SITE)).not.toEqual([]);
  });

  test("a path segment gets one raw // probe with no dot, when the transport can send it", () => {
    const probe = [{ value: "/C", end: "C", test: "/evil%2ecom", raw: true }];
    expect(redirectShapes(param("Path"), "about", "C", SITE)).toEqual(probe);
    expect(redirectShapes(param("Path"), "about", "C", { ...SITE, https: false })).toEqual(probe);
    const blocked = { ...SITE, canSendDoubleSlashPath: false };
    expect(redirectShapes(param("Path"), "about", "C", blocked)).toEqual([]);
  });
});
