import { standardHooks } from "#core/hooks";
import { engineStateStore } from "#stores/engineStateStore";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { redirectNameParams } from "#analysis/redirectNames";
import { mutateParamValue } from "#utils/query";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

function makeRequest(query: string) {
  return fakeRequest({ url: `https://sync.example/getuid?${query}` });
}

function response(headers: Record<string, string>, code = 302) {
  return fakeResponse({ code, headers });
}

// A redirector that sends the browser to its raw query, as a cookie-sync endpoint does.
function rawQueryRedirector() {
  return fakeScanSdk((spec) =>
    Promise.resolve(fakeExchange(response({ Location: spec.getQuery() }))),
  );
}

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
    expect(params.map((param) => param.parentKey)).toEqual(["https://partner.example/"]);
  });

  test("a name in a Refresh URL is an input", () => {
    const params = redirectNameParams(
      makeRequest("//partner.example/x"),
      response({ Refresh: "0; url=//partner.example/x" }, 200),
    );
    expect(params.map((param) => param.parentKey)).toEqual(["//partner.example/x"]);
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
    engineStateStore.reset();
  });

  test("the first pair's name is reported as a high open redirect", async () => {
    const out = await checkHeaderReflections(
      makeRequest(SYNC),
      response({ Location: SYNC }),
      rawQueryRedirector(),
    );
    const named = out.find((finding) => finding.source === "ParamName");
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
  const log = { hooks: standardHooks(vi.fn()) };
  function param(name: string) {
    return {
      key: "(param name)",
      value: name,
      source: "ParamName" as const,
      method: "GET",
      code: 302,
      parentKey: name,
    };
  }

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
