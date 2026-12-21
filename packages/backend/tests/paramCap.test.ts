import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import { engineStateStore } from "#stores/engineStateStore";
import { UNCONFIRMED_VALUE_CAP } from "@pdstat/reflector-core/core/constants";
import type { FindingSpec, SendOptions } from "#core/caido";
import type {
  HttpRequest,
  HttpResponse,
  Exchange,
  ProbeSpec,
} from "@pdstat/reflector-core/core/http";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
} from "@pdstat/reflector-core/testing/fakes/caido";

// End-to-end through run(): a fake target renders each request's `q` value; we count the
// probes Reflector++ sends per request.

type TargetResponse = {
  body: string;
  headers?: Record<string, string>;
  code?: number;
  delayMs?: number;
};
type Target = (value: string) => TargetResponse;

function decodeQ(query: string): string {
  const raw = /(?:^|&)q=([^&]*)/.exec(query)?.[1] ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function makeResponse(target: Target, value: string): HttpResponse {
  const { body, headers = {}, code = 200 } = target(value);
  return fakeResponse({ code, body, headers: { "Content-Type": "text/html", ...headers } });
}

function makeRequest(host: string, query: string): HttpRequest {
  return fakeRequest({ url: `http://${host}/page?${query}` });
}

function makeSdk(target: Target, shouldFailSends = false) {
  const send = vi.fn(async (spec: ProbeSpec, _options?: SendOptions): Promise<Exchange> => {
    if (shouldFailSends) {
      throw new Error("connection reset");
    }
    const value = decodeQ(spec.getQuery());
    const delayMs = target(value).delayMs ?? 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return fakeExchange(makeResponse(target, value));
  });
  return {
    console: { log: vi.fn(), error: vi.fn() },
    requests: { send },
    findings: {
      create: vi.fn((_spec: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
    },
  };
}

// Scans one request carrying q=value; returns the probes sent and the sdk used.
async function scan(host: string, target: Target, value: string, shouldFailSends = false) {
  const sdk = makeSdk(target, shouldFailSends);
  const query = `q=${encodeURIComponent(value)}`;
  await run({ request: makeRequest(host, query), response: makeResponse(target, value) }, sdk);
  return { probes: sdk.requests.send.mock.calls.length, sdk };
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Reflects safely inside a quoted attribute: reflected, never confirmed.
function encodedAttr(value: string): TargetResponse {
  return {
    body: `<html><body><input name="t" value="${htmlEscape(value)}"></body></html>`,
  };
}

// Like encodedAttr, but once `sqlErrors.on`, a value with a quote yields a 200 "SQL error"
// page echoing it raw. Off while the cap fills, or the first scan's quote-carrying probes
// would already confirm the param.
const sqlErrors = { on: false };
function sqlError200(value: string): TargetResponse {
  return sqlErrors.on && value.includes("'")
    ? { body: `<html><body><p>SQL syntax error near '${value}'</p></body></html>` }
    : encodedAttr(value);
}

function capLogged(sdk: ReturnType<typeof makeSdk>): boolean {
  return sdk.console.log.mock.calls.some(([message]) => /capped after/.test(String(message)));
}

// Character probing only: the CRLF ladder, the template probe and the parameter-name
// discovery request would add requests to the counts.
beforeAll(() => {
  configStore.set("extendedProbes", false);
  configStore.set("noSniffContentTypes", ["text/html"]);
  configStore.setCheckRequestHeaderReflections(false);
  configStore.setCheckPathSegmentReflections(false);
  configStore.set("probeRatePerSecond", 0);
});

afterAll(() => {
  configStore.set("extendedProbes", true);
});

beforeEach(() => {
  engineStateStore.reset();
});

describe("body: unconfirmed-value cap", () => {
  test(`a rotating, safely encoded value is probed for ${String(UNCONFIRMED_VALUE_CAP)} values, then capped`, async () => {
    const counts: number[] = [];
    let logged = 0;
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP + 2; i++) {
      const { probes, sdk } = await scan("cap.test", encodedAttr, `tok${String(i)}abcdef`);
      counts.push(probes);
      if (capLogged(sdk)) {
        logged++;
      }
    }
    expect(counts.slice(0, UNCONFIRMED_VALUE_CAP).every((count) => count > 0)).toBe(true);
    expect(counts.slice(UNCONFIRMED_VALUE_CAP)).toEqual([0, 0]);
    expect(logged).toBe(1);
  });

  test("after the cap, a quote that lands in a new context (200 error page) is still probed and reported", async () => {
    sqlErrors.on = false;
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP; i++) {
      await scan("sqli.test", sqlError200, `money${String(i)}x`);
    }
    sqlErrors.on = true;
    expect((await scan("sqli.test", sqlError200, "plainval")).probes).toBe(0);
    const { probes, sdk } = await scan("sqli.test", sqlError200, "money'");
    expect(probes).toBeGreaterThan(0);
    expect(sdk.findings.create).toHaveBeenCalledTimes(1);
  });

  test("values that do not reflect never count towards the cap", async () => {
    function silentThenEcho(value: string): TargetResponse {
      return value.startsWith("echo")
        ? encodedAttr(value)
        : { body: "<html><body><p>nothing</p></body></html>" };
    }
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP + 2; i++) {
      expect((await scan("silent.test", silentThenEcho, `quiet${String(i)}xyz`)).probes).toBe(0);
    }
    expect((await scan("silent.test", silentThenEcho, "echo1abcdef")).probes).toBeGreaterThan(0);
  });

  test("values whose probes failed do not count towards the cap", async () => {
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP + 1; i++) {
      await scan("fail.test", encodedAttr, `tok${String(i)}abcdef`, true);
    }
    expect((await scan("fail.test", encodedAttr, "tokfresh")).probes).toBeGreaterThan(0);
  });
});

