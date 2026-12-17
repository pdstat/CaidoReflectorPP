import { run } from "../src/reflector++.js";
import { ConfigStore } from "../src/stores/configStore.js";
import { reqParamsStore } from "../src/stores/paramStore.js";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

// A page-number API: a number gets a JSON list, anything else a 500 HTML error page that
// `errorPage` builds from the value. Each test uses its own host: the limiter keeps per-domain
// state.
function makeServer(host: string, query: string, errorPage: (v: string) => string) {
  const response = (code: number, type: string, body: string) => ({
    getCode: () => code,
    getBody: () => ({ toText: () => body }),
    getHeader: (n: string) => (n.toLowerCase() === "content-type" ? [type] : undefined),
    getHeaders: () => ({ "Content-Type": [type] }),
  });
  const reflect = (q: string) => {
    const raw = /(?:^|&)pageNo=([^&]*)/.exec(q)?.[1] ?? "";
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
  };
  const spec = () => {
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
      getPath: () => "/api/list",
    };
  };
  const request = {
    toSpec: spec,
    getMethod: () => "GET",
    getHost: () => host,
    getPath: () => "/api/list",
    getQuery: () => query,
    getTls: () => false,
  };
  const sdk = {
    console: { log: vi.fn(), error: vi.fn() },
    requests: { send: vi.fn(async (s: any) => ({ response: reflect(String(s.getQuery())) })) },
    findings: { create: vi.fn(async (_f: unknown): Promise<undefined> => undefined) },
  };
  return { input: { request, response: reflect(query) }, sdk };
}

function reported(sdk: ReturnType<typeof makeServer>["sdk"]): Array<Record<string, unknown>> {
  return sdk.findings.create.mock.calls.flatMap(([f]) => {
    const m = /<!-- REFLECTOR_DATA\s*([\s\S]*?)-->/.exec(
      (f as { description: string }).description,
    );
    return m ? JSON.parse(m[1]!) : [];
  });
}

const page = (inner: string) => `<html><body><h1>Server Error</h1>${inner}</body></html>`;

beforeAll(() => {
  ConfigStore.setNoSniffContentTypes(new Set(DEFAULT_NO_SNIFF_CONTENT_TYPES));
  ConfigStore.setCheckRequestHeaderReflections(false);
  ConfigStore.setCheckResponseHeaderReflections(false);
  ConfigStore.setCheckPathSegmentReflections(false);
  ConfigStore.setProbeRatePerSecond(0);
});
beforeEach(() => {
  (reqParamsStore as any)._store = undefined;
});

describe("a short value that reflects only in the error page another value gets", () => {
  test("is probed against that page and reported with it as evidence", async () => {
    const { input, sdk } = makeServer("errpage.test", "pageNo=1", (v) =>
      page(`<p>Invalid page number: ${v}</p>`),
    );
    await run(input, sdk);
    expect(reported(sdk).find((e) => e["param"] === "pageNo")).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
    });
    const description = (sdk.findings.create.mock.calls[0]![0] as { description: string })
      .description;
    expect(description).toMatch(
      /\*\*Probe response:\*\* `pageNo=[a-z0-9]+ got a 500: \.\.\..*Invalid page number/,
    );
    expect(description).not.toContain("**Snippets:**");
  });

  test("an error page that escapes the value gives no finding", async () => {
    const escape = (v: string) =>
      v.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const { input, sdk } = makeServer("errpage-escaped.test", "pageNo=1", (v) =>
      page(`<p>Invalid page number: ${escape(v)}</p>`),
    );
    await run(input, sdk);
    // "{{" and "}}" still reflect raw: the template-delimiter gadget, low.
    expect(reported(sdk).filter((e) => e["severity"] !== "low")).toEqual([]);
  });

  test("an error page that does not echo the value sends no probes after the swaps", async () => {
    const { input, sdk } = makeServer("errpage-silent.test", "pageNo=1", () =>
      page("<p>Bad request</p>"),
    );
    await run(input, sdk);
    expect(reported(sdk)).toEqual([]);
    // The bulk and per-param swaps; the other request is input-source discovery.
    const swaps = sdk.requests.send.mock.calls
      .map((c: any) => String(c[0].getQuery()))
      .filter((q) => !q.startsWith("pageNo=1&"));
    expect(swaps).toEqual([
      expect.stringMatching(/^pageNo=[a-z0-9]{8}$/),
      expect.stringMatching(/^pageNo=[a-z0-9]{8}$/),
    ]);
  });
});
