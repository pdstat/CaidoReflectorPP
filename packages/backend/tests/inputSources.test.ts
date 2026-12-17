import { checkInputSources, sourcesIn } from "../src/analysis/inputSources.js";
import { addPair, encodeForSource, mutateParamValue, rewritePair } from "../src/utils/query.js";
import { generateReport } from "../src/analysis/reporting.js";
import { gadgetFor } from "../src/analysis/gadgets.js";
import { ConfigStore } from "../src/stores/configStore.js";
import type { RequestParameter } from "../src/core/types.js";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";

type Render = (query: string, body: string) => string;

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
};
const names = (raw: string) =>
  raw
    .split("&")
    .filter(Boolean)
    .map((p) => decode(p.split("=")[0]!));

type RequestState = { query: string; body: string; method: string; ct?: string | undefined };

function specOf(state: RequestState) {
  const s = { ...state };
  return {
    getQuery: () => s.query,
    setQuery: (q: string) => {
      s.query = q;
    },
    getBody: () => (s.body ? { toText: () => s.body } : undefined),
    setBody: (b: string) => {
      s.body = b;
    },
    getMethod: () => s.method,
    getHost: () => "inputsources.test",
    getPath: () => s.method + s.query.length,
    getTls: () => false,
    getPort: () => 80,
    getHeader: (n: string) => (n.toLowerCase() === "content-type" && s.ct ? [s.ct] : undefined),
    getHeaders: () => ({}),
    setHeader: () => {},
    snapshot: () => ({ ...s }),
  };
}

function server(render: Render, path: string) {
  let sent = 0;
  const response = (q: string, b: string) => {
    const html = `<html><body>${render(q, b)}</body></html>`;
    return {
      getCode: () => 200,
      getHeader: (n: string) => (n.toLowerCase() === "content-type" ? ["text/html"] : undefined),
      getHeaders: () => ({ "Content-Type": ["text/html"] }),
      getBody: () => ({ toText: () => html }),
    };
  };
  const requestOf = (state: RequestState) => ({
    toSpec: () => ({ ...specOf(state), getPath: () => path }),
    getMethod: () => state.method,
    getHost: () => "inputsources.test",
    getPath: () => path,
    getTls: () => false,
    getPort: () => 80,
    getQuery: () => state.query,
  });
  const sdk = {
    console: { log: () => {} },
    requests: {
      send: async (spec: any) => {
        sent++;
        const s = spec.snapshot();
        return { request: requestOf(s), response: response(s.query, s.body) };
      },
    },
  };
  return { sdk, requestOf, sentCount: () => sent };
}

beforeAll(() => ConfigStore.setNoSniffContentTypes(new Set(DEFAULT_NO_SNIFF_CONTENT_TYPES)));
beforeEach(() => ConfigStore.setExtendedProbes(true));

describe("sourcesIn", () => {
  test("a whole pair is the raw query, a lone name a parameter name", () => {
    expect(sourcesIn("x abc=def y", "abc", "def")).toEqual({ paramName: false, rawQuery: true });
    expect(sourcesIn("<input name=abc>", "abc", "def")).toEqual({
      paramName: true,
      rawQuery: false,
    });
    expect(sourcesIn("abc=def and abc", "abc", "def")).toEqual({ paramName: true, rawQuery: true });
    expect(sourcesIn("def", "abc", "def")).toEqual({ paramName: false, rawQuery: false });
  });
});

describe("pairs", () => {
  test("a pair goes into the query, or the body of a form POST", () => {
    const get = specOf({ query: "a=1", body: "", method: "GET" });
    addPair(get, "n", "v");
    expect(get.getQuery()).toBe("a=1&n=v");
    const post = specOf({
      query: "",
      body: "a=1",
      method: "POST",
      ct: "application/x-www-form-urlencoded",
    });
    addPair(post, "n", "v");
    expect(post.getBody()!.toText()).toBe("a=1&n=v");
    expect(post.getQuery()).toBe("");
  });

  test("rewriting one pair leaves the others byte for byte", () => {
    const spec = specOf({ query: "a=%2F%20x&n=v&b=c+d", body: "", method: "GET" });
    rewritePair(spec, "n", (v) => `zz=${v}`);
    expect(spec.getQuery()).toBe("a=%2F%20x&zz=v&b=c+d");
  });

  test("a name not in the query is looked for in the body", () => {
    const spec = specOf({ query: "a=1", body: "n=v", method: "POST" });
    rewritePair(spec, "n", () => "n=w");
    expect(spec.getBody()!.toText()).toBe("n=w");
    expect(spec.getQuery()).toBe("a=1");
  });

  const param = (source: "ParamName" | "RawUrl"): RequestParameter => ({
    key: "k",
    value: "v",
    source,
    method: "GET",
    code: 200,
    parentKey: "n",
  });

  test("a parameter-name probe renames the pair, a raw-query probe sets its value", () => {
    const sdk = { console: { log: () => {} } };
    const named = specOf({ query: "a=1&n=v", body: "", method: "GET" });
    mutateParamValue(named, param("ParamName"), "p%3Cq", sdk);
    expect(named.getQuery()).toBe("a=1&p%3Cq=v");
    const raw = specOf({ query: "a=1&n=v", body: "", method: "GET" });
    mutateParamValue(raw, param("RawUrl"), "p'q", sdk);
    expect(raw.getQuery()).toBe("a=1&n=p'q");
  });

  test("a raw-query probe sends what a browser sends: { / raw, ' < and \" encoded", () => {
    expect(encodeForSource(param("RawUrl"), `'<"({/`)).toBe("%27%3C%22({/");
    expect(encodeForSource(param("ParamName"), `'<{`)).toBe("'%3C%7B");
  });
});

