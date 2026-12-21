import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";
import { testEngine } from "#fakes/engine";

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
  }).then((response) => response.body);
}

const entities: EscapeSpec = {
  map: { "<": "htmlentity", ">": "htmlentity", '"': "htmlentity", "&": "htmlentity" },
};
function page(attr: string): string {
  return (
    `<div id=d></div><script>document.getElementById('d').innerHTML = ` +
    `"<a href=${attr}/u/__REFLECT__${attr}>x</a>";</script>`
  );
}
function confirmed(out: AnalyzedReflectedParameter[]): AnalyzedReflectedParameter | undefined {
  return out.find((param) => param.confirmed);
}

describe("script string into innerHTML, inside an attribute", () => {
  beforeAll(() => {
    testEngine.setOptions({ extendedProbes: true });
  });

  test("a raw ' ends the single-quoted attribute: high", async () => {
    const finding = confirmed(await found("sq", page("'"), entities));
    expect(finding?.context).toBe("Script String into HTML Sink (innerHTML, quoted)");
    expect(finding?.severity).toBe("high");
    expect(finding?.aggressive).toEqual(["'"]);
  });

  test("the attribute's quote escaped too: still a low gadget", async () => {
    const both: EscapeSpec = { map: { ...entities.map, "'": "htmlentity" } };
    const finding = confirmed(await found("sqesc", page("'"), both));
    expect(finding?.severity).toBe("low");
  });
});
