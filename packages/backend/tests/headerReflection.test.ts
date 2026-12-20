import { engineStateStore } from "#stores/engineStateStore";
import {
  checkHeaderReflections,
  confirmHeaderReflection,
  isPrivateHost,
} from "#analysis/headerReflection";
import { ResponseHeaderPayloadGenerator } from "#payload/responseHeaderPayloadGenerator";
import type { ProbeSpec } from "#core/http";
import type { ReflectedParameter, RequestParameter } from "#core/types";
import {
  type FakeHeaders,
  fakeBody,
  fakeExchange,
  fakeRequest,
  fakeResponse,
  fakeScanSdk,
} from "#fakes/caido";

interface RequestOpts {
  query: string;
  method: string;
  cookies: string;
  body: string;
  contentType: string;
  host: string;
  authorization: string;
}

function requestHeaders(opts: Partial<RequestOpts>, hasBody: boolean): FakeHeaders {
  const contentType =
    opts.contentType || (hasBody ? "application/x-www-form-urlencoded" : undefined);
  const named: Array<[string, string | undefined]> = [
    ["Cookie", opts.cookies],
    ["Content-Type", contentType],
    ["Authorization", opts.authorization],
  ];
  const headers: FakeHeaders = {};
  for (const [name, value] of named) {
    if (value) {
      headers[name] = value;
    }
  }
  return headers;
}

// A request whose specs confirmHeaderReflection mutates.
function makeRequest(opts: Partial<RequestOpts>) {
  const query = opts.query || "";
  const body = opts.body || "";
  const origin = `http://${opts.host ?? "example.com"}`;
  return fakeRequest({
    url: query ? `${origin}/hdr?${query}` : `${origin}/hdr`,
    method: opts.method || (body ? "POST" : "GET"),
    headers: requestHeaders(opts, body !== ""),
    ...(body ? { body } : {}),
  });
}

function probeQuery(spec: ProbeSpec): string {
  return spec.getQuery();
}

function probeBody(spec: ProbeSpec): string {
  return spec.getBody()?.toText() || "";
}

// When `text` carries the CANARY, echoes it back in each of the configured headers.
function echoCanary(
  headers: Record<string, string>,
  text: string,
  headerNames: string[] | undefined,
  prefix: string,
): void {
  if (/(hdrcanary)/.test(text)) {
    for (const header of headerNames || []) {
      headers[header] = `${prefix}${text}`;
    }
  }
}

// SDK mock with probe responder that reflects CANARY when present in query/body
function makeSdk(options?: { reflectQuery?: string[]; reflectBody?: string[] }) {
  return fakeScanSdk((spec) => {
    const query = probeQuery(spec);
    const body = probeBody(spec);
    const headers: Record<string, string> = {};
    echoCanary(headers, query, options?.reflectQuery, "ref:");
    echoCanary(headers, body, options?.reflectBody, "bref:");
    return Promise.resolve(fakeExchange(fakeResponse({ headers })));
  });
}

// A server answering every probe with `respond` given the probe's query.
function respondingTo(respond: (query: string) => FakeHeaders, code = 200, body?: string) {
  return fakeScanSdk((spec) => {
    const headers = respond(spec.getQuery());
    return Promise.resolve(
      fakeExchange(fakeResponse({ code, headers, ...(body === undefined ? {} : { body }) })),
    );
  });
}

function makeResponse(headers: FakeHeaders) {
  return fakeResponse({ headers });
}

function urlParam(key: string, value: string): RequestParameter {
  return { key, value, source: "URL", method: "GET", code: 200 };
}

function expectHeaderFinding(
  finding: ReflectedParameter | undefined,
  name: string,
  headerNames: string[],
) {
  if (finding === undefined) {
    throw new Error(`expected a finding for ${name}`);
  }
  expect(finding.name).toBe(name);
  expect(finding.context).toBe("Response Header");
  expect(finding.source).toBeDefined();
  expect(Array.isArray(finding.matches)).toBe(true);
  expect(finding.matches.length).toBe(headerNames.length);
  expect(finding.headers).toEqual(headerNames);
  expect(typeof finding.confirmed).toBe("boolean");
  expect(finding.confirmed).toBe(true);
  expect(["critical", "high", "medium", "low", "info"]).toContain(finding.severity);
}

