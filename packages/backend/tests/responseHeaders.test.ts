import { dispositionPosition, responseHeaderGadget } from "../src/analysis/responseHeaders.js";
import { applyBodyContext } from "../src/analysis/contentType.js";
import { classifySeverity } from "../src/analysis/scoring.js";
import { gadgetFor } from "../src/analysis/gadgets.js";
import { checkHeaderReflections } from "../src/analysis/headerReflection.js";
import { generateReport } from "../src/analysis/reporting.js";
import { ConfigStore } from "../src/stores/configStore.js";

beforeAll(() => ConfigStore.setExtendedProbes(false));
afterAll(() => ConfigStore.setExtendedProbes(true));

describe("dispositionPosition", () => {
  test.each([
    ["inline", "inline", "type"],
    ['attachment; filename="report.csv"', "report.csv", "filename"],
    ["attachment; filename*=UTF-8''report.csv", "report.csv", "filename"],
    ["attachment; name=abc123", "abc123", undefined],
    ["attachment", "zzz", undefined],
  ])("%s with %s", (header, value, expected) => {
    expect(dispositionPosition(header, value)).toBe(expected);
  });
});

describe("response header severities", () => {
  const sev = (headers: string[], chars: string[] = []) =>
    classifySeverity({
      confirmed: true,
      context: "Response Header",
      allowedChars: chars,
      header: true,
      headerNames: headers,
    });

  test("Link is medium when <, > or , survive, else low", () => {
    expect(sev(["Link"], [","])).toBe("medium");
    expect(sev(["Link"], [";", "="])).toBe("low");
  });

  test("reporting endpoints are medium", () => {
    expect(sev(["Reporting-Endpoints"])).toBe("medium");
    expect(sev(["Report-To"])).toBe("medium");
    expect(sev(["NEL"])).toBe("medium");
  });

  test("a disposition type is a gadget, a filename an rfd gadget", () => {
    const low = (context: string) => ({
      name: "q",
      matches: [[0, 0]] as Array<[number, number]>,
      context,
      confirmed: true,
      severity: "low" as const,
    });
    expect(gadgetFor(low("Content-Disposition Control (type)"))).toBe("content-disposition");
    expect(gadgetFor(low("Content-Disposition Control (filename)"))).toBe("rfd");
  });
});

describe("responseHeaderGadget", () => {
  test.each([
    [["Service-Worker-Allowed"], "sw-scope"],
    [["X-Frame-Options"], "isolation-weaken"],
    [["Permissions-Policy"], "isolation-weaken"],
    [["Clear-Site-Data"], "clear-site-data"],
    [["Vary"], "cache-control"],
    [["X-SourceMap"], "sourcemap"],
    [["Timing-Allow-Origin"], "timing-allow-origin"],
    [["Link"], "link-header"],
    [["Access-Control-Allow-Headers", "Access-Control-Allow-Origin"], "cors-allow-list"],
    [["Access-Control-Allow-Headers"], undefined],
    [["X-Custom"], undefined],
  ])("%j", (headers, expected) => {
    expect(responseHeaderGadget(headers)).toBe(expected);
  });

  test("a low Response Header finding gets its header's gadget", () => {
    const p = {
      name: "q",
      matches: [[0, 0]] as Array<[number, number]>,
      context: "Response Header",
      confirmed: true,
      severity: "low" as const,
      headers: ["Vary"],
    };
    expect(gadgetFor(p)).toBe("cache-control");
  });
});

describe("Content-Disposition through checkHeaderReflections", () => {
  function server(header: (v: string) => string) {
    const respond = (v: string) => {
      const headers = { "Content-Type": "text/html", "Content-Disposition": header(v) };
      return {
        getCode: () => 200,
        getHeaders: () => headers,
        getHeader: (n: string) =>
          n.toLowerCase() === "content-disposition" ? [headers["Content-Disposition"]] : undefined,
        getBody: () => ({ toText: () => "<html></html>" }),
      };
    };
    const sdk = {
      console: { log: () => {} },
      requests: {
        send: async (spec: any) => ({
          response: respond(decodeURIComponent(/q=([^&]*)/.exec(spec.getQuery())?.[1] ?? "")),
        }),
      },
    };
    return { sdk, baseline: respond("report1") };
  }
  const request = (host: string) => ({
    toSpec: () => {
      let query = "q=report1";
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
  });

  test("a filename is an rfd gadget", async () => {
    const { sdk, baseline } = server((v) => `attachment; filename="${v}.csv"`);
    const [f] = await checkHeaderReflections(request("cd1.test"), baseline, sdk);
    expect(f!.context).toBe("Content-Disposition Control (filename)");
    expect(gadgetFor(f!)).toBe("rfd");
  });

  test("the type is a content-disposition gadget", async () => {
    const { sdk, baseline } = server((v) => `${v}; filename="x.txt"`);
    const [f] = await checkHeaderReflections(request("cd2.test"), baseline, sdk);
    expect(f!.context).toBe("Content-Disposition Control (type)");
  });
});

describe("applyBodyContext for Content-Disposition", () => {
  const header = (context: string) => ({
    name: "q",
    source: "URL" as const,
    matches: [[0, 0]] as Array<[number, number]>,
    context,
    confirmed: true,
    severity: "low" as const,
  });
  const body = (chars: string[]) => ({
    name: "b",
    matches: [[1, 2]] as Array<[number, number]>,
    context: "html",
    confirmed: true,
    severity: "high" as const,
    aggressive: chars,
  });
  const p = (key: string) => ({ key, value: "v", source: "URL", method: "GET", code: 200 }) as any;
  const sdk = {
    console: { log: () => {} },
    requests: {
      send: async () => {
        throw new Error("no probe expected");
      },
    },
  };

  test("type control with a body reflection delivering < is high", async () => {
    const [h] = await applyBodyContext(
      sdk,
      {},
      [header("Content-Disposition Control (type)")],
      { header: [p("q")], body: [p("b")] },
      [body(["<", ">"])],
    );
    expect(h!.context).toBe("Content-Disposition Control (type, body markup)");
    expect(h!.severity).toBe("high");
  });

  test("a filename with any body echo is medium", async () => {
    const [h] = await applyBodyContext(
      sdk,
      {},
      [header("Content-Disposition Control (filename)")],
      { header: [p("q")], body: [p("q")] },
      [],
    );
    expect(h!.context).toBe("Content-Disposition Control (filename, body reflection)");
    expect(h!.severity).toBe("medium");
  });

  test("a filename with nothing in the body stays a gadget", async () => {
    const [h] = await applyBodyContext(
      sdk,
      {},
      [header("Content-Disposition Control (filename)")],
      { header: [p("q")], body: [] },
      [],
    );
    expect(h!.context).toBe("Content-Disposition Control (filename)");
  });

  test("the report explains a filename with a body echo", () => {
    const out = generateReport({
      name: "q",
      matches: [[0, 0]],
      context: "Content-Disposition Control (filename, body reflection)",
      severity: "medium",
      confirmed: true,
      source: "URL",
      headers: ["Content-Disposition"],
    } as any);
    expect(out).toContain("reflected file download");
  });
});
