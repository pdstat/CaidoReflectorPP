import {
  applyCacheability,
  checkCacheHeaders,
  containsIgnoringCase,
  isCacheable,
} from "../src/analysis/cache.js";
import { applyRequestHeaderDelivery } from "../src/analysis/delivery.js";
import { gadgetFor } from "../src/analysis/gadgets.js";
import { generateReport } from "../src/analysis/reporting.js";
import { ConfigStore } from "../src/stores/configStore.js";
import type { AnalyzedReflectedParameter } from "../src/core/types.js";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

type Headers = Record<string, string>;

const responseOf = (headers: Headers, body = "") => ({
  getCode: () => 200,
  getHeaders: () => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
  getHeader: (n: string) => {
    const k = Object.keys(headers).find((h) => h.toLowerCase() === n.toLowerCase());
    return k ? [headers[k]!] : undefined;
  },
  getBody: () => ({ toText: () => body }),
});

describe("isCacheable", () => {
  test.each([
    [{ "Cache-Control": "public, max-age=60" }, true],
    [{ "Cache-Control": "max-age=0" }, false],
    [{ "Cache-Control": "public, s-maxage=0, max-age=60" }, false],
    [{ "Cache-Control": "private, max-age=60" }, false],
    [{ "Cache-Control": "no-store" }, false],
    [{ "Cache-Control": "private", "X-Cache": "HIT from edge" }, true],
    [{ "Cache-Control": "private, no-store", "X-Cache": "HIT, MISS" }, false],
    [{ "Cache-Control": "no-store, max-age=0", "X-Cache": "MISS, MISS" }, false],
    [{ "Cache-Control": "private", "X-Cache": "Miss from cloudfront" }, false],
    [{ "Cache-Control": "private", Age: "0" }, false],
    [{ "Cache-Control": "private", Age: "30" }, true],
    [{ "Cache-Control": "max-age=30", Age: "0", "X-Cache": "MISS, MISS" }, true],
    [{ Age: "12" }, true],
    [{ "CF-Cache-Status": "MISS" }, true],
    [{ "CF-Cache-Status": "DYNAMIC" }, false],
    [{ Date: "Sun, 06 Dec 2026 10:00:00 GMT", Expires: "Sun, 06 Dec 2026 11:00:00 GMT" }, true],
    [{ Date: "Sun, 06 Dec 2026 10:00:00 GMT", Expires: "Sun, 06 Dec 2026 09:00:00 GMT" }, false],
    [{ "Cache-Control": "public, max-age=60", Vary: "*" }, false],
    [{}, false],
  ])("%j → %s", (headers, expected) => {
    expect(isCacheable(responseOf(headers))).toBe(expected);
  });
});

