import { runCrlfLadder } from "../src/analysis/crlf.js";
import { checkHeaderReflections } from "../src/analysis/headerReflection.js";
import { classifySeverity } from "../src/analysis/scoring.js";
import { generateReport } from "../src/analysis/reporting.js";
import { ConfigStore } from "../src/stores/configStore.js";

// A server that writes the q value into "X-Custom: <value>" after `filter`, then parses the
// result as a real client would: each line break starts a new header line, an empty line
// starts the body. `noBody` models a server that drops anything after the headers end.
// `code`, `header` and `headerPrefix` model a redirect that writes the value into Location.
interface ServerOpts {
  noBody?: boolean;
  code?: number;
  header?: string;
  headerPrefix?: string;
}
function server(filter: (v: string) => string, opts: ServerOpts = {}) {
  const sent: string[] = [];
  const respond = (value: string) => {
    const head = `${opts.header ?? "X-Custom"}: ${opts.headerPrefix ?? ""}`;
    const lines = `${head}${filter(value)}`.split(/\r\n|\n|\r/);
    const headers: Record<string, string> = { "Content-Type": "text/html" };
    let body = "<html><body>static</body></html>";
    let i = 0;
    for (; i < lines.length && lines[i] !== ""; i++) {
      const colon = lines[i]!.indexOf(":");
      if (colon > 0) headers[lines[i]!.slice(0, colon)] = lines[i]!.slice(colon + 1).trim();
    }
    if (i < lines.length && !opts.noBody) body = lines.slice(i + 1).join("\n") + body;
    return {
      getCode: () => opts.code ?? 200,
      getHeaders: () => headers,
      getHeader: (n: string) => (headers[n] ? [headers[n]] : undefined),
      getBody: () => ({ toText: () => body }),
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
  return { sdk, sent, baseline: respond("refval123") };
}

function request(host: string) {
  return {
    toSpec: () => {
      let query = "q=refval123";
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

const param = { key: "q", value: "refval123", source: "URL", method: "GET", code: 200 } as any;
const stripRaw = (v: string) => v.replace(/[\r\n]/g, "");

describe("runCrlfLadder", () => {
  test("a raw CRLF that reaches the body is a full split via %0D%0A", async () => {
    const { sdk } = server((v) => v);
    expect(await runCrlfLadder(sdk, request("a.test"), param)).toEqual({
      variant: expect.objectContaining({ label: "%0D%0A" }),
      body: true,
    });
  });

  test("a server stripping CRLF pairs but not a lone LF is caught by %0A", async () => {
    const { sdk } = server((v) => v.replace(/\r\n/g, ""));
    expect((await runCrlfLadder(sdk, request("b.test"), param))?.variant.label).toBe("%0A");
  });

  test("low-byte truncation of U+560D U+560A", async () => {
    const truncate = (v: string) =>
      [...stripRaw(v)].map((c) => String.fromCharCode(c.charCodeAt(0) & 0xff)).join("");
    const { sdk } = server(truncate);
    expect((await runCrlfLadder(sdk, request("c.test"), param))?.variant.label).toBe(
      "%E5%98%8D%E5%98%8A",
    );
  });

  test("a server decoding twice is caught by %250D%250A", async () => {
    const { sdk } = server((v) => decodeURIComponent(stripRaw(v).replace(/[^\x20-\x7e]/g, "")));
    expect((await runCrlfLadder(sdk, request("d.test"), param))?.variant.label).toBe("%250D%250A");
  });

  test("a server unescaping \\r\\n is caught by the literal escape", async () => {
    const unescape = (v: string) =>
      stripRaw(v)
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/%0D%0A/g, "")
        .replace(/\\r/g, "\r")
        .replace(/\\n/g, "\n");
    const { sdk } = server(unescape);
    expect((await runCrlfLadder(sdk, request("e.test"), param))?.variant.label).toBe("\\r\\n");
  });

  test("headers injected but no body reached", async () => {
    const { sdk } = server((v) => v, { noBody: true });
    expect((await runCrlfLadder(sdk, request("f.test"), param))?.body).toBe(false);
  });

  test("a redirect whose Location keeps its own prefix: the body is never rendered", async () => {
    const { sdk, sent } = server((v) => v, {
      code: 302,
      header: "Location",
      headerPrefix: "https://x.test/?g=",
    });
    expect((await runCrlfLadder(sdk, request("f2.test"), param))?.body).toBe(false);
    expect(sent.at(-1)!.startsWith("\r\n\r\n<b>")).toBe(true);
  });

  test("a value that opens Location: emptied without the value, the body renders", async () => {
    const { sdk } = server((v) => v, { code: 302, header: "Location" });
    expect((await runCrlfLadder(sdk, request("f3.test"), param))?.body).toBe(true);
  });

  test("a server stripping every form of line break gives nothing, after six probes", async () => {
    const strip = (v: string) =>
      stripRaw(v)
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/%0D%0A|\\r|\\n/g, "");
    const { sdk, sent } = server(strip);
    expect(await runCrlfLadder(sdk, request("g.test"), param)).toBeUndefined();
    expect(sent).toHaveLength(6);
  });

  test("a request header source never carries a raw line break", async () => {
    const { sdk, sent } = server((v) => v);
    const header = { ...param, source: "Header" };
    const spec = request("h.test");
    await runCrlfLadder(sdk, { toSpec: () => ({ ...spec.toSpec(), setHeader: () => {} }) }, header);
    expect(sent.every((v) => !/[\r\n]/.test(v))).toBe(true);
  });
});

describe("checkHeaderReflections with CRLF", () => {
  afterEach(() => ConfigStore.setExtendedProbes(true));

  test("a split that reaches the body is critical Response Splitting", async () => {
    const { sdk, baseline } = server((v) => v);
    const [f] = await checkHeaderReflections(request("i.test"), baseline, sdk);
    expect(f!.context).toBe("Response Splitting (CRLF)");
    expect(f!.severity).toBe("critical");
    expect(f!.aggressive).toEqual(["%0D%0A"]);
  });

  test("headers-only injection is high", async () => {
    const { sdk, baseline } = server((v) => v, { noBody: true });
    const [f] = await checkHeaderReflections(request("j.test"), baseline, sdk);
    expect(f!.context).toBe("Response Splitting (CRLF, headers only)");
    expect(f!.severity).toBe("high");
  });

  test("a split inside a redirect is high, headers only", async () => {
    const { sdk, baseline } = server((v) => v, {
      code: 302,
      header: "Location",
      headerPrefix: "https://x.test/?g=",
    });
    const [f] = await checkHeaderReflections(request("j2.test"), baseline, sdk);
    expect(f!.context).toBe("Response Splitting (CRLF, headers only)");
    expect(f!.severity).toBe("high");
    expect(generateReport(f!)).toContain("or the response redirects");
  });

  test("a value that is the whole Location also reports the open redirect", async () => {
    const { sdk, baseline } = server((v) => v, { code: 302, header: "Location" });
    const out = await checkHeaderReflections(request("j3.test"), baseline, sdk);
    expect(out.map((f) => [f.context, f.severity, f.redirectPosition])).toEqual([
      ["Response Splitting (CRLF)", "critical", undefined],
      ["Response Header", "high", "full-url"],
    ]);
  });

  test("a split in a plain header is one finding: the splitting says it all", async () => {
    const { sdk, baseline } = server((v) => v, { noBody: true });
    const out = await checkHeaderReflections(request("j4.test"), baseline, sdk);
    expect(out.map((f) => f.context)).toEqual(["Response Splitting (CRLF, headers only)"]);
  });

  test("Extended probes off: a plain header reflection, no ladder", async () => {
    ConfigStore.setExtendedProbes(false);
    const { sdk, baseline, sent } = server((v) => v);
    const [f] = await checkHeaderReflections(request("k.test"), baseline, sdk);
    expect(f!.context).toBe("Response Header");
    expect(sent).toHaveLength(1);
  });
});

describe("scoring and report", () => {
  test("headers only is high, a body split critical", () => {
    const sev = (context: string) =>
      classifySeverity({ confirmed: true, context, allowedChars: ["%0A"] });
    expect(sev("Response Splitting (CRLF)")).toBe("critical");
    expect(sev("Response Splitting (CRLF, headers only)")).toBe("high");
  });

  test("the report payload uses the working variant", () => {
    const out = generateReport({
      name: "q",
      matches: [[0, 0]],
      context: "Response Splitting (CRLF, headers only)",
      severity: "high",
      confirmed: true,
      source: "URL",
      aggressive: ["%0A"],
      headers: ["X-Custom"],
    } as any);
    expect(out).toContain("Response Splitting (CRLF, headers only)");
    expect(out).toContain("CRLF injection via `%0A`: headers can be added");
    expect(out).toContain("Test: `%0ASet-Cookie: injected=1`");
  });
});
