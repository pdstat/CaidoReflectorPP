import { sendProbe, modifyAmbiguousParameters } from "#analysis/bodyReflection/probes";
import type { RequestParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import type { CaidoRequest, CaidoResponse, Exchange, ProbeSpec } from "#core/caido";
import type { ScanSdk } from "#net/probeLimiter";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
  fakeScanSdk,
  fakeSpec,
  type FakeHeaders,
} from "#fakes/caido";

// Helper to craft a minimal request spec with mutable query/cookie/body
function makeRequestSpec(opts: { query?: string; cookie?: string; body?: string }): ProbeSpec {
  const headers: FakeHeaders = { "Content-Type": "application/x-www-form-urlencoded" };
  if (opts.cookie) {
    headers["Cookie"] = opts.cookie;
  }
  return fakeSpec({
    url: `https://example.com/?${opts.query ?? ""}`,
    headers,
    body: opts.body ?? "",
  });
}

function makeRequest(query: string): CaidoRequest {
  return fakeRequest({}, { toSpec: () => makeRequestSpec({ query }) });
}

function makeResponse(body: string, code = 200): CaidoResponse {
  return fakeResponse({ code, body, headers: { "Content-Type": "text/html" } });
}

// Runs `make` as an async function would: a throw becomes a rejection.
async function settle<T>(make: () => T | Promise<T>): Promise<T> {
  const value = await make();
  return value;
}

function probeSdk(send: (spec: ProbeSpec) => Exchange | Promise<Exchange>): ScanSdk {
  return fakeScanSdk((spec) => settle(() => send(spec)));
}

let originalNoSniff: readonly string[];

beforeAll(() => {
  originalNoSniff = configStore.get("noSniffContentTypes");
  configStore.set("noSniffContentTypes", ["text/html", "application/xhtml+xml"]);
});

afterAll(() => {
  configStore.set("noSniffContentTypes", originalNoSniff);
});

describe("sendProbe", () => {
  test("mutates URL, Cookie, and Body parameters", async () => {
    const spec = makeRequestSpec({ query: "a=1", cookie: "sid=old; other=1", body: "foo=bar&x=y" });
    const params: RequestParameter[] = [
      { key: "a", value: "NEW", source: "URL", method: "GET", code: 200 },
      { key: "sid", value: "SESSION", source: "Cookie", method: "GET", code: 200 },
      { key: "foo", value: "ZZ", source: "Body", method: "POST", code: 200 },
    ];
    const sent: Array<{ query: string; cookie: string[] | undefined; body: string | undefined }> =
      [];
    const sdk = probeSdk((spec) => {
      sent.push({
        query: spec.getQuery(),
        cookie: spec.getHeader("Cookie"),
        body: spec.getBody()?.toText(),
      });
      return fakeExchange(makeResponse("", 200));
    });
    await sendProbe(sdk, spec, params);
    expect(sent).toHaveLength(1);
    const snap = sent[0];
    expect(snap?.query).toBe("a=NEW");
    // Cookie order preserved except replaced value
    expect(snap?.cookie?.[0]).toContain("sid=SESSION");
    expect(snap?.body).toContain("foo=ZZ");
  });
});

describe("modifyAmbiguousParameters", () => {
  const keywordsBody = '","<script<div""[]'; // contains each KEY_WORDS once

  test("returns original when no ambiguous params", async () => {
    const input = fakeExchange(makeResponse(keywordsBody, 200), makeRequest("param=value"));
    const params: RequestParameter[] = [
      { key: "param", value: "value", source: "URL", method: "GET", code: 200 },
    ];
    const sdk = probeSdk(() => fakeExchange(makeResponse(keywordsBody, 200)));
    const [updatedInput, newParams] = await modifyAmbiguousParameters(sdk, input, params);
    expect(updatedInput).toBe(input); // unchanged
    expect(newParams[0]?.value).toBe("value");
  });

  test("bulk stabilization path updates all ambiguous params", async () => {
    const input = fakeExchange(makeResponse(keywordsBody, 200), makeRequest("a=1&b=2"));
    const params: RequestParameter[] = [
      { key: "a", value: "x", source: "URL", method: "GET", code: 200 },
      { key: "b", value: "y", source: "URL", method: "GET", code: 200 },
    ];
    const sdk = probeSdk(() => fakeExchange(makeResponse(keywordsBody, 200)));
    const [updatedInput, newParams] = await modifyAmbiguousParameters(sdk, input, params);
    // Input replaced with bulk probe response (not strictly asserting identity; ensure values changed)
    expect(updatedInput).not.toBe(input);
    for (const param of newParams) {
      expect(param.value).toBeDefined();
      expect((param.value as string).length).toBeGreaterThan(2); // randomized length 8
    }
  });

  test("fallback per-parameter stabilization when bulk unstable", async () => {
    // Sequence: bulk (unstable body with duplicate '<div') -> first param stable -> second param unstable
    // We append another '<div' to alter KEY_WORDS signature counts (second occurrence of '<div').
    const unstableBody = keywordsBody + "<div"; // causes '<div' count mismatch vs baseline
    const stableResp = fakeExchange(makeResponse(keywordsBody, 200));
    const unstableResp = fakeExchange(makeResponse(unstableBody, 200));
    const sendSequence = [unstableResp, stableResp, unstableResp];
    const sdk = probeSdk(
      vi.fn(() => {
        const next = sendSequence.shift();
        if (!next) {
          throw new Error("more probes sent than the test scripted");
        }
        return next;
      }),
    );
    const input = fakeExchange(makeResponse(keywordsBody, 200), makeRequest("a=1&b=2"));
    const params: RequestParameter[] = [
      { key: "a", value: "k", source: "URL", method: "GET", code: 200 },
      { key: "b", value: "q", source: "URL", method: "GET", code: 200 },
    ];
    const [updatedInput, newParams] = await modifyAmbiguousParameters(sdk, input, params);
    // First ambiguous param should be updated (randomized value) second remains original (since unstable)
    expect(newParams).toHaveLength(2);
    expect(newParams[0]?.value).not.toBe("k");
    expect(newParams[1]?.value).toBe("q");
    // Updated input should be the stable probe response for first param (not original)
    expect(updatedInput).not.toBe(input);
  });

  test("a swap that gets another page echoing the random value gives the param that page", async () => {
    function echo(spec: ProbeSpec): Exchange {
      const value = /page=([^&]*)/.exec(spec.getQuery())?.[1] ?? "";
      return fakeExchange(makeResponse(`<p>Invalid page: ${value}</p>`, 500));
    }
    const sdk = probeSdk(vi.fn((spec: ProbeSpec) => echo(spec)));
    const input = fakeExchange(makeResponse(keywordsBody, 200), makeRequest("page=1"));
    const params: RequestParameter[] = [
      { key: "page", value: "1", source: "URL", method: "GET", code: 200 },
    ];
    const [updatedInput, newParams, own] = await modifyAmbiguousParameters(sdk, input, params);
    expect(updatedInput).toBe(input);
    expect(newParams[0]?.value).toBe("1");
    expect(own).toHaveLength(1);
    expect(own[0]?.param.key).toBe("page");
    expect(own[0]?.param.value).toMatch(/^[a-z0-9]{8}$/);
    expect(own[0]?.response.getBody()?.toText()).toContain(own[0]?.param.value);
  });
});
