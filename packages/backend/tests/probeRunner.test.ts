import { engineStateStore } from "#stores/engineStateStore";
import { standardHooks } from "#core/hooks";
import {
  runProbes,
  runCountProbe,
  orderPayloadBreakoutFirst,
} from "#analysis/bodyReflection/probeRunner";
import type { HttpRequest, HttpResponse, ProbeSpec } from "#core/http";
import type { ParamSource, RequestParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { fakeExchange, fakeRequest, fakeResponse } from "#fakes/caido";
import type * as TextModule from "#utils/text";
import type * as PayloadGeneratorModule from "#payload/responseBodyPayloadGenerator";

// Mock randomValue so we get deterministic pre/suf wrappers (length param respected)
vi.mock("#utils/text", async (importOriginal) => {
  const actual = await importOriginal<typeof TextModule>();
  return {
    ...actual,
    randomValue: vi.fn((_hooks: unknown, len: number = 8) => "R".repeat(len)),
  };
});

// Provide a programmable mock for each payload generator
type Detection = { context: string; char: string };
const mockDetectImpl = vi.fn(
  (_pre: string, _ch: string, _suf: string, _body: string): Detection[] => [],
);
const jsonDetectImpl = vi.fn(
  (_pre: string, _ch: string, _suf: string, _body: string): Detection[] => [],
);
vi.mock("#payload/responseBodyPayloadGenerator", async (importOriginal) => {
  const { default: realGenerator } = await importOriginal<typeof PayloadGeneratorModule>();
  return {
    __esModule: true,
    default: class MockPayloadGenerator {
      body: string;
      constructor(body: string) {
        this.body = body;
      }
      detect(_sdk: unknown, _opts: unknown, pre: string, char: string, suf: string) {
        return mockDetectImpl(pre, char, suf, this.body);
      }
      generate(): { payload: string[]; context: string[] } {
        return { payload: [], context: [] };
      }
      isInScriptOutsideString(needle: string) {
        return new realGenerator(this.body).isInScriptOutsideString(needle);
      }
      templateProbeHits(): never[] {
        return [];
      }
      pageLibraries(): { vue: boolean; htmx: boolean; knockout: boolean } {
        return { vue: false, htmx: false, knockout: false };
      }
      isQuoteInertInScript(start: string, pre: string, char: string, suf: string) {
        return new realGenerator(this.body).isQuoteInertInScript(start, pre, char, suf);
      }
    },
  };
});
vi.mock("#payload/jsonResponseBodyPayloadGenerator", () => {
  return {
    __esModule: true,
    default: class MockJsonPayloadGenerator {
      body: string;
      constructor(body: string) {
        this.body = body;
      }
      detect(_sdk: unknown, _opts: unknown, pre: string, char: string, suf: string) {
        return jsonDetectImpl(pre, char, suf, this.body);
      }
      generate(): { payload: string[]; context: string[] } {
        return { payload: [], context: [] };
      }
    },
  };
});

// Helper to build a minimal SDK / request / response environment
// Runs `make` as an async function would: a throw becomes a rejection.
async function settle<T>(make: () => T | Promise<T>): Promise<T> {
  const value = await make();
  return value;
}

function buildSdk(
  sendImpl: (spec: ProbeSpec) => { response: HttpResponse } | Promise<{ response: HttpResponse }>,
) {
  return {
    hooks: standardHooks(vi.fn()),
    get options() {
      return configStore.engineOptions();
    },
    get state() {
      return engineStateStore.get();
    },
    requests: {
      send: vi.fn((spec: ProbeSpec) =>
        settle(() => sendImpl(spec)).then(({ response }) => fakeExchange(response)),
      ),
    },
  };
}

type FakeSdk = ReturnType<typeof buildSdk>;

function buildRequest(initialQuery = "p=orig"): HttpRequest {
  return fakeRequest({ url: `https://example.com/?${initialQuery}` });
}

function buildPathRequest(initialPath = "/seg0/seg1"): HttpRequest {
  return fakeRequest({ url: `https://example.com${initialPath}` });
}

function buildResponse(body: string, code = 200, contentType = "text/html"): HttpResponse {
  return fakeResponse({ code, headers: { "Content-Type": contentType }, body });
}

function param(key = "p", value = "orig", source: ParamSource = "URL"): RequestParameter {
  return { key, value, source, method: "GET", code: 200 };
}

let originalNoSniff: readonly string[];

beforeAll(() => {
  originalNoSniff = configStore.get("noSniffContentTypes");
  configStore.set("noSniffContentTypes", [
    "text/html",
    "application/xhtml+xml",
    "application/json",
  ]);
});

afterAll(() => {
  configStore.set("noSniffContentTypes", originalNoSniff);
});

beforeEach(() => {
  mockDetectImpl.mockReset();
  mockDetectImpl.mockImplementation(() => []);
  jsonDetectImpl.mockReset();
  jsonDetectImpl.mockImplementation(() => []);
});

describe("runProbes()", () => {
  test("Early return when contextInfo has no payload", async () => {
    const sdk = buildSdk(() => {
      throw new Error("should not send");
    });
    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: [] },
      "html",
    );
    expect(result).toEqual({
      confirmed: false,
      reflected: false,
      successfulChars: new Set(),
      bestContext: "html",
      batchFailed: false,
    });
    expect(sdk.requests.send).not.toHaveBeenCalled();
  });

  test("Single batch success adds successful char, sets confirmed", async () => {
    // Detection returns literal 'html' context so char qualifies as successful
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + encodeURIComponent(probeChar) + suf)
        ? [{ context: "html", char: probeChar }]
        : [],
    );

    const baselineBody = "abc";

    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    const sdk = buildSdk(() => ({
      response: buildResponse(baselineBody + responseBodyNeedle("<")),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsonString"], payload: ["<"] },
      "html",
    );
    expect(result.confirmed).toBe(true);
    expect(result.reflected).toBe(true);
    expect(Array.from(result.successfulChars)).toEqual(["<"]);
    expect(result.bestContext).toBe("html");
  });

  test("Best context upgraded from html to jsInQuote (no successful chars due to gating)", async () => {
    // The mocked markers are all "R"s, so an alternate form would match this body too.
    configStore.set("extendedProbes", false);
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + encodeURIComponent(probeChar) + suf)
        ? [{ context: "jsInQuote", char: probeChar }]
        : [],
    );
    const baselineBody = "abc";
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    const sdk = buildSdk(() => ({
      response: buildResponse(baselineBody + responseBodyNeedle("/")),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: ["/"] },
      "html",
    );
    expect(result.confirmed).toBe(true);
    expect(result.bestContext).toBe("jsInQuote"); // upgraded
    expect(result.successfulChars.size).toBe(0); // gating prevented success addition
    configStore.set("extendedProbes", true);
  });

  test("Batching: second batch without reflections does not add chars", async () => {
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + encodeURIComponent(probeChar) + suf)
        ? [{ context: "html", char: probeChar }]
        : [],
    );
    const baselineBody = "abc";
    const firstBatch = ["a", "b", "c", "d", "e", "f", "g", "h"]; // 8 chars
    const secondBatch = ["i"];
    const allPayload = [...firstBatch, ...secondBatch];
    function needleFor(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    let call = 0;
    const sdk = buildSdk(() => {
      call++;
      if (call === 1) {
        return { response: buildResponse(baselineBody + firstBatch.map(needleFor).join("")) };
      }
      return { response: buildResponse(baselineBody) }; // no needles for second batch
    });

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: allPayload },
      "html",
    );
    expect(result.confirmed).toBe(true);
    expect(result.successfulChars.size).toBe(8); // only first batch
    expect(new Set(firstBatch).size).toBe(8);
    for (const char of firstBatch) {
      expect(result.successfulChars.has(char)).toBe(true);
    }
    expect(result.successfulChars.has("i")).toBe(false);
  });

  test("Bug #1: decoded needle found in HTML response sets reflected=true", async () => {
    // Server decodes %3C to <, so decoded needle should match even for HTML responses
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + probeChar + suf) ? [{ context: "html", char: probeChar }] : [],
    );
    const baselineBody = "abc";
    // Response contains the DECODED form (pre + < + suf), not the encoded form (pre + %3C + suf)
    const decodedNeedle = "R".repeat(12) + "<" + "R".repeat(5);
    const sdk = buildSdk(() => ({ response: buildResponse(baselineBody + decodedNeedle) }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: ["<"] },
      "html",
    );
    expect(result.reflected).toBe(true);
    expect(result.confirmed).toBe(true);
    expect(result.successfulChars.has("<")).toBe(true);
  });

  test("Escalates to live HTML context when the chosen context is a sealed JS string", async () => {
    // A param reflected in a fully-escaped JS string (sealed) AND raw in HTML text.
    // The ladder picks the JS string first; the live "<" in HTML must win.
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (!body.includes(pre + probeChar + suf)) {
        return [];
      }
      if (probeChar === "<") {
        return [{ context: "html", char: probeChar }];
      }
      return [{ context: "jsInQuote", char: probeChar }];
    });
    const baselineBody = "abc";
    const chars = ["<", ";", "("];
    function needle(char: string) {
      return "R".repeat(12) + char + "R".repeat(5);
    }
    const bodyContent = baselineBody + chars.map(needle).join("");
    const sdk = buildSdk(() => ({ response: buildResponse(bodyContent) }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsInQuote", "html"], payload: chars },
      'Script String (")',
    );
    expect(result.confirmed).toBe(true);
    expect(result.bestContext).toBe("HTML");
    expect(result.successfulChars.has("<")).toBe(true);
    expect(result.successfulChars.has(";")).toBe(false);
  });

  test("Backtick in a sealed double-quoted JS string stays low, so HTML still wins", async () => {
    // A backtick is only a breakout in an UNQUOTED JS string. The chosen context label
    // carries its enclosing quote ("), so the backtick is inert and the context is low;
    // the live "<" in HTML must still out-rank it. Guards against re-prettifying the
    // chosen label (which would drop the quote and misread the backtick as a breakout).
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (!body.includes(pre + probeChar + suf)) {
        return [];
      }
      if (probeChar === "<") {
        return [{ context: "html", char: probeChar }];
      }
      return [{ context: "jsInQuote", char: probeChar }];
    });
    const baselineBody = "abc";
    const chars = ["<", "`"];
    function needle(char: string) {
      return "R".repeat(12) + char + "R".repeat(5);
    }
    const bodyContent = baselineBody + chars.map(needle).join("");
    const sdk = buildSdk(() => ({ response: buildResponse(bodyContent) }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsInQuote", "html"], payload: chars },
      'Script String (")',
    );
    expect(result.confirmed).toBe(true);
    expect(result.bestContext).toBe("HTML");
    expect(result.successfulChars.has("<")).toBe(true);
    expect(result.successfulChars.has("`")).toBe(false);
  });

  test("Does not escalate when the live HTML char does not out-rank the chosen context", async () => {
    // "<" only reflects inside a rawtext element where it cannot open a tag (low),
    // while the chosen JS (non-string) context is high -> no escalation.
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (!body.includes(pre + probeChar + suf)) {
        return [];
      }
      if (probeChar === "<") {
        return [{ context: "rawtextElement", char: probeChar }];
      }
      return [{ context: "js", char: probeChar }];
    });
    const baselineBody = "abc";
    const chars = ["<", "a"];
    function needle(char: string) {
      return "R".repeat(12) + char + "R".repeat(5);
    }
    const bodyContent = baselineBody + chars.map(needle).join("");
    const sdk = buildSdk(() => ({ response: buildResponse(bodyContent) }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["js", "rawtextElement"], payload: chars },
      "Script",
    );
    expect(result.confirmed).toBe(true);
    expect(result.bestContext).toBe("Script");
  });

  test('JSON string sealed: structural chars removed when " and \\ escaped', async () => {
    // Simulate JSON.stringify: " and \ are NOT reflected, but , } ] : are
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    jsonDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (probeChar === '"' || probeChar === "\\") {
        return [];
      } // escaped by server
      if (body.includes(pre + encodeURIComponent(probeChar) + suf)) {
        return [{ context: "jsonString", char: probeChar }];
      }
      return [];
    });
    const baselineBody = "abc";
    const allChars = ['"', "\\", ",", "}", "]", ":", ""];
    const bodyContent =
      baselineBody +
      allChars
        .filter((char) => char !== '"' && char !== "\\")
        .map((char) => responseBodyNeedle(char))
        .join("");
    const sdk = buildSdk(() => ({
      response: buildResponse(bodyContent, 200, "application/json"),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsonString"], payload: allChars },
      "JSON String",
    );
    // Structural chars removed because quote breakout impossible
    expect(result.successfulChars.has(",")).toBe(false);
    expect(result.successfulChars.has("}")).toBe(false);
    expect(result.successfulChars.has("]")).toBe(false);
    expect(result.successfulChars.has(":")).toBe(false);
    // Only alphanumeric (empty) may remain
    expect(result.confirmed).toBe(false);
  });

  test('JSON string NOT sealed: structural chars kept when " reflects', async () => {
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    jsonDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (body.includes(pre + encodeURIComponent(probeChar) + suf)) {
        return [{ context: "jsonString", char: probeChar }];
      }
      return [];
    });
    const baselineBody = "abc";
    const allChars = ['"', ",", "}"];
    const bodyContent = baselineBody + allChars.map((char) => responseBodyNeedle(char)).join("");
    const sdk = buildSdk(() => ({
      response: buildResponse(bodyContent, 200, "application/json"),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsonString"], payload: allChars },
      "JSON String",
    );
    expect(result.confirmed).toBe(true);
    expect(result.successfulChars.has('"')).toBe(true);
    expect(result.successfulChars.has(",")).toBe(true);
    expect(result.successfulChars.has("}")).toBe(true);
  });

  test("JSON structure context: structural chars always kept", async () => {
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    jsonDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (probeChar === '"' || probeChar === "\\") {
        return [];
      } // even if escaped
      if (body.includes(pre + encodeURIComponent(probeChar) + suf)) {
        return [{ context: "jsonStructure", char: probeChar }];
      }
      return [];
    });
    const baselineBody = "abc";
    const allChars = ['"', "\\", ",", "}"];
    const bodyContent = baselineBody + [",", "}"].map((char) => responseBodyNeedle(char)).join("");
    const sdk = buildSdk(() => ({
      response: buildResponse(bodyContent, 200, "application/json"),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsonStructure"], payload: allChars },
      "JSON Structure",
    );
    // Structure context: structural chars always exploitable
    expect(result.confirmed).toBe(true);
    expect(result.successfulChars.has(",")).toBe(true);
    expect(result.successfulChars.has("}")).toBe(true);
  });

  test("jsonInQuote sealed: structural chars removed, < also absent", async () => {
    // Simulates /json-script-escaped: JSON.stringify + \u003c
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) => {
      if (probeChar === '"' || probeChar === "\\" || probeChar === "<") {
        return [];
      } // all escaped
      if (body.includes(pre + encodeURIComponent(probeChar) + suf)) {
        return [{ context: "jsonInQuote", char: probeChar }];
      }
      return [];
    });
    const baselineBody = "abc";
    const allChars = ['"', "\\", "<", ",", "}", "]", ":", ""];
    const bodyContent =
      baselineBody + [",", "}", "]", ":", ""].map((char) => responseBodyNeedle(char)).join("");
    const sdk = buildSdk(() => ({
      response: buildResponse(bodyContent, 200, "text/html"),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["jsonInQuote"], payload: allChars },
      "JSON Script Block (string)",
    );
    expect(result.successfulChars.has(",")).toBe(false);
    expect(result.successfulChars.has("}")).toBe(false);
    expect(result.confirmed).toBe(false);
  });

  test("JSON responses use JsonResponseBodyPayloadGenerator", async () => {
    function responseBodyNeedle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    mockDetectImpl.mockImplementation(() => []);
    jsonDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + encodeURIComponent(probeChar) + suf)
        ? [{ context: "jsonString", char: probeChar }]
        : [],
    );
    const baselineBody = "abc";
    const sdk = buildSdk(() => ({
      response: buildResponse(baselineBody + responseBodyNeedle("<"), 200, "application/json"),
    }));

    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: ["<"] },
      "html",
    );

    expect(result.bestContext).toBe("jsonString");
    expect(jsonDetectImpl).toHaveBeenCalled();
    expect(mockDetectImpl).not.toHaveBeenCalled();
  });

  test("Error-gated reflection: tag chars detected when a quote truncates the echo", async () => {
    // Models an endpoint that echoes input ONLY inside a MariaDB syntax error, and only
    // when the value contains a "'" (otherwise a non-reflecting page is returned). The
    // error reflects just the text AFTER the breaking quote ("...near '<rest>'"), so any
    // char probed before the quote in the shared blob is invisible. The HTML payload list
    // places "'" before "<"/">", which hid tag injection until breakout chars were probed
    // first. Mirrors westernunionshop.com/_JSCRIPTS/productsearch.php?qs=.
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + probeChar + suf) ? [{ context: "html", char: probeChar }] : [],
    );
    const sdk = buildSdk((spec: ProbeSpec) => {
      const query: string = spec.getQuery();
      const decoded = decodeURIComponent(query.slice(query.indexOf("=") + 1));
      const quoteIndex = decoded.indexOf("'");
      // No quote => no SQL error => non-reflecting page.
      const echoed = quoteIndex === -1 ? "" : decoded.slice(quoteIndex + 1);
      return { response: buildResponse(`err near '${echoed}'`) };
    });

    // HTML text payload set exactly as generated for this context.
    const htmlPayload = ["<", ">", '"', "'", "/", ";", ""];
    const result = await runProbes(
      sdk,
      buildRequest("qs=init"),
      param("qs", "money'"),
      { context: ["html"], payload: htmlPayload },
      "html",
    );
    expect(result.confirmed).toBe(true);
    // The security-relevant outcome: tag injection chars are now detected.
    expect(result.successfulChars.has("<")).toBe(true);
    expect(result.successfulChars.has(">")).toBe(true);
    // Chars after the breaking quote also surface.
    expect(result.successfulChars.has('"')).toBe(true);
    expect(result.successfulChars.has("/")).toBe(true);
  });

  test("non-literal (escaped) detection yields no successful char (demotion happens downstream)", async () => {
    // Escaped-endpoint pattern: the probe char reflects but only in an escaped/non-literal
    // context, so no breakout char is harvested. runProbes reports reflected=true with an
    // empty successfulChars set; the confirmed->unconfirmed demotion for such cases is done
    // in bodyReflection using the computed severity, not here.
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + encodeURIComponent(probeChar) + suf)
        ? [{ context: "attributeEscaped", char: probeChar }]
        : [],
    );
    const baselineBody = "abc";
    function needle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    const sdk = buildSdk(() => ({ response: buildResponse(baselineBody + needle('"')) }));
    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["attributeInQuote"], payload: ['"'] },
      'Tag Attribute (") Value',
    );
    expect(result.reflected).toBe(true); // the char did reflect
    expect(result.successfulChars.size).toBe(0); // but no literal breakout char harvested
  });

  test("Path source: breakout char injected raw (no double-encode) is detected", async () => {
    // Regression for the Path double-encode bug: probeRunner must inject the char RAW and let
    // mutateParamValue apply the single path encodeURIComponent. The server (Express) then decodes
    // once, so the char reflects raw. Before the fix the char was encoded twice (%253C) and never
    // reflected raw, silently downgrading severity.
    mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
      body.includes(pre + probeChar + suf) ? [{ context: "html", char: probeChar }] : [],
    );
    const baselineBody = "abc";
    const sdk = buildSdk((spec: ProbeSpec) => {
      // Simulate Express decoding the path segment exactly once.
      const seg = spec.getPath().split("/").pop() ?? "";
      const decodedOnce = decodeURIComponent(seg);
      return { response: buildResponse(baselineBody + decodedOnce) };
    });
    const result = await runProbes(
      sdk,
      buildPathRequest("/seg0/seg1"),
      param("path:1:seg1", "seg1", "Path"),
      { context: ["html"], payload: ["<"] },
      "html",
    );
    expect(result.confirmed).toBe(true);
    expect(result.successfulChars.has("<")).toBe(true);
  });

  describe("backslash+quote combo probe", () => {
    // Every marker is "RRRRR" here: the alternate-form pass (Extended probes) would add
    // requests this mock server does not model.
    beforeAll(() => {
      configStore.set("extendedProbes", false);
    });
    afterAll(() => {
      configStore.set("extendedProbes", true);
    });
    // Server reflects the decoded "p" value into a double-quoted inline-script string.
    function scriptSdk(transform: (v: string) => string, fail?: (v: string) => boolean) {
      return buildSdk((spec: ProbeSpec) => {
        const value = decodeURIComponent(spec.getQuery().replace(/^p=/, ""));
        if (fail?.(value)) {
          throw new Error("network");
        }
        return { response: buildResponse(`abc<script>var x="${transform(value)}";</script>`) };
      });
    }

    async function probeBackslash(sdk: FakeSdk) {
      mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
        body.includes(pre + probeChar + suf) ? [{ context: "jsInQuote", char: probeChar }] : [],
      );
      return runProbes(
        sdk,
        buildRequest(),
        param(),
        { context: ["jsInQuote"], payload: ["\\", '"', "'"] },
        'Script String (")',
      );
    }

    // A lone "\" reaches the per-char check either raw (the flawed server below) or, for
    // a properly escaping nested serializer, as a doubled copy the detector also accepts.
    // Model the per-char probe seeing "\" by leaving a lone "\" raw unless it precedes '"'.
    function escapesQuoteOnly(value: string) {
      return value.replace(/"/g, '\\"');
    }
    function escapesBoth(value: string) {
      return value.replace(/\\(?=")/g, "\\\\").replace(/"/g, '\\"');
    }

    test('adds the quote when \\" defeats quote-only escaping', async () => {
      const result = await probeBackslash(scriptSdk(escapesQuoteOnly));
      expect(result.successfulChars.has('"')).toBe(true);
      expect(result.successfulChars.has("\\")).toBe(true);
    });

    test("drops \\ when the combo stays sealed inside the string", async () => {
      const result = await probeBackslash(scriptSdk(escapesBoth));
      expect(result.confirmed).toBe(true);
      expect(result.successfulChars.has("\\")).toBe(false);
      expect(result.successfulChars.has('"')).toBe(false);
      // "'" sits inside the server's own "-string: inert (foreign-quote rule).
      expect(result.successfulChars.has("'")).toBe(false);
    });

    test("keeps \\ when the combo response lacks the markers (blocked)", async () => {
      const sdk = scriptSdk((value) => (value.includes('\\"') ? "" : escapesBoth(value)));
      const result = await probeBackslash(sdk);
      expect(result.successfulChars.has("\\")).toBe(true);
    });

    test("keeps \\ when the combo probe throws", async () => {
      const sdk = scriptSdk(escapesBoth, (value) => value.includes('\\"'));
      const result = await probeBackslash(sdk);
      expect(result.successfulChars.has("\\")).toBe(true);
    });
  });

  describe("foreign-quote JS string", () => {
    // randomValue is mocked to "R".repeat(n), so every marker shares the prefix "RRRRR".
    async function probeQuotes(wrap: (v: string) => string, label: string) {
      mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
        body.includes(pre + probeChar + suf) ? [{ context: "jsInQuote", char: probeChar }] : [],
      );
      const sdk = buildSdk((spec: ProbeSpec) => {
        const value = decodeURIComponent(spec.getQuery().replace(/^p=/, ""));
        return { response: buildResponse(`abc<script>${wrap(value)}</script>`) };
      });
      return runProbes(
        sdk,
        buildRequest(),
        param(),
        { context: ["jsInQuote"], payload: ["'", "("] },
        label,
      );
    }

    test("drops ' reflected inside a pre-existing double-quoted string", async () => {
      const result = await probeQuotes(
        (value) => `var h = "<a href=\\"/s?oq=${value}\\">x</a>";`,
        "Script String (')",
      );
      expect(result.successfulChars.has("'")).toBe(false);
      expect(result.successfulChars.has("(")).toBe(true);
    });

    test("keeps ' that closes its own single-quoted string", async () => {
      const result = await probeQuotes((value) => `var q = '${value}';`, "Script String (')");
      expect(result.successfulChars.has("'")).toBe(true);
    });
  });

  describe("script-close combo probe", () => {
    // Every marker is "RRRRR" here: the alternate-form pass (Extended probes) would add
    // requests this mock server does not model.
    beforeAll(() => {
      configStore.set("extendedProbes", false);
    });
    afterAll(() => {
      configStore.set("extendedProbes", true);
    });
    // Simulates a server that reflects the decoded "p" value through `transform`.
    function reflectingSdk(transform: (v: string) => string) {
      return buildSdk((spec: ProbeSpec) => {
        const raw = spec.getQuery().replace(/^p=/, "");
        return { response: buildResponse("abc" + transform(decodeURIComponent(raw))) };
      });
    }

    async function probeScriptString(sdk: FakeSdk, context = 'Script String (")') {
      mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
        body.includes(pre + probeChar + suf) ? [{ context: "jsInQuote", char: probeChar }] : [],
      );
      return runProbes(
        sdk,
        buildRequest(),
        param(),
        { context: ["jsInQuote"], payload: ["<", "/", "'"] },
        context,
      );
    }

    test("drops < when the server escapes the </ sequence (Marko-style \\u003C/)", async () => {
      const sdk = reflectingSdk((value) => value.replace(/<\//g, "\\u003C/"));
      const result = await probeScriptString(sdk);
      expect(result.confirmed).toBe(true);
      expect(result.successfulChars.has("<")).toBe(false);
      expect(result.successfulChars.has("/")).toBe(true);
      expect(result.successfulChars.has("'")).toBe(true);
    });

    test("drops < when the server escapes / (json_encode-style <\\/)", async () => {
      const sdk = reflectingSdk((value) => value.replace(/\//g, "\\/"));
      const result = await probeScriptString(sdk);
      expect(result.successfulChars.has("<")).toBe(false);
    });

    test("keeps < when </script> reflects literally", async () => {
      const sdk = reflectingSdk((value) => value);
      const result = await probeScriptString(sdk);
      expect(result.successfulChars.has("<")).toBe(true);
      expect(result.successfulChars.has("/")).toBe(true);
    });

    test("keeps < when the combo probe is blocked (markers absent)", async () => {
      const sdk = reflectingSdk((value) => (value.includes("</script>") ? "" : value));
      const result = await probeScriptString(sdk);
      expect(result.successfulChars.has("<")).toBe(true);
    });

    test("keeps < when the combo probe throws", async () => {
      const sdk = buildSdk((spec: ProbeSpec) => {
        const raw = decodeURIComponent(spec.getQuery().replace(/^p=/, ""));
        if (raw.includes("</script>")) {
          throw new Error("network");
        }
        return { response: buildResponse("abc" + raw) };
      });
      const result = await probeScriptString(sdk);
      expect(result.successfulChars.has("<")).toBe(true);
    });

    test("is not sent for an HTML context", async () => {
      mockDetectImpl.mockImplementation((pre, probeChar, suf, body) =>
        body.includes(pre + probeChar + suf) ? [{ context: "html", char: probeChar }] : [],
      );
      const sent: string[] = [];
      const sdk = reflectingSdk((value) => {
        sent.push(value);
        return value.replace(/<\//g, "&lt;/");
      });
      const result = await runProbes(
        sdk,
        buildRequest(),
        param(),
        { context: ["html"], payload: ["<", "/"] },
        "html",
      );
      expect(result.successfulChars.has("<")).toBe(true);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.some((value) => value.includes("</script>"))).toBe(false);
    });
  });
});

describe("orderPayloadBreakoutFirst()", () => {
  test("moves string terminators to the front in priority order, stably", () => {
    expect(orderPayloadBreakoutFirst(["<", ">", '"', "'", "/", ";", ""])).toEqual([
      "'",
      '"',
      "<",
      ">",
      "/",
      ";",
      "",
    ]);
  });

  test("backslash and backtick outrank quotes; non-terminators keep order", () => {
    expect(orderPayloadBreakoutFirst([";", "`", "<", "'", "\\", ">"])).toEqual([
      "\\",
      "'",
      "`",
      ";",
      "<",
      ">",
    ]);
  });

  test("no terminators present is a no-op", () => {
    expect(orderPayloadBreakoutFirst(["<", ">", "/", ";"])).toEqual(["<", ">", "/", ";"]);
  });
});

describe("runProbes() first-batch count", () => {
  // randomValue is mocked to "R".repeat(len): the first batch's leading marker is 12 R's.
  const countMarker = "R".repeat(12);

  test("counts the leading marker's reflections and records the status", async () => {
    const body = `<p>${countMarker}x</p><p>${countMarker}y</p>`;
    const sdk = buildSdk(() => ({ response: buildResponse(body, 200) }));
    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: ["<"] },
      "html",
    );
    expect(result.firstBatchCount).toEqual({
      matches: [
        [3, 15],
        [23, 35],
      ],
      value: countMarker,
      code: 200,
      body,
    });
  });

  test("is taken from the first batch only, even when it fails the content-type gate", async () => {
    const payload = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    let call = 0;
    const sdk = buildSdk(() => {
      call++;
      return { response: buildResponse(call === 1 ? countMarker : "", 302, "image/png") };
    });
    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload },
      "html",
    );
    // Two character batches, plus the template probe every HTML context gets.
    expect(sdk.requests.send).toHaveBeenCalledTimes(3);
    expect(result.firstBatchCount?.matches).toHaveLength(1);
    expect(result.firstBatchCount?.code).toBe(302);
  });

  test("is absent when the first batch request throws", async () => {
    const sdk = buildSdk(() => {
      throw new Error("network fail");
    });
    const result = await runProbes(
      sdk,
      buildRequest(),
      param(),
      { context: ["html"], payload: ["<"] },
      "html",
    );
    expect(result.firstBatchCount).toBeUndefined();
  });
});

