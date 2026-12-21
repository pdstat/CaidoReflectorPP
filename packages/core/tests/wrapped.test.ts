import { createEngineState } from "#core/state";
import { standardHooks } from "#core/hooks";
import { decodeBase64, decodeUtf8, encodeBase64, encodeUtf8 } from "#utils/base64";
import { rewrap, unwrap } from "#utils/wrapped";
import { enumerateRequestParameters } from "#utils/params";
import { mutateParamValue } from "#utils/query";
import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { gadgetFor, selectReportable } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { RequestParameter } from "#core/types";
import type { HttpResponse, ProbeSpec } from "#core/http";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk, fakeSpec } from "#fakes/caido";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

// This @types/node predates the "base64url" encoding name: convert through standard base64.
function testLimits() {
  return { concurrency: 2, rps: 0 };
}

function toUrl(base64: string) {
  return base64
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/(?<!=)=+$/, "");
}
function b64(text: string, isUrlSafe = false) {
  const std = Buffer.from(text, "utf8").toString("base64");
  return isUrlSafe ? toUrl(std) : std;
}
function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("expected a value, got undefined");
  }
  return value;
}

// The `name` field of a JSON object, as a template literal renders it.
function nameIn(json: string): string {
  const parsed: unknown = JSON.parse(json);
  const isObject = typeof parsed === "object" && parsed !== null;
  return isObject && "name" in parsed ? String(parsed.name) : "undefined";
}

function fromB64(encoded: string) {
  return Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

// A deterministic PRNG, so the round-trip property runs over the same inputs every time.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const SAMPLE = ["a", "Z", "0", "<", '"', "'", "{", "é", "€", "𝄞", "\u0000", " ", "\n"];

describe("base64 and UTF-8 codecs", () => {
  test("round-trip and agree with Node's Buffer over random strings", () => {
    const rand = rng(7);
    for (let round = 0; round < 500; round++) {
      let text = "";
      const len = Math.floor(rand() * 20);
      for (let i = 0; i < len; i++) {
        text += SAMPLE[Math.floor(rand() * SAMPLE.length)] ?? "";
      }
      const bytes = encodeUtf8(text);
      expect(Buffer.from(bytes).toString("utf8")).toBe(text);
      expect(decodeUtf8(bytes)).toBe(text);
      expect(encodeBase64(bytes, false)).toBe(b64(text));
      expect(encodeBase64(bytes, true)).toBe(b64(text, true));
      expect(decodeUtf8(defined(decodeBase64(b64(text))))).toBe(text);
      expect(decodeUtf8(defined(decodeBase64(b64(text, true))))).toBe(text);
    }
  });

  test.each([
    ["a lone continuation byte", [0x80]],
    ["a truncated sequence", [0xe2, 0x82]],
    ["an overlong slash", [0xc0, 0xaf]],
    ["a surrogate", [0xed, 0xa0, 0x80]],
  ])("strict UTF-8 rejects %s", (_name, bytes) => {
    expect(decodeUtf8(Uint8Array.from(bytes))).toBeUndefined();
  });

  test("base64 rejects foreign characters and impossible lengths", () => {
    expect(decodeBase64("ab$d")).toBeUndefined();
    expect(decodeBase64("abcde")).toBeUndefined();
  });
});

function jwtOf(payload: object, header: object = { alg: "HS256", typ: "JWT" }) {
  return `${b64(JSON.stringify(header), true)}.${b64(JSON.stringify(payload), true)}.c2lnbmF0dXJl`;
}

describe("unwrap", () => {
  test.each([
    ["standard base64 text", b64("hello world"), "base64", "hello world"],
    ["base64url text", b64("??>>hello", true), "base64url", "??>>hello"],
    ["base64 JSON", b64('{"name":"bob"}'), "base64", '{"name":"bob"}'],
  ])("%s", (_name, value, wrapping, text) => {
    expect(unwrap(value)).toEqual({ wrapping, text });
  });

  test("a JWT unwraps to its payload", () => {
    expect(unwrap(jwtOf({ sub: "alice" }))).toEqual({ wrapping: "jwt", text: '{"sub":"alice"}' });
  });

  test.each([
    ["a hex token", "9f86d081884c7d659a2feaa0c55ad015"],
    ["a short value", b64("abc")],
    ["a word", "username"],
    ["binary", Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]).toString("base64")],
    ["eyJ without alg", `${b64('{"x":1}', true)}.${b64('{"sub":"a"}', true)}.sig`],
  ])("%s is not wrapped", (_name, value) => {
    expect(unwrap(value)).toBeUndefined();
  });

  test("rewrap keeps a JWT's header and signature", () => {
    const token = jwtOf({ sub: "alice" });
    const out = rewrap("jwt", token, '{"sub":"eve"}');
    const [header, payload, signature] = out.split(".");
    expect(header).toBe(token.split(".")[0]);
    expect(signature).toBe("c2lnbmF0dXJl");
    expect(fromB64(defined(payload))).toBe('{"sub":"eve"}');
  });
});

