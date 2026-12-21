import { createScan } from "#core/scan";
import {
  applyCacheability,
  checkCacheHeaders,
  containsIgnoringCase,
  isCacheable,
} from "#analysis/cache";
import { applyRequestHeaderDelivery } from "#analysis/delivery";
import { gadgetFor } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { ProbeSpec } from "#core/http";
import type { AnalyzedReflectedParameter } from "#core/types";
import { fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";
import { standardHooks } from "#core/hooks";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

// The clock the cacheability checks read when a response has an Expires but no Date.
const NOW = Date.parse("Sun, 06 Dec 2026 10:30:00 GMT");
const HOOKS = standardHooks(() => undefined);

type Headers = Record<string, string>;

function responseOf(headers: Headers, body = "") {
  return fakeResponse({ headers, body });
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}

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
    [{ Expires: "Sun, 06 Dec 2026 11:00:00 GMT" }, true],
    [{ Expires: "Sun, 06 Dec 2026 10:00:00 GMT" }, false],
    [{ "Cache-Control": "public, max-age=60", Vary: "*" }, false],
    [{}, false],
  ])("%j → %s", (headers, isExpectedCacheable) => {
    expect(isCacheable(responseOf(headers), NOW)).toBe(isExpectedCacheable);
  });
});

describe("cacheable reflections (passive)", () => {
  const get = fakeRequest({ method: "GET" });
  const cached = responseOf({ "Cache-Control": "public, max-age=300" });
  function finding(over: Partial<AnalyzedReflectedParameter> = {}): AnalyzedReflectedParameter {
    return {
      name: "header:User-Agent",
      source: "Header",
      context: "html",
      matches: [[0, 0]],
      severity: "critical",
      confirmed: true,
      aggressive: ["<", ">"],
      ...over,
    };
  }

  test("a request header on a cacheable page is a candidate, with the severity it was capped from", () => {
    const [reflection] = applyCacheability(
      applyRequestHeaderDelivery([finding()]),
      get,
      cached,
      NOW,
    );
    expect(reflection?.severity).toBe("low");
    expect(gadgetFor(defined(reflection))).toBe("cache-poison-candidate");
    expect(generateReport(defined(reflection))).toContain(
      "one request serves the reflection to every visitor (critical if an attacker sets it)",
    );
  });

  test("a value in Timing-Allow-Origin and another header is still a candidate", () => {
    const reflection = finding({
      name: "header:Origin",
      context: "Response Header",
      headers: ["Timing-Allow-Origin", "Access-Control-Allow-Origin"],
    });
    expect(applyCacheability([reflection], get, cached, NOW)[0]?.gadget).toBe(
      "cache-poison-candidate",
    );
  });

  test("a cookie keeps its severity and gains the flag", () => {
    const [reflection] = applyCacheability(
      [finding({ name: "session", source: "Cookie" })],
      get,
      cached,
      NOW,
    );
    expect(reflection?.severity).toBe("critical");
    expect(gadgetFor(defined(reflection))).toBe("cache-poison-candidate");
    expect(generateReport(defined(reflection))).toContain("from a cookie not listed in `Vary`");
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
    ["the request is a POST", finding(), fakeRequest({ method: "POST" }), cached],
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
  ])("no candidate when %s", (_why, reflection, request, response) => {
    expect(
      defined(applyCacheability([reflection], request, response, NOW)[0]).gadget,
    ).toBeUndefined();
  });
});

// A server that trusts forwarding headers. `render` gets the request headers (lowercased
// names) and the query, and gives the body and any response headers.
type Render = (h: Headers, query: string) => { body?: string; headers?: Headers };

function server(render: Render, path: string) {
  const sent: Array<{ headers: Headers; query: string }> = [];
  function snapshot(spec: ProbeSpec) {
    return {
      headers: Object.fromEntries(
        Object.entries(spec.getHeaders()).map(([name, values]) => [name, values.join(", ")]),
      ),
      query: spec.getQuery(),
    };
  }
  function requestOf(state: { headers: Headers; query: string }) {
    return fakeRequest({ url: `http://cache.test${path}?${state.query}`, headers: state.headers });
  }
  function respond(state: { headers: Headers; query: string }) {
    const lower = Object.fromEntries(
      Object.entries(state.headers).map(([k, value]) => [k.toLowerCase(), value]),
    );
    const out = render(lower, state.query);
    return responseOf(
      { "Content-Type": "text/html", ...out.headers },
      `<html><body>${out.body ?? ""}</body></html>`,
    );
  }
  const sdk = fakeScanSdk((spec) => {
    const snap = snapshot(spec);
    sent.push(snap);
    return Promise.resolve({ request: requestOf(snap), response: respond(snap) });
  });
  return { sdk, sent, request: requestOf({ headers: {}, query: "a=1" }) };
}

