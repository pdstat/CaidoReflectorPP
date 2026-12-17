import { retryDroppedScans, run } from "../src/reflector++.js";
import { scanRetries } from "../src/stores/scanRetryStore.js";
import { ConfigStore } from "../src/stores/configStore.js";
import { reqParamsStore } from "../src/stores/paramStore.js";
import { SEND_TIMEOUTS } from "../src/net/probeLimiter.js";

// Each test uses its own host: the limiter singleton keeps per-domain state across tests.
const request = (host: string, query: string) => ({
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
      getTls: () => false,
      getHost: () => host,
      getPath: () => "/page",
    };
  },
  getMethod: () => "GET",
  getHost: () => host,
  getPath: () => "/page",
  getQuery: () => query,
  getTls: () => false,
});

const htmlResponse = (body: string, code = 200, headers: Record<string, string> = {}) => ({
  getCode: () => code,
  getBody: () => ({ toText: () => body }),
  getHeader: (name: string) => {
    const all: Record<string, string> = { "Content-Type": "text/html", ...headers };
    return all[name] !== undefined ? [all[name]] : undefined;
  },
  getHeaders: () => ({}),
});

// Echoes the decoded `q` value into HTML; `status` picks the probe response code.
function makeSdk(status: () => number = () => 200, headers: Record<string, string> = {}) {
  const send = vi.fn(async (spec: any, _options?: unknown) => {
    const m = String(spec.getQuery()).match(/q=([^&]*)/);
    let value = "";
    try {
      value = decodeURIComponent(m?.[1] ?? "");
    } catch {
      value = m?.[1] ?? "";
    }
    return { response: htmlResponse(`<p>${value}</p>`, status(), headers) };
  });
  return {
    console: { log: vi.fn(), error: vi.fn() },
    requests: { send },
    findings: { create: vi.fn(async (): Promise<undefined> => undefined) },
  };
}

beforeAll(() => {
  ConfigStore.setNoSniffContentTypes(new Set(["text/html"]));
  ConfigStore.setCheckRequestHeaderReflections(false);
  ConfigStore.setCheckPathSegmentReflections(false);
  ConfigStore.setProbeRatePerSecond(0);
});

beforeEach(() => {
  (reqParamsStore as any)._store = undefined;
});

describe("run() probe routing", () => {
  test("every probe goes through the limiter (sent with per-probe timeouts)", async () => {
    const sdk = makeSdk();
    await run(
      { request: request("route.test", "q=hello"), response: htmlResponse("<input value=hello>") },
      sdk,
    );
    expect(sdk.requests.send.mock.calls.length).toBeGreaterThan(0);
    for (const call of sdk.requests.send.mock.calls) {
      expect(call[1]).toEqual({ timeouts: SEND_TIMEOUTS });
    }
    expect(sdk.findings.create).toHaveBeenCalledTimes(1);
  });
});

describe("run() when the target throttles", () => {
  test("a 429 during probing drops the scan and releases its params for retesting", async () => {
    const throttled = makeSdk(() => 429, { "Retry-After": "0" });
    const req = request("throttle.test", "q=hello");
    await run({ request: req, response: htmlResponse("<p>hello</p>") }, throttled);
    expect(throttled.findings.create).not.toHaveBeenCalled();
    expect(throttled.console.log).toHaveBeenCalledWith(expect.stringMatching(/dropped .*HTTP 429/));

    // Same request again: not deduped as already tested, so it is probed and reported.
    const healthy = makeSdk();
    await run({ request: req, response: htmlResponse("<p>hello</p>") }, healthy);
    expect(healthy.requests.send).toHaveBeenCalled();
    expect(healthy.findings.create).toHaveBeenCalledTimes(1);
  });

  test("a completed scan's params stay deduped", async () => {
    const req = request("dedupe.test", "q=hello");
    await run({ request: req, response: htmlResponse("<p>hello</p>") }, makeSdk());
    const again = makeSdk();
    await run({ request: req, response: htmlResponse("<p>hello</p>") }, again);
    expect(again.requests.send).not.toHaveBeenCalled();
  });
});

