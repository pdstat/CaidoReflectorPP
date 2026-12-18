import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";
import { configStore } from "#stores/configStore";

// A value in a quoted attribute of markup a script string hands to innerHTML: the
// attribute's quote arriving at runtime breaks out of that attribute.
function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.sinkattr.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((r) => r.body);
}

const entities: EscapeSpec = {
  map: { "<": "htmlentity", ">": "htmlentity", '"': "htmlentity", "&": "htmlentity" },
};
const page = (attr: string): string =>
  `<div id=d></div><script>document.getElementById('d').innerHTML = ` +
  `"<a href=${attr}/u/__REFLECT__${attr}>x</a>";</script>`;
const confirmed = (out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined =>
  out.find((p) => p.confirmed);

describe("script string into innerHTML, inside an attribute", () => {
  beforeAll(() => configStore.set("extendedProbes", true));

  test("a raw ' ends the single-quoted attribute: high", async () => {
    const f = confirmed(await found("sq", page("'"), entities));
    expect(f?.context).toBe("Script String into HTML Sink (innerHTML, quoted)");
    expect(f?.severity).toBe("high");
    expect(f?.aggressive).toEqual(["'"]);
  });

  test("the attribute's quote escaped too: still a low gadget", async () => {
    const both: EscapeSpec = { map: { ...entities.map, "'": "htmlentity" } };
    const f = confirmed(await found("sqesc", page("'"), both));
    expect(f?.severity).toBe("low");
  });
});