function run(srv: ReturnType<typeof server>, scan = { body: true, headers: true }) {
  return checkCacheHeaders(srv.request, srv.sdk, false, scan);
}

beforeAll(() => {
  testEngine.setOptions({ noSniffContentTypes: DEFAULT_NO_SNIFF_CONTENT_TYPES });
});
beforeEach(() => {
  testEngine.setOptions({ extendedProbes: true });
  testEngine.setOptions({ checkRequestHeaderReflections: true });
});

describe("forwarding headers (active)", () => {
  test("X-Forwarded-Host in a script src is a Header source, probed with a fresh cache-buster", async () => {
    const srv = server(
      (headers) => ({
        body: `<script src="//${headers["x-forwarded-host"] ?? "cache.test"}/app.js"></script>`,
      }),
      "/xfh",
    );
    const found = await run(srv);
    const hostFinding = found.find((finding) => finding.name === "header:X-Forwarded-Host");
    expect(hostFinding?.source).toBe("Header");
    expect(hostFinding?.confirmed).toBe(true);
    expect(["high", "critical"]).toContain(hostFinding?.severity);
    expect(hostFinding?.evidence).toMatch(
      /^sent X-Forwarded-Host: \w+: \.\.\..*<script src="\/\/\w+\/app\.js">/,
    );
    const busters = srv.sent.map((sent) => sent.query.split("&")[1]);
    expect(srv.sent.length).toBeGreaterThan(3);
    expect(new Set(busters).size).toBe(srv.sent.length);
    expect(srv.sent.every((sent) => sent.query.startsWith("a=1&"))).toBe(true);
  });

  test("Forwarded keeps its host= prefix on every probe", async () => {
    function host(headers: Headers) {
      return /host=([^;]*)/.exec(headers["forwarded"] ?? "")?.[1] ?? "";
    }
    const srv = server((headers) => ({ body: `<p>Served for ${host(headers)}</p>` }), "/fwd");
    const forwarded = (await run(srv)).find((finding) => finding.name === "header:Forwarded");
    expect(forwarded?.aggressive).toContain("<");
    expect(
      srv.sent
        .filter((sent) => sent.headers["Forwarded"])
        .every((sent) => sent.headers["Forwarded"]?.startsWith("host=") === true),
    ).toBe(true);
  });

  test("X-Original-URL is sent apart from the host headers, with a leading slash", async () => {
    const srv = server(
      (headers) => ({
        body: headers["x-original-url"]
          ? `<p>No route for ${headers["x-original-url"]}</p>`
          : "home",
      }),
      "/rewrite",
    );
    const originalUrl = (await run(srv)).find(
      (finding) => finding.name === "header:X-Original-URL",
    );
    expect(originalUrl?.confirmed).toBe(true);
    expect(originalUrl?.evidence).toMatch(/^sent X-Original-URL: \/\w+:/);
    expect(
      srv.sent.some((sent) => sent.headers["X-Original-URL"] && sent.headers["X-Forwarded-Host"]),
    ).toBe(false);
  });

  test("a marker in a response header goes through the header check", async () => {
    const srv = server(
      (reqHeaders) => ({
        headers: { Location: `http://${reqHeaders["x-forwarded-host"] ?? "cache.test"}/login` },
      }),
      "/redir",
    );
    const hostFinding = (await run(srv)).find(
      (finding) => finding.name === "header:X-Forwarded-Host",
    );
    expect(hostFinding?.headers).toEqual(["Location"]);
    expect(hostFinding?.evidence).toMatch(
      /^sent X-Forwarded-Host: \w+: Location: http:\/\/\w+\/login$/,
    );
    expect(new Set(srv.sent.map((sent) => sent.query)).size).toBe(srv.sent.length);
  });

  test("each finding's evidence is from where it was found", async () => {
    const srv = server((reqHeaders) => {
      const host = reqHeaders["x-forwarded-host"] ?? "cache.test";
      return {
        body: `<a href="http://${host}/login">login</a>`,
        headers: { Link: `<http://${host}/a.css>; rel=preload` },
      };
    }, "/both");
    const found = (await run(srv)).filter((finding) => finding.name === "header:X-Forwarded-Host");
    expect(found.find((finding) => finding.headers?.length)?.evidence).toMatch(/: Link: </);
    expect(found.find((finding) => !finding.headers?.length)?.evidence).toMatch(
      /: \.\.\..*<a href=/,
    );
  });

  test("a response header is not probed when response headers are not checked", async () => {
    const srv = server(
      (reqHeaders) => ({
        headers: { Location: `http://${reqHeaders["x-forwarded-host"] ?? "x"}/login` },
      }),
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
    const srv = server((headers) => ({ body: headers["x-forwarded-host"] ?? "" }), "/carried");
    const request = { ...srv.request, getHeaders: () => ({ "X-Forwarded-Host": ["cache.test"] }) };
    await checkCacheHeaders(request, srv.sdk, false, { body: true, headers: true });
    expect(defined(srv.sent[0]).headers["X-Forwarded-Host"]).toBeUndefined();
  });

  test.each([
    [
      "Extended probes are off",
      () => {
        testEngine.setOptions({ extendedProbes: false });
      },
      "/off1",
    ],
    [
      "request headers are not checked",
      () => {
        testEngine.setOptions({ checkRequestHeaderReflections: false });
      },
      "/off2",
    ],
  ])("no requests when %s", async (_why, setup, path) => {
    setup();
    const srv = server((headers) => ({ body: headers["x-forwarded-host"] ?? "" }), path);
    expect(await run(srv)).toEqual([]);
    expect(srv.sent).toHaveLength(0);
  });

  test("no requests for a POST", async () => {
    const srv = server((headers) => ({ body: headers["x-forwarded-host"] ?? "" }), "/post");
    const request = { ...srv.request, getMethod: () => "POST" };
    expect(await checkCacheHeaders(request, srv.sdk, false, { body: true, headers: true })).toEqual(
      [],
    );
    expect(srv.sent).toHaveLength(0);
  });
});

describe("containsIgnoringCase", () => {
  function reference(body: string, needles: string[]) {
    return needles.map((needle) => body.toLowerCase().includes(needle));
  }

  test("finds a needle in any case across every lowercased-slice boundary", async () => {
    const slice = 1 << 20;
    const filler = "x".repeat(3 * slice);
    for (const offset of [0, slice - 7, slice - 3, slice, 2 * slice - 1, 3 * slice - 8]) {
      const body = filler.slice(0, offset) + "AbCd1234" + filler.slice(offset);
      const needles = ["abcd1234", "zzzz9999"];
      expect(await containsIgnoringCase(body, needles, HOOKS)).toEqual(reference(body, needles));
    }
  });

  test("matches lowercasing the whole body on small inputs", async () => {
    for (const body of ["", "abc", "ABC", "a\u212Ab", "x\u0130y", "MiXeD123"]) {
      const needles = ["", "abc", "akb", "mixed123", "xi", "q"];
      const found = await containsIgnoringCase(body, needles, HOOKS);
      expect([body, found]).toEqual([body, reference(body, needles)]);
    }
  });
});

describe("each endpoint is probed once per session", () => {
  test("again only after the scan that probed it is aborted", async () => {
    const srv = server(() => ({}), "/abort");
    const { sdk } = srv;
    await checkCacheHeaders(srv.request, sdk, false, { body: true, headers: true });
    const first = srv.sent.length;
    expect(first).toBeGreaterThan(0);
    await checkCacheHeaders(srv.request, sdk, false, { body: true, headers: true });
    expect(srv.sent.length).toBe(first);
    sdk.scan.abort("test");
    const next = { ...sdk, scan: createScan(2, 0, () => undefined) };
    await checkCacheHeaders(srv.request, next, false, { body: true, headers: true });
    expect(srv.sent.length).toBe(2 * first);
  });
});