describe("dropped scans run once more when their domain is idle", () => {
  // Earlier tests leave dropped scans pending: retry them first, so each test sees its own.
  beforeEach(() => retryDroppedScans(makeSdk()));

  test("a scan dropped by a 429 is retried and reported", async () => {
    const req = request("retry.test", "q=hello");
    const before = scanRetries.stats();
    await run(
      { request: req, response: htmlResponse("<p>hello</p>") },
      makeSdk(() => 429, { "Retry-After": "0" }),
    );
    expect(scanRetries.stats().pending).toBe(before.pending + 1);

    const healthy = makeSdk();
    await retryDroppedScans(healthy);
    expect(healthy.findings.create).toHaveBeenCalledTimes(1);
    expect(healthy.console.log).toHaveBeenCalledWith(
      "[Reflector++] Retrying dropped scan of GET /page",
    );
    expect(scanRetries.stats()).toMatchObject({
      pending: before.pending,
      retried: before.retried + 1,
      missed: before.missed,
    });
  });

  test("a retry dropped again is missed and listed, not retried", async () => {
    const req = request("retry-missed.test", "q=hello");
    const throttled = makeSdk(() => 429, { "Retry-After": "0" });
    const before = scanRetries.stats();
    await run({ request: req, response: htmlResponse("<p>hello</p>") }, throttled);
    await retryDroppedScans(throttled);
    expect(throttled.findings.create).not.toHaveBeenCalled();
    expect(throttled.console.log).toHaveBeenCalledWith(
      expect.stringMatching(/missed, not retried again/),
    );
    const after = scanRetries.stats();
    expect(after).toMatchObject({
      pending: before.pending,
      retried: before.retried + 1,
      missed: before.missed + 1,
    });
    expect(after.missedRequests[0]).toBe("GET /page");

    const later = makeSdk();
    await retryDroppedScans(later);
    expect(later.requests.send).not.toHaveBeenCalled();
  });

  test("nothing is retried while the domain is still cooling down", async () => {
    const req = request("retry-cooldown.test", "q=hello");
    await run(
      { request: req, response: htmlResponse("<p>hello</p>") },
      makeSdk(() => 429, { "Retry-After": "60" }),
    );
    const healthy = makeSdk();
    await retryDroppedScans(healthy);
    expect(healthy.requests.send).not.toHaveBeenCalled();
    expect(scanRetries.stats().pending).toBeGreaterThan(0);
  });
});

describe("run() low-severity findings toggle", () => {
  // A generic response header with CR/LF stripped: confirmed, but scored low.
  const headerEcho = (value: string) => ({
    getCode: () => 200,
    getBody: () => ({ toText: () => "<p>ok</p>" }),
    getHeader: (name: string) => (name === "Content-Type" ? ["text/html"] : undefined),
    getHeaders: () => ({ "Content-Type": ["text/html"], "X-Echo": [value.replace(/[\r\n]/g, "")] }),
  });

  function headerEchoSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation(async (spec: any) => {
      const m = String(spec.getQuery()).match(/q=([^&]*)/);
      let value = "";
      try {
        value = decodeURIComponent(m?.[1] ?? "");
      } catch {
        value = m?.[1] ?? "";
      }
      return { response: headerEcho(value) };
    });
    return sdk;
  }

  afterEach(() => ConfigStore.setLogLowFindings(false));

  test("is off by default: a low-only reflection creates no finding", async () => {
    expect(ConfigStore.getLogLowFindings()).toBe(false);
    const sdk = headerEchoSdk();
    await run({ request: request("low-off.test", "q=hello"), response: headerEcho("hello") }, sdk);
    expect(sdk.requests.send).toHaveBeenCalled();
    expect(sdk.findings.create).not.toHaveBeenCalled();
  });

  test("when enabled, the low reflection is reported", async () => {
    ConfigStore.setLogLowFindings(true);
    const sdk = headerEchoSdk();
    await run({ request: request("low-on.test", "q=hello"), response: headerEcho("hello") }, sdk);
    expect(sdk.findings.create).toHaveBeenCalledTimes(1);
    const finding = (sdk.findings.create.mock.calls[0] as unknown[])[0] as { description: string };
    expect(finding.description).toMatch(/"severity":\s*"low"/);
  });
});

