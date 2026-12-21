import { resolveBestContext } from "#analysis/bodyReflection/contextResolution";

const ATTRIBUTE_BODY = `<a title="REF">x</a>`;
const ATTRIBUTE_MATCHES: Array<[number, number]> = [[10, 13]];

function labelFor(context: string[]): string {
  return resolveBestContext(ATTRIBUTE_MATCHES, ATTRIBUTE_BODY, undefined, { context });
}

describe("resolveBestContext labels the generator's flags", () => {
  test("the baseline label stands where the generator found no flag", () => {
    expect(labelFor([])).toBe('Tag Attribute (") Value');
    expect(labelFor(["unknownFlag"])).toBe(labelFor([]));
  });

  test.each([
    ["eventHandler", "Event Handler Attribute"],
    ["domClobber", "DOM Clobbering (id/name)"],
    ["attributeEscaped", "Tag Attribute (encoded)"],
    ["html", "HTML"],
  ])("%s alone is labelled %s", (flag, label) => {
    expect(labelFor([flag])).toBe(label);
  });

  test("an event handler outranks a tag name, which outranks DOM clobbering", () => {
    expect(labelFor(["tagName", "eventHandler"])).toBe("Event Handler Attribute");
    expect(labelFor(["domClobber", "tagName"])).toBe("Tag Name");
  });

  test("DOM clobbering outranks an encoded attribute, which outranks HTML text", () => {
    expect(labelFor(["attributeEscaped", "domClobber"])).toBe("DOM Clobbering (id/name)");
    expect(labelFor(["html", "attributeEscaped"])).toBe("Tag Attribute (encoded)");
  });

  test("a quoted URL attribute names its enclosing quote", () => {
    expect(labelFor(["urlAttrInQuote", "attrInDQuote"])).toBe('URL Attribute (")');
    expect(labelFor(["urlAttrInQuote", "attrInSQuote"])).toBe("URL Attribute (')");
    expect(labelFor(["urlAttrInQuote"])).toBe("URL Attribute (quoted)");
  });

  test("a meta refresh URL names a known quote and omits an unknown one", () => {
    expect(labelFor(["metaRefresh", "attrInDQuote"])).toBe('Meta Refresh URL (")');
    expect(labelFor(["metaRefresh"])).toBe("Meta Refresh URL");
  });
});
