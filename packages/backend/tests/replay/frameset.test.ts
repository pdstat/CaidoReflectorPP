import { runFixture, type ReplayFixture } from "./replayHarness.js";

// A frameset page frames the target it is given. <frame> has no closing tag, and the parser
// must know it: otherwise the frame swallows the rest of its <frameset> and drops out.

const ENTITIES = {
  '"': "htmlentity",
  "<": "htmlentity",
  ">": "htmlentity",
  "&": "htmlentity",
} as const;

const framePage = (src: (v: string) => string, value: string, escaped: boolean): ReplayFixture => {
  const page = (v: string) =>
    `<html><head><title>Portal</title></head>` +
    `<frameset rows="100%"><frame src="${src(v)}" name="main"></frameset></html>`;
  return {
    name: `frameset-${value}`,
    request: {
      query: `w=${encodeURIComponent(value)}`,
      host: `frames-${escaped}.example`,
      path: "/frame",
    },
    baseline: { code: 200, headers: { "Content-Type": "text/html" }, body: page(value) },
    reflection: {
      source: "URL",
      param: "w",
      bodyTemplate: page("__REFLECT__"),
      ...(escaped ? { escape: { map: ENTITIES } } : {}),
    },
  };
};

describe("a value in a frame's src", () => {
  test("the whole src, entity-encoded: a javascript: URL, critical", async () => {
    const { body } = await runFixture(framePage((v) => v, "https://site.example/home", true));
    expect(body.find((p) => p.name === "w")).toMatchObject({
      confirmed: true,
      severity: "critical",
      context: "JavaScript URI",
    });
  });

  test("after a fixed path, a raw quote: a URL attribute breakout, high", async () => {
    const { body } = await runFixture(framePage((v) => `/view?page=${v}`, "homepage", false));
    expect(body.find((p) => p.name === "w" && /URL Attribute/.test(p.context))).toMatchObject({
      confirmed: true,
      severity: "high",
    });
  });
});
