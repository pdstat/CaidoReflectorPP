import { run } from "../src/reflector++.js";
import { ConfigStore } from "../src/stores/configStore.js";
import { reqParamsStore } from "../src/stores/paramStore.js";

// A server that URL-decodes the `q` value ("+" as a space), applies `extra` and reflects the
// result in HTML text. Each test uses its own host: the limiter keeps per-domain state.
function makeServer(host: string, query: string, extra: (v: string) => string) {
  const response = (body: string) => ({
    getCode: () => 200,
    getBody: () => ({ toText: () => body }),
    getHeader: (n: string) => (n === "Content-Type" ? ["text/html"] : undefined),
    getHeaders: () => ({ "Content-Type": ["text/html"] }),
  });
  const reflect = (q: string) => {
    const raw = /(?:^|&)q=([^&]*)/.exec(q)?.[1] ?? "";
    let value = raw.replace(/\+/g, " ");
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep the raw text */
    }
    return response(`<html><body><p>Results for ${extra(value)}</p></body></html>`);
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
      getPath: () => "/search",
    };
  };
  const request = {
    toSpec: spec,
    getMethod: () => "GET",
    getHost: () => host,
    getPath: () => "/search",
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

const entities = (v: string) => v.replace(/&lt;/g, "<").replace(/&#x3c;/gi, "<");

beforeAll(() => {
  ConfigStore.setNoSniffContentTypes(new Set(["text/html"]));
  ConfigStore.setCheckRequestHeaderReflections(false);
  ConfigStore.setCheckResponseHeaderReflections(false);
  ConfigStore.setCheckPathSegmentReflections(false);
  ConfigStore.setProbeRatePerSecond(0);
});
beforeEach(() => {
  (reqParamsStore as any)._store = undefined;
});

describe("a value the server decodes before reflecting (gap plan E6)", () => {
  test('"+" as a space is found, probed and reported with its decoding', async () => {
    const { input, sdk } = makeServer("plus.test", "q=two+words", (v) => v);
    await run(input, sdk);
    const entry = reported(sdk).find((e) => e["param"] === "q");
    expect(entry).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
      serverDecodes: "plus",
    });
    expect(entry?.["chars"]).toContain("<");
    const description = (sdk.findings.create.mock.calls[0]![0] as { description: string })
      .description;
    expect(description).toContain(
      '**Server decoding:** reflects only after the server decodes "+" as a space',
    );
  });

  test("an entity-encoded value decoded by the server is found", async () => {
    const { input, sdk } = makeServer("entity.test", "q=ab%26lt%3Bcd", entities);
    await run(input, sdk);
    expect(reported(sdk).find((e) => e["param"] === "q")).toMatchObject({
      severity: "high",
      serverDecodes: "entity",
    });
  });

  test("a value the server %u-decodes is found and probed", async () => {
    const percentU = (v: string) =>
      v.replace(/%u([0-9a-f]{4})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    const { input, sdk } = makeServer("percentu.test", "q=ab%25u003Ccd", percentU);
    await run(input, sdk);
    expect(reported(sdk).find((e) => e["param"] === "q")).toMatchObject({
      severity: "high",
      serverDecodes: "percentU",
    });
    const description = (sdk.findings.create.mock.calls[0]![0] as { description: string })
      .description;
    expect(description).toContain("decodes %u escapes in the value");
  });

  test("a plain value reports no server decoding", async () => {
    const { input, sdk } = makeServer("plain.test", "q=hello", (v) => v);
    await run(input, sdk);
    const entry = reported(sdk).find((e) => e["param"] === "q");
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("serverDecodes");
  });

  test('a literal "%" ("100%" sent as 100%25) is probed, not a URIError', async () => {
    const { input, sdk } = makeServer("percent.test", "q=100%25+off", (v) => v);
    await expect(run(input, sdk)).resolves.not.toThrow();
    expect(reported(sdk).find((e) => e["context"] === "html")).toMatchObject({ severity: "high" });
  });
});

describe("a value the server reflects in another case", () => {
  const description = (sdk: ReturnType<typeof makeServer>["sdk"]) =>
    (sdk.findings.create.mock.calls[0]![0] as { description: string }).description;

  test("an upper-cased value is probed and its payload written without lowercase", async () => {
    const { input, sdk } = makeServer("upper.test", "q=hello", (v) => v.toUpperCase());
    await run(input, sdk);
    const entry = reported(sdk).find((e) => e["param"] === "q");
    expect(entry).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
      serverDecodes: "upper",
    });
    expect(entry?.["chars"]).toEqual(expect.arrayContaining(["<", ">"]));
    expect(description(sdk)).toContain("**Server case:** the value reflects upper-cased");
    expect(description(sdk)).toContain("onerror=&#97;&#108;&#101;&#114;&#116;(1)");
  });

  test("a lower-cased value is probed", async () => {
    const { input, sdk } = makeServer("lower.test", "q=HelloWorld", (v) => v.toLowerCase());
    await run(input, sdk);
    expect(reported(sdk).find((e) => e["param"] === "q")).toMatchObject({
      severity: "high",
      confirmed: true,
      serverDecodes: "lower",
    });
    expect(description(sdk)).toContain("**Server case:** the value reflects lower-cased");
    expect(description(sdk)).toContain("onerror=alert(1)");
  });

  test("a value that shows in another case only by chance is not confirmed", async () => {
    const { input, sdk } = makeServer("chance.test", "q=hello", () => "HELLO");
    await run(input, sdk);
    expect(reported(sdk).filter((e) => e["confirmed"])).toEqual([]);
  });
});
