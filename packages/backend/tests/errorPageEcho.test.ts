import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import { engineStateStore } from "#stores/engineStateStore";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "@pdstat/reflector-core/testing/replay/replayHarness";
import type { FindingSpec, SendOptions } from "#core/caido";
import type { Exchange, ProbeSpec } from "@pdstat/reflector-core/core/http";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
} from "@pdstat/reflector-core/testing/fakes/caido";

// A page-number API: a number gets a JSON list, anything else a 500 HTML error page that
// `errorPage` builds from the value. Each test uses its own host: the limiter keeps per-domain
// state.
function makeServer(host: string, query: string, errorPage: (v: string) => string) {
  function response(code: number, type: string, body: string) {
    return fakeResponse({ code, body, headers: { "Content-Type": [type] } });
  }
  function reflect(query: string) {
    const raw = /(?:^|&)pageNo=([^&]*)/.exec(query)?.[1] ?? "";
    let value = raw.replace(/\+/g, " ");
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep the raw text */
    }
    if (/^\d+$/.test(value)) {
      return response(
        200,
        "application/json",
        JSON.stringify({ page: Number(value), items: ["a"] }),
      );
    }
    return response(500, "text/html; charset=utf-8", errorPage(value));
  }
  const request = fakeRequest({ url: `http://${host}/api/list?${query}` });
  const sdk = {
    console: { log: vi.fn(), error: vi.fn() },
    requests: {
      send: vi.fn((spec: ProbeSpec, _options?: SendOptions): Promise<Exchange> =>
        Promise.resolve(fakeExchange(reflect(spec.getQuery()))),
      ),
    },
    findings: {
      create: vi.fn((_finding: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
    },
  };
  return { input: { request, response: reflect(query) }, sdk };
}

function reported(sdk: ReturnType<typeof makeServer>["sdk"]): Array<Record<string, unknown>> {
  return sdk.findings.create.mock.calls.flatMap(([finding]) => {
    const data = /<!-- REFLECTOR_DATA([\s\S]*?)-->/.exec(finding.description ?? "")?.[1];
    return data === undefined
      ? []
      : (JSON.parse(data.trimStart()) as Array<Record<string, unknown>>);
  });
}

function page(inner: string) {
  return `<html><body><h1>Server Error</h1>${inner}</body></html>`;
}

beforeAll(() => {
  configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
  configStore.setCheckRequestHeaderReflections(false);
  configStore.set("checkResponseHeaderReflections", false);
  configStore.setCheckPathSegmentReflections(false);
  configStore.set("probeRatePerSecond", 0);
});
beforeEach(() => {
  engineStateStore.reset();
});

describe("a short value that reflects only in the error page another value gets", () => {
  test("is probed against that page and reported with it as evidence", async () => {
    const { input, sdk } = makeServer("errpage.test", "pageNo=1", (value) =>
      page(`<p>Invalid page number: ${value}</p>`),
    );
    await run(input, sdk);
    expect(reported(sdk).find((entry) => entry["param"] === "pageNo")).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
    });
    const description = sdk.findings.create.mock.calls[0]?.[0].description;
    expect(description).toMatch(
      /\*\*Probe response:\*\* `pageNo=[a-z0-9]+ got a 500: \.\.\..*Invalid page number/,
    );
    expect(description).not.toContain("**Snippets:**");
  });

  test("an error page that escapes the value gives no finding", async () => {
    function escape(value: string) {
      return value
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }
    const { input, sdk } = makeServer("errpage-escaped.test", "pageNo=1", (value) =>
      page(`<p>Invalid page number: ${escape(value)}</p>`),
    );
    await run(input, sdk);
    // "{{" and "}}" still reflect raw: the template-delimiter gadget, low.
    expect(reported(sdk).filter((entry) => entry["severity"] !== "low")).toEqual([]);
  });

  test("an error page that does not echo the value sends no probes after the swaps", async () => {
    const { input, sdk } = makeServer("errpage-silent.test", "pageNo=1", () =>
      page("<p>Bad request</p>"),
    );
    await run(input, sdk);
    expect(reported(sdk)).toEqual([]);
    // The bulk and per-param swaps; the other request is input-source discovery.
    const swaps = sdk.requests.send.mock.calls
      .map(([spec]) => spec.getQuery())
      .filter((query) => !query.startsWith("pageNo=1&"));
    expect(swaps).toEqual([
      expect.stringMatching(/^pageNo=[a-z0-9]{8}$/),
      expect.stringMatching(/^pageNo=[a-z0-9]{8}$/),
    ]);
  });
});