describe("checkInputSources", () => {
  async function run(render: Render, path: string, method = "GET", body = "") {
    const s = server(render, path);
    const ct = method === "POST" ? "application/x-www-form-urlencoded" : undefined;
    const request = s.requestOf({ query: method === "GET" ? "q=hello" : "", body, method, ct });
    return { found: await checkInputSources(request, s.sdk, true), sent: s.sentCount, request, s };
  }

  test("a decoded parameter name in HTML text is a confirmed ParamName finding", async () => {
    const all = (await run((q) => `<p>${names(q).join(" ")}</p>`, "/names")).found;
    // The mock page declares no charset: its charset finding is not the one under test.
    const found = all.filter((p) => !/charset/i.test(p.context));
    expect(found).toHaveLength(1);
    expect(found[0]!.source).toBe("ParamName");
    expect(found[0]!.name).toBe("(param name)");
    expect(found[0]!.confirmed).toBe(true);
    expect(found[0]!.severity).toBe("high");
  });

  test("a raw query in a single-quoted attribute stays sealed: ' arrives encoded", async () => {
    const { found } = await run((q) => `<a href='/p?${q}'>x</a>`, "/raw-attr");
    const raw = found.find((p) => p.source === "RawUrl");
    expect(raw?.confirmed).toBe(false);
  });

  test("a parameter name decoded into a single-quoted attribute breaks out with '", async () => {
    const { found } = await run(
      (q) =>
        names(q)
          .map((n) => `<input name='${n}'>`)
          .join(""),
      "/name-attr",
    );
    expect(found[0]?.confirmed).toBe(true);
    expect(found[0]!.aggressive).toContain("'");
  });

  test("a raw query in HTML text gets no <, only the { a browser leaves raw", async () => {
    const { found } = await run((q) => `<p>${q}</p>`, "/raw-text");
    const raw = found.find((p) => p.source === "RawUrl");
    expect(raw!.aggressive).not.toContain("<");
    expect(raw!.severity).toBe("low");
    expect(gadgetFor(raw!)).toBe("template-delimiter");
  });

  test("a decoded query in HTML text delivers <", async () => {
    const { found } = await run((q) => `<p>${decode(q)}</p>`, "/decoded-text");
    const raw = found.find((p) => p.source === "RawUrl");
    expect(raw?.confirmed).toBe(true);
    expect(raw!.aggressive).toContain("<");
  });

  test("a form POST carries the pair in its body", async () => {
    const { found } = await run(
      (_q, b) => `<p>${names(b).join(" ")}</p>`,
      "/post-names",
      "POST",
      "a=1",
    );
    expect(found[0]?.source).toBe("ParamName");
  });

  test("discovery runs once per endpoint", async () => {
    const { s, request } = await run((q) => `<p>${q}</p>`, "/once");
    const before = s.sentCount();
    expect(await checkInputSources(request, s.sdk, true)).toEqual([]);
    expect(s.sentCount()).toBe(before);
  });

  test("nothing reflected: one request, no finding", async () => {
    const { found, sent } = await run(() => "<p>static</p>", "/static");
    expect(found).toEqual([]);
    expect(sent()).toBe(1);
  });

  test("with Extended probes off nothing is sent", async () => {
    ConfigStore.setExtendedProbes(false);
    const { found, sent } = await run((q) => `<p>${q}</p>`, "/off");
    expect(found).toEqual([]);
    expect(sent()).toBe(0);
  });

  test("the report shows the discovery response, not snippets of the original", async () => {
    const { found } = await run((q) => `<p>${names(q).join(" ")}</p>`, "/report");
    const out = generateReport(found[0]!, "<html>original body</html>");
    expect(out).toMatch(/Probe response:.*added [a-z0-9]+=[a-z0-9]+: .*<p>q [a-z0-9]+<\/p>/);
    expect(out).not.toContain("Snippets");
  });
});
