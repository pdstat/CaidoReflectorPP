import { isLiteralContext, allowedDetectionContextsFor } from "#utils/contexts";

// Default sort order: UTF-16 code units.
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

describe("isLiteralContext", () => {
  const trueCases = [
    "js",
    "attributeInQuote",
    "attribute",
    "html",
    "htmlComment",
    "eventHandler",
    "cssInQuote",
    "css",
  ];
  test.each(trueCases)("%s => true", (label) => {
    expect(isLiteralContext(label)).toBe(true);
  });

  const falseCases = [
    "attributeEscaped",
    "eventHandlerEscaped",
    "jsonScript",
    "", // empty
  ];
  test.each(falseCases)("%s => false", (label) => {
    expect(isLiteralContext(label)).toBe(false);
  });

  test("undefined => false", () => {
    expect(isLiteralContext(undefined)).toBe(false);
  });
});

describe("allowedDetectionContextsFor", () => {
  test("script variants", () => {
    expect(Array.from(allowedDetectionContextsFor("Script").values()).sort(byCodeUnit)).toEqual(
      ["js", "jsInQuote"].sort(byCodeUnit),
    );
    expect(
      Array.from(allowedDetectionContextsFor('script string (")').values()).sort(byCodeUnit),
    ).toEqual(["js", "jsInQuote"].sort(byCodeUnit));
  });

  test("style variants", () => {
    expect(Array.from(allowedDetectionContextsFor("Style").values()).sort(byCodeUnit)).toEqual(
      ["css", "cssInQuote"].sort(byCodeUnit),
    );
    expect(
      Array.from(allowedDetectionContextsFor("style string (')").values()).sort(byCodeUnit),
    ).toEqual(["css", "cssInQuote"].sort(byCodeUnit));
  });

  test("event handler", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Event Handler Attribute").values()).sort(byCodeUnit),
    ).toEqual(["eventHandler", "eventHandlerAttr", "eventHandlerAttrInQuote"].sort(byCodeUnit));
  });

  test("attribute variants", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Tag Attribute (quoted) Value").values()).sort(
        byCodeUnit,
      ),
    ).toEqual(["attribute", "attributeInQuote"].sort(byCodeUnit));
    expect(
      Array.from(allowedDetectionContextsFor("Tag Attribute (unquoted) Value").values()).sort(
        byCodeUnit,
      ),
    ).toEqual(["attribute", "attributeInQuote"].sort(byCodeUnit));
  });

  test("html / body", () => {
    expect(Array.from(allowedDetectionContextsFor("HTML").values())).toEqual(["html"]);
    expect(Array.from(allowedDetectionContextsFor("body snippet").values())).toEqual(["html"]);
  });

  test("url attribute variants", () => {
    expect(
      Array.from(allowedDetectionContextsFor("URL Attribute (quoted)").values()).sort(byCodeUnit),
    ).toEqual(["attributeInQuote", "urlAttr", "urlAttrInQuote"].sort(byCodeUnit));
    expect(
      Array.from(allowedDetectionContextsFor("URL Attribute (unquoted)").values()).sort(byCodeUnit),
    ).toEqual(["attributeInQuote", "urlAttr", "urlAttrInQuote"].sort(byCodeUnit));
  });

  test("style attribute variants", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Style Attribute (quoted)").values()).sort(byCodeUnit),
    ).toEqual(["styleAttr", "styleAttrInQuote"].sort(byCodeUnit));
    expect(
      Array.from(allowedDetectionContextsFor("Style Attribute (unquoted)").values()).sort(
        byCodeUnit,
      ),
    ).toEqual(["styleAttr", "styleAttrInQuote"].sort(byCodeUnit));
  });

  test("css url", () => {
    expect(Array.from(allowedDetectionContextsFor("CSS url()").values())).toEqual(["cssUrl"]);
  });

  test("srcset", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Srcset Attribute (quoted)").values()).sort(
        byCodeUnit,
      ),
    ).toEqual(["attributeInQuote", "srcsetUrl", "srcsetUrlInQuote"].sort(byCodeUnit));
  });

  test("meta refresh", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Meta Refresh URL").values()).sort(byCodeUnit),
    ).toEqual(["attributeInQuote", "metaRefresh"].sort(byCodeUnit));
  });

  test("iframe srcdoc", () => {
    expect(
      Array.from(allowedDetectionContextsFor("Iframe Srcdoc (quoted)").values()).sort(byCodeUnit),
    ).toEqual(["srcdocHtml", "srcdocHtmlInQuote"].sort(byCodeUnit));
  });

  test("template html", () => {
    expect(Array.from(allowedDetectionContextsFor("Template HTML").values())).toEqual([
      "templateHtml",
    ]);
  });

  test("html comment", () => {
    expect(Array.from(allowedDetectionContextsFor("HTML Comment").values())).toEqual([
      "htmlComment",
    ]);
  });

  test("json script block", () => {
    expect(
      Array.from(allowedDetectionContextsFor("JSON Script Block (string)").values()).sort(
        byCodeUnit,
      ),
    ).toEqual(["json", "jsonInQuote"].sort(byCodeUnit));
  });

  test("unknown context => empty", () => {
    expect(allowedDetectionContextsFor("weirdThing").size).toBe(0);
  });
});