describe("header check: dedupe and cap", () => {
  // Echoes q into X-Session only when it looks like a session value, never the probe's
  // canary, so the reflection never confirms.
  function alnumHeader(value: string): TargetResponse {
    return {
      body: "<html><body><p>ok</p></body></html>",
      headers: /^(?:sess|same)\d+abc$/.test(value) ? { "X-Session": `s=${value}` } : {},
    };
  }
  // Echoes anything into X-Echo: confirms on the first probe.
  function echoHeader(value: string): TargetResponse {
    return {
      body: "<html><body><p>ok</p></body></html>",
      headers: { "X-Echo": value },
    };
  }

  test(`a rotating unconfirmed header value is probed ${String(UNCONFIRMED_VALUE_CAP)} times, then capped`, async () => {
    const counts: number[] = [];
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP + 2; i++) {
      counts.push((await scan("hdrcap.test", alnumHeader, `sess${String(i)}abc`)).probes);
    }
    expect(counts).toEqual([1, 1, 1, 0, 0]);
  });

  test("a confirmed header param is not re-probed for new values", async () => {
    // A generic header echo is low, so low findings are logged to see the finding.
    configStore.set("logLowFindings", true);
    const first = await scan("hdrok.test", echoHeader, "first1");
    configStore.set("logLowFindings", false);
    expect(first.probes).toBe(1);
    expect(first.sdk.findings.create).toHaveBeenCalledTimes(1);
    expect((await scan("hdrok.test", echoHeader, "second2")).probes).toBe(0);
  });

  test("the same header value is not re-probed", async () => {
    await scan("hdrsame.test", alnumHeader, "same1abc");
    expect((await scan("hdrsame.test", alnumHeader, "same1abc")).probes).toBe(0);
  });

  test("a header confirmed in a scan that is then dropped is retested next time", async () => {
    // The header probe confirms (200); the body probes get a later 429, so the scan is
    // dropped after the header check has already recorded its confirmation.
    function throttledBody(value: string): TargetResponse {
      if (value.startsWith("first")) {
        return { body: `<html><body><p>${value}</p></body></html>`, headers: { "X-Echo": value } };
      }
      if (value.includes("hdrcanary")) {
        return { body: "ok", headers: { "X-Echo": value } };
      }
      return { body: "busy", headers: { "Retry-After": "0" }, code: 429, delayMs: 20 };
    }
    const dropped = await scan("hdrdrop.test", throttledBody, "first1");
    expect(dropped.sdk.findings.create).not.toHaveBeenCalled();
    expect(dropped.sdk.console.log).toHaveBeenCalledWith(
      expect.stringMatching(/dropped .*HTTP 429/),
    );
    expect(
      engineStateStore.get().headerParams.paramTested("http://hdrdrop.test/page", {
        key: "q",
        value: "first1",
        source: "URL",
        method: "GET",
        code: 200,
      }),
    ).toBe(false);
    expect((await scan("hdrdrop.test", echoHeader, "first1")).probes).toBeGreaterThan(0);
  });
});
