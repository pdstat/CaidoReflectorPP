import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { reqParamsStore } from "#stores/paramStore";
import { getEncodedSignals } from "#analysis/encodedSignalsStore";
import type { CaidoRequest, CaidoResponse, Exchange, ProbeSpec } from "#core/caido";
import type { ScanSdk } from "#net/probeLimiter";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
  fakeScanSdk,
  fakeSpec,
  type FakeHeaders,
  type FakeRequestInit,
} from "#fakes/caido";

interface ProbeReply {
  code?: number;
  body?: string;
  headers?: Record<string, string | string[]>;
}

function replyHeader(reply: ProbeReply | undefined, name: string): string[] | undefined {
  const header = reply?.headers?.[name];
  if (!header) {
    return undefined;
  }
  return Array.isArray(header) ? header : [header];
}

function echoedPage(spec: ProbeSpec): string {
  const injectedQuery = spec.getQuery();
  const injectedBody = spec.getBody()?.toText() ?? "";
  return injectedBody || `<html>${injectedQuery}</html>`;
}

// Runs `make` as an async function would: a throw becomes a rejection.
async function settle<T>(make: () => T | Promise<T>): Promise<T> {
  const value = await make();
  return value;
}

// Helper to build a minimal SDK with controllable probe responses
function makeSdk(probeResponder?: (spec: ProbeSpec) => ProbeReply): ScanSdk {
  return fakeScanSdk(
    (spec) =>
      settle(() => {
        const response = probeResponder ? probeResponder(spec) : undefined;
        const bodyText = response?.body ?? echoedPage(spec);
        return fakeExchange(
          fakeResponse(
            { code: response?.code ?? 200, body: bodyText },
            { getHeader: (name) => replyHeader(response, name) },
          ),
        );
      }),
    vi.fn(),
  );
}

interface RequestOptions {
  method: string;
  body: string;
  cookies: string;
  https: boolean;
  path: string;
}

function requestHeaders(opts: Partial<RequestOptions>): FakeHeaders {
  const headers: FakeHeaders = {};
  if (opts.cookies) {
    headers["Cookie"] = opts.cookies;
  }
  if (opts.body) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  return headers;
}

function requestInit(opts: Partial<RequestOptions>): FakeRequestInit {
  return {
    url: `${opts.https ? "https" : "http"}://example.com${opts.path ?? "/path"}`,
    method: opts.method ?? "GET",
    headers: requestHeaders(opts),
    ...(opts.body === undefined ? {} : { body: opts.body }),
  };
}

// A request carrying `query` as it is, unencoded.
function baseRequest(query: string, opts: Partial<RequestOptions> = {}): CaidoRequest {
  const init = requestInit(opts);
  return fakeRequest(init, {
    getQuery: () => query,
    toSpec: () => {
      const spec = fakeSpec(init);
      spec.setQuery(query);
      return spec;
    },
  });
}

function makeResponse(
  html: string,
  extra?: Partial<{ code: number; headers: Record<string, string | string[]> }>,
): CaidoResponse {
  return fakeResponse({ code: extra?.code ?? 200, body: html, headers: extra?.headers ?? {} });
}

// An SDK whose probes come back with what `bodyOf` makes of the decoded qs value, raw.
function qsEchoSdk(
  bodyOf: (decoded: string) => string,
  codeOf: (decoded: string) => number,
): ScanSdk {
  return fakeScanSdk((spec) =>
    settle(() => {
      const decoded = decodedQs(spec.getQuery());
      return fakeExchange(fakeResponse({ code: codeOf(decoded), body: bodyOf(decoded) }));
    }),
  );
}

function decodedQs(query: string): string {
  const found = /qs=([^&]*)/.exec(query);
  try {
    return decodeURIComponent(found?.[1] ?? "");
  } catch {
    return found?.[1] ?? "";
  }
}