describe("runCountProbe()", () => {
  test("returns matches and marker value when probe reflects", async () => {
    const marker = "R".repeat(12);
    const responseBody = `<html><p>${marker}</p><p>${marker}</p></html>`;
    const sdk = buildSdk(() => ({
      response: buildResponse(responseBody),
    }));
    const result = await runCountProbe(sdk, buildRequest(), param());
    expect(result).toBeDefined();
    expect(result?.matches).toHaveLength(2);
    expect(result?.value).toBe(marker);
  });

  test("returns zero matches when probe value not reflected", async () => {
    const sdk = buildSdk(() => ({
      response: buildResponse("<html>no reflection</html>"),
    }));
    const result = await runCountProbe(sdk, buildRequest(), param());
    expect(result).toBeDefined();
    expect(result?.matches).toHaveLength(0);
  });

  test("returns undefined on network error", async () => {
    const sdk = buildSdk(() => {
      throw new Error("network fail");
    });
    const result = await runCountProbe(sdk, buildRequest(), param());
    expect(result).toBeUndefined();
  });

  test("path param: marker URL-encoded in path, found decoded in body", async () => {
    const marker = "R".repeat(12);
    const responseBody = `<script>var u="/cgi/${marker}/page";</script>`;
    const sdk = buildSdk(() => ({
      response: buildResponse(responseBody),
    }));
    const result = await runCountProbe(
      sdk,
      buildPathRequest("/cgi/original/page"),
      param("path:1:original", "original", "Path"),
    );
    expect(result).toBeDefined();
    expect(result?.matches).toHaveLength(1);
    expect(result?.value).toBe(marker);
  });

  test("path param: static content has fewer marker matches than baseline value", async () => {
    const marker = "R".repeat(12);
    const responseBody = `<script>var a="/cgi/${marker}/p"; var b="/cgi/original/x"; var c="/cgi/original/y";</script>`;
    const sdk = buildSdk(() => ({
      response: buildResponse(responseBody),
    }));
    const result = await runCountProbe(
      sdk,
      buildPathRequest("/cgi/original/page"),
      param("path:1:original", "original", "Path"),
    );
    expect(result).toBeDefined();
    expect(result?.matches).toHaveLength(1);
  });
  describe("event-handler nested-string gate", () => {
    function needle(char: string) {
      return "R".repeat(12) + encodeURIComponent(char) + "R".repeat(5);
    }
    function bodyFor(chars: string[]) {
      return chars.map(needle).join("");
    }
    function detectSurviving(survive: Set<string>) {
      return (pre: string, probeChar: string, suf: string, body: string) =>
        survive.has(probeChar) && body.includes(pre + encodeURIComponent(probeChar) + suf)
          ? [{ context: "eventHandlerAttrInQuote", char: probeChar }]
          : [];
    }

    test("trapped chars with no quote breakout -> unconfirmed", async () => {
      // onclick="f('VAL')" with the single quote stripped (WAF): ; ( ) \\ reflect inside
      // the string but ' does not, so nothing breaks out.
      const survive = new Set([";", "(", ")", "\\"]);
      mockDetectImpl.mockImplementation(detectSurviving(survive));
      const sdk = buildSdk(() => ({ response: buildResponse(bodyFor([...survive])) }));
      const result = await runProbes(
        sdk,
        buildRequest(),
        param("hide"),
        {
          context: ["eventHandlerAttrInQuote", "eventHandlerNestedString:'\""],
          payload: [";", "(", ")", "'", "\\"],
        },
        "Event Handler Attribute (quoted)",
      );
      expect(result.reflected).toBe(true);
      expect(result.confirmed).toBe(false);
      expect([...result.successfulChars].some((char) => char !== "")).toBe(false);
    });

    test("enclosing-quote breakout survives -> confirmed", async () => {
      const survive = new Set([";", "(", ")", "'"]);
      mockDetectImpl.mockImplementation(detectSurviving(survive));
      const sdk = buildSdk(() => ({ response: buildResponse(bodyFor([...survive])) }));
      const result = await runProbes(
        sdk,
        buildRequest(),
        param("hide"),
        {
          context: ["eventHandlerAttrInQuote", "eventHandlerNestedString:'\""],
          payload: [";", "(", ")", "'"],
        },
        "Event Handler Attribute (quoted)",
      );
      expect(result.confirmed).toBe(true);
      expect(result.successfulChars.has("'")).toBe(true);
    });

    test("code position (no nested-string flag) stays confirmed on code chars", async () => {
      const survive = new Set([";", "(", ")"]);
      mockDetectImpl.mockImplementation(detectSurviving(survive));
      const sdk = buildSdk(() => ({ response: buildResponse(bodyFor([...survive])) }));
      const result = await runProbes(
        sdk,
        buildRequest(),
        param(),
        { context: ["eventHandlerAttrInQuote"], payload: [";", "(", ")"] },
        "Event Handler Attribute (quoted)",
      );
      expect(result.confirmed).toBe(true);
      expect(result.successfulChars.has(";")).toBe(true);
    });
  });
});
