import { dispositionPosition, responseHeaderGadget } from "#analysis/responseHeaders";
import { applyBodyContext } from "#analysis/contentType";
import { classifySeverity } from "#analysis/scoring";
import { gadgetFor } from "#analysis/gadgets";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { generateReport } from "#analysis/reporting";
import { testEngine } from "#fakes/engine";
import type { RequestParameter } from "#core/types";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk } from "#fakes/caido";

beforeAll(() => {
  testEngine.setOptions({ extendedProbes: false });
});
afterAll(() => {
  testEngine.setOptions({ extendedProbes: true });
});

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
  function sev(headers: string[], chars: string[] = []) {
    return classifySeverity({
      confirmed: true,
      context: "Response Header",
      allowedChars: chars,
      header: true,
      headerNames: headers,
    });
  }

  test("Link is medium when <, > or , survive, else low", () => {
    expect(sev(["Link"], [","])).toBe("medium");
    expect(sev(["Link"], [";", "="])).toBe("low");
  });

  test("reporting endpoints are medium", () => {
    expect(sev(["Reporting-Endpoints"])).toBe("medium");
    expect(sev(["Report-To"])).toBe("medium");
    expect(sev(["NEL"])).toBe("medium");
  });

  test("a report-only CSP is medium when ; or , survive, else low", () => {
    expect(sev(["Content-Security-Policy-Report-Only"], [";"])).toBe("medium");
    expect(sev(["Content-Security-Policy-Report-Only"], [","])).toBe("medium");
    expect(sev(["Content-Security-Policy-Report-Only"], ["'", " "])).toBe("low");
  });

  test("a disposition type is a gadget, a filename an rfd gadget", () => {
    function low(context: string) {
      return {
        name: "q",
        matches: [[0, 0]] satisfies Array<[number, number]>,
        context,
        confirmed: true,
        severity: "low" as const,
      };
    }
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
    [["No-Vary-Search"], "cache-control"],
    [["Content-Security-Policy-Report-Only"], "csp-report-only"],
    [["Connection-Allowlist"], "connection-allowlist"],
    [["Connection-Allowlist-Report-Only"], "connection-allowlist"],
    [["Content-Encoding"], "content-encoding"],
    [["Referrer-Policy"], "referrer-policy"],
    [["X-Content-Type-Options"], "nosniff-control"],
    [["Speculation-Rules"], "speculation-rules"],
    [["Access-Control-Allow-Headers", "Access-Control-Allow-Origin"], "cors-allow-list"],
    [["Access-Control-Allow-Headers"], undefined],
    [["X-Custom"], undefined],
  ])("%j", (headers, expected) => {
    expect(responseHeaderGadget(headers)).toBe(expected);
  });

  test("a low Response Header finding gets its header's gadget", () => {
    const reflection = {
      name: "q",
      matches: [[0, 0]] satisfies Array<[number, number]>,
      context: "Response Header",
      confirmed: true,
      severity: "low" as const,
      headers: ["Vary"],
    };
    expect(gadgetFor(reflection)).toBe("cache-control");
  });
});

describe("Content-Disposition through checkHeaderReflections", () => {
  function server(header: (v: string) => string) {
    function respond(value: string) {
      return fakeResponse({
        headers: { "Content-Type": "text/html", "Content-Disposition": header(value) },
        body: "<html></html>",
      });
    }
    const sdk = fakeScanSdk((spec) => {
      const value = decodeURIComponent(/q=([^&]*)/.exec(spec.getQuery())?.[1] ?? "");
      return Promise.resolve(fakeExchange(respond(value)));
    });
    return { sdk, baseline: respond("report1") };
  }
  function request(host: string) {
    return fakeRequest({ url: `http://${host}/p?q=report1` });
  }

  test("a filename is an rfd gadget", async () => {
    const { sdk, baseline } = server((value) => `attachment; filename="${value}.csv"`);
    const [finding] = await checkHeaderReflections(request("cd1.test"), baseline, sdk);
    expect(finding?.context).toBe("Content-Disposition Control (filename)");
    expect(finding && gadgetFor(finding)).toBe("rfd");
  });

  test("the type is a content-disposition gadget", async () => {
    const { sdk, baseline } = server((value) => `${value}; filename="x.txt"`);
    const [finding] = await checkHeaderReflections(request("cd2.test"), baseline, sdk);
    expect(finding?.context).toBe("Content-Disposition Control (type)");
  });
});

describe("applyBodyContext for Content-Disposition", () => {
  function header(context: string) {
    return {
      name: "q",
      source: "URL" as const,
      matches: [[0, 0]] satisfies Array<[number, number]>,
      context,
      confirmed: true,
      severity: "low" as const,
    };
  }
  function body(chars: string[]) {
    return {
      name: "b",
      matches: [[1, 2]] satisfies Array<[number, number]>,
      context: "html",
      confirmed: true,
      severity: "high" as const,
      aggressive: chars,
    };
  }
  function param(key: string): RequestParameter {
    return {
      key,
      value: "v",
      source: "URL",
      method: "GET",
      code: 200,
    };
  }
  const sdk = fakeScanSdk(() => Promise.reject(new Error("no probe expected")));
  const request = fakeRequest();

  test("type control with a body reflection delivering < is high", async () => {
    const [finding] = await applyBodyContext(
      sdk,
      request,
      [header("Content-Disposition Control (type)")],
      { header: [param("q")], body: [param("b")] },
      [body(["<", ">"])],
    );
    expect(finding?.context).toBe("Content-Disposition Control (type, body markup)");
    expect(finding?.severity).toBe("high");
  });

  test("a filename with any body echo is medium", async () => {
    const [finding] = await applyBodyContext(
      sdk,
      request,
      [header("Content-Disposition Control (filename)")],
      { header: [param("q")], body: [param("q")] },
      [],
    );
    expect(finding?.context).toBe("Content-Disposition Control (filename, body reflection)");
    expect(finding?.severity).toBe("medium");
  });

  test("a filename with nothing in the body stays a gadget", async () => {
    const [finding] = await applyBodyContext(
      sdk,
      request,
      [header("Content-Disposition Control (filename)")],
      { header: [param("q")], body: [] },
      [],
    );
    expect(finding?.context).toBe("Content-Disposition Control (filename)");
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
    });
    expect(out).toContain("reflected file download");
  });
});
