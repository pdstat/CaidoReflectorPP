import { runFixture, type ReplayFixture } from "./replayHarness.js";

// A frameset page frames the target it is given. <frame> has no closing tag, and the parser
// must know it: otherwise the frame swallows the rest of its <frameset> and drops out.

const ENTITIES = {
  '"': "htmlentity",
  "<": "htmlentity",
  ">": "htmlentity",
  "&": "htmlentity",
} as const;

function framePage(src: (v: string) => string, value: string, isEscaped: boolean): ReplayFixture {
  function page(input: string) {
    return (
      `<html><head><title>Portal</title></head>` +
      `<frameset rows="100%"><frame src="${src(input)}" name="main"></frameset></html>`
    );
  }
  return {
    name: `frameset-${value}`,
    request: {
      query: `w=${encodeURIComponent(value)}`,
      host: `frames-${String(isEscaped)}.example`,
      path: "/frame",
    },
    baseline: { code: 200, headers: { "Content-Type": "text/html" }, body: page(value) },
    reflection: {
      source: "URL",
      param: "w",
      bodyTemplate: page("__REFLECT__"),
      ...(isEscaped ? { escape: { map: ENTITIES } } : {}),
    },
  };
}

describe("a value in a frame's src", () => {
  test("the whole src, entity-encoded: a javascript: URL, critical", async () => {
    const { body } = await runFixture(
      framePage((value) => value, "https://site.example/home", true),
    );
    expect(body.find((param) => param.name === "w")).toMatchObject({
      confirmed: true,
      severity: "critical",
      context: "JavaScript URI",
    });
  });

  test("after a fixed path, a raw quote: a URL attribute breakout, high", async () => {
    const { body } = await runFixture(
      framePage((value) => `/view?page=${value}`, "homepage", false),
    );
    expect(
      body.find((param) => param.name === "w" && /URL Attribute/.test(param.context)),
    ).toMatchObject({
      confirmed: true,
      severity: "high",
    });
  });
});
