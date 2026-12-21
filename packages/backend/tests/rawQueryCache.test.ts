import { checkRawQueryCache, type RawQuerySite } from "#analysis/rawQueryCache";
import { checkInputSources } from "#analysis/inputSources";
import type { HttpRequest, HttpResponse } from "#core/http";
import type { ScanSdk } from "#core/scan";
import { buildStructuredDataBlock, generateReport } from "#analysis/reporting";
import type { AnalyzedReflectedParameter } from "#core/types";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

type CacheKey = "unkeyed" | "decoded" | "raw" | "none";

interface SiteOpts {
  key: CacheKey;
  // How the origin writes the raw query into the page.
  echo?: (query: string) => string;
  cacheControl?: string;
}

function decoded(query: string): string {
  try {
    return decodeURIComponent(query);
  } catch {
    return query;
  }
}

function keyOf(key: CacheKey, query: string): string | undefined {
  if (key === "unkeyed") {
    return "/p";
  }
  if (key === "decoded") {
    return `/p?${decoded(query)}`;
  }
  return key === "raw" ? `/p?${query}` : undefined;
}

// An origin that writes the query string, as received, into a link's href, behind a cache
// that keys the query as `key` says.
function site(opts: SiteOpts) {
  const echo = opts.echo ?? ((query: string) => query);
  const stored = new Map<string, string>();
  const sent: string[] = [];
  const headers = {
    "Content-Type": "text/html",
    "Cache-Control": opts.cacheControl ?? "public, max-age=300",
  };
  function page(query: string): string {
    return `<html><head><link rel="canonical" href="https://c.test/p?${echo(query)}"></head></html>`;
  }
  const sdk = fakeScanSdk((spec) => {
    const query = spec.getQuery();
    sent.push(query);
    const key = keyOf(opts.key, query);
    const hit = key === undefined ? undefined : stored.get(key);
    if (key && hit === undefined) {
      stored.set(key, page(query));
    }
    const served = hit === undefined ? headers : { ...headers, "X-Cache": "HIT" };
    return Promise.resolve(
      fakeExchange(fakeResponse({ headers: served, body: hit ?? page(query) })),
    );
  });
  const response = fakeResponse({ headers, body: page(DISCOVERY_QUERY) });
  // Stores the page for `query`, as a visitor's own request would have.
  function prime(query: string): void {
    const key = keyOf(opts.key, query);
    if (key) {
      stored.set(key, page(query));
    }
  }
  return { sdk, sent, response, prime };
}

const DISCOVERY_PAIR = "k1=v1";
const DISCOVERY_QUERY = `a=1&${DISCOVERY_PAIR}`;

function siteOf(
  found: { sdk: ScanSdk; response: HttpResponse },
  req: HttpRequest = request,
): RawQuerySite {
  return { request: req, response: found.response, sdk: found.sdk, discoveryPair: DISCOVERY_PAIR };
}

const request = fakeRequest({ url: "http://c.test/p?a=1" });

const rawQuery: AnalyzedReflectedParameter = {
  name: "(raw query)",
  source: "RawUrl",
  context: 'URL Attribute (")',
  severity: "info",
  confirmed: false,
  matches: [[0, 0]],
};

