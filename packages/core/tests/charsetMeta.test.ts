import { lacksCharset, loadableAsPage, metaLabel, metaTagAt } from "#analysis/charsetMeta";
import { gadgetFor } from "#analysis/gadgets";
import { generateReport } from "#analysis/reporting";
import type { AnalyzedReflectedParameter } from "#core/types";
import { fakeRequest, fakeResponse } from "#fakes/caido";
import { runFixture, type ReplayFixture, type EscapeSpec } from "./replay/replayHarness.js";

function response(contentType: string) {
  return fakeResponse({ headers: { "Content-Type": contentType } });
}

describe("lacksCharset", () => {
  test.each([
    ["text/html", "<p>x</p>", true],
    ["text/html; charset=utf-8", "<p>x</p>", false],
    ["text/html", '<head><meta charset="utf-8"></head>', false],
    ["text/html", '<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">', false],
    ["text/html", "﻿<p>x</p>", false],
    ["application/json", "{}", false],
  ])("%s %j → %s", (contentType, body, isMissing) => {
    expect(lacksCharset(response(contentType), body)).toBe(isMissing);
  });
});

describe("metaTagAt", () => {
  function offset(body: string, value: string) {
    return metaTagAt(body, value, [[body.indexOf(value), body.indexOf(value) + value.length]]);
  }

  test.each([
    ['<meta charset="VALUE1">', { kind: "charset", reportUri: false }],
    [
      '<meta http-equiv="Content-Type" content="text/html; charset=VALUE1">',
      { kind: "charset", reportUri: false },
    ],
    ['<meta name="referrer" content="VALUE1">', { kind: "referrer", reportUri: false }],
    [
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; report-uri /r?VALUE1">',
      { kind: "csp", reportUri: true },
    ],
    [
      '<meta http-equiv="Content-Security-Policy" content="img-src VALUE1">',
      { kind: "csp", reportUri: false },
    ],
    ['<meta property="og:title" content="VALUE1">', undefined],
    ['<p>VALUE1</p><meta name="referrer" content="origin">', undefined],
  ])("%s", (body, expected) => {
    expect(offset(body, "VALUE1")).toEqual(expected);
  });

  test("a CSP value is a report-uri when ; lets it add the directive", () => {
    expect(metaLabel({ kind: "csp", reportUri: false }, [";"])).toBe("Meta CSP (report-uri)");
    expect(metaLabel({ kind: "csp", reportUri: false }, ["<"])).toBe("Meta CSP");
  });
});

function fixture(
  name: string,
  template: string,
  escape: EscapeSpec,
  contentType = "text/html",
): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step10b.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": contentType },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

const htmlEscape: EscapeSpec = {
  map: { "<": "htmlentity", ">": "htmlentity", '"': "htmlentity", "'": "htmlentity" },
};
function stripControls(value: string) {
  // eslint-disable-next-line no-control-regex -- strips exactly the C0 controls U+0000-U+001F
  return value.replace(/[\u0000-\u001f]/g, "");
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("expected a finding");
  }
  return value;
}

async function body(fixtureCase: ReplayFixture): Promise<AnalyzedReflectedParameter[]> {
  return (await runFixture(fixtureCase)).body;
}

describe("no declared charset (Q13)", () => {
  test("ISO-2022-JP escapes raw in a quoted attribute are high", async () => {
    const found = await body(
      fixture("quoted", '<html><body><input value="__REFLECT__"></body></html>', htmlEscape),
    );
    const finding = found.find((result) => /charset/i.test(result.context));
    expect(finding?.context).toBe("Charset Sniffing (ISO-2022-JP, quoted)");
    expect(finding?.severity).toBe("high");
  });

  test("raw in HTML text they are medium, beside the param's own finding", async () => {
    const found = await body(fixture("text", "<html><body><p>__REFLECT__</p></body></html>", {}));
    expect(found.find((finding) => /charset/i.test(finding.context))?.severity).toBe("medium");
    expect(found.find((finding) => finding.context === "html")?.severity).toBe("high");
  });

  test("stripped escapes leave a no-charset gadget", async () => {
    const found = await body(
      fixture("stripped", '<html><body><input value="__REFLECT__"></body></html>', {
        ...htmlEscape,
        custom: stripControls,
      }),
    );
    const finding = defined(found.find((result) => /charset/i.test(result.context)));
    expect(finding.context).toBe("No Charset Declared");
    expect(gadgetFor(finding)).toBe("no-charset");
    expect(generateReport(finding)).toContain("No charset is declared");
  });

  test("a page with a charset gets no charset finding and no escapes", async () => {
    const sent: string[] = [];
    const fixtureCase = fixture(
      "declared",
      "<html><body><p>__REFLECT__</p></body></html>",
      {
        custom: (value) => {
          sent.push(value);
          return value;
        },
      },
      "text/html; charset=utf-8",
    );
    expect((await body(fixtureCase)).some((finding) => /charset/i.test(finding.context))).toBe(
      false,
    );
    expect(sent.some((value) => value.includes("\u001b"))).toBe(false);
  });

  // fetch and XHR read a page with no charset as UTF-8 (checked in Chromium): only a response
  // a victim's browser loads as a page can be decoded as ISO-2022-JP.
  const quotedPage = '<html><body><input value="__REFLECT__"></body></html>';
  function posted(name: string, contentType: string, sent: string[]): ReplayFixture {
    const recording = {
      ...htmlEscape,
      custom: (value: string) => {
        sent.push(value);
        return value;
      },
    };
    const fixtureCase = fixture(name, quotedPage, recording);
    return { ...fixtureCase, request: { ...fixtureCase.request, method: "POST", contentType } };
  }

  test("a JSON POST never loads as a page: no escapes sent, a no-charset gadget", async () => {
    const sent: string[] = [];
    const found = await body(posted("jsonpost", "application/json", sent));
    const charset = found.filter((finding) => /charset/i.test(finding.context));
    expect(charset.map((finding) => [finding.context, finding.severity])).toEqual([
      ["No Charset Declared", "low"],
    ]);
    expect(sent.some((value) => value.includes("\u001b"))).toBe(false);
  });

  test("a POST a form can send loads as a page: the escapes are still a finding", async () => {
    const sent: string[] = [];
    const found = await body(posted("formpost", "text/plain", sent));
    const finding = found.find((result) => /charset/i.test(result.context));
    expect([finding?.context, finding?.severity]).toEqual([
      "Charset Sniffing (ISO-2022-JP, quoted)",
      "high",
    ]);
  });

  test("the escapes are not reported as reflected chars", async () => {
    const found = await body(fixture("chars", "<html><body><p>__REFLECT__</p></body></html>", {}));
    for (const finding of found) {
      expect(finding.aggressive ?? []).not.toContain("\u001b$B");
    }
  });
});

