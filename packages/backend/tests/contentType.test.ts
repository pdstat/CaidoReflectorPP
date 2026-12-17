import { applyBodyContext, contentTypePosition } from "../src/analysis/contentType.js";
import { checkHeaderReflections } from "../src/analysis/headerReflection.js";
import { gadgetFor } from "../src/analysis/gadgets.js";
import { generateReport } from "../src/analysis/reporting.js";
import { ConfigStore } from "../src/stores/configStore.js";

// A server whose response headers are a function of the q value.
function server(headersFor: (v: string) => Record<string, string>, initial: string) {
  const sent: string[] = [];
  const respond = (value: string) => {
    const headers = headersFor(value);
    return {
      getCode: () => 200,
      getHeaders: () => headers,
      getHeader: (n: string) => {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === n.toLowerCase());
        return key ? [headers[key]] : undefined;
      },
      getBody: () => ({ toText: () => "<html><body>static</body></html>" }),
    };
  };
  const sdk = {
    console: { log: () => {} },
    requests: {
      send: async (spec: any) => {
        const raw = /(?:^|&)q=([^&]*)/.exec(spec.getQuery())?.[1] ?? "";
        const value = decodeURIComponent(raw);
        sent.push(value);
        return { response: respond(value) };
      },
    },
  };
  return { sdk, sent, baseline: respond(initial) };
}

function request(host: string, value: string) {
  return {
    toSpec: () => {
      let query = `q=${value}`;
      return {
        getQuery: () => query,
        setQuery: (q: string) => {
          query = q;
        },
        getMethod: () => "GET",
        getHeader: (): undefined => undefined,
        getBody: (): undefined => undefined,
        getTls: () => false,
        getHost: () => host,
        getPath: () => "/p",
      };
    },
  };
}

async function finding(
  host: string,
  value: string,
  headersFor: (v: string) => Record<string, string>,
) {
  const { sdk, baseline, sent } = server(headersFor, value);
  const [f] = await checkHeaderReflections(request(host, value), baseline, sdk);
  return { f, sent };
}

// Extended probes off keeps the CRLF ladder out of these probe counts; Q10 is not gated.
beforeAll(() => ConfigStore.setExtendedProbes(false));
afterAll(() => ConfigStore.setExtendedProbes(true));

describe("contentTypePosition", () => {
  test.each([
    ["application/json", "application/json", "mime"],
    ["Application/JSON; charset=utf-8", "application/json", "mime"],
    ["text/html; charset=utf-8", "utf-8", "charset"],
    ['text/html; charset="UTF-8"', "utf-8", "charset"],
    ["multipart/form-data; boundary=abc123", "abc123", "param"],
    ["application/x-abc123", "abc123", undefined],
    ["text/html", "zzz", undefined],
  ])("%s with %s", (ct, value, expected) => {
    expect(contentTypePosition(ct, value)).toBe(expected);
  });
});

describe("checkHeaderReflections with Content-Type", () => {
  test("a value that sets the MIME type is high Content-Type Control (MIME)", async () => {
    const { f, sent } = await finding("a.test", "application/json", (v) => ({ "Content-Type": v }));
    expect(f!.context).toBe("Content-Type Control (MIME)");
    expect(f!.severity).toBe("high");
    expect(sent).toContain("text/html");
  });

  test("a value that sets the charset is a charset-control gadget", async () => {
    const { f, sent } = await finding("b.test", "utf-8", (v) => ({
      "Content-Type": `text/html; charset=${v}`,
    }));
    expect(f!.context).toBe("Content-Type Control (charset)");
    expect(f!.severity).toBe("low");
    expect(gadgetFor(f!)).toBe("charset-control");
    expect(sent).toContain("ISO-2022-JP");
  });

  test("a server that ignores the charset probe leaves the value in the parameters", async () => {
    const pinned = (v: string) => ({
      "Content-Type": `text/html; charset=${v === "ISO-2022-JP" ? "utf-8" : v}`,
    });
    const { f } = await finding("c.test", "utf-8", pinned);
    expect(f!.context).toBe("Content-Type Control (parameters)");
    expect(gadgetFor(f!)).toBe("content-type-param");
  });

  test('a value inside the subtype where ";" survives can add parameters', async () => {
    const { f, sent } = await finding("d.test", "abc123", (v) => ({
      "Content-Type": `application/x-${v}`,
    }));
    expect(f!.context).toBe("Content-Type Control (parameters)");
    expect(sent).not.toContain("text/html");
  });

  test("MIME control on a response that is already text/html is not probed", async () => {
    // "text/html; x=text/html": the value also starts the header, but the MIME is already HTML.
    const html = (v: string) => ({ "Content-Type": `text/html; x=${v}` });
    const { f, sent } = await finding("e.test", "text/html", html);
    expect(sent).toHaveLength(1);
    expect(f!.context).toBe("Content-Type Control (parameters)");
  });

  test("a stronger header finding is kept", async () => {
    const both = (v: string) => ({ "Set-Cookie": `a=${v}`, "Content-Type": `text/html; x=${v}` });
    const { f } = await finding("f.test", "abc123", both);
    expect(f!.context).toBe("Response Header");
    expect(f!.severity).toBe("high");
  });
});

