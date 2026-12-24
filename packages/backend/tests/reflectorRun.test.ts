import { retryDroppedScans, run } from "#reflector++";
import { scanRetries } from "#stores/scanRetryStore";
import { configStore } from "#stores/configStore";
import { engineStateStore } from "#stores/engineStateStore";
import type { FindingSpec, SendOptions } from "#core/caido";
import type { Exchange, HttpResponse, ProbeSpec } from "@pdstat/reflector-core";
import { fakeExchange, fakeRequest, fakeResponse } from "@pdstat/reflector-core/testing";

// Each test uses its own host: the limiter singleton keeps per-domain state across tests.
function request(host: string, query: string) {
  return fakeRequest({ url: `http://${host}/page?${query}` });
}

function htmlResponse(body: string, code = 200, headers: Record<string, string> = {}) {
  return fakeResponse(
    { code, body, headers: { "Content-Type": "text/html", ...headers } },
    { getHeaders: () => ({}) },
  );
}

// Echoes the decoded `q` value into HTML; `status` picks the probe response code.
function makeSdk(status: () => number = () => 200, headers: Record<string, string> = {}) {
  const send = vi.fn((spec: ProbeSpec, _options?: SendOptions): Promise<Exchange> => {
    const match = /q=([^&]*)/.exec(spec.getQuery());
    let value: string;
    try {
      value = decodeURIComponent(match?.[1] ?? "");
    } catch {
      value = match?.[1] ?? "";
    }
    return Promise.resolve(fakeExchange(htmlResponse(`<p>${value}</p>`, status(), headers)));
  });
  return {
    console: { log: vi.fn(), error: vi.fn() },
    requests: { send },
    findings: {
      create: vi.fn((_spec: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
    },
  };
}

beforeAll(() => {
  configStore.set("noSniffContentTypes", ["text/html"]);
  configStore.setCheckRequestHeaderReflections(false);
  configStore.setCheckPathSegmentReflections(false);
  configStore.set("probeRatePerSecond", 0);
});

beforeEach(() => {
  engineStateStore.reset();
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
      expect(call[1]).toEqual({
        timeouts: {
          connect: expect.any(Number) as number,
          response: expect.any(Number) as number,
          global: expect.any(Number) as number,
        },
      });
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
      "[Reflector++] Retrying dropped scan of GET http://retry.test/page?q=hello",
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
    expect(after.missedRequests[0]).toBe("GET http://retry-missed.test/page?q=hello");

    const later = makeSdk();
    await retryDroppedScans(later);
    expect(later.requests.send).not.toHaveBeenCalled();
  });

  // Answers the first `count` probes, then 429 to every other.
  function answering(count: number) {
    let sent = 0;
    return makeSdk(() => (++sent > count ? 429 : 200), { "Retry-After": "0" });
  }

  test("a missed scan reports what either try confirmed, marked incomplete", async () => {
    const page = {
      request: request("retry-partial.test", "q=hello"),
      response: htmlResponse("<p>hello</p>"),
    };
    const first = answering(3);
    await run(page, first);
    expect(first.findings.create).not.toHaveBeenCalled();

    const retried = answering(0);
    await retryDroppedScans(retried);
    expect(retried.findings.create).toHaveBeenCalledTimes(1);
    const [finding] = retried.findings.create.mock.calls[0] ?? [];
    expect(finding?.dedupeKey).toMatch(/[|,]q@html#incomplete/);
    expect(finding?.description).toContain("Scan incomplete: retry-partial.test answered HTTP 429");
    expect(finding?.description).toContain('"incomplete":true');

    const healthy = makeSdk();
    await run(page, healthy);
    const [whole] = healthy.findings.create.mock.calls[0] ?? [];
    expect(whole?.dedupeKey).not.toContain("incomplete");
    expect(whole?.description).not.toContain("incomplete");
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
  function headerEcho(value: string): HttpResponse {
    return fakeResponse({
      body: "<p>ok</p>",
      headers: { "Content-Type": ["text/html"], "X-Echo": [value.replace(/[\r\n]/g, "")] },
    });
  }

  function headerEchoSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation((spec: ProbeSpec) => {
      const match = /q=([^&]*)/.exec(spec.getQuery());
      let value: string;
      try {
        value = decodeURIComponent(match?.[1] ?? "");
      } catch {
        value = match?.[1] ?? "";
      }
      return Promise.resolve(fakeExchange(headerEcho(value)));
    });
    return sdk;
  }

  afterEach(() => {
    configStore.set("logLowFindings", false);
  });

  test("is off by default: a low-only reflection creates no finding", async () => {
    expect(configStore.get("logLowFindings")).toBe(false);
    const sdk = headerEchoSdk();
    await run({ request: request("low-off.test", "q=hello"), response: headerEcho("hello") }, sdk);
    expect(sdk.requests.send).toHaveBeenCalled();
    expect(sdk.findings.create).not.toHaveBeenCalled();
  });

  test("when enabled, the low reflection is reported", async () => {
    configStore.set("logLowFindings", true);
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
  function tagNamePage(value: string) {
    return htmlResponse(
      `<x-${value.replace(/[^a-z0-9]/gi, "")} class="a">hi</x-${value.replace(/[^a-z0-9]/gi, "")}>`,
    );
  }

  function tagNameSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation((spec: ProbeSpec) => {
      const match = /q=([^&]*)/.exec(spec.getQuery());
      let value: string;
      try {
        value = decodeURIComponent(match?.[1] ?? "");
      } catch {
        value = match?.[1] ?? "";
      }
      return Promise.resolve(fakeExchange(tagNamePage(value)));
    });
    return sdk;
  }

  afterEach(() => {
    configStore.set("logGadgetFindings", true);
  });

  test("is on by default: a low gadget is reported while low findings are hidden", async () => {
    expect(configStore.get("logGadgetFindings")).toBe(true);
    expect(configStore.get("logLowFindings")).toBe(false);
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
    configStore.set("logGadgetFindings", false);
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
  function allowed(value: string) {
    return (
      (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) ||
      (value.startsWith("https://shop.example") && !/[\s<>"'\\]/.test(value))
    );
  }
  function redirectTo(value: string): HttpResponse {
    return fakeResponse({
      code: 302,
      body: "",
      headers: { Location: [allowed(value) ? value : "/"] },
    });
  }

  function redirectSdk() {
    const sdk = makeSdk();
    sdk.requests.send.mockImplementation((spec: ProbeSpec) => {
      const match = /q=([^&]*)/.exec(spec.getQuery());
      let value: string;
      try {
        value = decodeURIComponent(match?.[1] ?? "");
      } catch {
        value = match?.[1] ?? "";
      }
      return Promise.resolve(fakeExchange(redirectTo(value)));
    });
    return sdk;
  }

  afterEach(() => {
    configStore.set("logLowFindings", false);
  });

  test("a later value that reaches further gets a key of its own", async () => {
    configStore.set("logLowFindings", true);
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
    const keys = calls.map((call) => call[0].dedupeKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys[1]).toMatch(/#host/);
  });
});