function spec(query: string, body = "", contentType = ""): ProbeSpec {
  return fakeSpec({
    url: query === "" ? "http://wrapped.test/w" : `http://wrapped.test/w?${query}`,
    method: body === "" ? "GET" : "POST",
    headers: contentType === "" ? {} : { "Content-Type": contentType },
    ...(body === "" ? {} : { body }),
  });
}

function bodyText(probe: ProbeSpec): string {
  return probe.getBody()?.toText() ?? "";
}

describe("enumeration and probing", () => {
  beforeAll(() => {
    testEngine.setOptions({ checkRequestHeaderReflections: false });
    testEngine.setOptions({ checkPathSegmentReflections: false });
  });
  afterAll(() => {
    testEngine.setOptions({ checkRequestHeaderReflections: true });
    testEngine.setOptions({ checkPathSegmentReflections: true });
  });

  function optionsSdk() {
    return {
      hooks: standardHooks(() => undefined),
      options: testEngine.options,
      state: createEngineState(testLimits),
    };
  }

  function wrapped(probeSpec: ProbeSpec) {
    return enumerateRequestParameters(probeSpec, optionsSdk(), 200, false).filter(
      (param) => param.wrapping,
    );
  }

  test("a base64 JSON query value gives one param per string leaf", () => {
    const value = encodeURIComponent(b64('{"user":{"name":"bobby"},"n":5}'));
    expect(wrapped(spec(`d=${value}`))).toEqual([
      expect.objectContaining({
        key: "d[b64].user.name",
        value: "bobby",
        source: "UrlB64",
        parentKey: "d",
        jsonPath: ["user", "name"],
        wrapping: "base64",
      }),
    ]);
  });

  test("a base64 text form value is a BodyB64 param", () => {
    const probeSpec = spec(
      "",
      `msg=${encodeURIComponent(b64("hello there"))}`,
      "application/x-www-form-urlencoded",
    );
    expect(wrapped(probeSpec)).toEqual([
      expect.objectContaining({ key: "msg[b64]", value: "hello there", source: "BodyB64" }),
    ]);
  });

  test("a JWT gives its string claims", () => {
    const params = wrapped(spec(`t=${jwtOf({ sub: "alice", name: "Alice A", iat: 1 })}`));
    expect(params.map((param) => param.key)).toEqual(["t[jwt].sub", "t[jwt].name"]);
  });

  function param(over: Partial<RequestParameter>): RequestParameter {
    return {
      key: "k",
      value: "v",
      source: "UrlB64",
      method: "GET",
      code: 200,
      parentKey: "d",
      ...over,
    };
  }
  const sdk = { hooks: standardHooks(() => {}) };

  test("a probe of a JSON leaf is placed and wrapped again; other pairs keep their bytes", () => {
    const probeSpec = spec(`a=%2Fx&d=${encodeURIComponent(b64('{"user":{"name":"bobby"}}'))}`);
    mutateParamValue(
      probeSpec,
      param({ jsonPath: ["user", "name"], wrapping: "base64" }),
      "<x'\"",
      sdk,
    );
    const [first, second] = probeSpec.getQuery().split("&");
    expect(first).toBe("a=%2Fx");
    expect(fromB64(decodeURIComponent(defined(second).slice(2)))).toBe(
      '{"user":{"name":"<x\'\\""}}',
    );
  });

  test("a probe of a whole base64url value replaces it", () => {
    const probeSpec = spec(`d=${b64("hello there", true)}`);
    mutateParamValue(probeSpec, param({ wrapping: "base64url" }), "<b>", sdk);
    expect(fromB64(probeSpec.getQuery().slice(2))).toBe("<b>");
  });

  test("a BodyB64 probe leaves a query pair of the same name alone", () => {
    const probeSpec = spec(
      `m=${b64("query text1")}`,
      `m=${encodeURIComponent(b64("body text22"))}`,
      "application/x-www-form-urlencoded",
    );
    mutateParamValue(
      probeSpec,
      param({ source: "BodyB64", parentKey: "m", wrapping: "base64" }),
      "new",
      sdk,
    );
    expect(probeSpec.getQuery()).toBe(`m=${b64("query text1")}`);
    expect(fromB64(decodeURIComponent(bodyText(probeSpec).slice(2)))).toBe("new");
  });
});