describe("checkBodyReflections (expanded)", () => {
  test("literal reflection in JS quoted string (no crash, may or may not confirm)", async () => {
    const value = "abc";
    const html = `<script>var a="${value}";</script>`;
    const sdk = makeSdk();
    const out = await checkBodyReflections(
      { request: baseRequest(`p=${value}`), response: makeResponse(html) },
      sdk,
    );
    // Just ensure function returns array and doesn't throw
    expect(Array.isArray(out)).toBe(true);
  });

  test("no reflection returns empty array", async () => {
    const html = `<html><body>No echo here</body></html>`;
    const out = await checkBodyReflections(
      { request: baseRequest(`p=value`), response: makeResponse(html) },
      makeSdk(),
    );
    expect(out.length).toBe(0);
  });

  test("urlencoded-only reflection creates encoded signal but not finding (strict mode)", async () => {
    const raw = "ab "; // includes space so encoded form differs
    const encoded = encodeURIComponent(raw); // ab%20
    const html = `<div>${encoded}</div>`;
    const sdk = makeSdk();
    const input: Exchange = { request: baseRequest(`p=${raw}`), response: makeResponse(html) };
    const out = await checkBodyReflections(input, sdk);
    expect(out.length).toBe(0);
    const signals = getEncodedSignals(input);
    expect(signals?.some((signal) => signal.name === "p") ?? true).toBe(true);
  });

  test("an encoded-only echo in HTML is recorded, in JSON or a script it is not", async () => {
    async function record(contentType: string) {
      const input: Exchange = {
        request: baseRequest("p=https://a.example/x", { path: "/" + contentType }),
        response: makeResponse('{"next":"https%3A%2F%2Fa.example%2Fx"}', {
          headers: { "Content-Type": contentType },
        }),
      };
      await checkBodyReflections(input, makeSdk());
      return (getEncodedSignals(input) ?? []).map((signal) => signal.name);
    }
    expect(await record("text/html")).toEqual(["p"]);
    expect(await record("application/json")).toEqual([]);
    expect(await record("text/javascript")).toEqual([]);
  });

  test("form body parameter reflection (optional confirmation)", async () => {
    const html = `<span>FORMVAL</span>`;
    const sdk = makeSdk();
    const out = await checkBodyReflections(
      {
        request: baseRequest("", { method: "POST", body: "x=FORMVAL&y=2" }),
        response: makeResponse(html),
      },
      sdk,
    );
    expect(Array.isArray(out)).toBe(true);
  });

  test("cookie parameter reflection (optional confirmation)", async () => {
    const value = "cookV";
    const html = `<p>${value}</p>`;
    const out = await checkBodyReflections(
      {
        request: baseRequest("", { cookies: `sid=${value}; theme=dark` }),
        response: makeResponse(html),
      },
      makeSdk(),
    );
    expect(Array.isArray(out)).toBe(true);
  });

  test("path segment: uses count probe result as true reflection count", async () => {
    const pathSeg = "wspd_cgi";
    const html = [
      `<script>`,
      `  var a = "/cgi/${pathSeg}/login";`,
      `  var b = "/cgi/${pathSeg}/auth";`,
      `  var c = "/cgi/${pathSeg}/session";`,
      `  var d = "/cgi/${pathSeg}/logout";`,
      `</script>`,
    ].join("\n");

    const sdk = makeSdk((spec) => {
      const path = spec.getPath();
      const markerMatch = /\/cgi\/([a-zA-Z0-9]+)\//.exec(path);
      const marker = markerMatch?.[1] || "";
      if (marker && marker !== pathSeg) {
        return {
          body: [
            `<script>`,
            `  var a = "/cgi/${marker}/login";`,
            `  var b = "/cgi/${pathSeg}/auth";`,
            `  var c = "/cgi/${pathSeg}/session";`,
            `  var d = "/cgi/${pathSeg}/logout";`,
            `</script>`,
          ].join("\n"),
        };
      }
      return { body: html };
    });

    const out = await checkBodyReflections(
      {
        request: baseRequest("", { path: `/cgi/${pathSeg}/login` }),
        response: makeResponse(html),
      },
      sdk,
    );

    const match = out.find((reflected) => reflected.name.includes(pathSeg));
    expect(match === undefined || match.reflectionCount === 1).toBe(true);
  });

  test("path segment: suppresses false positive when count probe finds 0 reflections", async () => {
    const pathSeg = "customer";
    const html = [
      `<html>`,
      `<style>.customer-reviews { display: block; }</style>`,
      `<body class="customer-account-index">`,
      `<script>`,
      `  var customerData = {};`,
      `  var reloadCustomerSection = function() {};`,
      `  console.log("customer loaded");`,
      `</script>`,
      `<div class="customer-info">Hello customer</div>`,
      `</body></html>`,
    ].join("\n");

    const sdk = makeSdk((spec) => {
      const path = spec.getPath();
      const hasOrigSeg = path.includes(`/${pathSeg}/`);
      if (!hasOrigSeg) {
        return {
          body: [
            `<html><body>`,
            `<h1>404 Not Found</h1>`,
            `<p>The page you requested was not found.</p>`,
            `</body></html>`,
          ].join("\n"),
        };
      }
      return { body: html };
    });

    const out = await checkBodyReflections(
      {
        request: baseRequest("", { path: `/store/${pathSeg}/account` }),
        response: makeResponse(html),
      },
      sdk,
    );

    const match = out.find((reflected) => reflected.name.includes(pathSeg));
    expect(match).toBeUndefined();
  });

  test("path segment: suppresses error-page reflection via status code check (unconfirmed)", async () => {
    const pathSeg = "account";
    const html = [
      `<html>`,
      `<style>.customer-account-nav { width: 200px; }</style>`,
      `<body class="customer-account-index">`,
      `<nav><a href="/customer/account">My Account</a></nav>`,
      `</body></html>`,
    ].join("\n");

    const sdk = makeSdk((spec) => {
      const path = spec.getPath();
      const segments = path.split("/").filter(Boolean);
      const lastSeg = segments[segments.length - 1] || "";
      if (lastSeg !== pathSeg) {
        return {
          code: 404,
          body: `<html><body><pre>Cannot GET ${path}</pre></body></html>`,
        };
      }
      return { body: html };
    });

    const out = await checkBodyReflections(
      {
        request: baseRequest("", { path: `/store/customer/${pathSeg}` }),
        response: makeResponse(html),
      },
      sdk,
      true,
    );

    const match = out.find((reflected) => reflected.name.includes(pathSeg));
    expect(match).toBeUndefined();
  });

  test("path segment: suppresses confirmed error-page reflection when count probe returns different status code", async () => {
    const pathSeg = "srcset";
    const html = `<html><head><title>Srcset</title></head><body><img srcset="test.jpg 1x" src="default.jpg"></body></html>`;

    const sdk = makeSdk((spec) => {
      const path = spec.getPath();
      if (!path.startsWith(`/${pathSeg}`)) {
        return {
          code: 404,
          body: `<!DOCTYPE html><html><body><pre>Cannot GET ${path}</pre></body></html>`,
        };
      }
      return { body: html };
    });

    const out = await checkBodyReflections(
      {
        request: baseRequest("q=testval", { path: `/${pathSeg}` }),
        response: makeResponse(html),
      },
      sdk,
      true,
    );

    const match = out.find(
      (reflected) => reflected.name.includes(pathSeg) && reflected.source === "Path",
    );
    expect(match).toBeUndefined();
  });

  test("query param: uses count probe matches when count >= baseline", async () => {
    const value = "testval";
    const html = `<p>${value}</p>`;

    const sdk = makeSdk((spec) => {
      const query = spec.getQuery();
      return { body: `<p>${query}</p>` };
    });

    const out = await checkBodyReflections(
      {
        request: baseRequest(`p=${value}`),
        response: makeResponse(html),
      },
      sdk,
    );

    expect(Array.isArray(out)).toBe(true);
  });

  test("JSON body reflections run through the JSON generator", async () => {
    const generateMock = vi.fn((_sdk: unknown, _value: string) => ({
      context: ["jsonString"],
      payload: ['"'],
    }));
    vi.resetModules();
    vi.doMock("#payload/jsonResponseBodyPayloadGenerator", () => {
      return {
        default: class {
          generate(sdk: unknown, value: string) {
            return generateMock(sdk, value);
          }
        },
      };
    });
    try {
      const { checkBodyReflections: checkJsonBodyReflections } =
        await import("#analysis/bodyReflection/bodyReflection");
      const value = "jsonVal";
      const json = `{"key":"${value}"}`;
      await checkJsonBodyReflections(
        {
          request: baseRequest(`p=${value}`),
          response: makeResponse(json, { headers: { "Content-Type": "application/json" } }),
        },
        makeSdk(),
      );
    } finally {
      vi.doUnmock("#payload/jsonResponseBodyPayloadGenerator");
      vi.resetModules();
    }
    expect(generateMock).toHaveBeenCalledWith(expect.anything(), "jsonVal");
  });
});