describe("meta tags (Q22)", () => {
  function head(meta: string) {
    return `<html><head><meta charset="utf-8">${meta}</head><body></body></html>`;
  }

  test("a referrer policy value is a referrer-policy gadget", async () => {
    const [finding] = await body(
      fixture("referrer", head('<meta name="referrer" content="__REFLECT__">'), htmlEscape),
    );
    expect(finding?.context).toBe("Meta Referrer Policy");
    expect(gadgetFor(defined(finding))).toBe("referrer-policy");
  });

  test("a CSP value where ; arrives can add a report-uri: medium", async () => {
    const [finding] = await body(
      fixture(
        "csp",
        head('<meta http-equiv="Content-Security-Policy" content="img-src __REFLECT__">'),
        htmlEscape,
      ),
    );
    expect(finding?.context).toBe("Meta CSP (report-uri)");
    expect(finding?.severity).toBe("medium");
  });

  test("a CSP value with ; stripped is a meta-csp gadget", async () => {
    const [finding] = await body(
      fixture(
        "csp2",
        head('<meta http-equiv="Content-Security-Policy" content="img-src __REFLECT__">'),
        { ...htmlEscape, map: { ...htmlEscape.map, ";": "drop" } },
      ),
    );
    expect(finding?.context).toBe("Meta CSP");
    expect(gadgetFor(defined(finding))).toBe("meta-csp");
  });

  test("a meta charset is a charset-control gadget alone, high with another reflection", async () => {
    const alone = await body(
      fixture(
        "mc1",
        '<html><head><meta charset="__REFLECT__"></head><body></body></html>',
        htmlEscape,
      ),
    );
    expect(alone[0]?.context).toBe("Meta Charset Control");
    expect(gadgetFor(defined(alone[0]))).toBe("charset-control");
    const twice = await body(
      fixture(
        "mc2",
        '<html><head><meta charset="__REFLECT__"></head><body><p>__REFLECT__</p></body></html>',
        htmlEscape,
      ),
    );
    expect(twice[0]?.context).toBe("Meta Charset Control (body reflection)");
    expect(twice[0]?.severity).toBe("high");
  });

  test("a quote that breaks out of the meta keeps the attribute finding", async () => {
    const [finding] = await body(
      fixture("metaxss", head('<meta name="referrer" content="__REFLECT__">'), {}),
    );
    expect(finding?.context).not.toMatch(/^Meta/);
    expect(["high", "critical"]).toContain(finding?.severity);
  });
});

describe("loadableAsPage", () => {
  function request(method: string, contentType?: string) {
    return fakeRequest({ method, headers: contentType ? { "Content-Type": contentType } : {} });
  }

  test.each([
    ["GET", undefined, true],
    ["HEAD", undefined, true],
    ["POST", "application/x-www-form-urlencoded", true],
    ["POST", "multipart/form-data; boundary=x", true],
    ["POST", "text/plain;charset=UTF-8", true],
    ["POST", undefined, true],
    ["POST", "application/json", false],
    ["POST", "application/json; charset=utf-8", false],
    ["PUT", "application/x-www-form-urlencoded", false],
    ["DELETE", undefined, false],
  ])("%s with %s: %s", (method, contentType, isLoadable) => {
    expect(loadableAsPage(request(method, contentType))).toBe(isLoadable);
  });
});
