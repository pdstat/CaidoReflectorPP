import { headerParamsStore } from "../src/stores/paramStore.js";
import { checkHeaderReflections } from "../src/analysis/headerReflection.js";
import { redirectNameParams } from "../src/analysis/redirectNames.js";
import { mutateParamValue } from "../src/utils/query.js";

const makeRequest = (query: string) => {
  let q = query;
  return {
    toSpec: () => ({
      getQuery: () => q,
      setQuery: (v: string) => {
        q = v;
      },
      getMethod: () => "GET",
      getHeader: (): string[] | undefined => undefined,
      getBody: (): { toText: () => string } | undefined => undefined,
      getTls: () => true,
      getHost: () => "sync.example",
      getPath: () => "/getuid",
    }),
  };
};

const response = (headers: Record<string, string>, code = 302) => ({
  getCode: () => code,
  getHeaders: () => headers,
});

// A redirector that sends the browser to its raw query, as a cookie-sync endpoint does.
const rawQueryRedirector = () =>
  ({
    console: { log: vi.fn() },
    requests: {
      send: async (spec: any) => ({ response: response({ Location: spec.getQuery() }) }),
    },
  }) as any;

const SYNC = "https://partner.example/input?key=APX&uid=1";

describe("redirectNameParams", () => {
  test("a pair name that starts the Location is an input", () => {
    const params = redirectNameParams(makeRequest(SYNC), response({ Location: SYNC }));
    expect(params).toEqual([
      expect.objectContaining({
        key: "(param name)",
        source: "ParamName",
        value: "https://partner.example/input?key",
        parentKey: "https://partner.example/input?key",
      }),
    ]);
  });

  test("a pair with no '=' that is the whole target is an input", () => {
    const params = redirectNameParams(
      makeRequest("https://partner.example/"),
      response({ Location: "https://partner.example/" }),
    );
    expect(params.map((p) => p.parentKey)).toEqual(["https://partner.example/"]);
  });

  test("a name in a Refresh URL is an input", () => {
    const params = redirectNameParams(
      makeRequest("//partner.example/x"),
      response({ Refresh: "0; url=//partner.example/x" }, 200),
    );
    expect(params.map((p) => p.parentKey)).toEqual(["//partner.example/x"]);
  });

  test.each([
    ["a redirect that copies the whole query", "page=2&sort=name", "/list/?page=2&sort=name"],
    ["a name that only matches the start of the URL by chance", "http=1", "https://site.example/"],
    ["a name later in a fixed host's URL", "next=1", "https://site.example/next?next=1"],
  ])("%s is not an input", (_why, query, location) => {
    expect(redirectNameParams(makeRequest(query), response({ Location: location }))).toEqual([]);
  });

  test("no redirect header, no inputs", () => {
    expect(redirectNameParams(makeRequest(SYNC), response({ "X-Echo": SYNC }, 200))).toEqual([]);
  });
});

describe("a redirect target taken from a pair name", () => {
  beforeEach(() => {
    (headerParamsStore as any)._store = undefined;
  });

  test("the first pair's name is reported as a high open redirect", async () => {
    const out = await checkHeaderReflections(
      makeRequest(SYNC),
      response({ Location: SYNC }),
      rawQueryRedirector(),
    );
    const named = out.find((f) => f.source === "ParamName");
    expect(named).toMatchObject({
      name: "(param name)",
      headers: ["Location"],
      redirectPosition: "full-url",
      severity: "high",
    });
  });

  test("a query with no '=' is reported as a high open redirect", async () => {
    const out = await checkHeaderReflections(
      makeRequest("https://partner.example/"),
      response({ Location: "https://partner.example/" }),
      rawQueryRedirector(),
    );
    expect(out).toEqual([
      expect.objectContaining({
        source: "ParamName",
        redirectPosition: "full-url",
        severity: "high",
      }),
    ]);
  });
});

describe("mutateParamValue on a pair name", () => {
  const log = { console: { log: vi.fn() } };
  const param = (name: string) => ({
    key: "(param name)",
    value: name,
    source: "ParamName" as const,
    method: "GET",
    code: 302,
    parentKey: name,
  });

  test("replaces the name and keeps the value and the other pairs", () => {
    const spec = makeRequest("https://a.example/x?key=APX&uid=1").toSpec();
    mutateParamValue(spec, param("https://a.example/x?key"), "MARK", log);
    expect(spec.getQuery()).toBe("MARK=APX&uid=1");
  });

  test("replaces a pair with no '=' whole", () => {
    const spec = makeRequest("https://a.example/&uid=1").toSpec();
    mutateParamValue(spec, param("https://a.example/"), "MARK", log);
    expect(spec.getQuery()).toBe("MARK&uid=1");
  });
});
