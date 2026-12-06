import { runFixture, type ReplayFixture } from "./replayHarness.ts";
import { ConfigStore } from "../../src/stores/configStore.js";

// Step 8 of docs/reflection-gap-plan.md: a Referer carries only what a browser leaves raw in a
// URL, so the body scan chooses the finding from those chars alone.
function refererFixture(name: string, template: string): ReplayFixture {
  return {
    name,
    request: { host: `${name}.step8.example.com`, path: "/p", headers: { Referer: "https://ex.com/refval123" } },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "https://ex.com/refval123"),
    },
    reflection: { source: "Header", param: "Referer", bodyTemplate: template, escape: { default: "raw" } },
  };
}

async function referer(f: ReplayFixture) {
  const { body } = await runFixture(f);
  return body.find((p) => p.name === "header:Referer");
}

afterEach(() => ConfigStore.setCheckRequestHeaderReflections(true));

describe("Referer sources", () => {
  test("a quote that never arrives does not outrank host control of a link", async () => {
    const f = await referer(refererFixture("href", `<html><body><a href="__REFLECT__">back</a></body></html>`));
    expect(f?.confirmed).toBe(true);
    expect(f!.context).toBe("URL Host Control (link)");
    expect(f!.severity).toBe("medium");
  });

  test("no javascript: scheme is tried for a Referer", async () => {
    const f = await referer(refererFixture("js", `<html><body><a href="__REFLECT__">back</a></body></html>`));
    expect(f!.context).not.toMatch(/JavaScript URI/);
  });

  test("< never arrives, so HTML text with only a Referer is low", async () => {
    const f = await referer(refererFixture("text", `<html><body><p>From __REFLECT__</p></body></html>`));
    expect(f!.aggressive ?? []).not.toContain("<");
    expect(f!.severity).toBe("low");
  });
});
