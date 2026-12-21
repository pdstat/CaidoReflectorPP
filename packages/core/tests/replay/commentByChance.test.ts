import { runFixture, type ReplayFixture } from "./replayHarness.js";

// The value reflects in one JSON-escaped script string ('"' and '\' backslash-escaped, "</" as
// \u003c/), and the page holds it elsewhere by chance, in a comment. Chars that arrive in the
// script string break out of no comment.
function page(reflected: string) {
  return `<html><head><script>
var config = {"widget":"offer","offerType":"${reflected}","mode":"inline"};
</script></head><body>
<!-- complete-purchase-button-component -->
<div class="purchase-button">Buy</div>
</body></html>`;
}

function fixture(name: string, template: string): ReplayFixture {
  return {
    name,
    request: { query: "offerType=purchase", host: `${name}.example`, path: "/offer/show" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace("__REFLECT__", "purchase"),
    },
    reflection: {
      source: "URL",
      param: "offerType",
      bodyTemplate: template,
      escape: { map: { '"': "backslash", "\\": "backslash" }, sequences: { "</": "\\u003c/" } },
    },
  };
}

describe("a value that a comment holds only by chance", () => {
  test("is reported in the script string it reflects in, not as a comment breakout", async () => {
    const { body } = await runFixture(fixture("comment-by-chance", page("__REFLECT__")));
    const param = body.find((reflected) => reflected.name === "offerType");
    expect(param?.context).toMatch(/^Script String/);
    expect(param?.severity).not.toMatch(/high|critical/);
  });

  test("a value that does reflect in a comment is still a comment reflection", async () => {
    const template = page("x").replace("complete-purchase-button-component", "__REFLECT__");
    const { body } = await runFixture({
      ...fixture("comment-real", template),
      reflection: { source: "URL", param: "offerType", bodyTemplate: template },
    });
    expect(body.find((param) => param.name === "offerType")).toMatchObject({
      context: "HTML Comment",
      confirmed: true,
    });
  });
});
