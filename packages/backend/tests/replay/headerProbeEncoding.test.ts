import { runFixture } from "./replayHarness.js";
import type { ProbeSpec } from "#core/caido";
import type { RequestParameter } from "#core/types";
import type { ScanSdk } from "#net/probeLimiter";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";
import { confirmHeaderReflection } from "#analysis/headerReflection";
import { headerParamsStore } from "#stores/paramStore";

// A header probe is encoded once, as its source needs. A path segment or request header
// that the server reflects decoded shows its chars; encoding them twice hid every one.

beforeEach(() => {
  headerParamsStore._store = undefined;
});

test("a path segment after the leading / shows '/', so it can leave the site", async () => {
  const { header } = await runFixture({
    name: "path-root",
    request: { path: "/r/dashboard", host: "path-root.example", https: true },
    baseline: { code: 302, headers: { Location: "/dashboard" }, body: "" },
    reflection: { source: "Path", param: "1", headerTemplates: { Location: "/__REFLECT__" } },
  });
  const finding = header.find((param) => param.redirectPosition === "path-root");
  expect(finding?.aggressive).toEqual(expect.arrayContaining(["/", "\\"]));
  expect(finding?.severity).toBe("high");
});

test("a request header reflected in Location shows its URL chars", async () => {
  const { header } = await runFixture({
    name: "referer-location",
    request: { host: "referer.example", headers: { Referer: "https://ref.example/back" } },
    baseline: { code: 302, headers: { Location: "https://ref.example/back" }, body: "" },
    reflection: {
      source: "Header",
      param: "Referer",
      headerTemplates: { Location: "__REFLECT__" },
    },
  });
  const finding = header.find((param) => param.source === "Header");
  expect(finding?.aggressive).toEqual(expect.arrayContaining([":", "/", "?", "#"]));
});

describe("what a header probe sends", () => {
  function recordingSdk(seen: string[]): ScanSdk {
    return fakeScanSdk((spec: ProbeSpec) => {
      seen.push(spec.getQuery(), spec.getHeader("Referer")?.[0] ?? "");
      return Promise.resolve(fakeExchange(fakeResponse({ code: 302 })));
    });
  }
  function request(headers: Record<string, string>) {
    return fakeRequest({ url: "https://example.com/?next=%2Fhome%3Fa%3D1%26b%3D2", headers });
  }

  test("a query value is percent-encoded once, prefix included", async () => {
    const seen: string[] = [];
    const param: RequestParameter = {
      key: "next",
      value: "%2Fhome%3Fa%3D1%26b%3D2",
      source: "URL",
      method: "GET",
      code: 302,
    };
    await confirmHeaderReflection(
      request({}),
      param,
      ["Location"],
      recordingSdk(seen),
      "/home?a=1&b=2",
    );
    const [query = ""] = seen;
    expect(query.startsWith("next=%2Fhome%3Fa%3D1%26b%3D2hdrcanary")).toBe(true);
    expect(query.split("&")).toHaveLength(1);
    expect(query).toContain("%3A");
    expect(query).not.toMatch(/%25[0-9A-F]{2}/);
  });

  test("a request header carries the chars raw", async () => {
    const seen: string[] = [];
    const param: RequestParameter = {
      key: "header:Referer",
      value: "https://ref.example/",
      source: "Header",
      method: "GET",
      code: 302,
    };
    await confirmHeaderReflection(
      request({ Referer: "https://ref.example/" }),
      param,
      ["Location"],
      recordingSdk(seen),
    );
    expect(seen[1]).toMatch(
      /^hdrcanary[^:\n\r\u2028\u2029]*:[^/\n\r\u2028\u2029]*\/[^?\n\r\u2028\u2029]*\?/,
    );
    expect(seen[1]).not.toContain("%3A");
  });
});
