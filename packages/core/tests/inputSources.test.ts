import { standardHooks } from "#core/hooks";
import { checkInputSources, sourcesIn } from "#analysis/inputSources";
import { addPair, encodeForSource, mutateParamValue, rewritePair } from "#utils/query";
import { generateReport } from "#analysis/reporting";
import { gadgetFor } from "#analysis/gadgets";
import { testEngine } from "#fakes/engine";
import type { RequestParameter } from "#core/types";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "./replay/replayHarness.js";
import type { HttpRequest, Exchange, ProbeSpec } from "#core/http";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk, fakeSpec } from "#fakes/caido";

type Render = (query: string, body: string) => string;

function decode(text: string) {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}
function names(raw: string) {
  return raw
    .split("&")
    .filter(Boolean)
    .map((param) => decode(param.split("=")[0] ?? ""));
}

type RequestState = { query: string; body: string; method: string; ct?: string | undefined };

function specOf(state: RequestState, path = "/"): ProbeSpec {
  const spec = fakeSpec({
    url: `http://inputsources.test${path}`,
    method: state.method,
    ...(state.body ? { body: state.body } : {}),
    headers: state.ct ? { "Content-Type": state.ct } : {},
  });
  spec.setQuery(state.query);
  return spec;
}

function stateOf(spec: ProbeSpec): RequestState {
  return {
    query: spec.getQuery(),
    body: spec.getBody()?.toText() ?? "",
    method: spec.getMethod(),
    ct: spec.getHeader("Content-Type")?.[0],
  };
}

function server(render: Render, path: string) {
  let sent = 0;
  function response(query: string, body: string) {
    return fakeResponse({
      body: `<html><body>${render(query, body)}</body></html>`,
      headers: { "Content-Type": ["text/html"] },
    });
  }
  function requestOf(state: RequestState): HttpRequest {
    return fakeRequest(
      { url: `http://inputsources.test${path}`, method: state.method },
      { toSpec: () => specOf(state, path), getQuery: () => state.query },
    );
  }
  const sdk = fakeScanSdk((spec: ProbeSpec): Promise<Exchange> => {
    sent++;
    const state = stateOf(spec);
    return Promise.resolve(fakeExchange(response(state.query, state.body), requestOf(state)));
  });
  return { sdk, requestOf, sentCount: () => sent };
}

beforeAll(() => {
  testEngine.setOptions({ noSniffContentTypes: DEFAULT_NO_SNIFF_CONTENT_TYPES });
});
beforeEach(() => {
  testEngine.setOptions({ extendedProbes: true });
});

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
    expect(post.getBody()?.toText()).toBe("a=1&n=v");
    expect(post.getQuery()).toBe("");
  });

  test("rewriting one pair leaves the others byte for byte", () => {
    const spec = specOf({ query: "a=%2F%20x&n=v&b=c+d", body: "", method: "GET" });
    rewritePair(spec, "n", (value) => `zz=${String(value)}`);
    expect(spec.getQuery()).toBe("a=%2F%20x&zz=v&b=c+d");
  });

  test("a name not in the query is looked for in the body", () => {
    const spec = specOf({ query: "a=1", body: "n=v", method: "POST" });
    rewritePair(spec, "n", () => "n=w");
    expect(spec.getBody()?.toText()).toBe("n=w");
    expect(spec.getQuery()).toBe("a=1");
  });

  function param(source: "ParamName" | "RawUrl"): RequestParameter {
    return {
      key: "k",
      value: "v",
      source,
      method: "GET",
      code: 200,
      parentKey: "n",
    };
  }

  test("a parameter-name probe renames the pair, a raw-query probe sets its value", () => {
    const sdk = { hooks: standardHooks(() => {}) };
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
    const harness = server(render, path);
    const contentType = method === "POST" ? "application/x-www-form-urlencoded" : undefined;
    const request = harness.requestOf({
      query: method === "GET" ? "q=hello" : "",
      body,
      method,
      ct: contentType,
    });
    return {
      found: await checkInputSources(request, harness.sdk, true),
      sent: harness.sentCount,
      request,
      s: harness,
    };
  }

  test("a decoded parameter name in HTML text is a confirmed ParamName finding", async () => {
    const all = (await run((query) => `<p>${names(query).join(" ")}</p>`, "/names")).found;
    // The mock page declares no charset: its charset finding is not the one under test.
    const found = all.filter((param) => !/charset/i.test(param.context));
    expect(found).toHaveLength(1);
    expect(found[0]?.source).toBe("ParamName");
    expect(found[0]?.name).toBe("(param name)");
    expect(found[0]?.confirmed).toBe(true);
    expect(found[0]?.severity).toBe("high");
  });

  test("a raw query in a single-quoted attribute stays sealed: ' arrives encoded", async () => {
    const { found } = await run((query) => `<a href='/p?${query}'>x</a>`, "/raw-attr");
    const raw = found.find((param) => param.source === "RawUrl");
    expect(raw?.confirmed).toBe(false);
  });

  test("a parameter name decoded into a single-quoted attribute breaks out with '", async () => {
    const { found } = await run(
      (query) =>
        names(query)
          .map((name) => `<input name='${name}'>`)
          .join(""),
      "/name-attr",
    );
    expect(found[0]?.confirmed).toBe(true);
    expect(found[0]?.aggressive).toContain("'");
  });

  test("a raw query in HTML text gets no <, only the { a browser leaves raw", async () => {
    const { found } = await run((query) => `<p>${query}</p>`, "/raw-text");
    const raw = found.find((param) => param.source === "RawUrl");
    expect(raw?.aggressive).not.toContain("<");
    expect(raw?.severity).toBe("low");
    expect(raw && gadgetFor(raw)).toBe("template-delimiter");
  });

  test("a decoded query in HTML text delivers <", async () => {
    const { found } = await run((query) => `<p>${decode(query)}</p>`, "/decoded-text");
    const raw = found.find((param) => param.source === "RawUrl");
    expect(raw?.confirmed).toBe(true);
    expect(raw?.aggressive).toContain("<");
  });

  test("a form POST carries the pair in its body", async () => {
    const { found } = await run(
      (_query, body) => `<p>${names(body).join(" ")}</p>`,
      "/post-names",
      "POST",
      "a=1",
    );
    expect(found[0]?.source).toBe("ParamName");
  });

  test("discovery runs once per endpoint", async () => {
    const { s, request } = await run((query) => `<p>${query}</p>`, "/once");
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
    testEngine.setOptions({ extendedProbes: false });
    const { found, sent } = await run((query) => `<p>${query}</p>`, "/off");
    expect(found).toEqual([]);
    expect(sent()).toBe(0);
  });

  test("the report shows the discovery response, not snippets of the original", async () => {
    const { found } = await run((query) => `<p>${names(query).join(" ")}</p>`, "/report");
    const [first] = found;
    if (!first) {
      throw new Error("expected a finding");
    }
    const out = generateReport(first, "<html>original body</html>");
    expect(out).toMatch(/Probe response:.*added [a-z0-9]+=[a-z0-9]+: .*<p>q [a-z0-9]+<\/p>/);
    expect(out).not.toContain("Snippets");
  });
});