describe("cacheable reflections (passive)", () => {
  const get = { getMethod: () => "GET" };
  const cached = responseOf({ "Cache-Control": "public, max-age=300" });
  const finding = (over: Partial<AnalyzedReflectedParameter> = {}): AnalyzedReflectedParameter => ({
    name: "header:User-Agent",
    source: "Header",
    context: "html",
    matches: [[0, 0]],
    severity: "critical",
    confirmed: true,
    aggressive: ["<", ">"],
    ...over,
  });

  test("a request header on a cacheable page is a candidate, with the severity it was capped from", () => {
    const [p] = applyCacheability(applyRequestHeaderDelivery([finding()]), get, cached);
    expect(p!.severity).toBe("low");
    expect(gadgetFor(p!)).toBe("cache-poison-candidate");
    expect(generateReport(p!)).toContain(
      "one request serves the reflection to every visitor (critical if an attacker sets it)",
    );
  });

  test("a value in Timing-Allow-Origin and another header is still a candidate", () => {
    const p = finding({
      name: "header:Origin",
      context: "Response Header",
      headers: ["Timing-Allow-Origin", "Access-Control-Allow-Origin"],
    });
    expect(applyCacheability([p], get, cached)[0]!.gadget).toBe("cache-poison-candidate");
  });

  test("a cookie keeps its severity and gains the flag", () => {
    const [p] = applyCacheability([finding({ name: "session", source: "Cookie" })], get, cached);
    expect(p!.severity).toBe("critical");
    expect(gadgetFor(p!)).toBe("cache-poison-candidate");
    expect(generateReport(p!)).toContain("from a cookie not listed in `Vary`");
  });

  test.each([
    [
      "the header is in Vary",
      finding(),
      get,
      responseOf({ "Cache-Control": "public, max-age=300", Vary: "Accept-Encoding, User-Agent" }),
    ],
    [
      "the cookie is in Vary",
      finding({ name: "s", source: "Cookie" }),
      get,
      responseOf({ "Cache-Control": "public, max-age=300", Vary: "Cookie" }),
    ],
    ["the source is the URL", finding({ name: "q", source: "URL" }), get, cached],
    ["the request is a POST", finding(), { getMethod: () => "POST" }, cached],
    ["the reflection is unconfirmed", finding({ confirmed: false, severity: "info" }), get, cached],
    ["the page is not cacheable", finding(), get, responseOf({ "Cache-Control": "no-store" })],
    [
      "the value lands only in Timing-Allow-Origin",
      finding({
        name: "header:Origin",
        context: "Response Header",
        headers: ["Timing-Allow-Origin"],
      }),
      get,
      cached,
    ],
    [
      "a private, no-store page missed at the edge",
      finding({ name: "sid", source: "Cookie" }),
      get,
      responseOf({ "Cache-Control": "private, no-store", "X-Cache": "HIT, MISS" }),
    ],
  ])("no candidate when %s", (_why, p, request, response) => {
    expect(applyCacheability([p], request, response)[0]!.gadget).toBeUndefined();
  });
});

// A server that trusts forwarding headers. `render` gets the request headers (lowercased
// names) and the query, and gives the body and any response headers.
type Render = (h: Headers, query: string) => { body?: string; headers?: Headers };