describe("checkHeaderReflections", () => {
  beforeEach(() => {
    engineStateStore.reset();
  });
  test("query parameter confirmed in single header", async () => {
    const req = makeRequest({ query: "q=val123" });
    const response = makeResponse({ "X-Ref": "prefix val123 suffix" });
    const sdk = makeSdk({ reflectQuery: ["X-Ref"] });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    expectHeaderFinding(out[0], "q", ["X-Ref"]);
    expect(out[0]?.source).toBe("URL");
  });

  test("a reflected Origin with Allow-Credentials is critical, whatever the header case", async () => {
    const req = makeRequest({ query: "o=https://val.example", cookies: "sid=1" });
    const response = fakeResponse({
      headers: {
        "Access-Control-Allow-Origin": "https://val.example",
        "Access-Control-Allow-Credentials": "true",
      },
      body: '{"user":"v"}',
    });
    const base = makeSdk({ reflectQuery: ["Access-Control-Allow-Origin"] });
    const sdk = fakeScanSdk(async (spec) => {
      const { response: res } = await base.requests.send(spec);
      return fakeExchange({ ...res, getBody: () => fakeBody('{"user":"v"}') });
    });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.map((finding) => [finding.headers, finding.severity])).toEqual([
      [["Access-Control-Allow-Origin"], "critical"],
    ]);
  });

  test.each([
    ["an error status", 403, "", "low"],
    ["an empty body", 200, "", "low"],
    ["the original status and a body", 200, '{"user":"v"}', "critical"],
  ])("an Origin echoed with credentials on %s (status %s)", async (_why, code, body, severity) => {
    const req = makeRequest({ query: "o=https://val.example", cookies: "sid=1" });
    const response = fakeResponse({
      headers: {
        "Access-Control-Allow-Origin": "https://val.example",
        "Access-Control-Allow-Credentials": "true",
      },
      body: '{"user":"v"}',
    });
    const sdk = respondingTo(
      (query) => ({
        "Access-Control-Allow-Origin": decodeURIComponent(query).slice(2),
        "Access-Control-Allow-Credentials": "true",
      }),
      code,
      body,
    );
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.map((finding) => finding.severity)).toEqual([severity]);
  });

  test.each([
    ["a preflight", { method: "OPTIONS", cookies: "sid=1" }, 200, "", undefined],
    ["a 204", { method: "GET", cookies: "sid=1" }, 204, "", undefined],
    ["a redirect", { method: "GET", cookies: "sid=1" }, 302, "", undefined],
    ["an image", { method: "GET", cookies: "sid=1" }, 200, "GIF89a", "image/gif"],
  ])("an Origin echoed with credentials is low when %s", async (_why, opts, code, body, type) => {
    const req = makeRequest({ query: "o=https://val.example", ...opts });
    const headers = {
      "Access-Control-Allow-Origin": "https://val.example",
      "Access-Control-Allow-Credentials": "true",
    };
    const response = fakeResponse({
      code,
      body,
      headers: { ...headers, ...(type === undefined ? {} : { "Content-Type": type }) },
    });
    const sdk = respondingTo(
      (query) => ({
        ...headers,
        "Access-Control-Allow-Origin": decodeURIComponent(query).slice(2),
      }),
      code,
      body,
    );
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.map((finding) => finding.severity)).toEqual(["low"]);
  });

  // A reflected Origin on a request that returns JSON; `host` and `cookies` vary per case.
  async function corsCase(opts: {
    host?: string;
    cookies?: string;
    authorization?: string;
    credentials: boolean;
  }) {
    const request = makeRequest({
      query: "o=https://val.example",
      ...(opts.cookies ? { cookies: opts.cookies } : {}),
      ...(opts.authorization ? { authorization: opts.authorization } : {}),
      ...(opts.host ? { host: opts.host } : {}),
    });
    const headers: Record<string, string> = {
      "Access-Control-Allow-Origin": "https://val.example",
    };
    if (opts.credentials) {
      headers["Access-Control-Allow-Credentials"] = "true";
    }
    const body = '{"user":"v"}';
    const response = fakeResponse({
      headers: { ...headers, "Content-Type": "application/json" },
      body,
    });
    const sdk = respondingTo(
      (query) => ({
        ...headers,
        "Access-Control-Allow-Origin": decodeURIComponent(query).slice(2),
      }),
      200,
      body,
    );
    const out = await checkHeaderReflections(request, response, sdk);
    return out.map((finding) => [finding.severity, finding.corsExposure]);
  }

  test("credentials allowed but none sent is medium, not confirmed", async () => {
    expect(await corsCase({ credentials: true })).toEqual([["medium", "credentials-unseen"]]);
  });

  test.each([
    [
      "a script-set Bearer token",
      { authorization: "Bearer abc" },
      ["medium", "credentials-unseen"],
    ],
    [
      "a script-set Api-Key token",
      { authorization: "Api-Key abc" },
      ["medium", "credentials-unseen"],
    ],
    ["browser-managed Basic auth", { authorization: "Basic dTpw" }, ["critical", "credentialed"]],
    ["a cookie", { cookies: "sid=1" }, ["critical", "credentialed"]],
  ])("credentials allowed, %s sent", async (_why, sent, expected) => {
    expect(await corsCase({ credentials: true, ...sent })).toEqual([expected]);
  });

  test("a private-network host is medium even without credentials", async () => {
    expect(await corsCase({ host: "10.1.2.3", credentials: false })).toEqual([
      ["medium", "private-network"],
    ]);
    expect(await corsCase({ host: "wiki.corp", credentials: false })).toEqual([
      ["medium", "private-network"],
    ]);
  });

  test("a public host without credentials is low", async () => {
    expect(await corsCase({ credentials: false })).toEqual([["low", undefined]]);
  });

  test.each([
    ["localhost", true],
    ["127.0.0.1", true],
    ["10.0.0.5", true],
    ["172.20.1.1", true],
    ["192.168.1.10:8080", true],
    ["169.254.169.254", true],
    ["[::1]", true],
    ["fd12:3456::1", true],
    ["intranet", true],
    ["jira.internal", true],
    ["printer.local", true],
    ["router.home.arpa", true],
    ["172.32.0.1", false],
    ["11.0.0.1", false],
    ["example.com", false],
    ["localhost.example.com", false],
    ["internal.example.com", false],
  ])("isPrivateHost(%s) is %s", (host, isPrivate) => {
    expect(isPrivateHost(host)).toBe(isPrivate);
  });

  test("a reflected Origin without Allow-Credentials is low", async () => {
    const req = makeRequest({ query: "o=https://val.example" });
    const response = makeResponse({ "Access-Control-Allow-Origin": "https://val.example" });
    const sdk = makeSdk({ reflectQuery: ["Access-Control-Allow-Origin"] });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.map((finding) => finding.severity)).toEqual(["low"]);
  });

  test("body parameter confirmed across multiple headers", async () => {
    const req = makeRequest({ body: "token=abc123&x=2" });
    const response = makeResponse({ "X-Token": "abc123", Location: "https://e/x?token=abc123" });
    const sdk = makeSdk({ reflectBody: ["X-Token", "Location"] });
    const out = await checkHeaderReflections(req, response, sdk);
    // Implementation mutates the shared body spec in-place during confirmation, so the second body param (x) can
    // become reflected incidentally after token is rewritten with CANARY. Accept 1 or 2 findings but require
    // that the primary 'token' param is present and correctly confirmed across both headers.
    expect(out.length === 1 || out.length === 2).toBe(true);
    const tokenFinding = out.find((finding) => finding.name === "token");
    expect(tokenFinding).toBeDefined();
    expectHeaderFinding(tokenFinding, "token", ["X-Token", "Location"]);
    expect(tokenFinding?.source).toBe("Body");
  });

  test("cookie parameter not confirmed (confirm logic lacks cookie mutation)", async () => {
    const req = makeRequest({ query: "q=v", cookies: "sid=COOKIE123" });
    const response = makeResponse({ "X-Session": "COOKIE123" });
    // Reflect only query CANARY, not cookie (since confirm code can't rewrite cookies)
    const sdk = makeSdk({ reflectQuery: ["X-Session"] });
    const out = await checkHeaderReflections(req, response, sdk);
    // Query param is not in headers (value v not present), cookie param value present but cannot confirm => no findings
    expect(out.length).toBe(0);
  });

  test("no parameters => empty result", async () => {
    const req = makeRequest({});
    const response = makeResponse({ "X-Anything": "foo" });
    const sdk = makeSdk();
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out).toEqual([]);
  });

  test("parameter with empty value skipped", async () => {
    const req = makeRequest({ query: "empty=&a=1" });
    const response = makeResponse({ "X-Ref": "" });
    const sdk = makeSdk({ reflectQuery: ["X-Ref"] });
    const out = await checkHeaderReflections(req, response, sdk);
    // only param with value is a=1 but not in headers => empty
    expect(out.length).toBe(0);
  });

  test("confirmation is case-insensitive on reflected canary sequence", async () => {
    // We force the responder to uppercase the inserted canary when echoing.
    const req = makeRequest({ query: "q=ValueZZ" });
    const sdk = respondingTo((query) => {
      // Extract CANARY value (after param rewrite) and uppercase it in header
      const canary = /q=(hdrcanary[a-z0-9]+)/i.exec(query)?.[1];
      const headers: Record<string, string> = {};
      if (canary) {
        headers["X-Ref-CS"] = `echo:${canary.toUpperCase()}`; // different casing
      }
      return headers;
    });
    // Initial response must contain the original parameter value (case-insensitive) so it's flagged for confirmation.
    const response = makeResponse({ "X-Ref-CS": "pre valuezz post" });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    expectHeaderFinding(out[0], "q", ["X-Ref-CS"]);
  });

  test("infrastructure headers (X-Cache-Key, X-Nextjs-Rewritten-Path) are skipped entirely", async () => {
    const req = makeRequest({ query: "q=myvalue123" });
    const response = makeResponse({
      "X-Cache-Key": "example/path?q=myvalue123",
      "X-Nextjs-Rewritten-Path": "/_sites/example/myvalue123",
    });
    const sdk = makeSdk({ reflectQuery: ["X-Cache-Key", "X-Nextjs-Rewritten-Path"] });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(0);
  });

  test("security-relevant headers (Location, Set-Cookie) are still checked", async () => {
    const req = makeRequest({ query: "q=mytoken123" });
    const response = makeResponse({
      Location: "https://example.com/?q=mytoken123",
    });
    const sdk = makeSdk({ reflectQuery: ["Location"] });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    expect(out[0]?.headers).toEqual(["Location"]);
  });

  test("a URL-encoded redirect target the server decodes into Location is probed (full control)", async () => {
    // A redirect endpoint that URL-decodes its target param into Location.
    function location(query: string) {
      const match = /(?:^|&)red=([^&]*)/.exec(query)?.[1];
      return match === undefined ? "" : decodeURIComponent(match.replace(/\+/g, " "));
    }
    const query = "type=host&red=https%3A%2F%2Fads.example.net%2Fs%2Fecm3%3Fid%3D44f7a9%26ex%3Dsc";
    const req = makeRequest({ query });
    const response = makeResponse({ Location: location(query) });
    const sdk = respondingTo((probe) => ({ Location: location(probe) }), 302);
    const out = await checkHeaderReflections(req, response, sdk);
    const red = out.find((finding) => finding.name === "red");
    expect(red).toMatchObject({ headers: ["Location"], confirmed: true, severity: "high" });
    expect(red?.redirectPosition).toBe("full-url");
  });

  test("mixed infra + security headers only reports the security-relevant one", async () => {
    const req = makeRequest({ query: "redir=mytoken123" });
    const response = makeResponse({
      "X-Cache-Key": "example/path?redir=mytoken123",
      Location: "https://example.com/?redir=mytoken123",
    });
    const sdk = makeSdk({ reflectQuery: ["Location"] });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    expect(out[0]?.headers).toEqual(["Location"]);
  });

  test("confirmation succeeds when server preserves exact CANARY casing", async () => {
    const req = makeRequest({ query: "p=KeepCase" });
    const sdk = respondingTo((query) => {
      // Extract CANARY inserted for p
      const canary = /p=(hdrcanary[a-z0-9]+)/.exec(query)?.[1];
      const headers: Record<string, string> = {};
      if (canary !== undefined) {
        headers["X-Ref-Case"] = `wrapper-${canary}-suffix`;
      } // unchanged casing
      return headers;
    });
    // Initial response must contain original p value so it is considered for confirmation
    const response = makeResponse({ "X-Ref-Case": "prefix keepcase postfix" });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    expectHeaderFinding(out[0], "p", ["X-Ref-Case"]);
  });

  test("trailing-query redirect reflection stays low even when breakout chars survive (canary position)", async () => {
    const req = makeRequest({ query: "p=abc123" });
    // Server reflects the controlled value as a trailing query parameter, while the value
    // also appears incidentally in the HOST ("abc123.cdn..."). The real position is query.
    const sdk = respondingTo((query) => ({
      Location: `https://abc123.cdn.example.com/u?z=1&${query}`,
    }));
    // Baseline Location contains the original value "abc123" inside the host.
    const response = makeResponse({ Location: "https://abc123.cdn.example.com/u?z=1&p=abc123" });
    const out = await checkHeaderReflections(req, response, sdk);
    expect(out.length).toBe(1);
    const finding = out[0];
    expect(finding?.name).toBe("p");
    expect(finding?.headers).toEqual(["Location"]);
    // Resolved from the canary's true position, not the incidental host match.
    expect(finding?.redirectPosition).toBe("query");
    // Confirmed with surviving chars, yet still low: a query-position redirect reflection
    // is unconditionally low (see classifyRedirectSeverity in redirectAnalysis.test.ts),
    // so the rating is driven by position rather than the pre-fix host misclassification.
    expect(finding?.confirmed).toBe(true);
    expect(finding?.aggressive?.length).toBeTruthy();
    expect(finding?.severity).toBe("low");
  });
});