describe("checkRawQueryCache", () => {
  test("a cache that ignores the query: medium", async () => {
    const { sdk, response } = site({ key: "unkeyed" });
    const out = await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
    expect(out).toMatchObject({ confirmed: true, severity: "medium", rawQueryCache: "unkeyed" });
    expect(out?.aggressive).toEqual([]);
  });

  test("a cache that decodes the query: medium", async () => {
    const { sdk, response } = site({ key: "decoded" });
    const out = await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
    expect(out).toMatchObject({
      confirmed: true,
      severity: "medium",
      rawQueryCache: "decoded-key",
    });
    expect(out?.aggressive).toEqual([]);
  });

  test.each<CacheKey>(["unkeyed", "decoded", "raw"])(
    "a %s cache is never sent raw chars",
    async (key) => {
      const { sdk, sent, response } = site({ key });
      await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.some((query) => /["'<>]/.test(query))).toBe(false);
    },
  );

  test("a cache that keys the raw query: a low cache-poison-candidate gadget", async () => {
    const { sdk, response } = site({ key: "raw" });
    const out = await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
    expect(out).toMatchObject({
      confirmed: true,
      severity: "low",
      gadget: "cache-poison-candidate",
      rawQueryCache: "raw-key",
    });
  });

  test.each<[string, SiteOpts]>([
    ["the origin decodes the query (the body probes cover it)", { key: "raw", echo: decoded }],
    ["no cache stores the page", { key: "none" }],
    ["the response is not cacheable", { key: "raw", cacheControl: "private, no-store" }],
  ])("no change when %s", async (_name, opts) => {
    const { sdk, response } = site(opts);
    expect(await checkRawQueryCache(siteOf({ sdk, response }), rawQuery)).toBeUndefined();
  });

  test("a first probe served the discovery copy proves the query unkeyed", async () => {
    const { sdk, sent, response, prime } = site({ key: "unkeyed" });
    prime(DISCOVERY_QUERY);
    const out = await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
    expect(out).toMatchObject({ confirmed: true, severity: "medium", rawQueryCache: "unkeyed" });
    expect(sent).toHaveLength(1);
  });

  test("a raw query the probes already rated medium or above is left alone", async () => {
    const { sdk, sent, response } = site({ key: "unkeyed" });
    const rated = { ...rawQuery, confirmed: true, severity: "high" as const };
    expect(await checkRawQueryCache(siteOf({ sdk, response }), rated)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  test("a POST is never re-sent", async () => {
    const { sdk, sent, response } = site({ key: "unkeyed" });
    const post = fakeRequest({ url: "http://c.test/p?a=1", method: "POST" });
    expect(await checkRawQueryCache(siteOf({ sdk, response }, post), rawQuery)).toBeUndefined();
    expect(sent).toHaveLength(0);
  });
});

describe("checkInputSources on a cache that ignores the query", () => {
  test("the visitor's stored copy answers discovery: the raw query is an unkeyed medium", async () => {
    const visited = fakeRequest({ url: "http://c2.test/p?rg=visitval" });
    const { sdk, sent, prime } = site({ key: "unkeyed" });
    prime("rg=visitval");
    const out = await checkInputSources(visited, sdk, false);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      name: "(raw query)",
      source: "RawUrl",
      confirmed: true,
      severity: "medium",
      rawQueryCache: "unkeyed",
    });
    expect(out[0]?.evidence).toContain("served the copy stored for the original query");
    expect(sent.some((query) => /["'<>]/.test(query))).toBe(false);
  });

  test("without a cache in front, a page echoing the raw query is not called unkeyed", async () => {
    const visited = fakeRequest({ url: "http://c3.test/p?rg=visitval" });
    const { sdk } = site({ key: "none" });
    const out = await checkInputSources(visited, sdk, false);
    expect(out.every((finding) => finding.rawQueryCache !== "unkeyed")).toBe(true);
  });
});

const CACHE_KEY_OF: Record<"unkeyed" | "decoded-key" | "raw-key", CacheKey> = {
  unkeyed: "unkeyed",
  "decoded-key": "decoded",
  "raw-key": "raw",
};

describe("raw query cache report", () => {
  test.each([
    ["unkeyed", "Raw chars were not sent"],
    ["decoded-key", "decodes the query before keying it"],
    ["raw-key", "keys the query as sent"],
  ] as const)("%s explains how a victim gets the raw copy", async (keying, text) => {
    const { sdk, response } = site({ key: CACHE_KEY_OF[keying] });
    const out = await checkRawQueryCache(siteOf({ sdk, response }), rawQuery);
    if (!out) {
      throw new Error("expected a finding");
    }
    const report = generateReport(out);
    expect(report).toContain("send the payload unencoded");
    expect(report).toContain(text);
    expect(report).not.toContain("not listed in `Vary`");
    expect(buildStructuredDataBlock([out])).toContain(`"rawQueryCache":"${keying}"`);
  });

  test("says why raw chars were not sent: the transport encodes them, or the cache", () => {
    const finding = { ...rawQuery, rawQueryCache: "unkeyed" as const };
    expect(generateReport(finding)).toContain("Raw chars were not sent (Caido encodes them)");
    const raw = { name: "curl", sendsRawQueryChars: true, sendsDoubleSlashPathOverHttp: true };
    const report = generateReport(finding, undefined, raw);
    expect(report).toContain("Raw chars were not sent (so the cache keeps no payload)");
    expect(report).not.toContain("encodes them");
  });
});