describe("run() gadget findings toggle", () => {
  // Letters-only tag-name control: the server strips every non-alphanumeric char, so the
  // reflection is confirmed but cannot break out -- a low-severity name-control gadget.
  const tagNamePage = (value: string) =>
    htmlResponse(
      `<x-${value.replace(/[^a-z0-9]/gi, "")} class="a">hi</x-${value.replace(/[^a-z0-9]/gi, "")}>`,
    );

  function tagNameSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation(async (spec: any) => {
      const m = String(spec.getQuery()).match(/q=([^&]*)/);
      let value = "";
      try {
        value = decodeURIComponent(m?.[1] ?? "");
      } catch {
        value = m?.[1] ?? "";
      }
      return { response: tagNamePage(value) };
    });
    return sdk;
  }

  afterEach(() => ConfigStore.setLogGadgetFindings(true));

  test("is on by default: a low gadget is reported while low findings are hidden", async () => {
    expect(ConfigStore.getLogGadgetFindings()).toBe(true);
    expect(ConfigStore.getLogLowFindings()).toBe(false);
    const sdk = tagNameSdk();
    await run(
      { request: request("gadget-on.test", "q=hello"), response: tagNamePage("hello") },
      sdk,
    );
    expect(sdk.findings.create).toHaveBeenCalledTimes(1);
    const finding = (sdk.findings.create.mock.calls[0] as unknown[])[0] as {
      title: string;
      description: string;
    };
    expect(finding.description).toMatch(/"gadget":true,"gadgetType":"name-control"/);
    expect(finding.title).toMatch(/Gadget \(name-control\)/);
  });

  test("when disabled, the low gadget is hidden like any low finding", async () => {
    ConfigStore.setLogGadgetFindings(false);
    const sdk = tagNameSdk();
    await run(
      { request: request("gadget-off.test", "q=hello"), response: tagNamePage("hello") },
      sdk,
    );
    expect(sdk.requests.send).toHaveBeenCalled();
    expect(sdk.findings.create).not.toHaveBeenCalled();
  });
});

describe("run() finding dedupe key", () => {
  // Takes a relative path, or an absolute URL starting with its own origin; anything else is reset.
  const allowed = (v: string) =>
    (v.startsWith("/") && !v.startsWith("//") && !v.startsWith("/\\")) ||
    (v.startsWith("https://shop.example") && !/[\s<>"'\\]/.test(v));
  const redirectTo = (value: string) => ({
    getCode: () => 302,
    getBody: () => ({ toText: () => "" }),
    getHeader: (name: string) => (name === "Location" ? [allowed(value) ? value : "/"] : undefined),
    getHeaders: () => ({ Location: [allowed(value) ? value : "/"] }),
  });

  function redirectSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation(async (spec: any) => {
      const m = String(spec.getQuery()).match(/q=([^&]*)/);
      let value = "";
      try {
        value = decodeURIComponent(m?.[1] ?? "");
      } catch {
        value = m?.[1] ?? "";
      }
      return { response: redirectTo(value) };
    });
    return sdk;
  }

  afterEach(() => ConfigStore.setLogLowFindings(false));

  test("a later value that reaches further gets a key of its own", async () => {
    ConfigStore.setLogLowFindings(true);
    const sdk = redirectSdk();
    const first = "/account";
    await run(
      {
        request: request("dedupe.test", `q=${encodeURIComponent(first)}`),
        response: redirectTo(first),
      },
      sdk,
    );
    const later = "https://shop.example/cart";
    await run(
      {
        request: request("dedupe.test", `q=${encodeURIComponent(later)}`),
        response: redirectTo(later),
      },
      sdk,
    );
    const calls = sdk.findings.create.mock.calls as unknown as [{ dedupeKey: string }][];
    const keys = calls.map((c) => c[0].dedupeKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys[1]).toMatch(/#host/);
  });
});
