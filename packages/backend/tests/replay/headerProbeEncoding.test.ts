import { runFixture } from "./replayHarness.js";
import { confirmHeaderReflection } from "#analysis/headerReflection";
import { headerParamsStore } from "#stores/paramStore";

// A header probe is encoded once, as its source needs. A path segment or request header
// that the server reflects decoded shows its chars; encoding them twice hid every one.

beforeEach(() => {
  (headerParamsStore as any)._store = undefined;
});

test("a path segment after the leading / shows '/', so it can leave the site", async () => {
  const { header } = await runFixture({
    name: "path-root",
    request: { path: "/r/dashboard", host: "path-root.example", https: true },
    baseline: { code: 302, headers: { Location: "/dashboard" }, body: "" },
    reflection: { source: "Path", param: "1", headerTemplates: { Location: "/__REFLECT__" } },
  });
  const f = header.find((p) => p.redirectPosition === "path-root");
  expect(f?.aggressive).toEqual(expect.arrayContaining(["/", "\\"]));
  expect(f?.severity).toBe("high");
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
  const f = header.find((p) => p.source === "Header");
  expect(f?.aggressive).toEqual(expect.arrayContaining([":", "/", "?", "#"]));
});

describe("what a header probe sends", () => {
  const recordingSdk = (seen: string[]) => ({
    console: { log: () => {} },
    requests: {
      send: async (spec: any) => {
        seen.push(spec.getQuery?.() ?? "", spec.getHeader?.("Referer")?.[0] ?? "");
        const response = {
          getCode: () => 302,
          getHeaders: () => ({}),
          getBody: (): undefined => undefined,
        };
        return { response };
      },
    },
  });
  const request = (headers: Record<string, string>) => ({
    toSpec: () => {
      let query = "next=%2Fhome%3Fa%3D1%26b%3D2";
      const h = { ...headers };
      return {
        getQuery: () => query,
        setQuery: (q: string) => {
          query = q;
        },
        getMethod: () => "GET",
        getHeader: (n: string) => (h[n] === undefined ? undefined : [h[n]]),
        setHeader: (n: string, v: string) => {
          h[n] = v;
        },
        getBody: (): undefined => undefined,
      };
    },
  });

  test("a query value is percent-encoded once, prefix included", async () => {
    const seen: string[] = [];
    const param = {
      key: "next",
      value: "%2Fhome%3Fa%3D1%26b%3D2",
      source: "URL",
      method: "GET",
      code: 302,
    };
    await confirmHeaderReflection(
      request({}),
      param as any,
      ["Location"],
      recordingSdk(seen),
      "/home?a=1&b=2",
    );
    const query = seen[0]!;
    expect(query.startsWith("next=%2Fhome%3Fa%3D1%26b%3D2hdrcanary")).toBe(true);
    expect(query.split("&")).toHaveLength(1);
    expect(query).toContain("%3A");
    expect(query).not.toMatch(/%25[0-9A-F]{2}/);
  });

  test("a request header carries the chars raw", async () => {
    const seen: string[] = [];
    const param = {
      key: "header:Referer",
      value: "https://ref.example/",
      source: "Header",
      method: "GET",
      code: 302,
    };
    await confirmHeaderReflection(
      request({ Referer: "https://ref.example/" }),
      param as any,
      ["Location"],
      recordingSdk(seen),
    );
    expect(seen[1]).toMatch(
      /^hdrcanary[^:\n\r\u2028\u2029]*:[^/\n\r\u2028\u2029]*\/[^?\n\r\u2028\u2029]*\?/,
    );
    expect(seen[1]).not.toContain("%3A");
  });
});
