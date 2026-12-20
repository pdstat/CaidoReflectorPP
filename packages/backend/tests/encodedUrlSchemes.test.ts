import { standardHooks } from "#core/hooks";
import type { AnalyzedReflectedParameter } from "#core/types";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";

function sdk() {
  return { hooks: standardHooks((): void => undefined) };
}

describe("an encoded char in a data: URL", () => {
  function liveIn(html: string): boolean {
    return new ResponseBodyPayloadGenerator(html)
      .detect(sdk(), { context: ["dataUri"] }, "AAAAA", "<", "BBBBB")
      .some((detail) => detail.context === "dataUri");
  }

  test.each([
    ["an entity", `<iframe src="data:text/html,AAAAA&lt;BBBBB"></iframe>`],
    ["a percent escape", `<iframe src="data:text/html,AAAAA%3CBBBBB"></iframe>`],
    [
      "an entity-encoded percent escape",
      `<iframe src="data:text/html,AAAAA&#37;3cBBBBB"></iframe>`,
    ],
    ["an object's data", `<object data="data:text/html,AAAAA%3CBBBBB"></object>`],
  ])("is live as %s", (_name, html) => {
    expect(liveIn(html)).toBe(true);
  });

  test("is not decoded in base64 data", () => {
    expect(liveIn(`<iframe src="data:text/html;base64,AAAAA%3CBBBBB"></iframe>`)).toBe(false);
  });

  test("is not decoded in the media type before the comma", () => {
    expect(liveIn(`<iframe src="data:text/AAAAA%3CBBBBB,x"></iframe>`)).toBe(false);
  });

  test("is not live in a URL with another scheme", () => {
    expect(liveIn(`<iframe src="/frame?a=1,AAAAA%3CBBBBB"></iframe>`)).toBe(false);
  });
});

describe("an entity-encoded javascript: scheme in an SVG URL position", () => {
  function positions(value: string): string[] {
    return [
      `<svg><a><animate attributeName="href" values="${value}MARK1234"/><text>l</text></a></svg>`,
      `<svg><a><set attributeName="href" to="${value}MARK1234"/><text>l</text></a></svg>`,
      `<svg><a xlink:href="${value}MARK1234"><text>l</text></a></svg>`,
    ];
  }

  test.each(["javascript&colon;", "java&#x09;script:", "&#x6a;avascript:", "java&Tab;script:"])(
    "%s runs as javascript:",
    (form) => {
      for (const html of positions(form)) {
        expect(new ResponseBodyPayloadGenerator(html).schemeExecutesAt("MARK1234")).toBe(true);
      }
    },
  );
});

// PHP htmlspecialchars(ENT_QUOTES).
function entities(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
// A server that percent-encodes every char but letters and digits into the URL it builds.
function percent(value: string): string {
  return value.replace(
    /[^A-Za-z0-9]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );
}

const DATA_FRAME = `<html><body><iframe src="data:text/html,__REFLECT__"></iframe></body></html>`;

function found(name: string, escape: EscapeSpec): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.dataurl.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: DATA_FRAME.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: DATA_FRAME, escape },
  }).then((result) => result.body);
}

function charsOf(out: AnalyzedReflectedParameter[]): string[] | undefined {
  return out.find((param) => param.confirmed)?.aggressive;
}

describe("a data: URL in an iframe", () => {
  test("an HTML-escaped < is live", async () => {
    expect(charsOf(await found("dataentity", { custom: entities }))).toContain("<");
  });

  test("a percent-encoded < is live", async () => {
    expect(charsOf(await found("datapct", { custom: percent }))).toContain("<");
  });

  test("a < percent-encoded in lower case is live", async () => {
    expect(
      charsOf(await found("datapctlower", { custom: (value) => percent(value).toLowerCase() })),
    ).toContain("<");
  });

  test("with every probe char percent-encoded and % stripped, nothing is live", async () => {
    const out = await found("datasealed", {
      custom: (value) => percent(value).replace(/%[0-9A-F]{2}/g, ""),
    });
    expect(out.some((param) => param.confirmed)).toBe(false);
  });
});