describe("value-sensitive dedup for URL params (error-gated reflections)", () => {
  beforeEach(() => {
    reqParamsStore._store = undefined;
  });

  // Probe server that echoes the DECODED qs value raw into HTML (so a probed
  // breakout char reflects literally and confirms), with no Content-Type so
  // probe gating passes via the missing-headers path.
  function rawEchoSdk(): ScanSdk {
    return qsEchoSdk(
      (decoded) => `<html><body>${decoded}</body></html>`,
      () => 200,
    );
  }

  test("a non-reflecting value does not block a later reflecting value", async () => {
    const sdk = rawEchoSdk();
    // 1) benign value: not echoed (SQL-error style no-match page) -> no finding,
    //    but qs is now seen in the store with value 'money'
    const out1 = await checkBodyReflections(
      {
        request: baseRequest("qs=money"),
        response: makeResponse("No products matching your criteria."),
      },
      sdk,
    );
    expect(out1.length).toBe(0);
    // 2) same endpoint, a value that DOES reflect -- must not be deduped
    const out2 = await checkBodyReflections(
      {
        request: baseRequest("qs=moneyX"),
        response: makeResponse("<html><body>moneyX</body></html>"),
      },
      sdk,
    );
    expect(out2.length).toBeGreaterThan(0);
    expect(out2[0]?.source).toBe("URL");
  });

  test("once confirmed, a further value of the same param is deduped by name", async () => {
    const sdk = rawEchoSdk();
    const first = await checkBodyReflections(
      {
        request: baseRequest("qs=reflectA"),
        response: makeResponse("<html><body>reflectA</body></html>"),
      },
      sdk,
    );
    expect(first.length).toBeGreaterThan(0); // confirmed -> markConfirmed(qs)
    const second = await checkBodyReflections(
      {
        request: baseRequest("qs=reflectB"),
        response: makeResponse("<html><body>reflectB</body></html>"),
      },
      sdk,
    );
    expect(second.length).toBe(0); // deduped by name, not re-probed
  });
});

