import { runFixture, type ReplayFixture, required } from "./replayHarness.js";
import { configStore } from "#stores/configStore";

// Step 8 of docs/reflection-gap-plan.md: a Referer carries only what a browser leaves raw in a
// URL, so the body scan chooses the finding from those chars alone.
function refererFixture(name: string, template: string): ReplayFixture {
  return {
    name,
    request: {
      host: `${name}.step8.example.com`,
      path: "/p",
      headers: { Referer: "https://ex.com/refval123" },
    },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "https://ex.com/refval123"),
    },
    reflection: {
      source: "Header",
      param: "Referer",
      bodyTemplate: template,
      escape: { default: "raw" },
    },
  };
}

async function referer(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "header:Referer");
}

afterEach(() => configStore.setCheckRequestHeaderReflections(true));

describe("Referer sources", () => {
  test("a quote that never arrives does not outrank host control of a link", async () => {
    const f = required(
      await referer(
        refererFixture("href", `<html><body><a href="__REFLECT__">back</a></body></html>`),
      ),
    );
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("URL Host Control (link)");
    expect(f.severity).toBe("medium");
  });

  test("no javascript: scheme is tried for a Referer", async () => {
    const f = required(
      await referer(
        refererFixture("js", `<html><body><a href="__REFLECT__">back</a></body></html>`),
      ),
    );
    expect(f.context).not.toMatch(/JavaScript URI/);
  });

  test("' arrives raw, so a single-quoted script string breaks out", async () => {
    const f = required(
      await referer(
        refererFixture("jssq", `<html><body><script>var r = '__REFLECT__';</script></body></html>`),
      ),
    );
    expect(f.confirmed).toBe(true);
    expect(f.context).toBe("Script String (')");
    expect(f.aggressive).toContain("'");
    expect(f.severity).toBe("critical");
  });

  test("' arrives raw, so a single-quoted attribute breaks out", async () => {
    const f = required(
      await referer(
        refererFixture("attrsq", `<html><body><div title='__REFLECT__'>x</div></body></html>`),
      ),
    );
    expect(f.confirmed).toBe(true);
    expect(f.aggressive).toContain("'");
    expect(f.aggressive ?? []).not.toContain('"');
  });

  test("< never arrives, so HTML text with only a Referer is low", async () => {
    const f = required(
      await referer(refererFixture("text", `<html><body><p>From __REFLECT__</p></body></html>`)),
    );
    expect(f.aggressive ?? []).not.toContain("<");
    expect(f.severity).toBe("low");
  });
});
