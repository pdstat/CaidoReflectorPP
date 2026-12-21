import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import { engineStateStore } from "#stores/engineStateStore";
import type { FindingSpec } from "#core/caido";
import type { ProbeSpec } from "@pdstat/reflector-core/core/http";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
  fakeSpec,
} from "@pdstat/reflector-core/testing/fakes/caido";

// A server that URL-decodes the `q` value ("+" as a space), applies `extra` and reflects the
// result in HTML text. Each test uses its own host: the limiter keeps per-domain state.
function makeServer(host: string, query: string, extra: (v: string) => string) {
  function response(body: string) {
    return fakeResponse({ body, headers: { "Content-Type": "text/html" } });
  }
  function reflect(queryText: string) {
    const raw = /(?:^|&)q=([^&]*)/.exec(queryText)?.[1] ?? "";
    let value = raw.replace(/\+/g, " ");
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep the raw text */
    }
    return response(`<html><body><p>Results for ${extra(value)}</p></body></html>`);
  }
  const init = { url: `http://${host}/search` };
  function spec(): ProbeSpec {
    const fresh = fakeSpec(init);
    fresh.setQuery(query);
    return fresh;
  }
  const request = fakeRequest(init, { getQuery: () => query, toSpec: spec });
  const sdk = {
    console: { log: vi.fn(), error: vi.fn() },
    requests: {
      send: vi.fn((probe: ProbeSpec) => Promise.resolve(fakeExchange(reflect(probe.getQuery())))),
    },
    findings: {
      create: vi.fn((_spec: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
    },
  };
  return { input: fakeExchange(reflect(query), request), sdk };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function reported(sdk: ReturnType<typeof makeServer>["sdk"]): Array<Record<string, unknown>> {
  return sdk.findings.create.mock.calls.flatMap(([spec]) => {
    const json = /<!-- REFLECTOR_DATA([\s\S]*?)-->/.exec(spec.description ?? "")?.[1];
    const parsed: unknown = json === undefined ? [] : JSON.parse(json.trimStart());
    return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
  });
}

function firstDescription(sdk: ReturnType<typeof makeServer>["sdk"]): string | undefined {
  return sdk.findings.create.mock.calls[0]?.[0].description;
}

function entities(value: string) {
  return value.replace(/&lt;/g, "<").replace(/&#x3c;/gi, "<");
}

beforeAll(() => {
  configStore.set("noSniffContentTypes", ["text/html"]);
  configStore.setCheckRequestHeaderReflections(false);
  configStore.set("checkResponseHeaderReflections", false);
  configStore.setCheckPathSegmentReflections(false);
  configStore.set("probeRatePerSecond", 0);
});
beforeEach(() => {
  engineStateStore.reset();
});

describe("a value the server decodes before reflecting (gap plan E6)", () => {
  test('"+" as a space is found, probed and reported with its decoding', async () => {
    const { input, sdk } = makeServer("plus.test", "q=two+words", (value) => value);
    await run(input, sdk);
    const entry = reported(sdk).find((row) => row["param"] === "q");
    expect(entry).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
      serverDecodes: "plus",
    });
    expect(entry?.["chars"]).toContain("<");
    expect(firstDescription(sdk)).toContain(
      '**Server decoding:** reflects only after the server decodes "+" as a space',
    );
  });

  test("an entity-encoded value decoded by the server is found", async () => {
    const { input, sdk } = makeServer("entity.test", "q=ab%26lt%3Bcd", entities);
    await run(input, sdk);
    expect(reported(sdk).find((row) => row["param"] === "q")).toMatchObject({
      severity: "high",
      serverDecodes: "entity",
    });
  });

  test("a value the server %u-decodes is found and probed", async () => {
    function percentU(value: string) {
      return value.replace(/%u([0-9a-f]{4})/gi, (_match, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
    const { input, sdk } = makeServer("percentu.test", "q=ab%25u003Ccd", percentU);
    await run(input, sdk);
    expect(reported(sdk).find((row) => row["param"] === "q")).toMatchObject({
      severity: "high",
      serverDecodes: "percentU",
    });
    expect(firstDescription(sdk)).toContain("decodes %u escapes in the value");
  });

  test("a plain value reports no server decoding", async () => {
    const { input, sdk } = makeServer("plain.test", "q=hello", (value) => value);
    await run(input, sdk);
    const entry = reported(sdk).find((row) => row["param"] === "q");
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("serverDecodes");
  });

  test('a literal "%" ("100%" sent as 100%25) is probed, not a URIError', async () => {
    const { input, sdk } = makeServer("percent.test", "q=100%25+off", (value) => value);
    await expect(run(input, sdk)).resolves.not.toThrow();
    expect(reported(sdk).find((row) => row["context"] === "html")).toMatchObject({
      severity: "high",
    });
  });
});

describe("a value the server reflects in another case", () => {
  test("an upper-cased value is probed and its payload written without lowercase", async () => {
    const { input, sdk } = makeServer("upper.test", "q=hello", (value) => value.toUpperCase());
    await run(input, sdk);
    const entry = reported(sdk).find((row) => row["param"] === "q");
    expect(entry).toMatchObject({
      context: "html",
      severity: "high",
      confirmed: true,
      serverDecodes: "upper",
    });
    expect(entry?.["chars"]).toEqual(expect.arrayContaining(["<", ">"]));
    expect(firstDescription(sdk)).toContain("**Server case:** the value reflects upper-cased");
    expect(firstDescription(sdk)).toContain("onerror=&#97;&#108;&#101;&#114;&#116;(1)");
  });

  test("a lower-cased value is probed", async () => {
    const { input, sdk } = makeServer("lower.test", "q=HelloWorld", (value) => value.toLowerCase());
    await run(input, sdk);
    expect(reported(sdk).find((row) => row["param"] === "q")).toMatchObject({
      severity: "high",
      confirmed: true,
      serverDecodes: "lower",
    });
    expect(firstDescription(sdk)).toContain("**Server case:** the value reflects lower-cased");
    expect(firstDescription(sdk)).toContain("onerror=alert(1)");
  });

  test("a value that shows in another case only by chance is not confirmed", async () => {
    const { input, sdk } = makeServer("chance.test", "q=hello", () => "HELLO");
    await run(input, sdk);
    expect(reported(sdk).filter((row) => row["confirmed"])).toEqual([]);
  });
});
