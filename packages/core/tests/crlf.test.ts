import { runCrlfLadder } from "#analysis/crlf";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { classifySeverity } from "#analysis/scoring";
import { generateReport } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

// A server that writes the q value into "X-Custom: <value>" after `filter`, then parses the
// result as a real client would: each line break starts a new header line, an empty line
// starts the body. `noBody` models a server that drops anything after the headers end.
// `code`, `header` and `headerPrefix` model a redirect that writes the value into Location.
// `type` is the served Content-Type, sent before the reflected header or, with `typeLast`,
// after it; `echo` writes the value into the body as well.
interface ServerOpts {
  noBody?: boolean;
  code?: number;
  header?: string;
  headerPrefix?: string;
  type?: string;
  typeLast?: boolean;
  echo?: (value: string) => string;
}
// Header lines as a client parses them, every value of a repeated header kept in order.
function headerFields(lines: string[], opts: ServerOpts): Record<string, string[]> {
  const typeLine = `Content-Type: ${opts.type ?? "text/html"}`;
  const all = opts.typeLast ? [...lines, typeLine] : [typeLine, ...lines];
  const headers: Record<string, string[]> = {};
  for (const line of all) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const name = line.slice(0, colon).toLowerCase();
      headers[name] = [...(headers[name] ?? []), line.slice(colon + 1).trim()];
    }
  }
  return headers;
}

function server(filter: (v: string) => string, opts: ServerOpts = {}) {
  const sent: string[] = [];
  function respond(value: string) {
    const head = `${opts.header ?? "X-Custom"}: ${opts.headerPrefix ?? ""}`;
    const lines = `${head}${filter(value)}`.split(/\r\n|\n|\r/);
    const end = lines.indexOf("");
    const headers = headerFields(end === -1 ? lines : lines.slice(0, end), opts);
    let body = opts.echo ? `{"q":"${opts.echo(value)}"}` : "<html><body>static</body></html>";
    if (end !== -1 && !opts.noBody) {
      body = lines.slice(end + 1).join("\n") + body;
    }
    return fakeResponse({ code: opts.code ?? 200, headers, body });
  }
  const sdk = fakeScanSdk((spec) => {
    const raw = /(?:^|&)q=([^&]*)/.exec(spec.getQuery())?.[1] ?? "";
    const value = decodeURIComponent(raw);
    sent.push(value);
    return Promise.resolve(fakeExchange(respond(value)));
  });
  return { sdk, sent, baseline: respond("refval123") };
}

function request(host: string) {
  return fakeRequest({ url: `http://${host}/p?q=refval123` });
}

const param: RequestParameter = {
  key: "q",
  value: "refval123",
  source: "URL",
  method: "GET",
  code: 200,
};
function stripRaw(value: string) {
  return value.replace(/[\r\n]/g, "");
}

function first(findings: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter {
  const [finding] = findings;
  if (finding === undefined) {
    throw new Error("expected a finding");
  }
  return finding;
}

describe("runCrlfLadder", () => {
  test("a raw CRLF that reaches the body is a full split via %0D%0A", async () => {
    const { sdk } = server((value) => value);
    expect(await runCrlfLadder(sdk, request("a.test"), param)).toEqual({
      variant: { decoded: "\r\n", label: "%0D%0A" },
      body: true,
    });
  });

  test("a server stripping CRLF pairs but not a lone LF is caught by %0A", async () => {
    const { sdk } = server((value) => value.replace(/\r\n/g, ""));
    expect((await runCrlfLadder(sdk, request("b.test"), param))?.variant.label).toBe("%0A");
  });

  test("low-byte truncation of U+560D U+560A", async () => {
    function truncate(value: string) {
      return Array.from(stripRaw(value))
        .map((char) => String.fromCharCode(char.charCodeAt(0) & 0xff))
        .join("");
    }
    const { sdk } = server(truncate);
    expect((await runCrlfLadder(sdk, request("c.test"), param))?.variant.label).toBe(
      "%E5%98%8D%E5%98%8A",
    );
  });

  test("a server decoding twice is caught by %250D%250A", async () => {
    const { sdk } = server((value) =>
      decodeURIComponent(stripRaw(value).replace(/[^\x20-\x7e]/g, "")),
    );
    expect((await runCrlfLadder(sdk, request("d.test"), param))?.variant.label).toBe("%250D%250A");
  });

  test("a server unescaping \\r\\n is caught by the literal escape", async () => {
    function unescape(value: string) {
      return stripRaw(value)
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/%0D%0A/g, "")
        .replace(/\\r/g, "\r")
        .replace(/\\n/g, "\n");
    }
    const { sdk } = server(unescape);
    expect((await runCrlfLadder(sdk, request("e.test"), param))?.variant.label).toBe("\\r\\n");
  });

  test("headers injected but no body reached", async () => {
    const { sdk } = server((value) => value, { noBody: true });
    expect((await runCrlfLadder(sdk, request("f.test"), param))?.body).toBe(false);
  });

  test("a redirect whose Location keeps its own prefix: the body is never rendered", async () => {
    const { sdk, sent } = server((value) => value, {
      code: 302,
      header: "Location",
      headerPrefix: "https://x.test/?g=",
    });
    expect((await runCrlfLadder(sdk, request("f2.test"), param))?.body).toBe(false);
    expect(sent.some((value) => value.startsWith("\r\n\r\n<b>"))).toBe(true);
  });

  describe("Content-Type override", () => {
    const json = { noBody: true, type: "application/json", echo: (value: string) => value };

    test("a JSON body that echoes the value raw renders as HTML", async () => {
      const { sdk } = server((value) => value, json);
      const result = await runCrlfLadder(sdk, request("ct1.test"), param);
      expect(result?.body).toBe(false);
      expect(result?.isContentTypeOverride).toBe(true);
    });

    test.each<[string, Partial<ServerOpts>]>([
      ["the served type is already HTML", { type: "text/html" }],
      ["the body escapes the markup", { echo: (value) => value.replaceAll("<", "&lt;") }],
      ["the body does not echo the value", { echo: () => "static" }],
      ["the served Content-Type comes after the injected one", { typeLast: true }],
      ["the response is a followed redirect", { code: 302, header: "Location" }],
    ])("no override when %s", async (_name, opts) => {
      const { sdk } = server((value) => value, { ...json, ...opts });
      const result = await runCrlfLadder(sdk, request("ct2.test"), param);
      expect(result?.isContentTypeOverride).toBeUndefined();
    });
  });

  test("a value that opens Location: emptied without the value, the body renders", async () => {
    const { sdk } = server((value) => value, { code: 302, header: "Location" });
    expect((await runCrlfLadder(sdk, request("f3.test"), param))?.body).toBe(true);
  });

  test("a server stripping every form of line break gives nothing, after six probes", async () => {
    function strip(value: string) {
      return stripRaw(value)
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/%0D%0A|\\r|\\n/g, "");
    }
    const { sdk, sent } = server(strip);
    expect(await runCrlfLadder(sdk, request("g.test"), param)).toBeUndefined();
    expect(sent).toHaveLength(6);
  });

  test("a request header source never carries a raw line break", async () => {
    const { sdk, sent } = server((value) => value);
    const header: RequestParameter = { ...param, source: "Header" };
    await runCrlfLadder(sdk, request("h.test"), header);
    expect(sent.every((value) => !/[\r\n]/.test(value))).toBe(true);
  });
});

