import { applyBodyContext, contentTypePosition } from "#analysis/contentType";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { gadgetFor } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { RequestParameter } from "#core/types";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

// A server whose response headers are a function of the q value.
function server(headersFor: (v: string) => Record<string, string>, initial: string) {
  const sent: string[] = [];
  function respond(value: string) {
    return fakeResponse({ headers: headersFor(value), body: "<html><body>static</body></html>" });
  }
  const sdk = fakeScanSdk((spec) => {
    const raw = /(?:^|&)q=([^&]*)/.exec(spec.getQuery())?.[1] ?? "";
    const value = decodeURIComponent(raw);
    sent.push(value);
    return Promise.resolve(fakeExchange(respond(value)));
  });
  return { sdk, sent, baseline: respond(initial) };
}

function request(host: string, value: string) {
  return fakeRequest({ url: `http://${host}/p?q=${value}` });
}

async function finding(
  host: string,
  value: string,
  headersFor: (v: string) => Record<string, string>,
) {
  const { sdk, baseline, sent } = server(headersFor, value);
  const [result] = await checkHeaderReflections(request(host, value), baseline, sdk);
  if (result === undefined) {
    throw new Error("expected a header finding");
  }
  return { f: result, sent };
}

// Extended probes off keeps the CRLF ladder out of these probe counts; Q10 is not gated.
beforeAll(() => {
  testEngine.setOptions({ extendedProbes: false });
});
afterAll(() => {
  testEngine.setOptions({ extendedProbes: true });
});

describe("contentTypePosition", () => {
  test.each([
    ["application/json", "application/json", "mime"],
    ["Application/JSON; charset=utf-8", "application/json", "mime"],
    ["text/html; charset=utf-8", "utf-8", "charset"],
    ['text/html; charset="UTF-8"', "utf-8", "charset"],
    ["multipart/form-data; boundary=abc123", "abc123", "param"],
    ["application/x-abc123", "abc123", undefined],
    ["text/html", "zzz", undefined],
  ])("%s with %s", (contentType, value, expected) => {
    expect(contentTypePosition(contentType, value)).toBe(expected);
  });
});

describe("checkHeaderReflections with Content-Type", () => {
  test("a value that sets the MIME type is high Content-Type Control (MIME)", async () => {
    const { f, sent } = await finding("a.test", "application/json", (value) => ({
      "Content-Type": value,
    }));
    expect(f.context).toBe("Content-Type Control (MIME)");
    expect(f.severity).toBe("high");
    expect(sent).toContain("text/html");
  });

  test("a value that sets the charset is a charset-control gadget", async () => {
    const { f, sent } = await finding("b.test", "utf-8", (value) => ({
      "Content-Type": `text/html; charset=${value}`,
    }));
    expect(f.context).toBe("Content-Type Control (charset)");
    expect(f.severity).toBe("low");
    expect(gadgetFor(f)).toBe("charset-control");
    expect(sent).toContain("ISO-2022-JP");
  });

  test("a server that ignores the charset probe leaves the value in the parameters", async () => {
    function pinned(value: string) {
      return {
        "Content-Type": `text/html; charset=${value === "ISO-2022-JP" ? "utf-8" : value}`,
      };
    }
    const { f } = await finding("c.test", "utf-8", pinned);
    expect(f.context).toBe("Content-Type Control (parameters)");
    expect(gadgetFor(f)).toBe("content-type-param");
  });

  test('a value inside the subtype where ";" survives can add parameters', async () => {
    const { f, sent } = await finding("d.test", "abc123", (value) => ({
      "Content-Type": `application/x-${value}`,
    }));
    expect(f.context).toBe("Content-Type Control (parameters)");
    expect(sent).not.toContain("text/html");
  });

  test("MIME control on a response that is already text/html is not probed", async () => {
    // "text/html; x=text/html": the value also starts the header, but the MIME is already HTML.
    function html(value: string) {
      return { "Content-Type": `text/html; x=${value}` };
    }
    const { f, sent } = await finding("e.test", "text/html", html);
    expect(sent).toHaveLength(1);
    expect(f.context).toBe("Content-Type Control (parameters)");
  });

  test("a stronger header finding is kept", async () => {
    function both(value: string) {
      return {
        "Set-Cookie": `a=${value}`,
        "Content-Type": `text/html; x=${value}`,
      };
    }
    const { f } = await finding("f.test", "abc123", both);
    expect(f.context).toBe("Response Header");
    expect(f.severity).toBe("high");
  });
});

