import { engineStateStore } from "#stores/engineStateStore";
import { standardHooks } from "#core/hooks";
import { enumerateRequestParameters } from "#utils/params";
import { DEFAULT_ENGINE_OPTIONS } from "#core/options";
import type { ProbeSpec } from "#core/http";
import { fakeSpec, type FakeHeaders } from "#fakes/caido";

interface SpecOptions {
  query: string;
  method: string;
  cookies: string;
  body: string;
  contentType: string;
  https: boolean;
  headers: Record<string, string[]>;
  path: string;
}

// A spec of `opts`: the query as given, the body only when not empty.
function headersOf(opts: Partial<SpecOptions>): FakeHeaders {
  const headers: FakeHeaders = {};
  if (opts.cookies) {
    headers["Cookie"] = [opts.cookies];
  }
  if (opts.contentType) {
    headers["Content-Type"] = [opts.contentType];
  }
  return Object.assign(headers, opts.headers);
}

function makeSpec(opts: Partial<SpecOptions> = {}): ProbeSpec {
  const headers = headersOf(opts);
  const spec = fakeSpec({
    url: `${opts.https ? "https" : "http"}://example.com${opts.path ?? "/a"}`,
    method: opts.method || (opts.body ? "POST" : "GET"),
    headers,
  });
  spec.setQuery(opts.query ?? "");
  if (opts.body) {
    spec.setBody(opts.body);
  }
  return spec;
}

// Minimal SDK mock capturing console logs
function makeSdk() {
  return {
    hooks: standardHooks(vi.fn()),
    options: { ...DEFAULT_ENGINE_OPTIONS },
    state: engineStateStore.get(),
  };
}

// Utility: create new endpoint variation to avoid store collision when desired
let endpointCounter = 0;
function uniqueSpec(base: Partial<SpecOptions> = {}, path?: string): ProbeSpec {
  endpointCounter++;
  const unique = `/a${String(endpointCounter)}`;
  return { ...makeSpec(base), getPath: () => path ?? unique };
}

