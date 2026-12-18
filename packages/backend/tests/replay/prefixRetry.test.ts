import { runFixture, type ReplayFixture } from "./replayHarness.js";

// Servers that take only values of their own shape. A probe that replaces the value gets the
// fallback page; kept after the value, the same probe reflects as any value does.

const EMAIL = /^[^\s@"'<>]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/i;
const entities = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const emailForm = (value: string) =>
  `<html><body><form><input name="email" value="${EMAIL.test(value) ? value : ""}"></form></body></html>`;

// The search box echoes the value encoded; the raw refine link shows only while it finds results.
const searchPage = (value: string) =>
  `<html><body><input name="q" value="${entities(value)}">` +
  (/^title:\w/.test(value)
    ? `<p>Refine: <a href="?q=">${value} and more</a></p>`
    : "<p>None.</p>") +
  "</body></html>";

// Matchers are typed any; held as unknown they go into toMatchObject without an unsafe assignment.
const ANY_STRING: unknown = expect.any(String);
const ATTRIBUTE_CONTEXT: unknown = expect.stringMatching(/Attribute/);

const fixture = (name: string, value: string, page: (v: string) => string): ReplayFixture => ({
  name,
  request: { query: `q=${encodeURIComponent(value)}`, host: `${name}.example`, path: "/p" },
  baseline: {
    code: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
    body: page(value),
  },
  probeBody: page,
  reflection: { source: "URL", param: "q", bodyTemplate: page("__REFLECT__") },
});

describe("a server that takes only values of its own shape", () => {
  test("an email check: confirmed by probes after the address", async () => {
    const { body } = await runFixture(fixture("email", "bugtest@example.com", emailForm));
    expect(body.find((param) => param.name === "q")).toMatchObject({
      confirmed: true,
      severity: "high",
      probedAfterValue: ANY_STRING,
      context: ATTRIBUTE_CONTEXT,
    });
  });

  test("a search whose raw copy needs results: confirmed in the copy probes lose", async () => {
    const { body } = await runFixture(fixture("search", "title:report", searchPage));
    expect(body.find((param) => param.name === "q")).toMatchObject({
      confirmed: true,
      severity: "high",
      probedAfterValue: ANY_STRING,
    });
  });

  test("a server that reflects any value: no second round, no flag", async () => {
    const page = (value: string) => `<html><body><p>${value}</p></body></html>`;
    const { body } = await runFixture(fixture("plain", "report", page));
    const finding = body.find((param) => param.name === "q");
    expect(finding).toMatchObject({ confirmed: true, severity: "high" });
    expect(finding?.probedAfterValue).toBeUndefined();
  });

  test("a server that refuses every probe, after the value too: nothing", async () => {
    const page = (value: string) =>
      `<html><body><p>${value === "report" ? value : ""}</p></body></html>`;
    const { body } = await runFixture(fixture("exact", "report", page));
    expect(body.find((param) => param.name === "q" && param.confirmed)).toBeUndefined();
  });
});
