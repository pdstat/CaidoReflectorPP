import { decodeBase64, decodeUtf8, encodeBase64, encodeUtf8 } from "#utils/base64";
import { rewrap, unwrap } from "#utils/wrapped";
import { enumerateRequestParameters } from "#utils/params";
import { mutateParamValue } from "#utils/query";
import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { gadgetFor, selectReportable } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { configStore } from "#stores/configStore";
import type { RequestParameter } from "#core/types";
import type { CaidoResponse } from "#core/caido";
import type { ScanSdk } from "#net/probeLimiter";
import { fakeExchange, fakeRequest, fakeResponse } from "#fakes/caido";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

// This @types/node predates the "base64url" encoding name: convert through standard base64.
const toUrl = (b: string) =>
  b
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/(?<!=)=+$/, "");
const b64 = (s: string, url = false) => {
  const std = Buffer.from(s, "utf8").toString("base64");
  return url ? toUrl(std) : std;
};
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

const fromB64 = (s: string) =>
  Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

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
    for (let n = 0; n < 500; n++) {
      let s = "";
      const len = Math.floor(rand() * 20);
      for (let i = 0; i < len; i++) {
        s += SAMPLE[Math.floor(rand() * SAMPLE.length)];
      }
      const bytes = encodeUtf8(s);
      expect(Buffer.from(bytes).toString("utf8")).toBe(s);
      expect(decodeUtf8(bytes)).toBe(s);
      expect(encodeBase64(bytes, false)).toBe(b64(s));
      expect(encodeBase64(bytes, true)).toBe(b64(s, true));
      expect(decodeUtf8(defined(decodeBase64(b64(s))))).toBe(s);
      expect(decodeUtf8(defined(decodeBase64(b64(s, true))))).toBe(s);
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

const jwtOf = (payload: object, header: object = { alg: "HS256", typ: "JWT" }) =>
  `${b64(JSON.stringify(header), true)}.${b64(JSON.stringify(payload), true)}.c2lnbmF0dXJl`;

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
    const [h, p, s] = out.split(".");
    expect(h).toBe(token.split(".")[0]);
    expect(s).toBe("c2lnbmF0dXJl");
    expect(fromB64(defined(p))).toBe('{"sub":"eve"}');
  });
});

function spec(query: string, body = "", ct = "") {
  const s = { query, body };
  return {
    getQuery: () => s.query,
    setQuery: (q: string) => {
      s.query = q;
    },
    getBody: () => (s.body ? { toText: () => s.body } : undefined),
    setBody: (b: string) => {
      s.body = b;
    },
    getMethod: () => (body ? "POST" : "GET"),
    getHost: () => "wrapped.test",
    getPath: () => "/w",
    getTls: () => false,
    getPort: () => 80,
    getHeaders: () => ({}),
    setHeader: () => {},
    getHeader: (n: string) => (n.toLowerCase() === "content-type" && ct ? [ct] : undefined),
    state: s,
  };
}

describe("enumeration and probing", () => {
  beforeAll(() => {
    configStore.setCheckRequestHeaderReflections(false);
    configStore.setCheckPathSegmentReflections(false);
  });
  afterAll(() => {
    configStore.setCheckRequestHeaderReflections(true);
    configStore.setCheckPathSegmentReflections(true);
  });

  const wrapped = (s: ReturnType<typeof spec>) =>
    enumerateRequestParameters(s, undefined, 200, false).filter((p) => p.wrapping);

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
    const s = spec(
      "",
      `msg=${encodeURIComponent(b64("hello there"))}`,
      "application/x-www-form-urlencoded",
    );
    expect(wrapped(s)).toEqual([
      expect.objectContaining({ key: "msg[b64]", value: "hello there", source: "BodyB64" }),
    ]);
  });

  test("a JWT gives its string claims", () => {
    const params = wrapped(spec(`t=${jwtOf({ sub: "alice", name: "Alice A", iat: 1 })}`));
    expect(params.map((p) => p.key)).toEqual(["t[jwt].sub", "t[jwt].name"]);
  });

  const param = (over: Partial<RequestParameter>): RequestParameter => ({
    key: "k",
    value: "v",
    source: "UrlB64",
    method: "GET",
    code: 200,
    parentKey: "d",
    ...over,
  });
  const sdk = { console: { log: () => {} } };

  test("a probe of a JSON leaf is placed and wrapped again; other pairs keep their bytes", () => {
    const s = spec(`a=%2Fx&d=${encodeURIComponent(b64('{"user":{"name":"bobby"}}'))}`);
    mutateParamValue(s, param({ jsonPath: ["user", "name"], wrapping: "base64" }), "<x'\"", sdk);
    const [a, d] = s.state.query.split("&");
    expect(a).toBe("a=%2Fx");
    expect(fromB64(decodeURIComponent(defined(d).slice(2)))).toBe('{"user":{"name":"<x\'\\""}}');
  });

  test("a probe of a whole base64url value replaces it", () => {
    const s = spec(`d=${b64("hello there", true)}`);
    mutateParamValue(s, param({ wrapping: "base64url" }), "<b>", sdk);
    expect(fromB64(s.state.query.slice(2))).toBe("<b>");
  });

  test("a BodyB64 probe leaves a query pair of the same name alone", () => {
    const s = spec(
      `m=${b64("query text1")}`,
      `m=${encodeURIComponent(b64("body text22"))}`,
      "application/x-www-form-urlencoded",
    );
    mutateParamValue(
      s,
      param({ source: "BodyB64", parentKey: "m", wrapping: "base64" }),
      "new",
      sdk,
    );
    expect(s.state.query).toBe(`m=${b64("query text1")}`);
    expect(fromB64(decodeURIComponent(s.state.body.slice(2)))).toBe("new");
  });
});