describe("applyBodyContext", () => {
  // type sets the Content-Type; q is echoed raw into a JSON body ("<" is never escaped).
  function twoParams(host: string, contentType: (type: string) => string = (type) => type) {
    let lastSent = "";
    function respond(query: string) {
      function get(k: string) {
        return decodeURIComponent(new RegExp(`(?:^|&)${k}=([^&]*)`).exec(query)?.[1] ?? "");
      }
      const headers = { "Content-Type": contentType(get("type")) };
      return fakeResponse({ headers, body: `{"msg":"${get("q")}"}` });
    }
    const sdk = fakeScanSdk((spec) => {
      lastSent = spec.getQuery();
      return Promise.resolve(fakeExchange(respond(lastSent)));
    });
    const req = fakeRequest({ url: `https://${host}.test/?type=application/json&q=hello` });
    return { sdk, req, sent: () => lastSent };
  }
  function param(key: string, value: string): RequestParameter {
    return {
      key,
      value,
      source: "URL",
      method: "GET",
      code: 200,
    };
  }
  function header(context: string) {
    return {
      name: "type",
      source: "URL" as const,
      matches: [[0, 0]] satisfies Array<[number, number]>,
      context,
      confirmed: true,
      severity: "high" as const,
    };
  }

  test("MIME control with another param's < arriving in the text/html response is critical", async () => {
    const { sdk, req, sent } = twoParams("a");
    const [finding] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [param("type", "application/json")], body: [param("q", "hello")] },
      [],
    );
    expect(finding?.context).toBe("Content-Type Control (MIME, body markup)");
    expect(finding?.severity).toBe("critical");
    expect(sent()).toMatch(/type=text(?:%2F|\/)html&q=[a-z0-9]+%3C[a-z0-9]+/);
  });

  test("MIME control stays high when the server keeps its own type with markup", async () => {
    const { sdk, req } = twoParams("b", () => "application/json");
    const [finding] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [param("type", "application/json")], body: [param("q", "hello")] },
      [],
    );
    expect(finding?.context).toBe("Content-Type Control (MIME)");
  });

  test("MIME control with no other body echo sends nothing", async () => {
    const { sdk, req, sent } = twoParams("c");
    const [finding] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [param("type", "application/json")], body: [param("type", "application/json")] },
      [],
    );
    expect(finding?.context).toBe("Content-Type Control (MIME)");
    expect(sent()).toBe("");
  });

  test("charset control with another param echoed in the body is high", async () => {
    const { sdk, req } = twoParams("d");
    const [finding] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (charset)")],
      { header: [param("type", "utf-8")], body: [param("q", "hello")] },
      [],
    );
    expect(finding?.context).toBe("Content-Type Control (charset, body reflection)");
    expect(finding?.severity).toBe("high");
  });

  test("charset control echoed only by itself stays a gadget", async () => {
    const { sdk, req } = twoParams("e");
    const [finding] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (charset)")],
      { header: [param("type", "utf-8")], body: [param("type", "utf-8")] },
      [],
    );
    expect(finding?.context).toBe("Content-Type Control (charset)");
  });
});

describe("report", () => {
  test("MIME control with markup suggests text/html", () => {
    const out = generateReport({
      name: "ct",
      matches: [[0, 0]],
      context: "Content-Type Control (MIME, body markup)",
      severity: "critical",
      confirmed: true,
      source: "URL",
      headers: ["Content-Type"],
    });
    expect(out).toContain("the body renders as HTML");
    expect(out).toContain("Test: `text/html`");
  });

  test("a parameters gadget has no payload", () => {
    const out = generateReport({
      name: "ct",
      matches: [[0, 0]],
      context: "Content-Type Control (parameters)",
      severity: "low",
      confirmed: true,
      source: "URL",
      headers: ["Content-Type"],
    });
    expect(out).toContain("reaches the Content-Type parameters (gadget)");
    expect(out).not.toContain("Test:");
  });
});