function server(render: Render, path: string) {
  const sent: Array<{ headers: Headers; query: string }> = [];
  const specOf = (state: { headers: Headers; query: string }) => {
    const s = { headers: { ...state.headers }, query: state.query };
    return {
      getQuery: () => s.query,
      setQuery: (q: string) => {
        s.query = q;
      },
      getBody: (): undefined => undefined,
      setBody: () => {},
      getMethod: () => "GET",
      getHost: () => "cache.test",
      getPath: () => path,
      getTls: () => false,
      getPort: () => 80,
      getHeader: (n: string) => (s.headers[n] !== undefined ? [s.headers[n]!] : undefined),
      getHeaders: () => s.headers,
      setHeader: (n: string, v: string) => {
        s.headers[n] = v;
      },
      snapshot: () => ({ headers: { ...s.headers }, query: s.query }),
    };
  };
  const requestOf = (state: { headers: Headers; query: string }) => ({
    toSpec: () => specOf(state),
    getMethod: () => "GET",
    getHost: () => "cache.test",
    getPath: () => path,
    getTls: () => false,
    getPort: () => 80,
    getQuery: () => state.query,
    getHeaders: () => state.headers,
  });
  const respond = (state: { headers: Headers; query: string }) => {
    const lower = Object.fromEntries(
      Object.entries(state.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const out = render(lower, state.query);
    return responseOf(
      { "Content-Type": "text/html", ...out.headers },
      `<html><body>${out.body ?? ""}</body></html>`,
    );
  };
  const sdk = {
    console: { log: () => {} },
    requests: {
      send: async (spec: any) => {
        const s = spec.snapshot();
        sent.push(s);
        return { request: requestOf(s), response: respond(s) };
      },
    },
  };
  return { sdk, sent, request: requestOf({ headers: {}, query: "a=1" }) };
}

const run = (srv: ReturnType<typeof server>, scan = { body: true, headers: true }) =>
  checkCacheHeaders(srv.request, srv.sdk, false, scan);

beforeAll(() => ConfigStore.setNoSniffContentTypes(new Set(DEFAULT_NO_SNIFF_CONTENT_TYPES)));
beforeEach(() => {
  ConfigStore.setExtendedProbes(true);
  ConfigStore.setCheckRequestHeaderReflections(true);
});

describe("forwarding headers (active)", () => {
  test("X-Forwarded-Host in a script src is a Header source, probed with a fresh cache-buster", async () => {
    const srv = server(
      (h) => ({
        body: `<script src="//${h["x-forwarded-host"] ?? "cache.test"}/app.js"></script>`,
      }),
      "/xfh",
    );
    const found = await run(srv);
    const p = found.find((f) => f.name === "header:X-Forwarded-Host");
    expect(p?.source).toBe("Header");
    expect(p?.confirmed).toBe(true);
    expect(["high", "critical"]).toContain(p?.severity);
    expect(p?.evidence).toMatch(
      /^sent X-Forwarded-Host: \w+: \.\.\..*<script src="\/\/\w+\/app\.js">/,
    );
    const busters = srv.sent.map((s) => s.query.split("&")[1]);
    expect(srv.sent.length).toBeGreaterThan(3);
    expect(new Set(busters).size).toBe(srv.sent.length);
    expect(srv.sent.every((s) => s.query.startsWith("a=1&"))).toBe(true);
  });

  test("Forwarded keeps its host= prefix on every probe", async () => {
    const host = (h: Headers) => /host=([^;]*)/.exec(h["forwarded"] ?? "")?.[1] ?? "";
    const srv = server((h) => ({ body: `<p>Served for ${host(h)}</p>` }), "/fwd");
    const p = (await run(srv)).find((f) => f.name === "header:Forwarded");
    expect(p?.aggressive).toContain("<");
    expect(
      srv.sent
        .filter((s) => s.headers["Forwarded"])
        .every((s) => s.headers["Forwarded"]!.startsWith("host=")),
    ).toBe(true);
  });

  test("X-Original-URL is sent apart from the host headers, with a leading slash", async () => {
    const srv = server(
      (h) => ({
        body: h["x-original-url"] ? `<p>No route for ${h["x-original-url"]}</p>` : "home",
      }),
      "/rewrite",
    );
    const p = (await run(srv)).find((f) => f.name === "header:X-Original-URL");
    expect(p?.confirmed).toBe(true);
    expect(p?.evidence).toMatch(/^sent X-Original-URL: \/\w+:/);
    expect(srv.sent.some((s) => s.headers["X-Original-URL"] && s.headers["X-Forwarded-Host"])).toBe(
      false,
    );
  });

  test("a marker in a response header goes through the header check", async () => {
    const srv = server(
      (h) => ({ headers: { Location: `http://${h["x-forwarded-host"] ?? "cache.test"}/login` } }),
      "/redir",
    );
    const p = (await run(srv)).find((f) => f.name === "header:X-Forwarded-Host");
    expect(p?.headers).toEqual(["Location"]);
    expect(p?.evidence).toMatch(/^sent X-Forwarded-Host: \w+: Location: http:\/\/\w+\/login$/);
    expect(new Set(srv.sent.map((s) => s.query)).size).toBe(srv.sent.length);
  });

  test("each finding's evidence is from where it was found", async () => {
    const srv = server((h) => {
      const host = h["x-forwarded-host"] ?? "cache.test";
      return {
        body: `<a href="http://${host}/login">login</a>`,
        headers: { Link: `<http://${host}/a.css>; rel=preload` },
      };
    }, "/both");
    const found = (await run(srv)).filter((f) => f.name === "header:X-Forwarded-Host");
    expect(found.find((f) => f.headers?.length)?.evidence).toMatch(/: Link: </);
    expect(found.find((f) => !f.headers?.length)?.evidence).toMatch(/: \.\.\..*<a href=/);
  });

  test("a response header is not probed when response headers are not checked", async () => {
    const srv = server(
      (h) => ({ headers: { Location: `http://${h["x-forwarded-host"] ?? "x"}/login` } }),
      "/redir-off",
    );
    expect(await run(srv, { body: true, headers: false })).toEqual([]);
    expect(srv.sent).toHaveLength(2);
  });

  test("nothing reflected: two requests, once per endpoint", async () => {
    const srv = server(() => ({ body: "static" }), "/static");
    expect(await run(srv)).toEqual([]);
    expect(await run(srv)).toEqual([]);
    expect(srv.sent).toHaveLength(2);
  });

  test("a header the request already carries is left to the normal scan", async () => {
    const srv = server((h) => ({ body: h["x-forwarded-host"] ?? "" }), "/carried");
    const request = { ...srv.request, getHeaders: () => ({ "X-Forwarded-Host": "cache.test" }) };
    await checkCacheHeaders(request, srv.sdk, false, { body: true, headers: true });
    expect(srv.sent[0]!.headers["X-Forwarded-Host"]).toBeUndefined();
  });

  test.each([
    ["Extended probes are off", () => ConfigStore.setExtendedProbes(false), "/off1"],
    [
      "request headers are not checked",
      () => ConfigStore.setCheckRequestHeaderReflections(false),
      "/off2",
    ],
  ])("no requests when %s", async (_why, setup, path) => {
    setup();
    const srv = server((h) => ({ body: h["x-forwarded-host"] ?? "" }), path);
    expect(await run(srv)).toEqual([]);
    expect(srv.sent).toHaveLength(0);
  });

  test("no requests for a POST", async () => {
    const srv = server((h) => ({ body: h["x-forwarded-host"] ?? "" }), "/post");
    const request = { ...srv.request, getMethod: () => "POST" };
    expect(await checkCacheHeaders(request, srv.sdk, false, { body: true, headers: true })).toEqual(
      [],
    );
    expect(srv.sent).toHaveLength(0);
  });
});

describe("containsIgnoringCase", () => {
  const reference = (body: string, needles: string[]) =>
    needles.map((n) => body.toLowerCase().includes(n));

  test("finds a needle in any case across every lowercased-slice boundary", async () => {
    const slice = 1 << 20;
    const filler = "x".repeat(3 * slice);
    for (const at of [0, slice - 7, slice - 3, slice, 2 * slice - 1, 3 * slice - 8]) {
      const body = filler.slice(0, at) + "AbCd1234" + filler.slice(at);
      const needles = ["abcd1234", "zzzz9999"];
      expect(await containsIgnoringCase(body, needles)).toEqual(reference(body, needles));
    }
  });

  test("matches lowercasing the whole body on small inputs", async () => {
    for (const body of ["", "abc", "ABC", "a\u212Ab", "x\u0130y", "MiXeD123"]) {
      const needles = ["", "abc", "akb", "mixed123", "xi", "q"];
      const found = await containsIgnoringCase(body, needles);
      expect([body, found]).toEqual([body, reference(body, needles)]);
    }
  });
});

describe("each endpoint is probed once per session", () => {
  test("again only after the scan that probed it is aborted", async () => {
    const srv = server(() => ({}), "/abort");
    const scan = { onAbort: [] as Array<() => void> };
    const sdk = { ...srv.sdk, scan };
    await checkCacheHeaders(srv.request, sdk, false, { body: true, headers: true });
    const first = srv.sent.length;
    expect(first).toBeGreaterThan(0);
    await checkCacheHeaders(srv.request, sdk, false, { body: true, headers: true });
    expect(srv.sent.length).toBe(first);
    for (const undo of scan.onAbort) undo();
    await checkCacheHeaders(srv.request, sdk, false, { body: true, headers: true });
    expect(srv.sent.length).toBe(2 * first);
  });
});
