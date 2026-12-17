import { checkHeaderReflections } from "../src/analysis/headerReflection.js";
import { headerParamsStore } from "../src/stores/paramStore.js";
import { redirectShapes } from "../src/analysis/redirectShapes.js";

// Servers that check a redirect target before they redirect, and one that copies its path.
// The plain probe (a canary and test chars) is no URL, so each refuses it.

type Server = (value: string) => Record<string, string>;

const request = (query: string, path = "/go", tls = true) => ({
  toSpec: () => {
    let q = query;
    let p = path;
    return {
      getQuery: () => q,
      setQuery: (v: string) => {
        q = v;
      },
      getMethod: () => "GET",
      getPath: () => p,
      setPath: (v: string) => {
        p = v;
      },
      getHeader: (): string[] | undefined => undefined,
      getBody: (): { toText: () => string } | undefined => undefined,
      getTls: () => tls,
      getHost: () => "shop.example",
    };
  },
});

const response = (headers: Record<string, string>) => ({
  getCode: () => 302,
  getHeaders: () => headers,
  getBody: () => ({ toText: () => "" }),
});

const queryValue = (spec: any): string => {
  const pair = String(spec.getQuery())
    .split("&")
    .find((p) => p.startsWith("next="));
  return decodeURIComponent((pair ?? "next=").slice(5).replace(/\+/g, " "));
};

const serving = (server: Server, sent: string[] = []) =>
  ({
    console: { log: vi.fn() },
    requests: {
      send: async (spec: any) => {
        sent.push(queryValue(spec));
        return { response: response(server(queryValue(spec))) };
      },
    },
  }) as any;

async function scan(original: string, server: Server, sent: string[] = [], tls = true) {
  const query = `next=${encodeURIComponent(original)}`;
  const out = await checkHeaderReflections(
    request(query, "/go", tls),
    response(server(original)),
    serving(server, sent),
  );
  return out.find((f) => f.name === "next");
}

