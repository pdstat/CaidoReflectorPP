import { runFixture, type EscapeSpec, type ReplayFixture } from "./replay/replayHarness.js";
import { configStore } from "#stores/configStore";

// A short, common value ("test") also occurs where the param never reaches: in a script and
// in a link on the page. Only the probe's marker shows where the value lands; seen on a form
// that re-shows the submitted name HTML-escaped in <input value>. The finding must be the
// one the same page gets without those chance matches.

const htmlEscape: EscapeSpec = {
  map: {
    "<": "htmlentity",
    ">": "htmlentity",
    '"': "htmlentity",
    "'": "htmlentity",
    "&": "htmlentity",
  },
};

function input(value: string) {
  return `<form><input id="name" name="name" value="${value}"></form>`;
}
function withChanceMatches(value: string) {
  return (
    "<html><head><script>var test = 1; window.test();" +
    `</script></head><body><a href="/docs/app-testing/about">docs</a>${input(value)}</body></html>`
  );
}
function plain(value: string) {
  return `<html><body>${input(value)}</body></html>`;
}

let host = 0;
function fixture(page: (v: string) => string, escape: EscapeSpec): ReplayFixture {
  return {
    name: "marker-context",
    request: { host: `h${String(host++)}.marker.example.com`, path: "/create", query: "name=test" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: page("test"),
    },
    reflection: { source: "URL", param: "name", bodyTemplate: page("__REFLECT__"), escape },
  };
}

async function finding(page: (v: string) => string, escape: EscapeSpec) {
  const found = (await runFixture(fixture(page, escape))).body.find(
    (param) => param.name === "name",
  );
  return found && { context: found.context, severity: found.severity };
}

beforeAll(() => {
  configStore.set("logLowFindings", true);
});
afterAll(() => {
  configStore.set("logLowFindings", false);
});

describe("a short value that also occurs where the param never reaches", () => {
  test("escaped in a quoted attribute: no script finding, as on the page without it", async () => {
    const found = await finding(withChanceMatches, htmlEscape);
    expect(found?.context).not.toBe("Script");
    expect(found).toEqual(await finding(plain, htmlEscape));
  });

  test("raw in a quoted attribute: the attribute's quote breakout, as without them", async () => {
    const found = await finding(withChanceMatches, {});
    expect(found).toEqual({ context: 'Tag Attribute (") Value', severity: "high" });
    expect(found).toEqual(await finding(plain, {}));
  });
});
