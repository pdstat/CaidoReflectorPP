import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { testEngine } from "#fakes/engine";
import { generateReport } from "#analysis/reporting";

// Host control in the middle of a URL, scored from the baseline with no request of its own,
// and the `//marker.invalid/?` probe, sent only with Extended probes (Q4).
const ENCODED: EscapeSpec = {
  map: { '"': "htmlentity", "'": "htmlentity", "<": "htmlentity", ">": "htmlentity" },
};
function page(inner: string) {
  return `<html><head></head><body>${inner}</body></html>`;
}

function fixture(
  name: string,
  template: string,
  sent: string[] = [],
  escape = ENCODED,
): ReplayFixture {
  return {
    name,
    request: { query: "q=refval123", host: `${name}.midurl.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: {
      source: "URL",
      param: "q",
      bodyTemplate: template,
      escape: {
        ...escape,
        custom: (value) => {
          sent.push(value);
          return escape.custom ? escape.custom(value) : value;
        },
      },
    },
  };
}

async function finding(replay: ReplayFixture) {
  return (await runFixture(replay)).body.find((param) => param.name === "q");
}

describe("with Extended probes off", () => {
  beforeAll(() => {
    testEngine.setOptions({ extendedProbes: false });
  });
  afterAll(() => {
    testEngine.setOptions({ extendedProbes: true });
  });

  test.each([
    [
      "protocol-relative",
      `<script src="//__REFLECT__/static/app.js"></script>`,
      "URL Host Control (script source)",
      "critical",
    ],
    [
      "after https://",
      `<script src="https://__REFLECT__/app.js"></script>`,
      "URL Host Control (script source)",
      "critical",
    ],
    [
      "with a port",
      `<script src="https://__REFLECT__:8443/app.js"></script>`,
      "URL Host Control (script source)",
      "critical",
    ],
    ["a link", `<a href="https://__REFLECT__/">home</a>`, "URL Host Control (link)", "medium"],
    [
      "part of the host",
      `<script src="https://__REFLECT__.cdn.example/app.js"></script>`,
      "URL Subdomain Control (script source)",
      "high",
    ],
  ])(
    "a value as the host, %s, is host control from the baseline",
    async (name, inner, context, severity) => {
      const sent: string[] = [];
      const found = await finding(fixture(`off-${name.replace(/\W+/g, "-")}`, page(inner), sent));
      expect(found?.context).toBe(context);
      expect(found?.severity).toBe(severity);
      expect(found?.confirmed).toBe(true);
      expect(sent.some((value) => value.includes(".invalid"))).toBe(false);
    },
  );

  test("a value at the start of a URL needs the probe: no host control", async () => {
    const sent: string[] = [];
    const found = await finding(
      fixture("off-start", page(`<script src="__REFLECT__"></script>`), sent),
    );
    expect(found?.context ?? "").not.toMatch(/^URL (Host|Subdomain)/);
    expect(sent.some((value) => value.includes(".invalid"))).toBe(false);
  });

  test.each([
    ["the path", `<script src="https://cdn.example/__REFLECT__/app.js"></script>`],
    ["the userinfo", `<script src="https://__REFLECT__@cdn.example/app.js"></script>`],
    ["the query", `<script src="//cdn.example/app.js?v=__REFLECT__"></script>`],
  ])("a value in %s is not host control", async (name, inner) => {
    const found = await finding(fixture(`off-${name.replace(/\W+/g, "-")}`, page(inner)));
    expect(found?.context ?? "").not.toMatch(/^URL (Host|Subdomain)/);
  });

  test("the baseline alone is not enough: the probe's marker must come back in the host", async () => {
    const keepsOwnHost: EscapeSpec = {
      ...ENCODED,
      custom: (value) => (value === "refval123" ? value : `cdn.example/${value}`),
    };
    const replay = fixture(
      "off-fixed",
      page(`<script src="//__REFLECT__/app.js"></script>`),
      [],
      keepsOwnHost,
    );
    expect((await finding(replay))?.context ?? "").not.toMatch(/^URL Host/);
  });

  test("the report suggests a host with no dot", async () => {
    const found = required(
      await finding(fixture("off-report", page(`<script src="//__REFLECT__/app.js"></script>`))),
    );
    expect(generateReport(found)).toContain("2130706433");
  });
});

describe("with Extended probes on", () => {
  test("the value at the start of a URL is probed for host control", async () => {
    const sent: string[] = [];
    const found = await finding(
      fixture("on-start", page(`<script src="__REFLECT__"></script>`), sent),
    );
    expect(found?.context).toBe("URL Host Control (script source)");
    expect(sent.some((value) => value.includes(".invalid"))).toBe(true);
  });
});
