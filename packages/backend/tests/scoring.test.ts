import { classifySeverity } from "#analysis/scoring";

describe("classifySeverity", () => {
  test("unconfirmed always returns info", () => {
    expect(
      classifySeverity({
        confirmed: false,
        allowedChars: ["<", '"'],
        context: "js",
      }),
    ).toBe("info");
  });

  test("non-enclosing quote in a double-quoted URL attribute is not high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: 'URL Attribute (")',
      }),
    ).toBe("low");
  });

  test("enclosing quote breakout in a double-quoted URL attribute is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: 'URL Attribute (")',
      }),
    ).toBe("high");
  });

  test("enclosing quote breakout in a quoted meta refresh URL is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: 'Meta Refresh URL (")',
      }),
    ).toBe("high");
  });

  test("confirmed script string with quote breakout is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: "jsInQuote",
      }),
    ).toBe("critical");
  });

  test("single quote in double-quoted JS string is not critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: 'Script String (")',
      }),
    ).toBe("low");
  });

  test("double quote in single-quoted JS string is not critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: "Script String (')",
      }),
    ).toBe("low");
  });

  test("matching quote in double-quoted JS string is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: 'Script String (")',
      }),
    ).toBe("critical");
  });

  test("matching quote in single-quoted JS string is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: "Script String (')",
      }),
    ).toBe("critical");
  });

  test("non-matching quote in double-quoted attr is not high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: 'Tag Attribute (") Value',
      }),
    ).toBe("low");
  });

  test("matching quote in double-quoted attr is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: 'Tag Attribute (") Value',
      }),
    ).toBe("high");
  });

  test("confirmed script string with < and / is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "jsInQuote",
      }),
    ).toBe("critical");
  });

  test("confirmed script string with < alone is high (no / for </script>)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "jsInQuote",
      }),
    ).toBe("high");
  });

  test("confirmed script (non-string) with < and / is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "js",
      }),
    ).toBe("critical");
  });

  test("confirmed script (non-string) with < alone is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "js",
      }),
    ).toBe("high");
  });

  test("confirmed event handler with any char is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [")"],
        context: "eventHandler",
      }),
    ).toBe("critical");
  });

  test("confirmed script without breakout is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "js",
      }),
    ).toBe("high");
  });

  test("confirmed script string without string-escape chars is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "jsInQuote",
      }),
    ).toBe("low");
  });

  test("confirmed script string with backslash is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\\"],
        context: "jsInQuote",
      }),
    ).toBe("high");
  });

  test("confirmed script string with backtick is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["`"],
        context: "jsInQuote",
      }),
    ).toBe("high");
  });

  test("backtick in double-quoted JS string is low (not a breakout)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["`"],
        context: 'Script String (")',
      }),
    ).toBe("low");
  });

  test("backtick in single-quoted JS string is low (not a breakout)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["`"],
        context: "Script String (')",
      }),
    ).toBe("low");
  });

  test("confirmed script string with only parens/star is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["(", ")", "*"],
        context: "jsInQuote",
      }),
    ).toBe("low");
  });

  test("confirmed event handler without chars is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "eventHandler",
      }),
    ).toBe("high");
  });

  test("confirmed quoted attribute with quote is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: "attributeInQuote",
      }),
    ).toBe("high");
  });

  test("Location header with redirect chars is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["/"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
      }),
    ).toBe("high");
  });

  test("Location header with : is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [":"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
      }),
    ).toBe("high");
  });

  test("Location header without redirect chars is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
      }),
    ).toBe("medium");
  });

  test("Set-Cookie header with ; is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [";"],
        context: "Response Header",
        header: true,
        headerNames: ["Set-Cookie"],
      }),
    ).toBe("high");
  });

  test("Set-Cookie header with only an inert char ('/=) is low, not an injection", () => {
    // ' and = are inert inside a cookie value: no new attribute, no header split.
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: "Response Header",
        header: true,
        headerNames: ["Set-Cookie"],
      }),
    ).toBe("low");
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["="],
        context: "Response Header",
        header: true,
        headerNames: ["Set-Cookie"],
      }),
    ).toBe("low");
  });

  test("Set-Cookie header with CR/LF (response splitting) is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\n"],
        context: "Response Header",
        header: true,
        headerNames: ["Set-Cookie"],
      }),
    ).toBe("high");
  });

  test("CSP header with ' is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'"],
        context: "Response Header",
        header: true,
        headerNames: ["Content-Security-Policy"],
      }),
    ).toBe("high");
  });

  test("CSP header with * is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["*"],
        context: "Response Header",
        header: true,
        headerNames: ["Content-Security-Policy"],
      }),
    ).toBe("high");
  });

  test("CSP header without bypass chars is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [":"],
        context: "Response Header",
        header: true,
        headerNames: ["Content-Security-Policy"],
      }),
    ).toBe("medium");
  });

  test("Refresh header with / is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["/"],
        context: "Response Header",
        header: true,
        headerNames: ["Refresh"],
      }),
    ).toBe("high");
  });

  test("Refresh header without redirect chars is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["="],
        context: "Response Header",
        header: true,
        headerNames: ["Refresh"],
      }),
    ).toBe("medium");
  });

  test("inert generic (non-security) header reflection is low, not medium", () => {
    for (const header of [
      "Timing-Allow-Origin",
      "Nexturl",
      "Access-Control-Allow-Headers",
      "X-So-Lb-Data",
    ]) {
      expect(
        classifySeverity({
          confirmed: true,
          allowedChars: [],
          context: "Response Header",
          header: true,
          headerNames: [header],
        }),
      ).toBe("low");
    }
  });

  test("generic header reflection stays low even with surviving chars (not an XSS vector)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"', "<", "/"],
        context: "Response Header",
        header: true,
        headerNames: ["Timing-Allow-Origin"],
      }),
    ).toBe("low");
  });

  // Position-aware Location header scoring
  test("Location full-url position is high regardless of chars", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "full-url",
      }),
    ).toBe("high");
  });

  test("Location host position is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "host",
      }),
    ).toBe("high");
  });

  test("Location scheme position is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "scheme",
      }),
    ).toBe("high");
  });

  test("Location subdomain with / breakout is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["/", ":"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "subdomain",
      }),
    ).toBe("high");
  });

  test("Location subdomain with ? breakout is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["?"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "subdomain",
      }),
    ).toBe("high");
  });

  test("Location subdomain with # breakout is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["#"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "subdomain",
      }),
    ).toBe("high");
  });

  test("Location subdomain with \\ breakout is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\\"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "subdomain",
      }),
    ).toBe("high");
  });

  test("Location subdomain without breakout chars is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [":", "="],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "subdomain",
      }),
    ).toBe("medium");
  });

  test("Location path position is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["/", "?"],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "path",
      }),
    ).toBe("low");
  });

  test("Location query position is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["&", "="],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "query",
      }),
    ).toBe("low");
  });

  test("Location fragment position is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Location"],
        redirectPosition: "fragment",
      }),
    ).toBe("low");
  });

  test("Refresh host position is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Refresh"],
        redirectPosition: "host",
      }),
    ).toBe("high");
  });

  test("Refresh query position is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["/"],
        context: "Response Header",
        header: true,
        headerNames: ["Refresh"],
        redirectPosition: "query",
      }),
    ).toBe("low");
  });

  test("confirmed HTML with < is high (new-tag injection: XSS or dangling markup)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "html",
      }),
    ).toBe("high");
  });

  test("confirmed CSS without </style> breakout is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "css",
      }),
    ).toBe("medium");
  });

  test("confirmed CSS with </style><script> breakout (< and /) is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "css",
      }),
    ).toBe("high");
  });

  test("confirmed CSS in quote is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "cssInQuote",
      }),
    ).toBe("medium");
  });

  test("confirmed unquoted attribute with space (handler injection) is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [" "],
        context: "attribute",
      }),
    ).toBe("high");
  });

  test("confirmed unquoted attribute with > (tag breakout) is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "attribute",
      }),
    ).toBe("high");
  });

  test("confirmed unquoted attribute without breakout is low (sealed)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["="],
        context: "attribute",
      }),
    ).toBe("low");
  });

  test("unquoted attribute with only inert chars (quotes, <, ;) is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"', "'", "<", ";", "="],
        context: "Tag Attribute (unquoted) Value",
      }),
    ).toBe("low");
  });

  test("confirmed JSON structure is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "jsonStructure",
      }),
    ).toBe("medium");
  });

  test("confirmed reflected ACAO without credentials is low (reads only public data)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Access-Control-Allow-Origin"],
      }),
    ).toBe("low");
  });

  test.each([
    ["credentialed", "critical"],
    ["credentials-unseen", "medium"],
    ["private-network", "medium"],
  ] as const)("confirmed reflected ACAO with %s exposure is %s", (corsExposure, severity) => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["Access-Control-Allow-Origin"],
        corsExposure,
      }),
    ).toBe(severity);
  });

  test("confirmed custom (generic) header is low, not medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "Response Header",
        header: true,
        headerNames: ["X-Custom"],
      }),
    ).toBe("low");
  });

  test("confirmed HTML without < is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "html",
      }),
    ).toBe("low");
  });

  test("confirmed HTML comment without breakout is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "htmlComment",
      }),
    ).toBe("low");
  });

  test("confirmed HTML comment with --> and tag (-, >, <) is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["-", ">", "<"],
        context: "htmlComment",
      }),
    ).toBe("high");
  });

  test("confirmed HTML comment with < but no --> stays low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "htmlComment",
      }),
    ).toBe("low");
  });

  test("confirmed escaped attribute is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "attributeEscaped",
      }),
    ).toBe("low");
  });

  test("confirmed escaped event handler is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "eventHandlerEscaped",
      }),
    ).toBe("low");
  });

  test("confirmed JSON escaped is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "jsonEscaped",
      }),
    ).toBe("low");
  });

  test("confirmed quoted attribute without quote breakout is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "attributeInQuote",
      }),
    ).toBe("low");
  });

  test("confirmed JSON string is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "jsonString",
      }),
    ).toBe("low");
  });

  test("legacy alias 'Script' maps to js context", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "Script",
      }),
    ).toBe("critical");
  });

  test("legacy alias 'Script String' maps to jsInQuote", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"', "<"],
        context: "Script String",
      }),
    ).toBe("critical");
  });

  test("unknown context defaults to low when confirmed", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "unknownCtx",
      }),
    ).toBe("low");
  });

  // Feature 1: RAWTEXT/RCDATA
  test("confirmed rawtextElement with closing tag + < is high (tag injection)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["</textarea>", "<"],
        context: "rawtextElement",
      }),
    ).toBe("high");
  });

  test("confirmed rawtextElement without closing tag is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "rawtextElement",
      }),
    ).toBe("low");
  });

  // Feature 2: javascript: URI
  test("confirmed jsUri is always critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "jsUri",
      }),
    ).toBe("critical");
  });

  test("confirmed jsUri with chars is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["(", ")"],
        context: "jsUri",
      }),
    ).toBe("critical");
  });

  // Feature 3: SVG/MathML
  test("confirmed svgContext with < is high (foreign-content tag injection)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "svgContext",
      }),
    ).toBe("high");
  });

  test("confirmed mathContext with < is high (foreign-content tag injection)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "mathContext",
      }),
    ).toBe("high");
  });

  test("confirmed svgContext without < is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "svgContext",
      }),
    ).toBe("low");
  });

  // Feature 4: JS template literals
  test("confirmed jsTemplateLiteral with $ and { is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["$", "{"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("critical");
  });

  test("confirmed jsTemplateLiteral with backtick is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["`"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("critical");
  });

  test("confirmed jsTemplateLiteral with < and / is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("critical");
  });

  test("confirmed jsTemplateLiteral with < alone is low (no / for </script>)", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("low");
  });

  test("confirmed jsTemplateLiteral with backslash is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\\"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("high");
  });

  test("confirmed jsTemplateLiteral without escape chars is low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "jsTemplateLiteral",
      }),
    ).toBe("low");
  });

  // Feature 5: base tag injection
  test("confirmed htmlBaseInjection with < is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "htmlBaseInjection",
      }),
    ).toBe("high");
  });

  test("pretty-printed HTML (Base Tag Injection) with < resolves to high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: "HTML (Base Tag Injection)",
      }),
    ).toBe("high");
  });

  test("confirmed htmlBaseInjection without < is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [">"],
        context: "htmlBaseInjection",
      }),
    ).toBe("medium");
  });

  // Feature 6: DOM clobbering
  test("confirmed domClobber is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "domClobber",
      }),
    ).toBe("medium");
  });

  // Feature 7: CRLF response splitting
  test("confirmed responseSplitting is critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\r", "\n"],
        context: "responseSplitting",
      }),
    ).toBe("critical");
  });

  // Feature 8: import maps
  test("confirmed importMap is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "importMap",
      }),
    ).toBe("high");
  });

  test("confirmed importMapString is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: "importMapString",
      }),
    ).toBe("high");
  });

  // Feature 9: data: URI
  test("confirmed dataUri with chars is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", ">"],
        context: "dataUri",
      }),
    ).toBe("high");
  });

  test("confirmed dataUri without chars is medium", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "dataUri",
      }),
    ).toBe("medium");
  });

  // Standalone JavaScript responses: a "</script>" tag-escape cannot break out of an
  // externally-loaded script (the browser parses it as JS, never HTML), so those
  // criticals are suppressed. A JS-string quote breakout is still live code execution.
  test("inline <script> code with tag-escape stays critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "Script",
      }),
    ).toBe("critical");
  });

  test("JS response: tag-escape in script code is high, not critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: "Script",
        isJsResponse: true,
      }),
    ).toBe("high");
  });

  test("JS response: tag-escape inside a JS string is inert (low)", () => {
    // "<" cannot end a JS string or the script in a standalone JS response.
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<", "/"],
        context: 'Script String (")',
        isJsResponse: true,
      }),
    ).toBe("low");
  });

  test("JS response: a non-enclosing quote plus < in a JS string stays low", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["'", "<", "/", "(", ")", ";"],
        context: 'Script String (")',
        isJsResponse: true,
      }),
    ).toBe("low");
  });

  test("JS response: backslash in a JS string is still a high string escape", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["\\", "<"],
        context: 'Script String (")',
        isJsResponse: true,
      }),
    ).toBe("high");
  });

  test("inline <script>: lone < in a JS string stays high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ["<"],
        context: 'Script String (")',
      }),
    ).toBe("high");
  });

  test("JS response: quote breakout out of a JS string stays critical", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: ['"'],
        context: 'Script String (")',
        isJsResponse: true,
      }),
    ).toBe("critical");
  });

  test("JS response: code position with a breakout char is high", () => {
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [";"],
        context: "Script",
        isJsResponse: true,
      }),
    ).toBe("high");
  });
});

