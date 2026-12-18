import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";

// Step 1 of docs/reflection-gap-plan.md: script data blocks, extra rawtext elements and
// tag/attribute name positions, driven end-to-end through the real detection code.
function fixture(
  name: string,
  template: string,
  escape: EscapeSpec = { default: "raw" },
): ReplayFixture {
  return {
    name,
    request: { query: "q=refval123", host: `${name}.example.com`, path: "/p" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

// The fixtures declare no charset: the charset finding (step 10b) is not the one under test.
async function finding(replay: ReplayFixture) {
  const { body } = await runFixture(replay);
  return body.find((param) => param.name === "q" && !/charset/i.test(param.context));
}

const DROP_NAME_BREAKOUTS: EscapeSpec = {
  default: "raw",
  map: { " ": "drop", "/": "drop", "\t": "drop", "\n": "drop", ">": "drop", "<": "drop" },
};

describe("script data blocks", () => {
  test("a </script> breakout from a non-JS script type is critical", async () => {
    const found = required(
      await finding(
        fixture(
          "tmpl",
          `<html><body><script type="text/x-template">hi __REFLECT__</script></body></html>`,
        ),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Script Data Block (template)");
    expect(found.severity).toBe("critical");
  });

  test("an escaped </ sequence keeps the data block sealed", async () => {
    const found = required(
      await finding(
        fixture(
          "tmpl-escaped",
          `<html><body><script type="text/plain">__REFLECT__</script></body></html>`,
          { default: "raw", sequences: { "</": "<\\/" } },
        ),
      ),
    );
    expect(found.context).toBe("Script Data Block");
    expect(found.aggressive ?? []).not.toContain("<");
    expect(found.severity).not.toBe("critical");
  });
});

describe("rawtext elements", () => {
  test.each(["noembed", "noframes"])(
    "<%s> content closed by its end tag opens markup (high)",
    async (tag) => {
      const found = required(
        await finding(fixture(tag, `<html><body><${tag}>__REFLECT__</${tag}></body></html>`)),
      );
      expect(found.confirmed).toBe(true);
      expect(found.context).toBe("RAWTEXT/RCDATA Element");
      expect(found.severity).toBe("high");
    },
  );

  test("<plaintext> content cannot be escaped, so it is never a confirmed HTML breakout", async () => {
    // node-html-parser drops <plaintext> and reports its content as flow text; a raw "<"
    // there used to score as a high HTML tag injection.
    const found = await finding(fixture("plaintext", `<html><body><plaintext>__REFLECT__`));
    expect(found?.confirmed ?? false).toBe(false);
  });
});

describe("tag and attribute names", () => {
  test("a value that starts an attribute name injects a handler (high)", async () => {
    const found = required(
      await finding(
        fixture("attr-start", `<html><body><input __REFLECT__ type=text></body></html>`),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Attribute Name");
    expect(found.severity).toBe("high");
  });

  test("a value starting an attribute name needs only '=' (high)", async () => {
    const found = required(
      await finding(
        fixture(
          "attr-start-eq",
          `<html><body><input __REFLECT__ type=text></body></html>`,
          DROP_NAME_BREAKOUTS,
        ),
      ),
    );
    expect(found.aggressive).toContain("=");
    expect(found.severity).toBe("high");
  });

  test("a partial attribute name with separators and '=' is high", async () => {
    const found = required(
      await finding(
        fixture("attr-partial", `<html><body><div data-__REFLECT__="x">hi</div></body></html>`),
      ),
    );
    expect(found.context).toBe("Attribute Name (partial)");
    expect(found.severity).toBe("high");
  });

  test("a partial attribute name with '=' but no separator is low", async () => {
    const found = required(
      await finding(
        fixture(
          "attr-partial-eq",
          `<html><body><div data-__REFLECT__="x">hi</div></body></html>`,
          DROP_NAME_BREAKOUTS,
        ),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Attribute Name (partial)");
    expect(found.severity).toBe("low");
  });

  test("tag name control with separators and '=' is high", async () => {
    const found = required(
      await finding(
        fixture("tag-name", `<html><body><__REFLECT__ class="a">hi</__REFLECT__></body></html>`),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Tag Name");
    expect(found.severity).toBe("high");
  });

  test("letters-only tag name control is confirmed but low", async () => {
    const found = required(
      await finding(
        fixture(
          "tag-name-letters",
          `<html><body><x-__REFLECT__ class="a">hi</x-__REFLECT__></body></html>`,
          { ...DROP_NAME_BREAKOUTS, map: { ...DROP_NAME_BREAKOUTS.map, "=": "drop" } },
        ),
      ),
    );
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Tag Name");
    expect(found.severity).toBe("low");
  });
});
