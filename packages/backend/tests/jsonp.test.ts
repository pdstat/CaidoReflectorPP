import { createEngineState } from "#core/state";
import { inCallbackPosition, observeCsp, registerJsonp, scriptHosts } from "#analysis/jsonp";
import { gadgetFor } from "#analysis/gadgets";
import { buildStructuredDataBlock, generateReport } from "#analysis/reporting";
import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import type { AnalyzedReflectedParameter } from "#core/types";
import type { FindingSpec } from "#core/caido";
import type { Exchange, ProbeSpec } from "#core/http";
import { fakeExchange, fakeRequest, fakeResponse } from "#fakes/caido";
import {
  runFixture,
  type ReplayFixture,
  DEFAULT_NO_SNIFF_CONTENT_TYPES,
  required,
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
  ])("%s → %s", (body, isExpected) => {
    const index = body.lastIndexOf("cb1");
    expect(inCallbackPosition(body, [[index, index + 3]])).toBe(isExpected);
  });

  // The regex form inCallbackPosition replaced, kept as the reference its answers must match.
  function reference(body: string, start: number, end: number): boolean {
    return (
      /(?:^|[;{}]|\*\/|&&|\|\|)\s*$/.test(body.slice(0, start)) && /^\s*\(/.test(body.slice(end))
    );
  }

  test("matches the regex form on random bodies at every offset", () => {
    const alphabet = [";", "{", "}", "*", "/", "&", "|", "(", " ", "\n", "\t", " ", " ", "x", "="];
    let seed = 7;
    function next() {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    }
    for (let round = 0; round < 300; round++) {
      let body = "";
      const length = Math.floor(next() * 14);
      for (let i = 0; i < length; i++) {
        body += alphabet[Math.floor(next() * alphabet.length)] ?? "";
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
    for (let row = 0; row < 400_000; row += 500) {
      matches.push([row * line.length + 9, row * line.length + 14]);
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
    expect(scriptHosts("default-src d.com; img-src *").map((entry) => entry.host)).toEqual([
      "d.com",
    ]);
  });

  test.each([["script-src 'strict-dynamic' 'nonce-a' https://cdn.a.com"], ["img-src a.com"], [""]])(
    "%j allows no host",
    (csp) => {
      expect(scriptHosts(csp)).toEqual([]);
    },
  );
});

function req(host: string, path: string, isTls = true) {
  return fakeRequest({ url: `${isTls ? "https" : "http"}://${host}${path}` });
}
function gadget(name = "callback"): AnalyzedReflectedParameter {
  return {
    name,
    context: "JSONP Callback",
    source: "URL",
    matches: [[0, 0]],
    severity: "low",
    confirmed: true,
  };
}

// One engine state for the file: each test uses hosts of its own.
const STATE = createEngineState(() => ({ concurrency: 2, rps: 0 }));

describe("CSP correlation", () => {
  test("a CSP seen first makes a later callback a medium bypass", () => {
    observeCsp(STATE, "https://app1.test", "script-src 'self' https://api1.test");
    const param = registerJsonp(STATE, req("api1.test", "/jsonp"), fakeResponse(), gadget());
    expect(param.context).toBe("JSONP Callback (CSP bypass)");
    expect(param.severity).toBe("medium");
    expect(param.cspBypassFor).toEqual(["https://app1.test"]);
    expect(gadgetFor(param)).toBeUndefined();
    expect(buildStructuredDataBlock([param])).toContain('"cspBypassFor":["https://app1.test"]');
    expect(generateReport(param)).toContain("**Allowed by script-src on:** https://app1.test");
  });

  test("a CSP seen later returns the callback once, with every origin allowing it", () => {
    expect(registerJsonp(STATE, req("api2.test", "/cb"), fakeResponse(), gadget()).context).toBe(
      "JSONP Callback",
    );
    const hits = observeCsp(STATE, "https://app2.test", ["script-src *.api2.test api2.test"]);
    expect(hits.map((hit) => [hit.entry.url, hit.origins])).toEqual([
      ["https://api2.test/cb", ["https://app2.test"]],
    ]);
    expect(observeCsp(STATE, "https://app2.test", "script-src api2.test")).toEqual([]);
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
  ])("no bypass from $why", ({ host, origin, csp, path, tls: isTls }) => {
    observeCsp(STATE, origin, csp);
    expect(
      registerJsonp(STATE, req(host, path, isTls), fakeResponse(), gadget()).cspBypassFor,
    ).toBeUndefined();
  });

  test("a path prefix, a wildcard host and an http: source upgrading to https all match", () => {
    observeCsp(STATE, "https://app4.test", "script-src https://api4.test/v1/");
    observeCsp(STATE, "https://app5.test", "script-src *.cdn4.test");
    observeCsp(STATE, "https://app6.test", "script-src http://api4.test");
    expect(
      registerJsonp(STATE, req("api4.test", "/v1/jsonp"), fakeResponse(), gadget()).cspBypassFor,
    ).toEqual(["https://app4.test", "https://app6.test"]);
    expect(
      registerJsonp(STATE, req("x.cdn4.test", "/j"), fakeResponse(), gadget()).cspBypassFor,
    ).toEqual(["https://app5.test"]);
  });

  test("another page's policy on the same origin adds to the first, it does not replace it", () => {
    observeCsp(STATE, "https://app7.test", "script-src https://api7.test/a");
    observeCsp(STATE, "https://app7.test", "script-src https://api7.test/b");
    observeCsp(STATE, "https://app7.test", "script-src 'strict-dynamic' 'nonce-x'");
    expect(
      registerJsonp(STATE, req("api7.test", "/a"), fakeResponse(), gadget()).cspBypassFor,
    ).toEqual(["https://app7.test"]);
  });
});

// A server that calls the callback it is given, after its own filter.
function fixture(
  name: string,
  filter: (v: string) => string,
  template = '/**/ __REFLECT__({"ok":1});',
  contentType = "application/javascript",
): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step13.example.com`, path: "/jsonp", query: "callback=cbfn123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": contentType },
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

function identifier(value: string) {
  return value.replace(/[^\w.]/g, "");
}

describe("JSONP callbacks in the body scan", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
  });

  test("a callback filtered to identifier chars and . is a jsonp-callback gadget", async () => {
    const finding = required((await runFixture(fixture("dot", identifier))).body[0]);
    expect(finding.context).toBe("JSONP Callback");
    expect(finding.severity).toBe("low");
    expect(finding.aggressive).toEqual(["."]);
    expect(gadgetFor(finding)).toBe("jsonp-callback");
    expect(generateReport(finding)).toContain("same-origin method execution");
  });

  test("without . it is still a gadget, with no chars", async () => {
    const [finding] = (await runFixture(fixture("nodot", (value) => value.replace(/[^\w]/g, ""))))
      .body;
    expect(finding?.context).toBe("JSONP Callback");
    expect(finding?.aggressive).toBeUndefined();
  });

  test("in a JSON response too", async () => {
    const [finding] = (await runFixture(fixture("json", identifier, undefined, "application/json")))
      .body;
    expect(finding?.context).toBe("JSONP Callback");
  });

  test("a callback called first thing in a try block is a jsonp-callback gadget", async () => {
    const template = 'try{__REFLECT__({"ok":1});}catch(e){}';
    const finding = required((await runFixture(fixture("try", identifier, template))).body[0]);
    expect(finding.context).toBe("JSONP Callback");
    expect(finding.severity).toBe("low");
    expect(finding.aggressive).toEqual(["."]);
    expect(gadgetFor(finding)).toBe("jsonp-callback");
  });

  test("an unfiltered callback stays a Script finding", async () => {
    const [finding] = (await runFixture(fixture("raw", (value) => value))).body;
    expect(finding?.context).toBe("Script");
    expect(finding?.severity).toBe("high");
  });

  test("a callback the server replaces is not ours", async () => {
    const [finding] = (
      await runFixture(fixture("fixed", (value) => (/^\w+$/.test(value) ? value : "callback")))
    ).body;
    expect(finding?.context).not.toBe("JSONP Callback");
  });

  test("a value in a string is not a callback", async () => {
    const [finding] = (
      await runFixture(fixture("string", identifier, 'var cb = "__REFLECT__"; cb();'))
    ).body;
    expect(finding?.context ?? "").not.toBe("JSONP Callback");
  });
});

describe("run() reports a callback when a CSP allowing it turns up", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
    configStore.setCheckRequestHeaderReflections(false);
    configStore.set("probeRatePerSecond", 0);
  });

  function response(body: string, headers: Record<string, string>) {
    return fakeResponse({ body, headers });
  }
  function request(host: string, path: string, query: string) {
    return fakeRequest({ url: `https://${host}${path}?${query}` });
  }
  function sdk() {
    return {
      console: { log: vi.fn(), error: vi.fn() },
      requests: {
        send: vi.fn((spec: ProbeSpec): Promise<Exchange> => {
          const callbackName = identifier(
            decodeURIComponent(/callback=([^&]*)/.exec(spec.getQuery())?.[1] ?? ""),
          );
          return Promise.resolve(
            fakeExchange(
              response(`${callbackName}({"a":1})`, { "Content-Type": "application/javascript" }),
            ),
          );
        }),
      },
      findings: {
        create: vi.fn((_spec: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
      },
    };
  }

  test("the JSONP finding first, then a second one when another origin's CSP allows it", async () => {
    const sdkStub = sdk();
    const jsonp = request("api8.test", "/jsonp", "callback=cbfn123");
    await run(
      {
        request: jsonp,
        response: response('cbfn123({"a":1})', { "Content-Type": "application/javascript" }),
      },
      sdkStub,
    );
    expect(sdkStub.findings.create).toHaveBeenCalledTimes(1);
    expect(sdkStub.findings.create.mock.calls[0]?.[0].description).toContain(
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
      sdkStub,
    );
    expect(sdkStub.findings.create).toHaveBeenCalledTimes(2);
    const second = sdkStub.findings.create.mock.calls[1]?.[0];
    expect(second?.request).toBe(jsonp);
    expect(second?.description).toContain("JSONP Callback (CSP bypass)");
    expect(second?.description).toContain('"cspBypassFor":["https://app8.test"]');
  });
});