describe("classifySeverity: JSONP callbacks", () => {
  test("a callback name is low, medium where another origin's CSP allows the endpoint", () => {
    expect(classifySeverity({ confirmed: true, allowedChars: [], context: "JSONP Callback" })).toBe(
      "low",
    );
    expect(
      classifySeverity({
        confirmed: true,
        allowedChars: [],
        context: "JSONP Callback (CSP bypass)",
      }),
    ).toBe("medium");
  });
});

describe("iframe srcdoc", () => {
  function sev(context: string, chars: string[]) {
    return classifySeverity({ confirmed: true, context, allowedChars: chars });
  }
  test("the enclosing quote ends the attribute -> high", () => {
    expect(sev('Iframe Srcdoc (")', ['"'])).toBe("high");
    expect(sev("Iframe Srcdoc (')", ["'"])).toBe("high");
  });
  test("the other quote is inert", () => {
    expect(sev('Iframe Srcdoc (")', ["'"])).toBe("low");
  });
  test("a space or > ends an unquoted srcdoc -> high", () => {
    expect(sev("Iframe Srcdoc (unquoted)", [" "])).toBe("high");
    expect(sev("Iframe Srcdoc (unquoted)", [">"])).toBe("high");
    expect(sev("Iframe Srcdoc (unquoted)", ['"'])).toBe("low");
  });
  test("< opens a tag in the frame -> high", () => {
    expect(sev('Iframe Srcdoc (")', ["<"])).toBe("high");
  });
});