describe("applyBodyContext", () => {
  // type sets the Content-Type; q is echoed raw into a JSON body ("<" is never escaped).
  function twoParams(host: string, ct: (type: string) => string = (t) => t) {
    let lastSent = "";
    const respond = (query: string) => {
      const get = (k: string) =>
        decodeURIComponent(new RegExp(`(?:^|&)${k}=([^&]*)`).exec(query)?.[1] ?? "");
      const headers = { "Content-Type": ct(get("type")) };
      const body = `{"msg":"${get("q")}"}`;
      return {
        getCode: () => 200,
        getHeaders: () => headers,
        getHeader: (n: string) =>
          n.toLowerCase() === "content-type" ? [headers["Content-Type"]] : undefined,
        getBody: () => ({ toText: () => body }),
      };
    };
    const sdk = {
      console: { log: () => {} },
      requests: {
        send: async (spec: any) => {
          lastSent = spec.getQuery();
          return { response: respond(lastSent) };
        },
      },
    };
    const req = {
      toSpec: () => {
        let query = "type=application/json&q=hello";
        return {
          getQuery: () => query,
          setQuery: (q: string) => {
            query = q;
          },
          getMethod: () => "GET",
        };
      },
    };
    return { sdk, req, sent: () => lastSent };
  }
  const p = (key: string, value: string) =>
    ({ key, value, source: "URL", method: "GET", code: 200 }) as any;
  const header = (context: string) => ({
    name: "type",
    source: "URL" as const,
    matches: [[0, 0]] as Array<[number, number]>,
    context,
    confirmed: true,
    severity: "high" as const,
  });

  test("MIME control with another param's < arriving in the text/html response is critical", async () => {
    const { sdk, req, sent } = twoParams("a");
    const [h] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [p("type", "application/json")], body: [p("q", "hello")] },
      [],
    );
    expect(h!.context).toBe("Content-Type Control (MIME, body markup)");
    expect(h!.severity).toBe("critical");
    expect(sent()).toMatch(/type=text(?:%2F|\/)html&q=[a-z0-9]+%3C[a-z0-9]+/);
  });

  test("MIME control stays high when the server keeps its own type with markup", async () => {
    const { sdk, req } = twoParams("b", () => "application/json");
    const [h] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [p("type", "application/json")], body: [p("q", "hello")] },
      [],
    );
    expect(h!.context).toBe("Content-Type Control (MIME)");
  });

  test("MIME control with no other body echo sends nothing", async () => {
    const { sdk, req, sent } = twoParams("c");
    const [h] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (MIME)")],
      { header: [p("type", "application/json")], body: [p("type", "application/json")] },
      [],
    );
    expect(h!.context).toBe("Content-Type Control (MIME)");
    expect(sent()).toBe("");
  });

  test("charset control with another param echoed in the body is high", async () => {
    const { sdk, req } = twoParams("d");
    const [h] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (charset)")],
      { header: [p("type", "utf-8")], body: [p("q", "hello")] },
      [],
    );
    expect(h!.context).toBe("Content-Type Control (charset, body reflection)");
    expect(h!.severity).toBe("high");
  });

  test("charset control echoed only by itself stays a gadget", async () => {
    const { sdk, req } = twoParams("e");
    const [h] = await applyBodyContext(
      sdk,
      req,
      [header("Content-Type Control (charset)")],
      { header: [p("type", "utf-8")], body: [p("type", "utf-8")] },
      [],
    );
    expect(h!.context).toBe("Content-Type Control (charset)");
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
    } as any);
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
    } as any);
    expect(out).toContain("reaches the Content-Type parameters (gadget)");
    expect(out).not.toContain("Test:");
  });
});