describe("enumerateRequestParameters", () => {
  test("enumerates query parameters", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ query: "x=1&y=two" });
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(out.map((param) => param.key)).toEqual(["x", "y"]);
    expect(out.every((param) => param.source === "URL")).toBe(true);
  });

  test("enumerates cookies", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ cookies: "sid=abc; theme=dark; bad" }); // 'bad' ignored (no '=')
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(out.find((param) => param.key === "sid")?.value).toBe("abc");
    expect(out.find((param) => param.key === "theme")?.value).toBe("dark");
    expect(out.some((param) => param.key === "bad")).toBe(false);
    expect(out.every((param) => param.source === "Cookie")).toBe(true);
  });

  test("enumerates form body parameters (POST + x-www-form-urlencoded)", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ body: "a=1&b=2", contentType: "application/x-www-form-urlencoded" });
    const out = enumerateRequestParameters(spec, sdk, 201, true);
    expect(
      out
        .map((param) => param.key)
        .sort((left, right) => (left < right ? -1 : Number(left > right))),
    ).toEqual(["a", "b"]);
    expect(out.every((param) => param.source === "Body")).toBe(true);
    // Response code captured
    expect(out[0]?.code).toBe(201);
  });

  test("does not enumerate body when method not POST", () => {
    const sdk = makeSdk();
    const spec: ProbeSpec = {
      ...makeSpec({ body: "a=1", contentType: "application/x-www-form-urlencoded" }),
      getMethod: () => "GET",
    };
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(out.length).toBe(0);
  });

  test("tracking prevents duplicate enumeration for same endpoint / key / source / method / code", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ query: "dup=1" });
    const first = enumerateRequestParameters(spec, sdk, 200, true);
    const second = enumerateRequestParameters(spec, sdk, 200, true);
    expect(first.length).toBe(1);
    expect(second.length).toBe(0); // already tracked
  });

  test("track=false returns parameters each time (no store mutation)", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({ query: "z=9" });
    const first = enumerateRequestParameters(spec, sdk, 200, false);
    const second = enumerateRequestParameters(spec, sdk, 200, false);
    expect(first.length).toBe(1);
    expect(second.length).toBe(1);
  });

  test("empty spec yields log and empty array", () => {
    const sdk = makeSdk();
    const spec = makeSpec();
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(out).toHaveLength(0);
    expect(sdk.hooks.log).toHaveBeenCalledWith("[Reflector++] No (new) parameters found");
  });

  test("ignores query pair without =", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ query: "a=1&flag&b=2" });
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(
      out
        .map((param) => param.key)
        .sort((left, right) => (left < right ? -1 : Number(left > right))),
    ).toEqual(["a", "b"]);
  });

  test("extracts JSON string values from form body params", () => {
    const sdk = makeSdk();
    const json = JSON.stringify({
      items: [{ id: "abc123", name: "test-item" }],
      label: "my-label",
    });
    const body = `other=val&data=${encodeURIComponent(json)}`;
    const spec = uniqueSpec({ body, contentType: "application/x-www-form-urlencoded" });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const jsonParams = out.filter((param) => param.source === "BodyJson");
    expect(jsonParams.length).toBe(3);
    expect(jsonParams.find((param) => param.key === "data.items[0].id")?.value).toBe("abc123");
    expect(jsonParams.find((param) => param.key === "data.items[0].name")?.value).toBe("test-item");
    expect(jsonParams.find((param) => param.key === "data.label")?.value).toBe("my-label");
    expect(jsonParams.every((param) => param.parentKey === "data")).toBe(true);
  });

  test("skips short JSON string values", () => {
    const sdk = makeSdk();
    const json = JSON.stringify({ a: "hi", b: "long-enough" });
    const body = `d=${encodeURIComponent(json)}`;
    const spec = uniqueSpec({ body, contentType: "application/x-www-form-urlencoded" });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const jsonParams = out.filter((param) => param.source === "BodyJson");
    expect(jsonParams.length).toBe(1);
    expect(jsonParams[0]?.key).toBe("d.b");
  });

  test("extracts JSON string values from URL query params", () => {
    const sdk = makeSdk();
    const json = JSON.stringify({ user: { name: "alice-test" }, tag: "info" });
    const spec = uniqueSpec({ query: `config=${encodeURIComponent(json)}&other=val` });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const jsonParams = out.filter((param) => param.source === "UrlJson");
    expect(jsonParams.length).toBe(2);
    expect(jsonParams.find((param) => param.key === "config.user.name")?.value).toBe("alice-test");
    expect(jsonParams.find((param) => param.key === "config.tag")?.value).toBe("info");
    expect(jsonParams.every((param) => param.parentKey === "config")).toBe(true);
  });

  test("does not extract JSON from non-JSON form values", () => {
    const sdk = makeSdk();
    const body = "a=plain-text&b=123";
    const spec = uniqueSpec({ body, contentType: "application/x-www-form-urlencoded" });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const jsonParams = out.filter((param) => param.source === "BodyJson");
    expect(jsonParams.length).toBe(0);
  });

  test("decodes + as space in form-encoded JSON values", () => {
    const sdk = makeSdk();
    const json = '{"asin":"hello world","tag":"no spaces here"}';
    const encoded = encodeURIComponent(json).replace(/%20/g, "+");
    const body = `data=${encoded}`;
    const spec = uniqueSpec({ body, contentType: "application/x-www-form-urlencoded" });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const jsonParams = out.filter((param) => param.source === "BodyJson");
    expect(jsonParams.find((param) => param.key === "data.asin")?.value).toBe("hello world");
    expect(jsonParams.find((param) => param.key === "data.tag")?.value).toBe("no spaces here");
  });

  test("cookie parsing trims key whitespace", () => {
    const sdk = makeSdk();
    const spec = makeSpec({ cookies: "  token =abc ; x=1" });
    const out = enumerateRequestParameters(spec, sdk, 200, true);
    expect(out.find((param) => param.key === "token")?.value).toBe("abc");
  });

  test("enumerates request header values as Header source", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({
      headers: {
        "User-Agent": ["Mozilla/5.0 TestBrowser"],
        Referer: ["https://example.com/page"],
        "X-Custom-Debug": ["my-debug-value-12345"],
      },
    });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const headerParams = out.filter((param) => param.source === "Header");
    expect(headerParams.length).toBe(3);
    expect(headerParams.find((param) => param.key === "header:User-Agent")?.value).toBe(
      "Mozilla/5.0 TestBrowser",
    );
    expect(headerParams.find((param) => param.key === "header:Referer")?.value).toBe(
      "https://example.com/page",
    );
    expect(headerParams.find((param) => param.key === "header:X-Custom-Debug")?.value).toBe(
      "my-debug-value-12345",
    );
  });

  test("skips short header values and skip-listed headers", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({
      headers: {
        Host: ["example.com"],
        Authorization: ["Bearer secret"],
        "X-Short": ["abc"],
        "X-Good": ["long-enough-value"],
      },
    });
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const headerParams = out.filter((param) => param.source === "Header");
    expect(headerParams.length).toBe(1);
    expect(headerParams[0]?.key).toBe("header:X-Good");
  });

  test("header length gate boundary: >=4 chars tracked, <=3 skipped", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({
      headers: {
        "X-Three": ["abc"], // 3 chars -> skipped
        "X-Four": ["abcd"], // 4 chars -> tracked (e.g. a short lang/IP value)
        "X-Five": ["en-US"], // 5 chars -> tracked
      },
    });
    const keys = enumerateRequestParameters(spec, sdk, 200, false)
      .filter((param) => param.source === "Header")
      .map((param) => param.key);
    expect(keys).toContain("header:X-Four");
    expect(keys).toContain("header:X-Five");
    expect(keys).not.toContain("header:X-Three");
  });

  test("enumerates URL path segments as Path source", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({}, "/api/myvalue123");
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const pathParams = out.filter((param) => param.source === "Path");
    // "api" is in COMMON_PATH_SEGMENTS, only "myvalue123" passes
    expect(pathParams.length).toBe(1);
    expect(pathParams[0]?.key).toBe("path:1:myvalue123");
    expect(pathParams[0]?.value).toBe("myvalue123");
  });

  test("skips structural, short and numeric path segments", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({}, "/assets/users/12345/ab/profile-data");
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const vals = out.filter((param) => param.source === "Path").map((param) => param.value);
    // 'assets' structural -> skipped; 'users' app word -> kept; '12345' numeric
    // -> skipped; 'ab' too short -> skipped; 'profile-data' kept.
    expect(vals).toEqual(["users", "profile-data"]);
  });

  test("app-meaningful segments are probed; structural ones stay skipped", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({}, "/static/search/admin/react");
    const vals = enumerateRequestParameters(spec, sdk, 200, false)
      .filter((param) => param.source === "Path")
      .map((param) => param.value);
    expect(vals).toContain("search");
    expect(vals).toContain("admin");
    expect(vals).not.toContain("static");
    expect(vals).not.toContain("react");
  });

  test("path segment key encodes segment index for mutation", () => {
    const sdk = makeSdk();
    const spec = uniqueSpec({}, "/section/myvalue/detail");
    const out = enumerateRequestParameters(spec, sdk, 200, false);
    const pathParams = out.filter((param) => param.source === "Path");
    const myvalue = pathParams.find((param) => param.value === "myvalue");
    expect(myvalue).toBeDefined();
    expect(myvalue?.key).toBe("path:1:myvalue");
    const detail = pathParams.find((param) => param.value === "detail");
    expect(detail).toBeDefined();
    expect(detail?.key).toBe("path:2:detail");
  });

  describe("raw application/json request body", () => {
    test("enumerates string leaves as BodyJsonRaw with jsonPath", () => {
      const body = JSON.stringify({
        id: "shortid",
        nested: { tag: "fuse-slot-home" },
        arr: ["x", "longenoughvalue"],
        n: 42,
      });
      const spec = uniqueSpec({ body, contentType: "application/json" });
      const out = enumerateRequestParameters(spec, makeSdk(), 200, false);
      const rawJson = out.filter((param) => param.source === "BodyJsonRaw");
      const byKey = Object.fromEntries(rawJson.map((param) => [param.key, param]));
      expect(byKey["body.id"]?.value).toBe("shortid");
      expect(byKey["body.nested.tag"]?.value).toBe("fuse-slot-home");
      expect(byKey["body.nested.tag"]?.jsonPath).toEqual(["nested", "tag"]);
      expect(byKey["body.arr[1]"]?.value).toBe("longenoughvalue");
      // short string ('x' < MIN_JSON_STRING_LEN) and the number are not enumerated
      expect(byKey["body.arr[0]"]).toBeUndefined();
      expect(rawJson.some((param) => param.value === "42")).toBe(false);
    });

    test("does not enumerate JSON body on GET (POST-only)", () => {
      const spec: ProbeSpec = {
        ...uniqueSpec({
          body: JSON.stringify({ q: "reflectme" }),
          contentType: "application/json",
        }),
        getMethod: () => "GET",
      };
      const out = enumerateRequestParameters(spec, makeSdk(), 200, false);
      expect(out.some((param) => param.source === "BodyJsonRaw")).toBe(false);
    });

    test("ignores a body that is not JSON despite the json content-type", () => {
      const spec = uniqueSpec({ body: "not json at all", contentType: "application/json" });
      const out = enumerateRequestParameters(spec, makeSdk(), 200, false);
      expect(out.some((param) => param.source === "BodyJsonRaw")).toBe(false);
    });
  });
});