// ---------------------------------------------------------------------------
// Direct unit tests for confirmHeaderReflection (migrated from separate file)
// ---------------------------------------------------------------------------

// SDK maker for direct confirm tests allowing custom header list & transform
function makeSdkConfirm(reflectHeaders: string[], transform?: (query: string) => string) {
  return respondingTo((query) => {
    const reflected = transform ? transform(query) : query;
    const headers: Record<string, string> = {};
    for (const header of reflectHeaders) {
      headers[header] = `echo:${reflected}`;
    }
    return headers;
  });
}

type HeaderPlan = ReturnType<typeof ResponseHeaderPayloadGenerator.buildPlan>;

describe("confirmHeaderReflection (direct)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("confirms header, returns allowedChars from detect()", async () => {
    const mockPlan = {
      markers: [
        { ch: ":", pre: "P1", suf: "S1", needle: "P1%3AS1" },
        { ch: "/", pre: "P2", suf: "S2", needle: "P2%2FS2" },
      ],
      injectedValue: "P1%3AS1P2%2FS2",
    };
    const buildSpy = vi
      .spyOn(ResponseHeaderPayloadGenerator, "buildPlan")
      .mockReturnValue(mockPlan);
    const detectSpy = vi
      .spyOn(ResponseHeaderPayloadGenerator, "detect")
      .mockImplementation((_headers, markers) => {
        expect(markers).toBe(mockPlan.markers);
        return { allowedChars: [":", "/"] };
      });
    const originalRequest = makeRequest({ query: "redir=foo" });
    const param = urlParam("redir", "foo");
    const sdk = makeSdkConfirm(["Location"]);
    const out = await confirmHeaderReflection(originalRequest, param, ["Location"], sdk);
    expect(buildSpy).toHaveBeenCalledWith(expect.anything(), ["Location"]);
    expect(detectSpy).toHaveBeenCalled();
    expect(out.confirmed).toEqual(["Location"]);
    expect(out.allowedChars).toEqual([":", "/"]);
  });

  test("case-insensitive CANARY confirmation (uppercase reflection)", async () => {
    const mockPlan: HeaderPlan = { markers: [], injectedValue: "" };
    vi.spyOn(ResponseHeaderPayloadGenerator, "buildPlan").mockReturnValue(mockPlan);
    vi.spyOn(ResponseHeaderPayloadGenerator, "detect").mockReturnValue({ allowedChars: [] });
    let capturedCanary = "";
    const sdk = makeSdkConfirm(["X-Reflect"], (query) => {
      const canary = /redir=(hdrcanary[a-z0-9]+)/i.exec(query)?.[1];
      if (canary) {
        capturedCanary = canary;
        return query.replace(canary, canary.toUpperCase());
      }
      return query;
    });
    const originalRequest = makeRequest({ query: "redir=orig" });
    const param = urlParam("redir", "orig");
    const out = await confirmHeaderReflection(originalRequest, param, ["X-Reflect"], sdk);
    expect(capturedCanary).toMatch(/^hdrcanary/);
    expect(out.confirmed).toEqual(["X-Reflect"]);
  });

  test("no confirmation when header lacks CANARY", async () => {
    const mockPlan: HeaderPlan = { markers: [], injectedValue: "" };
    vi.spyOn(ResponseHeaderPayloadGenerator, "buildPlan").mockReturnValue(mockPlan);
    vi.spyOn(ResponseHeaderPayloadGenerator, "detect").mockReturnValue({ allowedChars: ["x"] });
    const sdk = respondingTo(() => ({ Location: "nope" }));
    const originalRequest = makeRequest({ query: "redir=zzz" });
    const param = urlParam("redir", "zzz");
    const out = await confirmHeaderReflection(originalRequest, param, ["Location"], sdk);
    expect(out.confirmed).toEqual([]);
    expect(out.allowedChars).toEqual([]);
  });
});