const isUrl = (v: string) => /^https?:\/\/[^\s<>"'\\]+$/.test(v);

beforeEach(() => {
  (headerParamsStore as any)._store = undefined;
});

describe("a redirect that refuses the plain probe", () => {
  test("a server that takes only a URL: host control, high", async () => {
    const f = await scan("https://shop.example/cart", (v) => ({ Location: isUrl(v) ? v : "/" }));
    expect(f).toMatchObject({ headers: ["Location"], redirectPosition: "host", severity: "high" });
    expect(f?.redirectTest).toBe("https://evil.com/");
  });

  test("a server that takes only a relative path takes /\\host: high", async () => {
    const relative = (v: string) => v.startsWith("/") && !v.startsWith("//") && !/[\s<>"']/.test(v);
    const f = await scan("/account", (v) => ({ Location: relative(v) ? v : "/" }));
    expect(f).toMatchObject({ redirectPosition: "host", severity: "high" });
    expect(f?.redirectTest).toBe("/\\evil.com/");
  });

  test("an allowlist that checks how the value starts: host-suffix, high", async () => {
    const allowed = (v: string) => v.startsWith("https://shop.example") && !/[\s<>"']/.test(v);
    const f = await scan("https://shop.example/cart", (v) => ({
      Location: allowed(v) ? v : "https://shop.example/",
    }));
    expect(f).toMatchObject({ redirectPosition: "host-suffix", severity: "high" });
    expect(f?.redirectTest).toBe("https://shop.example.evil.com/");
  });

  test("an allowlist on the exact host stays in the path: low", async () => {
    const allowed = (v: string) => {
      try {
        return new URL(v).host === "shop.example";
      } catch {
        return false;
      }
    };
    const sent: string[] = [];
    const f = await scan(
      "https://shop.example/cart",
      (v) => ({ Location: allowed(v) ? v : "https://shop.example/" }),
      sent,
    );
    expect(f).toMatchObject({ redirectPosition: "path", severity: "low" });
    expect(f?.redirectTest).toBeUndefined();
    expect(
      sent.some((v) => v.startsWith("https://shop.example/cart") && v.includes("hdrcanary")),
    ).toBe(true);
  });

  test("the value also set in a cookie keeps the redirect", async () => {
    const f = await scan("https://shop.example/cart", (v) => ({
      "Set-Cookie": `next=${encodeURIComponent(v)}; Path=/`,
      Location: isUrl(v) ? v : "/",
    }));
    expect(f?.headers).toEqual(expect.arrayContaining(["Location", "Set-Cookie"]));
    expect(f).toMatchObject({ redirectPosition: "host", severity: "high" });
  });

  // "https://host" comes back as "https:/host": a browser on an https page reads that as the
  // path "/host" on the same site, on an http page as the host.
  const collapsing = (v: string) => ({
    Location: /^(?:\/|https?:\/\/)[^\s<>"'\\]*$/.test(v) ? v.replace(/\/{2,}/g, "/") : "/",
  });

  test("a server that collapses // keeps an https page's own-scheme URL on the site", async () => {
    const f = await scan("/account", collapsing);
    expect(f).toMatchObject({ headers: ["Location"], redirectPosition: "path-root" });
    expect(f?.severity).not.toBe("high");
    expect(f?.redirectTest).toBeUndefined();
  });

  test("the same server on an http page lets https:/host leave: high", async () => {
    const f = await scan("/account", collapsing, [], false);
    expect(f).toMatchObject({ redirectPosition: "host", severity: "high" });
    expect(f?.redirectTest).toBe("https://evil.com/");
  });

  test("stops at the first target that leaves the site", async () => {
    const sent: string[] = [];
    await scan("https://shop.example/cart", (v) => ({ Location: isUrl(v) ? v : "/" }), sent);
    expect(sent.filter((v) => v.includes("hdrcanary"))).toHaveLength(2);
  });
});

describe("a probe that starts the redirect URL", () => {
  test("an unchecked redirect stays full-url, with a target that leaves as its test", async () => {
    const f = await scan("https://shop.example/cart", (v) => ({ Location: v }));
    expect(f).toMatchObject({
      redirectPosition: "full-url",
      severity: "high",
      redirectTest: "https://evil.com/",
    });
  });

  test("a filter on schemes lets // through: that is the test", async () => {
    const blocked = (v: string) => /^(https:\/|http:\/\/)/i.test(v);
    const f = await scan("/account", (v) => ({ Location: blocked(v) ? "/" : v }));
    expect(f).toMatchObject({ severity: "high", redirectTest: "//evil.com/" });
  });

  test("a filter on schemes and // lets the other scheme with one / through", async () => {
    const blocked = (v: string) => /^(https:\/|http:\/\/|[/\\]{2})/i.test(v);
    const f = await scan("/account", (v) => ({ Location: blocked(v) ? "/" : v }));
    expect(f).toMatchObject({ severity: "high", redirectTest: "http:/evil.com/" });
  });

  test("nothing else leaves the site: the generic test stays", async () => {
    const f = await scan("/account", (v) => ({ Location: /[/\\]{2}|:\//.test(v) ? "/" : v }));
    expect(f).toMatchObject({ redirectPosition: "full-url", severity: "high" });
    expect(f?.redirectTest).toBeUndefined();
  });
});

describe("a filter on the host a URL names", () => {
  test("a check on the host after the last @ takes host\\@own: high", async () => {
    // Reads the authority up to the first "/" and the host after its last "@".
    const own = (v: string) =>
      /^https?:\/\/([^/?#]*)/i.exec(v)?.[1]?.split("@").pop() === "shop.example";
    const f = await scan("https://shop.example/cart", (v) => ({
      Location: own(v) ? v : "https://shop.example/",
    }));
    expect(f).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "https://evil.com\\@shop.example/",
    });
  });

  test("the same check on a server that encodes the backslash: a user name, low", async () => {
    // As above, but the target is re-serialised: a backslash in the user name comes back as %5C,
    // which ends nothing, so the browser still goes to the site.
    const own = (v: string) =>
      /^https?:\/\/([^/?#]*)/i.exec(v)?.[1]?.split("@").pop() === "shop.example";
    const f = await scan("https://shop.example/cart", (v) => ({
      Location: own(v) ? v.replace(/\\/g, "%5C") : "https://shop.example/",
    }));
    // The probe appended to the original value (in its path) is as low, with more chars.
    expect(f).toMatchObject({ redirectPosition: "path", severity: "low" });
    expect(f?.redirectTest).toBeUndefined();
  });

  test("a check that the value contains the site's host, on a relative value: high", async () => {
    const f = await scan("/home?from=shop.example", (v) => ({
      Location: v.includes("shop.example") ? v : "/",
    }));
    expect(f).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "https://evil.com/?shop.example",
    });
  });
});

test("a value already in a fixed site's query is not probed further", async () => {
  const sent: string[] = [];
  const f = await scan("1", (v) => ({ Location: `https://shop.example/p?page=${v}` }), sent);
  expect(f).toMatchObject({ redirectPosition: "query", severity: "low" });
  expect(sent.filter((v) => v.includes("hdrcanary"))).toHaveLength(1);
});

describe("a redirect that copies the path and adds a trailing /", () => {
  // A static-site function: no extension in the last segment, so redirect to path + "/".
  const trailingSlash = (path: string): Record<string, string> =>
    /\.[a-z0-9]+$/i.test(path) ? {} : { Location: `${path}/` };
  const pathServer = (sent: string[]) =>
    ({
      console: { log: vi.fn() },
      requests: {
        send: async (spec: any) => {
          sent.push(spec.getPath());
          return { response: response(trailingSlash(spec.getPath())) };
        },
      },
    }) as any;
  const onScheme = (https: boolean) => ({
    toSpec: () => ({
      ...request("", "/about").toSpec(),
      getTls: () => https,
    }),
  });

  test("over HTTPS a path starting // leaves the site: host, high", async () => {
    const sent: string[] = [];
    const out = await checkHeaderReflections(
      onScheme(true),
      response(trailingSlash("/about")),
      pathServer(sent),
    );
    expect(out.find((f) => f.source === "Path")).toMatchObject({
      redirectPosition: "host",
      severity: "high",
      redirectTest: "/evil%2ecom",
    });
    expect(sent.some((p) => /^\/\/hdrcanary[a-z0-9]+$/.test(p))).toBe(true);
  });

  test("over plain HTTP no // path is sent", async () => {
    const sent: string[] = [];
    const out = await checkHeaderReflections(
      onScheme(false),
      response(trailingSlash("/about")),
      pathServer(sent),
    );
    expect(out.find((f) => f.source === "Path")).toMatchObject({ severity: "low" });
    expect(sent.some((p) => p.startsWith("//"))).toBe(false);
  });
});

describe("a redirect confirmed below high", () => {
  // Relative paths go through as they are; an absolute URL only on the site's own origin.
  const allowed = (v: string) =>
    (v.startsWith("/") && !v.startsWith("//") && !v.startsWith("/\\")) ||
    (v.startsWith("https://shop.example") && !/[\s<>"']/.test(v));
  const server: Server = (v) => ({ Location: allowed(v) ? v : "/" });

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

const SITE = { https: true, host: "shop.example" };

describe("redirectShapes", () => {
  const param = (source: string) => ({ key: "next", value: "x", source, method: "GET", code: 302 });

  test("a relative value tries // and /\\ first, then forms a filter on // lets through", () => {
    const values = redirectShapes(param("URL") as any, "/account", "C", SITE).map((s) => s.value);
    expect(values).toEqual([
      "//C.invalid/",
      "/\\C.invalid/",
      "https://C.invalid/",
      "http:/C.invalid/",
      "https://C.invalid/?shop.example",
    ]);
  });

  test("the single-slash form takes the scheme the page does not use", () => {
    const values = redirectShapes(param("URL") as any, "/account", "C", {
      ...SITE,
      https: false,
    }).map((s) => s.value);
    expect(values).toContain("https:/C.invalid/");
    expect(values).not.toContain("http:/C.invalid/");
  });

  test("an absolute value adds its origin with . and @", () => {
    const values = redirectShapes(param("URL") as any, "https://shop.example/cart", "C", SITE).map(
      (s) => s.value,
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
    const tests = redirectShapes(param("URL") as any, "https://shop.example/cart", "C", SITE).map(
      (s) => s.test,
    );
    expect(tests).toContain("https://evil.com\\@shop.example/");
    expect(tests).toContain("http:/evil.com/");
  });

  test("a short value with no / or : gets none; / alone still does", () => {
    expect(redirectShapes(param("URL") as any, "1", "C", SITE)).toEqual([]);
    expect(redirectShapes(param("URL") as any, "/", "C", SITE)).not.toEqual([]);
  });

  test("a path segment gets one raw // probe with no dot, over HTTPS only", () => {
    expect(redirectShapes(param("Path") as any, "about", "C", SITE)).toEqual([
      { value: "/C", end: "C", test: "/evil%2ecom", raw: true },
    ]);
    expect(redirectShapes(param("Path") as any, "about", "C", { ...SITE, https: false })).toEqual(
      [],
    );
  });
});
