import { runFixture, type ReplayFixture } from "./replayHarness.js";

// A value of 2 chars or fewer is swapped for a random one before it is probed (a "2" matches
// too much of any page). The body searched for it must then be the response to that swap.

// A matcher is typed any; held as unknown it goes into toMatchObject without an unsafe assignment.
const URL_ATTRIBUTE_CONTEXT: unknown = expect.stringMatching(/URL Attribute/);

function canonicalPage(value: string): ReplayFixture {
  function page(input: string) {
    return (
      `<html><head><link rel="canonical" href="https://news.example/list?page=${input}"></head>` +
      `<body><p>Page 2 of 12</p><a href="?page=3">next</a></body></html>`
    );
  }
  return {
    name: `short-value-${value}`,
    request: { query: `page=${value}`, host: `short-${value}.example`, path: "/list" },
    baseline: { code: 200, headers: { "Content-Type": "text/html" }, body: page(value) },
    reflection: { source: "URL", param: "page", bodyTemplate: page("__REFLECT__") },
  };
}

describe("a short value", () => {
  test.each(["2", "12"])("page=%s in a quoted href is found and confirmed", async (value) => {
    const { body } = await runFixture(canonicalPage(value));
    expect(body.find((param) => param.name === "page")).toMatchObject({
      confirmed: true,
      severity: "high",
      context: URL_ATTRIBUTE_CONTEXT,
    });
  });

  test("a one-char value in HTML text is found", async () => {
    const fixture: ReplayFixture = {
      name: "short-value-text",
      request: { query: "q=a", host: "short-text.example", path: "/search" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: "<p>Results for a</p>",
      },
      reflection: { source: "URL", param: "q", bodyTemplate: "<p>Results for __REFLECT__</p>" },
    };
    const { body } = await runFixture(fixture);
    expect(body.find((param) => param.name === "q")).toMatchObject({
      confirmed: true,
      severity: "high",
    });
  });
});
