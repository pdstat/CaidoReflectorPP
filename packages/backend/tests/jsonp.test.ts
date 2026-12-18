import { inCallbackPosition, observeCsp, registerJsonp, scriptHosts } from "#analysis/jsonp";
import { gadgetFor } from "#analysis/gadgets";
import { buildStructuredDataBlock, generateReport } from "#analysis/reporting";
import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import type { AnalyzedReflectedParameter } from "#core/types";
import {
  runFixture,
  type ReplayFixture,
  DEFAULT_NO_SNIFF_CONTENT_TYPES,
} from "./replay/replayHarness.js";

describe("callback position", () => {
  test.each([
    ['cb1({"a":1})', true],
    ['/**/ cb1({"a":1});', true],
    ["typeof cb1 === 'function' && cb1({})", true],
    ["x = 1; cb1 ({})", true],
    ['try{cb1({"a":1});}catch(e){}', true],
    ["if (ok) { cb1({}) }", true],
    ['var s = "cb1"; s({})', false],
    ["window.cb1({})", false],
    ["cb1 = {}", false],
  ])("%s → %s", (body, expected) => {
    const at = body.lastIndexOf("cb1");
    expect(inCallbackPosition(body, [[at, at + 3]])).toBe(expected);
  });

  // The regex form inCallbackPosition replaced, kept as the reference its answers must match.
  const reference = (body: string, start: number, end: number): boolean =>
    /(?:^|[;{}]|\*\/|&&|\|\|)\s*$/.test(body.slice(0, start)) && /^\s*\(/.test(body.slice(end));

  test("matches the regex form on random bodies at every offset", () => {
    const alphabet = [";", "{", "}", "*", "/", "&", "|", "(", " ", "\n", "\t", " ", " ", "x", "="];
    let seed = 7;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let n = 0; n < 300; n++) {
      let body = "";
      const length = Math.floor(next() * 14);
      for (let i = 0; i < length; i++) {
        body += alphabet[Math.floor(next() * alphabet.length)];
      }
      for (let start = 0; start <= body.length; start++) {
        for (let end = start; end <= body.length; end++) {
          expect([body, start, end, inCallbackPosition(body, [[start, end]])]).toEqual([
            body,
            start,
            end,
            reference(body, start, end),
          ]);
        }
      }
    }
  });

  test("stays fast with many matches in a multi-megabyte script", () => {
    const line = "var a = 'xchat';\n";
    const body = line.repeat(400_000);
    const matches: Array<[number, number]> = [];
    for (let n = 0; n < 400_000; n += 500) {
      matches.push([n * line.length + 9, n * line.length + 14]);
    }
    const started = Date.now();
    expect(inCallbackPosition(body, matches)).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("scriptHosts", () => {
  test("host sources of script-src, without keywords, * or bare schemes", () => {
    const hosts = scriptHosts(
      "default-src 'none'; script-src 'self' 'nonce-abc' https://cdn.a.com *.b.com c.com:8443/js/ * https:",
    );
    expect(hosts).toEqual([
      { scheme: "https", host: "cdn.a.com", port: undefined, path: undefined },
      { scheme: undefined, host: "*.b.com", port: undefined, path: undefined },
      { scheme: undefined, host: "c.com", port: "8443", path: "/js/" },
    ]);
  });

  test("default-src stands in for script-src", () => {
    expect(scriptHosts("default-src d.com; img-src *").map((h) => h.host)).toEqual(["d.com"]);
  });

  test.each([["script-src 'strict-dynamic' 'nonce-a' https://cdn.a.com"], ["img-src a.com"], [""]])(
    "%j allows no host",
    (csp) => {
      expect(scriptHosts(csp)).toEqual([]);
    },
  );
});

const req = (host: string, path: string, tls = true, port?: number) => ({
  getTls: () => tls,
  getHost: () => host,
  getPath: () => path,
  getPort: () => port ?? (tls ? 443 : 80),
});
const gadget = (name = "callback"): AnalyzedReflectedParameter => ({
  name,
  context: "JSONP Callback",
  source: "URL",
  matches: [[0, 0]],
  severity: "low",
  confirmed: true,
});

describe("CSP correlation", () => {
  test("a CSP seen first makes a later callback a medium bypass", () => {
    observeCsp("https://app1.test", "script-src 'self' https://api1.test");
    const p = registerJsonp(req("api1.test", "/jsonp"), {}, gadget());
    expect(p.context).toBe("JSONP Callback (CSP bypass)");
    expect(p.severity).toBe("medium");
    expect(p.cspBypassFor).toEqual(["https://app1.test"]);
    expect(gadgetFor(p)).toBeUndefined();
    expect(buildStructuredDataBlock([p])).toContain('"cspBypassFor":["https://app1.test"]');
    expect(generateReport(p)).toContain("**Allowed by script-src on:** https://app1.test");
  });

  test("a CSP seen later returns the callback once, with every origin allowing it", () => {
    expect(registerJsonp(req("api2.test", "/cb"), {}, gadget()).context).toBe("JSONP Callback");
    const hits = observeCsp("https://app2.test", ["script-src *.api2.test api2.test"]);
    expect(hits.map((h) => [h.entry.url, h.origins])).toEqual([
      ["https://api2.test/cb", ["https://app2.test"]],
    ]);
    expect(observeCsp("https://app2.test", "script-src api2.test")).toEqual([]);
  });

  test.each([
    {
      why: "the same origin",
      host: "api3a.test",
      origin: "https://api3a.test",
      csp: "script-src https://api3a.test",
      path: "/j",
      tls: true,
    },
    {
      why: "another path",
      host: "api3b.test",
      origin: "https://app3b.test",
      csp: "script-src https://api3b.test/other/",
      path: "/j",
      tls: true,
    },
    {
      why: "an exact path, below which the endpoint sits",
      host: "api3c.test",
      origin: "https://app3c.test",
      csp: "script-src https://api3c.test/j",
      path: "/j/x",
      tls: true,
    },
    {
      why: "another port",
      host: "api3d.test",
      origin: "https://app3d.test",
      csp: "script-src https://api3d.test:8443",
      path: "/j",
      tls: true,
    },
    {
      why: "https only, for an http endpoint",
      host: "api3e.test",
      origin: "https://app3e.test",
      csp: "script-src https://api3e.test",
      path: "/j",
      tls: false,
    },
  ])("no bypass from $why", ({ host, origin, csp, path, tls }) => {
    observeCsp(origin, csp);
    expect(registerJsonp(req(host, path, tls), {}, gadget()).cspBypassFor).toBeUndefined();
  });

  test("a path prefix, a wildcard host and an http: source upgrading to https all match", () => {
    observeCsp("https://app4.test", "script-src https://api4.test/v1/");
    observeCsp("https://app5.test", "script-src *.cdn4.test");
    observeCsp("https://app6.test", "script-src http://api4.test");
    expect(registerJsonp(req("api4.test", "/v1/jsonp"), {}, gadget()).cspBypassFor).toEqual([
      "https://app4.test",
      "https://app6.test",
    ]);
    expect(registerJsonp(req("x.cdn4.test", "/j"), {}, gadget()).cspBypassFor).toEqual([
      "https://app5.test",
    ]);
  });

  test("another page's policy on the same origin adds to the first, it does not replace it", () => {
    observeCsp("https://app7.test", "script-src https://api7.test/a");
    observeCsp("https://app7.test", "script-src https://api7.test/b");
    observeCsp("https://app7.test", "script-src 'strict-dynamic' 'nonce-x'");
    expect(registerJsonp(req("api7.test", "/a"), {}, gadget()).cspBypassFor).toEqual([
      "https://app7.test",
    ]);
  });
});

// A server that calls the callback it is given, after its own filter.
function fixture(
  name: string,
  filter: (v: string) => string,
  template = '/**/ __REFLECT__({"ok":1});',
  ct = "application/javascript",
): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step13.example.com`, path: "/jsonp", query: "callback=cbfn123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": ct },
      body: template.replace("__REFLECT__", "cbfn123"),
    },
    reflection: {
      source: "URL",
      param: "callback",
      bodyTemplate: template,
      escape: { custom: filter },
    },
  };
}

const identifier = (v: string) => v.replace(/[^\w.]/g, "");

describe("JSONP callbacks in the body scan", () => {
  beforeAll(() => configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES));

  test("a callback filtered to identifier chars and . is a jsonp-callback gadget", async () => {
    const [f] = (await runFixture(fixture("dot", identifier))).body;
    expect(f?.context).toBe("JSONP Callback");
    expect(f?.severity).toBe("low");
    expect(f?.aggressive).toEqual(["."]);
    expect(gadgetFor(f)).toBe("jsonp-callback");
    expect(generateReport(f)).toContain("same-origin method execution");
  });

  test("without . it is still a gadget, with no chars", async () => {
    const [f] = (await runFixture(fixture("nodot", (v) => v.replace(/[^\w]/g, "")))).body;
    expect(f?.context).toBe("JSONP Callback");
    expect(f?.aggressive).toBeUndefined();
  });

  test("in a JSON response too", async () => {
    const [f] = (await runFixture(fixture("json", identifier, undefined, "application/json"))).body;
    expect(f?.context).toBe("JSONP Callback");
  });

  test("a callback called first thing in a try block is a jsonp-callback gadget", async () => {
    const template = 'try{__REFLECT__({"ok":1});}catch(e){}';
    const [f] = (await runFixture(fixture("try", identifier, template))).body;
    expect(f?.context).toBe("JSONP Callback");
    expect(f?.severity).toBe("low");
    expect(f?.aggressive).toEqual(["."]);
    expect(gadgetFor(f)).toBe("jsonp-callback");
  });

  test("an unfiltered callback stays a Script finding", async () => {
    const [f] = (await runFixture(fixture("raw", (v) => v))).body;
    expect(f?.context).toBe("Script");
    expect(f?.severity).toBe("high");
  });

  test("a callback the server replaces is not ours", async () => {
    const [f] = (await runFixture(fixture("fixed", (v) => (/^\w+$/.test(v) ? v : "callback"))))
      .body;
    expect(f?.context).not.toBe("JSONP Callback");
  });

  test("a value in a string is not a callback", async () => {
    const [f] = (await runFixture(fixture("string", identifier, 'var cb = "__REFLECT__"; cb();')))
      .body;
    expect(f?.context ?? "").not.toBe("JSONP Callback");
  });
});

describe("run() reports a callback when a CSP allowing it turns up", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
    configStore.setCheckRequestHeaderReflections(false);
    configStore.set("probeRatePerSecond", 0);
  });

  const response = (body: string, headers: Record<string, string>) => ({
    getCode: () => 200,
    getBody: () => ({ toText: () => body }),
    getHeader: (n: string) => (headers[n] !== undefined ? [headers[n]] : undefined),
    getHeaders: () => headers,
  });
  const request = (host: string, path: string, query: string) => ({
    toSpec: () => {
      let q = query;
      return {
        getQuery: () => q,
        setQuery: (v: string) => {
          q = v;
        },
        getMethod: () => "GET",
        getHeader: (): undefined => undefined,
        getHeaders: () => ({}),
        getBody: (): undefined => undefined,
        getTls: () => true,
        getHost: () => host,
        getPath: () => path,
        getPort: () => 443,
      };
    },
    getMethod: () => "GET",
    getHost: () => host,
    getPath: () => path,
    getQuery: () => query,
    getTls: () => true,
    getPort: () => 443,
  });
  const sdk = () => ({
    console: { log: vi.fn(), error: vi.fn() },
    requests: {
      send: vi.fn(async (spec: any) => {
        const cb = identifier(
          decodeURIComponent(/callback=([^&]*)/.exec(spec.getQuery())?.[1] ?? ""),
        );
        return {
          response: response(`${cb}({"a":1})`, { "Content-Type": "application/javascript" }),
        };
      }),
    },
    findings: { create: vi.fn(async (): Promise<undefined> => undefined) },
  });

  test("the JSONP finding first, then a second one when another origin's CSP allows it", async () => {
    const s = sdk();
    const jsonp = request("api8.test", "/jsonp", "callback=cbfn123");
    await run(
      {
        request: jsonp,
        response: response('cbfn123({"a":1})', { "Content-Type": "application/javascript" }),
      },
      s,
    );
    expect(s.findings.create).toHaveBeenCalledTimes(1);
    expect((s.findings.create.mock.calls[0] as any)[0].description).toContain(
      '"gadgetType":"jsonp-callback"',
    );

    const page = request("app8.test", "/", "");
    await run(
      {
        request: page,
        response: response("<p>hi</p>", {
          "Content-Type": "text/html",
          "Content-Security-Policy": "script-src https://api8.test",
        }),
      },
      s,
    );
    expect(s.findings.create).toHaveBeenCalledTimes(2);
    const second = (s.findings.create.mock.calls[1] as any)[0];
    expect(second.request).toBe(jsonp);
    expect(second.description).toContain("JSONP Callback (CSP bypass)");
    expect(second.description).toContain('"cspBypassFor":["https://app8.test"]');
  });
});