describe("checkHeaderReflections with CRLF", () => {
  afterEach(() => {
    testEngine.setOptions({ extendedProbes: true });
  });

  test("a split that reaches the body is critical Response Splitting", async () => {
    const { sdk, baseline } = server((value) => value);
    const finding = first(await checkHeaderReflections(request("i.test"), baseline, sdk));
    expect(finding.context).toBe("Response Splitting (CRLF)");
    expect(finding.severity).toBe("critical");
    expect(finding.aggressive).toEqual(["%0D%0A"]);
  });

  test("headers-only injection is high", async () => {
    const { sdk, baseline } = server((value) => value, { noBody: true });
    const finding = first(await checkHeaderReflections(request("j.test"), baseline, sdk));
    expect(finding.context).toBe("Response Splitting (CRLF, headers only)");
    expect(finding.severity).toBe("high");
  });

  test("a split inside a redirect is high, headers only", async () => {
    const { sdk, baseline } = server((value) => value, {
      code: 302,
      header: "Location",
      headerPrefix: "https://x.test/?g=",
    });
    const finding = first(await checkHeaderReflections(request("j2.test"), baseline, sdk));
    expect(finding.context).toBe("Response Splitting (CRLF, headers only)");
    expect(finding.severity).toBe("high");
    expect(generateReport(finding)).toContain("or the response redirects");
  });

  test("a value that is the whole Location also reports the open redirect", async () => {
    const { sdk, baseline } = server((value) => value, { code: 302, header: "Location" });
    const out = await checkHeaderReflections(request("j3.test"), baseline, sdk);
    expect(
      out.map((finding) => [finding.context, finding.severity, finding.redirectPosition]),
    ).toEqual([
      ["Response Splitting (CRLF)", "critical", undefined],
      ["Response Header", "high", "full-url"],
    ]);
  });

  test("a split in a plain header is one finding: the splitting says it all", async () => {
    const { sdk, baseline } = server((value) => value, { noBody: true });
    const out = await checkHeaderReflections(request("j4.test"), baseline, sdk);
    expect(out.map((finding) => finding.context)).toEqual([
      "Response Splitting (CRLF, headers only)",
    ]);
  });

  test("a headers-only split whose JSON body echoes the value is critical", async () => {
    const { sdk, baseline } = server((value) => value, {
      noBody: true,
      type: "application/json",
      echo: (value) => value,
    });
    const finding = first(await checkHeaderReflections(request("j5.test"), baseline, sdk));
    expect(finding.context).toBe("Response Splitting (CRLF, Content-Type override)");
    expect(finding.severity).toBe("critical");
    const report = generateReport(finding);
    expect(report).toContain("Chrome uses the last Content-Type");
    expect(report).toContain("Test: `<img src=x onerror=alert(1)>%0D%0AContent-Type: text/html`");
  });

  test("Extended probes off: a plain header reflection, no ladder", async () => {
    testEngine.setOptions({ extendedProbes: false });
    const { sdk, baseline, sent } = server((value) => value);
    const finding = first(await checkHeaderReflections(request("k.test"), baseline, sdk));
    expect(finding.context).toBe("Response Header");
    expect(sent).toHaveLength(1);
  });
});

describe("scoring and report", () => {
  test("headers only is high, a body split critical", () => {
    function sev(context: string) {
      return classifySeverity({ confirmed: true, context, allowedChars: ["%0A"] });
    }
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
    });
    expect(out).toContain("Response Splitting (CRLF, headers only)");
    expect(out).toContain("CRLF injection via `%0A`: headers can be added");
    expect(out).toContain("Test: `%0ASet-Cookie: injected=1`");
  });
});