describe("checkBodyReflections on wrapped values", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
    configStore.setCheckRequestHeaderReflections(false);
    configStore.setCheckPathSegmentReflections(false);
  });
  afterAll(() => {
    configStore.setCheckRequestHeaderReflections(true);
    configStore.setCheckPathSegmentReflections(true);
  });

  // The server reads `d` from the query and renders the body from it.
  function scan(host: string, query: string, render: (d: string) => string) {
    const respond = (q: string): CaidoResponse => {
      const d = decodeURIComponent(/(?:^|&)d=([^&]*)/.exec(q)?.[1] ?? "");
      const body = `<html><body>${render(d)}</body></html>`;
      return fakeResponse({ headers: { "Content-Type": "text/html" }, body });
    };
    const request = fakeRequest({ url: `http://${host}/w?${query}` });
    const sdk: ScanSdk = {
      console: { log: () => {} },
      requests: { send: async (s) => fakeExchange(respond(s.getQuery()), request) },
      scan: { id: 0, startedAt: 0, log: () => {}, onAbort: [] },
    };
    return checkBodyReflections({ request, response: respond(query) }, sdk, true);
  }

  const claim = (token: string): string => nameIn(fromB64(defined(token.split(".")[1])));

  test("a base64 JSON leaf decoded into HTML text delivers <", async () => {
    const found = await scan(
      "b64.test",
      `d=${encodeURIComponent(b64('{"name":"bobby"}'))}`,
      (d) => `<p>${nameIn(fromB64(d))}</p>`,
    );
    const f = found.find((p) => p.source === "UrlB64");
    expect(f?.confirmed).toBe(true);
    expect(f?.aggressive).toContain("<");
    expect(f?.severity).toBe("high");
  });

  test("a JWT claim reflected after a change is an unverified-jwt gadget, even with no char", async () => {
    const token = jwtOf({ name: "Alice A" });
    const found = await scan(
      "jwt1.test",
      `d=${token}`,
      (d) => `<p>${claim(d).replace(/[^\w ]/g, "")}</p>`,
    );
    const f = defined(found.find((p) => p.source === "UrlB64"));
    expect(f.confirmed).toBe(true);
    expect(f.severity).toBe("low");
    expect(gadgetFor(f)).toBe("unverified-jwt");
    expect(selectReportable([f], { logLow: false, logGadgets: true })).toHaveLength(1);
    expect(generateReport(f)).toContain("does not verify the JWT's signature");
  });

  test("an unverified claim that also breaks out keeps its severity and the gadget", async () => {
    const found = await scan(
      "jwt2.test",
      `d=${jwtOf({ name: "Alice A" })}`,
      (d) => `<p>${claim(d)}</p>`,
    );
    const f = defined(found.find((p) => p.source === "UrlB64"));
    expect(f.severity).toBe("high");
    expect(gadgetFor(f)).toBe("unverified-jwt");
  });

  test("a server that verifies the signature reflects no changed claim: no finding", async () => {
    const token = jwtOf({ name: "Alice A" });
    const found = await scan("jwt3.test", `d=${token}`, (d) =>
      d === token ? `<p>${claim(d)}</p>` : "<p>invalid token</p>",
    );
    expect(found.filter((p) => p.source === "UrlB64")).toEqual([]);
  });
});