describe("checkBodyReflections on wrapped values", () => {
  beforeAll(() => {
    testEngine.setOptions({ noSniffContentTypes: DEFAULT_NO_SNIFF_CONTENT_TYPES });
    testEngine.setOptions({ checkRequestHeaderReflections: false });
    testEngine.setOptions({ checkPathSegmentReflections: false });
  });
  afterAll(() => {
    testEngine.setOptions({ checkRequestHeaderReflections: true });
    testEngine.setOptions({ checkPathSegmentReflections: true });
  });

  // The server reads `d` from the query and renders the body from it.
  function scan(host: string, query: string, render: (d: string) => string) {
    function respond(query: string): HttpResponse {
      const value = decodeURIComponent(/(?:^|&)d=([^&]*)/.exec(query)?.[1] ?? "");
      const body = `<html><body>${render(value)}</body></html>`;
      return fakeResponse({ headers: { "Content-Type": "text/html" }, body });
    }
    const request = fakeRequest({ url: `http://${host}/w?${query}` });
    const sdk = fakeScanSdk((probeSpec) =>
      Promise.resolve(fakeExchange(respond(probeSpec.getQuery()), request)),
    );
    return checkBodyReflections({ request, response: respond(query) }, sdk, true);
  }

  function claim(token: string): string {
    return nameIn(fromB64(defined(token.split(".")[1])));
  }

  test("a base64 JSON leaf decoded into HTML text delivers <", async () => {
    const found = await scan(
      "b64.test",
      `d=${encodeURIComponent(b64('{"name":"bobby"}'))}`,
      (value) => `<p>${nameIn(fromB64(value))}</p>`,
    );
    const finding = found.find((param) => param.source === "UrlB64");
    expect(finding?.confirmed).toBe(true);
    expect(finding?.aggressive).toContain("<");
    expect(finding?.severity).toBe("high");
  });

  test("a JWT claim reflected after a change is an unverified-jwt gadget, even with no char", async () => {
    const token = jwtOf({ name: "Alice A" });
    const found = await scan(
      "jwt1.test",
      `d=${token}`,
      (value) => `<p>${claim(value).replace(/[^\w ]/g, "")}</p>`,
    );
    const finding = defined(found.find((param) => param.source === "UrlB64"));
    expect(finding.confirmed).toBe(true);
    expect(finding.severity).toBe("low");
    expect(gadgetFor(finding)).toBe("unverified-jwt");
    expect(selectReportable([finding], { logLow: false, logGadgets: true })).toHaveLength(1);
    expect(generateReport(finding)).toContain("does not verify the JWT's signature");
  });

  test("an unverified claim that also breaks out keeps its severity and the gadget", async () => {
    const found = await scan(
      "jwt2.test",
      `d=${jwtOf({ name: "Alice A" })}`,
      (value) => `<p>${claim(value)}</p>`,
    );
    const finding = defined(found.find((param) => param.source === "UrlB64"));
    expect(finding.severity).toBe("high");
    expect(gadgetFor(finding)).toBe("unverified-jwt");
  });

  test("a server that verifies the signature reflects no changed claim: no finding", async () => {
    const token = jwtOf({ name: "Alice A" });
    const found = await scan("jwt3.test", `d=${token}`, (value) =>
      value === token ? `<p>${claim(value)}</p>` : "<p>invalid token</p>",
    );
    expect(found.filter((param) => param.source === "UrlB64")).toEqual([]);
  });
});