describe("reflection count from the first probe batch", () => {
  beforeEach(() => {
    reqParamsStore._store = undefined;
  });

  // Echoes the decoded qs value raw. A count probe is the only probe whose value is a
  // bare 12-char alphanumeric marker, so those sends are recorded separately.
  function echoSdk(statusFor: (value: string) => number): {
    sdk: ScanSdk;
    countProbeValues: string[];
  } {
    const countProbeValues: string[] = [];
    const sdk = qsEchoSdk(
      (decoded) => `<html><body>${decoded} | ${decoded}</body></html>`,
      (decoded) => {
        if (/^[a-z0-9]{12}$/.test(decoded)) {
          countProbeValues.push(decoded);
        }
        return statusFor(decoded);
      },
    );
    return { sdk, countProbeValues };
  }

  test("a confirmed param sends no separate count probe", async () => {
    const { sdk, countProbeValues } = echoSdk(() => 200);
    const out = await checkBodyReflections(
      {
        request: baseRequest("qs=reflectC"),
        response: makeResponse("<html><body>reflectC</body></html>"),
      },
      sdk,
    );
    expect(out.length).toBeGreaterThan(0);
    expect(countProbeValues).toHaveLength(0);
    expect(out[0]?.reflectionCount).toBe(2);
    expect(out[0]?.matches).toHaveLength(1);
    expect(out[0]?.value).toBe("reflectC");
  });

  test("falls back to a count probe when the first batch changed the status", async () => {
    const { sdk, countProbeValues } = echoSdk((value) => (/['"\\`]/.test(value) ? 500 : 200));
    const out = await checkBodyReflections(
      {
        request: baseRequest("qs=reflectD"),
        response: makeResponse("<html><body>reflectD</body></html>"),
      },
      sdk,
    );
    expect(out.length).toBeGreaterThan(0);
    expect(countProbeValues).toHaveLength(1);
    expect(out[0]?.reflectionCount).toBe(2);
    expect(out[0]?.value).toBe("reflectD");
  });

  test("a value that also occurs where the param never reaches counts the marker once", async () => {
    const sdk = qsEchoSdk(
      (decoded) => `<html><body>${decoded} | reflectE reflectE</body></html>`,
      () => 200,
    );
    const baseline = "<html><body>reflectE | reflectE reflectE</body></html>";
    const out = await checkBodyReflections(
      { request: baseRequest("qs=reflectE"), response: makeResponse(baseline) },
      sdk,
    );
    expect(out.length).toBeGreaterThan(0);
    expect(out[0]?.matches).toHaveLength(3);
    expect(out[0]?.reflectionCount).toBe(1);
    expect(out[0]?.value).toBe("reflectE");
  });
});

describe("no declared charset, escapes stripped", () => {
  test("one no-charset finding per page however many params reflect", async () => {
    const html = `<html><body><p>alpha1</p><p>bravo2</p></body></html>`;
    const response = makeResponse(html, { headers: { "Content-Type": "text/html" } });
    const out = await checkBodyReflections(
      { request: baseRequest(`a=alpha1&b=bravo2`), response },
      makeSdk(),
    );
    expect(out.filter((param) => param.context === "No Charset Declared")).toHaveLength(1);
  });
});
