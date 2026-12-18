import type {
  AnalyzedReflectedParameter,
  CorsExposure,
  EncodingVariant,
  JsTrap,
  ParamSource,
  SeverityTier,
} from "#core/types";
import {
  canonicalizeContext,
  generateReport,
  buildEncodedSignalsSection,
  buildRequestContextLine,
  buildStructuredDataBlock,
  buildFindingTitle,
} from "#analysis/reporting";

// The fields of a REFLECTOR_DATA entry these tests read.
interface DataEntry {
  param?: unknown;
  severity?: unknown;
  confirmed?: unknown;
  chars?: unknown;
  reflections?: unknown;
  gadget?: unknown;
  gadgetType?: unknown;
}

function isEntryList(value: unknown): value is DataEntry[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "object" && entry !== null)
  );
}

// The entries of a REFLECTOR_DATA block.
function dataEntries(block: string): DataEntry[] {
  const parsed: unknown = JSON.parse(
    block.replace(/<!-- REFLECTOR_DATA\n/, "").replace(/\n-->/, ""),
  );
  if (!isEntryList(parsed)) {
    throw new Error(`REFLECTOR_DATA is not a list of objects: ${block}`);
  }
  return parsed;
}

describe("canonicalizeContext", () => {
  const cases: Array<[string, string]> = [
    ["js", "Script"],
    ["script", "Script"],
    ["jsInQuote", "Script String"],
    ["script string", "Script String"],
    ["css", "Style"],
    ["cssInQuote", "Style String"],
    ["eventHandler", "Event Handler Attribute"],
    ["eventHandlerEscaped", "Event Handler Attribute (encoded)"],
    ["attributeInQuote", "Tag Attribute (quoted) Value"],
    ["attributeEscaped", "Tag Attribute (encoded)"],
    ["jsonEscaped", "Script (JSON block, \\uXXXX)"],
    ["attribute", "Tag Attribute (unquoted) Value"],
    ["html", "HTML"],
    ["htmlcomment", "HTML Comment"],
  ];
  test.each(cases)("%s → %s", (input, expected) => {
    expect(canonicalizeContext(input)).toBe(expected);
  });

  test("unknown context stays mostly unchanged", () => {
    expect(canonicalizeContext("weirdContext123")).toBe("weirdContext123");
  });
});

describe("generateReport", () => {
  test("confirmed param with chars, value, snippets", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      matches: [
        [10, 14],
        [100, 104],
      ],
      context: "jsInQuote",
      aggressive: ['"', "<"],
      source: "URL",
      value: "test",
      severity: "critical",
      confirmed: true,
    };
    const body = " ".repeat(10) + "test" + " ".repeat(86) + "test" + " ".repeat(50);
    const out = generateReport(param, body);

    expect(out).toContain("### q · Script String · Critical");
    expect(out).toContain("**Source:** URL");
    expect(out).toContain("**Value:** `test`");
    expect(out).toContain("**Confirmed**");
    expect(out).toContain("2 reflections");
    expect(out).toContain('**Reflected chars:** `"` `<`');
    expect(out).toContain("String breakout");
    expect(out).toContain("Test: `");
    expect(out).toContain("**Snippets:**");
    expect(out).toContain("(offset 10)");
  });

  test("unconfirmed param with no chars", () => {
    const param: AnalyzedReflectedParameter = {
      name: "id",
      matches: [[0, 2]],
      context: "html",
      source: "URL",
      value: "42",
      severity: "info",
      confirmed: false,
    };
    const out = generateReport(param);
    expect(out).toContain("### id · HTML · Info");
    expect(out).toContain("**Unconfirmed**");
    expect(out).toContain("1 reflection");
    expect(out).not.toContain("**Reflected chars:**");
  });

  test("header reflection shows header names", () => {
    const param: AnalyzedReflectedParameter = {
      name: "redir",
      matches: [[0, 0]],
      context: "Response Header",
      headers: ["Location"],
      source: "URL",
      value: "https://example.com",
      severity: "high",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("### redir · Response Header · High");
    expect(out).toContain("**Headers:** Location");
    expect(out).toContain("Open redirect");
    expect(out).toContain("Test: `https://evil.com`");
  });

  test("header reflection skips body snippets", () => {
    const param: AnalyzedReflectedParameter = {
      name: "tok",
      matches: [[0, 0]],
      context: "Response Header",
      headers: ["Set-Cookie"],
      source: "URL",
      severity: "high",
      confirmed: true,
    };
    const body = "<!DOCTYPE html><html><body>page</body></html>";
    const out = generateReport(param, body);
    expect(out).not.toContain("Snippets");
  });

  test("otherContexts displayed", () => {
    const param: AnalyzedReflectedParameter = {
      name: "t",
      matches: [[0, 1]],
      context: "js",
      otherContexts: { attributeInQuote: 3, html: 1 },
      source: "URL",
      severity: "high",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("Also in: Tag Attribute (quoted) Value ×3, HTML");
  });

  test("value truncated at 60 chars", () => {
    const param: AnalyzedReflectedParameter = {
      name: "long",
      matches: [[0, 1]],
      context: "html",
      source: "URL",
      value: "a".repeat(100),
      severity: "low",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toMatch(/\*\*Value:\*\* `a{59}…`/);
  });

  test("snippets capped at 3", () => {
    const matches: Array<[number, number]> = [
      [10, 14],
      [100, 104],
      [200, 204],
      [300, 304],
      [400, 404],
    ];
    const param: AnalyzedReflectedParameter = {
      name: "x",
      matches,
      context: "html",
      source: "URL",
      severity: "medium",
      confirmed: true,
      aggressive: ["<"],
    };
    const body = " ".repeat(500);
    const out = generateReport(param, body);
    const snippetLines = out.split("\n").filter((line) => /^\d+\. /.test(line));
    expect(snippetLines.length).toBeLessThanOrEqual(3);
  });
});

describe("buildRequestContextLine", () => {
  test("full context with all headers present", () => {
    const line = buildRequestContextLine({
      method: "GET",
      url: "https://example.com/search",
      statusCode: 200,
      contentType: "text/html; charset=utf-8",
      csp: "script-src 'self'",
      xcto: "nosniff",
    });
    expect(line).toBe("`GET` · `https://example.com/search` · `200` · `text/html`");
  });

  test("missing CSP and XCTO noted", () => {
    const line = buildRequestContextLine({
      method: "POST",
      url: "https://example.com/api",
      statusCode: 302,
      contentType: "text/html",
    });
    expect(line).toContain("No CSP");
    expect(line).toContain("No X-Content-Type-Options");
  });
});

describe("generateReport CORS exposure", () => {
  function cors(corsExposure?: CorsExposure) {
    return generateReport({
      name: "header:Origin",
      source: "Header",
      context: "Response Header",
      severity: "medium",
      confirmed: true,
      matches: [[0, 0]],
      headers: ["Access-Control-Allow-Origin"],
      ...(corsExposure ? { corsExposure } : {}),
    });
  }

  test("says why each exposure matters", () => {
    expect(cors("credentialed")).toContain("reads this response as the victim");
    expect(cors("credentials-unseen")).toContain("this request sent none");
    expect(cors("private-network")).toContain("on a private network");
  });

  test("adds nothing without an exposure", () => {
    expect(cors()).not.toMatch(/victim|private network/);
  });
});

describe("generateReport redirect test", () => {
  function redirect(source: ParamSource, redirectTest?: string) {
    return generateReport({
      name: source === "Path" ? "path:0:about" : "next",
      source,
      context: "Response Header",
      severity: "high",
      confirmed: true,
      matches: [[0, 0]],
      headers: ["Location"],
      redirectPosition: "host",
      ...(redirectTest ? { redirectTest } : {}),
    });
  }

  test("the target a probe proved is the test", () => {
    expect(redirect("URL", "/\\evil.com/")).toContain("Test: `/\\evil.com/`");
  });

  test("a path redirect explains the leading / and the encoded dot", () => {
    const out = redirect("Path", "/evil%2ecom");
    expect(out).toContain("makes the path start `//`");
    expect(out).toContain("Test: `/evil%2ecom`");
  });

  test("without a proved target the position's test stays", () => {
    expect(redirect("URL")).toContain("Test: `evil.com`");
    expect(redirect("URL")).not.toContain("makes the path start");
  });
});

describe("generateReport probes kept after the value", () => {
  function report(probedAfterValue?: string) {
    return generateReport({
      name: "email",
      source: "URL",
      context: 'Tag Attribute (") Value',
      severity: "high",
      confirmed: true,
      matches: [[0, 0]],
      aggressive: ['"', "<"],
      value: "a%40b.com",
      ...(probedAfterValue !== undefined ? { probedAfterValue } : {}),
    });
  }

  test("the test starts with the value's text, and the report says why", () => {
    const out = report("a@b.com");
    expect(out).toMatch(/Test: `a@b\.com"/);
    expect(out).toContain("kept `a@b.com` in front");
  });

  test("probes that replaced the value add nothing", () => {
    const out = report();
    expect(out).not.toContain("in front");
    expect(out).not.toMatch(/Test: `a@b/);
  });
});

describe("generateReport for a value the server upper-cases", () => {
  function report(context: string, aggressive: string[]) {
    return generateReport({
      name: "q",
      source: "URL",
      context,
      severity: "critical",
      confirmed: true,
      matches: [[0, 0]],
      aggressive,
      value: "x",
      serverDecodes: "upper",
    });
  }

  test("a javascript: URL test writes alert as character references", () => {
    const out = report("JavaScript URI", ["javascript:"]);
    expect(out).toContain("javascript:&#97;&#108;&#101;&#114;&#116;(1)");
    expect(out).not.toMatch(/javascript:alert/);
  });

  test("a value already in a javascript: URL has its alert written so", () => {
    expect(report("JavaScript URI", [])).toContain("Test: `&#97;&#108;&#101;&#114;&#116;(1)//`");
  });

  test("a script string test is left as it is: references do not decode there", () => {
    const out = report("Script String (')", ["'"]);
    expect(out).toContain("'-alert(1)-'");
    expect(out).toContain("script must do without lowercase letters");
  });
});

describe("generateReport for a redirect value in the user name", () => {
  function report(aggressive: string[], severity: SeverityTier) {
    return generateReport({
      name: "next",
      source: "URL",
      context: "Response Header",
      severity,
      confirmed: true,
      matches: [[0, 0]],
      headers: ["Location"],
      redirectPosition: "userinfo",
      aggressive,
    });
  }

  test("with a char that ends the authority it is an open redirect", () => {
    const out = report(["/"], "high");
    expect(out).toContain("Open redirect — `/` ends the host before the site's `@`");
    expect(out).toContain("Test: `evil.com/`");
  });

  test("without one the browser stays on the site, and there is no test", () => {
    const out = report([], "low");
    expect(out).toContain("User name in the redirect URL");
    expect(out).not.toContain("Test:");
  });
});

describe("generateReport encoded-only echo", () => {
  test("has no snippet, since its match has no position", () => {
    const out = generateReport(
      {
        name: "p",
        source: "URL",
        context: "Tag Attribute (encoded)",
        severity: "info",
        confirmed: false,
        matches: [[0, 0]],
      },
      "<html>a%3Cb</html>",
    );
    expect(out).toContain("### p · Tag Attribute (encoded) · Info");
    expect(out).not.toContain("**Snippets:**");
  });
});

describe("buildEncodedSignalsSection", () => {
  test("merges duplicates, shows decoded pairs", () => {
    const section = buildEncodedSignalsSection([
      {
        name: "p",
        source: "URL",
        contexts: ["attributeEscaped", "html"],
        evidence: ["%3C"],
        count: 2,
      },
      {
        name: "p",
        source: "URL",
        contexts: ["eventHandlerEscaped"],
        evidence: ["%3C", "&lt;"],
        count: 1,
      },
      { name: "q", source: "Cookie", contexts: ["jsonEscaped"], evidence: ["\\u003c"], count: 4 },
    ]);
    expect(section).toContain("#### Encoded reflections (informational)");
    expect(section).toContain("**p**");
    expect(section).toContain("≈3 matches");
    expect(section).toContain("`%3C`→`<`");
    expect(section).toContain("`&lt;`→`<`");
    expect(section).toContain("**q**");
    expect(section).toContain("`\\u003c`→`<`");
  });

  test("empty input returns empty string", () => {
    expect(buildEncodedSignalsSection(undefined)).toBe("");
    expect(buildEncodedSignalsSection([])).toBe("");
  });
});

describe("buildStructuredDataBlock", () => {
  test("produces HTML comment with JSON array", () => {
    const params: AnalyzedReflectedParameter[] = [
      {
        name: "q",
        source: "URL",
        context: "jsInQuote",
        severity: "critical",
        confirmed: true,
        aggressive: ['"', "<"],
        matches: [
          [0, 1],
          [2, 3],
        ],
      },
    ];
    const block = buildStructuredDataBlock(params);
    expect(block).toMatch(/^<!-- REFLECTOR_DATA/);
    expect(block).toMatch(/-->$/);
    const parsed = dataEntries(block);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.param).toBe("q");
    expect(parsed[0]?.severity).toBe("critical");
    expect(parsed[0]?.confirmed).toBe(true);
    expect(parsed[0]?.chars).toEqual(['"', "<"]);
    expect(parsed[0]?.reflections).toBe(2);
    expect(parsed[0]?.gadget).toBe(false);
    expect(parsed[0]).not.toHaveProperty("gadgetType");
  });

  test("a marker count stands for the reflections, in the data and the report", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      source: "URL",
      context: "jsonString",
      severity: "low",
      confirmed: true,
      value: "false",
      matches: [
        [0, 5],
        [10, 15],
        [20, 25],
      ],
      reflectionCount: 1,
    };
    const parsed = dataEntries(buildStructuredDataBlock([param]));
    expect(parsed[0]?.reflections).toBe(1);
    expect(generateReport(param, "false")).toContain("· 1 reflection\n");
  });

  test('the value-reflects probe ("") is not listed as a char', () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      source: "URL",
      context: "Script String (')",
      severity: "high",
      confirmed: true,
      aggressive: ["\\", "(", ""],
      matches: [[0, 1]],
    };
    const parsed = dataEntries(buildStructuredDataBlock([param]));
    expect(parsed[0]?.chars).toEqual(["\\", "("]);
    expect(generateReport(param, "x")).toMatch(/\*\*Reflected chars:\*\* `\\` `\(`\n/);
  });

  test("a gadget carries gadget:true and its gadgetType", () => {
    const block = buildStructuredDataBlock([
      {
        name: "q",
        source: "URL",
        context: "Tag Name",
        severity: "low",
        confirmed: true,
        aggressive: [""],
        matches: [[0, 1]],
        gadget: "name-control",
      },
    ]);
    const parsed = dataEntries(block);
    expect(parsed[0]?.gadget).toBe(true);
    expect(parsed[0]?.gadgetType).toBe("name-control");
  });
});

describe("generateReport scheme control", () => {
  test("names the working variant and uses it in the test payload", () => {
    const out = generateReport(
      {
        name: "u",
        matches: [[0, 1]],
        context: "JavaScript URI",
        severity: "critical",
        confirmed: true,
        source: "URL",
        aggressive: ["java\tscript:"],
      },
      "",
    );
    expect(out).toContain("Scheme control: `java\\tscript:` runs as javascript:");
    expect(out).toContain("Test: `java\tscript:alert(1)`");
  });
});

describe("generateReport URL control", () => {
  function report(context: string, severity: SeverityTier) {
    return generateReport(
      {
        name: "u",
        matches: [[0, 1]],
        context,
        severity,
        confirmed: true,
        source: "URL",
        aggressive: ["//"],
      },
      "",
    );
  }

  test("host control of a script source suggests an attacker script", () => {
    const out = report("URL Host Control (script source)", "critical");
    expect(out).toContain(
      "Host control: the value sets the host of the script source URL; a decimal IP host",
    );
    expect(out).toContain("Test: `//2130706433/x.js`");
  });

  test("path control names the fixed host and suggests traversal", () => {
    const out = report("URL Path Control (script source)", "high");
    expect(out).toContain("Path control in the script source URL on a fixed host");
    expect(out).toContain("Test: `../../`");
  });

  test("subdomain control has no test payload", () => {
    const out = report("URL Subdomain Control (stylesheet)", "medium");
    expect(out).toContain("Subdomain control in the stylesheet URL");
    expect(out).not.toContain("Test:");
  });
});

describe("generateReport script string sinks", () => {
  function report(context: string, aggressive: string[]) {
    return generateReport(
      {
        name: "q",
        matches: [[0, 1]],
        context,
        severity: "critical",
        confirmed: true,
        source: "URL",
        aggressive,
      },
      "",
    );
  }

  test("an HTML sink names how < arrives and suggests a tag", () => {
    const out = report("Script String into HTML Sink (innerHTML)", ["\\x3c"]);
    expect(out).toContain(
      "Script string reaches innerHTML; `<` arrives at runtime (as `\\\\x3c`): DOM XSS",
    );
    expect(out).toContain("Test: `<img src=x onerror=alert(1)>`");
  });

  test("an HTML sink without a runtime < is a gadget with no test payload", () => {
    const out = report("Script String into HTML Sink (innerHTML)", []);
    expect(out).toContain("no `<` arrives at runtime (gadget)");
    expect(out).not.toContain("Test:");
  });

  test("an HTML sink in a quoted attribute breaks out with that quote", () => {
    const out = report("Script String into HTML Sink (innerHTML, quoted)", ["'"]);
    expect(out).toContain(
      "inside a quoted attribute; its quote arrives (as `'`): attribute breakout",
    );
    expect(out).toContain("Test: `' tabindex=1 autofocus onfocus=alert(1) x='`");
  });

  test("a quoted code sink breaks its quote", () => {
    const out = report("Script String into Code Sink (setTimeout, quoted)", ["\\'", "("]);
    expect(out).toContain("Script string is executed by setTimeout; its quote is breakable");
    expect(out).toContain("Test: `'-alert(1)-'`");
  });

  const angularAlert =
    "constructor.constructor(toString().constructor.fromCharCode(97,108,101,114,116,40,49,41))()";

  test("an AngularJS expression sink with a call and property access is high", () => {
    const out = report("Script String into Code Sink ($parse)", ["(", ")", "."]);
    expect(out).toContain("Script string is evaluated as an AngularJS expression by $parse");
    expect(out).toContain("AngularJS before 1.6 needs a sandbox escape for its version");
    expect(out).toContain("Test: `" + angularAlert + "`");
  });

  test("$interpolate wraps the expression in braces", () => {
    const out = report("Script String into Code Sink ($interpolate)", ["{", "}", "(", ")", "."]);
    expect(out).toContain("Test: `{{" + angularAlert + "}}`");
  });

  test("a quoted AngularJS expression sink breaks its quote", () => {
    const chars = ["'", "(", ")", "[", "]"];
    const out = report("Script String into Code Sink ($scope.$eval, quoted)", chars);
    expect(out).toContain("Test: `'-" + angularAlert + "-'`");
  });

  test("an AngularJS expression sink without call chars is a gadget with no payload", () => {
    const out = report("Script String into Code Sink ($parse)", []);
    expect(out).toContain("no call or property access char arrives (gadget)");
    expect(out).not.toContain("Test:");
  });

  test("a URL sink names the working scheme variant", () => {
    const out = report("Script String into URL Sink (location.href)", ["java\tscript:"]);
    expect(out).toContain(
      "Script string starts the location.href URL: `java\\tscript:` runs as javascript:",
    );
    expect(out).toContain("Test: `java\tscript:alert(1)`");
  });

  test("a URL sink with host control suggests an attacker host", () => {
    const out = report("Script String into URL Sink, host (window.open)", ["//"]);
    expect(out).toContain("Script string sets the host of the window.open navigation");
    expect(out).toContain("Test: `//attacker.example/`");
  });
});

describe("generateReport client-side templates", () => {
  function report(context: string, severity: SeverityTier = "critical") {
    return generateReport(
      {
        name: "q",
        matches: [[0, 1]],
        context,
        severity,
        confirmed: true,
        source: "URL",
        aggressive: ["{{", "}}"],
      },
      "",
    );
  }

  test("template injection suggests a constructor payload", () => {
    const out = report("Client-Side Template Injection (AngularJS)");
    expect(out).toContain("Template expressions arrive inside a live AngularJS template");
    expect(out).toContain("Test: `{{constructor.constructor('alert(1)')()}}`");
  });

  test("a directive names its attribute and framework", () => {
    const out = report("Framework Directive (data-bind, Knockout)");
    expect(out).toContain("`data-bind` is evaluated as a Knockout expression");
    expect(out).toContain("Test: `text: alert(1)`");
  });

  test("an underscore template suggests an evaluate tag", () => {
    expect(report("Client-Side Template Injection (underscore/EJS template)")).toContain(
      "Test: `<% alert(1) %>`",
    );
  });

  test("a delimiter gadget has no test payload", () => {
    const out = report("Template Delimiters (no framework scope)", "low");
    expect(out).toContain("no framework scope is visible (gadget)");
    expect(out).not.toContain("Test:");
  });

  test("a templating script block with < and > suggests markup", () => {
    const out = generateReport(
      {
        name: "q",
        matches: [[0, 1]],
        context: "Script Data Block (template)",
        severity: "high",
        confirmed: true,
        source: "URL",
        aggressive: ["<", ">"],
      },
      "",
    );
    expect(out).toContain("Template script block: `<`/`>` inject markup");
    expect(out).toContain("Test: `<img src=x onerror=alert(1)>`");
  });
});

describe("buildFindingTitle", () => {
  test("a gadget with no vulnerability label is named in the title", () => {
    const title = buildFindingTitle(
      [
        {
          name: "q",
          matches: [[0, 1]],
          context: "Tag Name",
          severity: "low",
          confirmed: true,
          source: "URL",
          gadget: "name-control",
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (Low) "q" in Tag Name — Gadget (name-control)');
  });

  test("single confirmed param", () => {
    const title = buildFindingTitle(
      [
        {
          name: "q",
          matches: [[0, 1]],
          context: "jsInQuote",
          severity: "critical",
          confirmed: true,
          source: "URL",
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (Critical) "q" in Script String');
  });

  test("multiple params sorted by severity, max 2 names", () => {
    const title = buildFindingTitle(
      [
        {
          name: "id",
          matches: [[0, 1]],
          context: "html",
          severity: "medium",
          confirmed: true,
          source: "URL",
          aggressive: ["<"],
        },
        {
          name: "q",
          matches: [[0, 1]],
          context: "jsInQuote",
          severity: "critical",
          confirmed: true,
          source: "URL",
          aggressive: ['"'],
        },
        {
          name: "z",
          matches: [[0, 1]],
          context: "css",
          severity: "medium",
          confirmed: true,
          source: "URL",
        },
      ],
      true,
    );
    expect(title).toContain('"q"');
    expect(title).toContain("Critical");
  });

  test("encoded-only findings", () => {
    const title = buildFindingTitle(
      [
        {
          name: "tok",
          matches: [[0, 0]],
          context: "jsonEscaped",
          severity: "info",
          confirmed: false,
          source: "URL",
        },
      ],
      false,
    );
    expect(title).toContain("Encoded reflections");
    expect(title).toContain("Info");
  });

  test("empty params list", () => {
    expect(buildFindingTitle([], false)).toBe("Encoded reflections (informational)");
  });

  test("new context titles render correctly", () => {
    const cases: Array<[string, string]> = [
      ["rawtextElement", "RAWTEXT/RCDATA Element"],
      ["jsUri", "JavaScript URI"],
      ["svgContext", "SVG Context"],
      ["jsTemplateLiteral", "JS Template Literal"],
      ["htmlBaseInjection", "HTML (Base Tag Injection)"],
      ["domClobber", "DOM Clobbering (id/name)"],
      ["importMapString", "Import Map String"],
      ["responseSplitting", "Response Splitting (CRLF)"],
      ["dataUri", "Data URI"],
    ];
    for (const [ctx, label] of cases) {
      const title = buildFindingTitle(
        [
          {
            name: "x",
            matches: [[0, 1]],
            context: ctx,
            severity: "high",
            confirmed: true,
            source: "URL",
          },
        ],
        true,
      );
      expect(title).toContain(label);
    }
  });

  test("header reflection includes header name", () => {
    const title = buildFindingTitle(
      [
        {
          name: "redir",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "medium",
          confirmed: true,
          source: "URL",
          headers: ["X-Custom"],
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (Medium) "redir" in X-Custom Header');
  });

  test("location header with open redirect position", () => {
    const title = buildFindingTitle(
      [
        {
          name: "url",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "high",
          confirmed: true,
          source: "URL",
          headers: ["Location"],
          redirectPosition: "full-url",
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (High) "url" in Location Header — Open Redirect');
  });

  test("a value that ends the host of a Location is an open redirect", () => {
    const title = buildFindingTitle(
      [
        {
          name: "target",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "high",
          confirmed: true,
          source: "URL",
          headers: ["Location"],
          redirectPosition: "host-suffix",
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (High) "target" in Location Header — Open Redirect');
  });

  test("location header with path position has no vuln label", () => {
    const title = buildFindingTitle(
      [
        {
          name: "next",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "medium",
          confirmed: true,
          source: "URL",
          headers: ["Location"],
          redirectPosition: "path",
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (Medium) "next" in Location Header');
  });

  test("set-cookie header with semicolon shows cookie injection", () => {
    const title = buildFindingTitle(
      [
        {
          name: "lang",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "high",
          confirmed: true,
          source: "URL",
          headers: ["Set-Cookie"],
          aggressive: [";"],
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (High) "lang" in Set-Cookie Header — Cookie Injection');
  });

  test("set-cookie header without semicolon has no vuln label", () => {
    const title = buildFindingTitle(
      [
        {
          name: "lang",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "medium",
          confirmed: true,
          source: "URL",
          headers: ["Set-Cookie"],
          aggressive: ["<"],
        },
      ],
      true,
    );
    expect(title).toBe('Reflected: (Medium) "lang" in Set-Cookie Header');
  });

  test("csp header with bypass chars shows CSP injection", () => {
    const title = buildFindingTitle(
      [
        {
          name: "src",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "high",
          confirmed: true,
          source: "URL",
          headers: ["Content-Security-Policy"],
          aggressive: [";"],
        },
      ],
      true,
    );
    expect(title).toContain("Content-Security-Policy Header");
    expect(title).toContain("CSP Injection");
  });

  test("csp header without bypass chars has no vuln label", () => {
    const title = buildFindingTitle(
      [
        {
          name: "src",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "medium",
          confirmed: true,
          source: "URL",
          headers: ["Content-Security-Policy"],
          aggressive: ["<"],
        },
      ],
      true,
    );
    expect(title).toContain("Content-Security-Policy Header");
    expect(title).not.toContain("CSP Injection");
  });

  test("multiple header names shown", () => {
    const title = buildFindingTitle(
      [
        {
          name: "val",
          matches: [[0, 1]],
          context: "Response Header",
          severity: "medium",
          confirmed: true,
          source: "URL",
          headers: ["X-Foo", "X-Bar"],
        },
      ],
      true,
    );
    expect(title).toContain("X-Foo, X-Bar Header");
  });
});

describe("generateReport — new contexts", () => {
  test("jsUri report shows JavaScript URI assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      matches: [[0, 5]],
      context: "jsUri",
      aggressive: ["(", ")"],
      source: "URL",
      value: "alert(1)",
      severity: "critical",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("JavaScript URI");
    expect(out).toContain("JavaScript URI injection");
    expect(out).toContain("alert(1)//");
  });

  test("responseSplitting report shows CRLF assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "redir",
      matches: [[0, 0]],
      context: "Response Splitting (CRLF)",
      headers: ["Location"],
      aggressive: ["\r", "\n"],
      source: "URL",
      severity: "critical",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("Response Splitting (CRLF)");
    expect(out).toContain("CRLF injection");
  });

  test("jsTemplateLiteral with $ and { shows expression hole", () => {
    const param: AnalyzedReflectedParameter = {
      name: "t",
      matches: [[0, 1]],
      context: "jsTemplateLiteral",
      aggressive: ["$", "{"],
      source: "URL",
      value: "x",
      severity: "critical",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("expression hole");
    expect(out).toContain("${alert(1)}");
  });

  test("importMapString shows import map assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "mod",
      matches: [[0, 1]],
      context: "importMapString",
      aggressive: ['"'],
      source: "URL",
      severity: "high",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("Import map injection");
    expect(out).toContain("attacker.com/malicious.js");
  });

  test("dataUri shows data URI assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "src",
      matches: [[0, 1]],
      context: "dataUri",
      aggressive: ["<"],
      source: "URL",
      severity: "high",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("Data URI injection");
    expect(out).toContain("data:text/html");
  });

  test("rawtextElement with closing tag shows escape payload", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      matches: [[0, 1]],
      context: "rawtextElement",
      aggressive: ["</textarea>", "<"],
      source: "URL",
      severity: "medium",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("Element escape");
    expect(out).toContain("</textarea><img");
  });

  test("svgContext with < shows SVG assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      matches: [[0, 1]],
      context: "svgContext",
      aggressive: ["<"],
      source: "URL",
      severity: "medium",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("SVG namespace");
    expect(out).toContain("animate");
  });

  test("htmlBaseInjection with < shows base tag payload", () => {
    const param: AnalyzedReflectedParameter = {
      name: "q",
      matches: [[0, 1]],
      context: "htmlBaseInjection",
      aggressive: ["<"],
      source: "URL",
      severity: "high",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("base");
    expect(out).toContain("<base href=");
  });

  test("domClobber shows clobbering assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "n",
      matches: [[0, 1]],
      context: "domClobber",
      aggressive: [],
      source: "URL",
      severity: "medium",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("DOM clobbering");
  });

  test("CSS with @ shows @-rule assessment", () => {
    const param: AnalyzedReflectedParameter = {
      name: "c",
      matches: [[0, 1]],
      context: "css",
      aggressive: ["@"],
      source: "URL",
      severity: "medium",
      confirmed: true,
    };
    const out = generateReport(param);
    expect(out).toContain("@-rule");
    expect(out).toContain("@import");
  });
});

describe("generateReport - standalone JS response PoC", () => {
  function makeParam(over: Partial<AnalyzedReflectedParameter>): AnalyzedReflectedParameter {
    return {
      name: "cbName",
      matches: [[10, 14]],
      context: "jsInQuote",
      aggressive: ['"', "<"],
      source: "URL",
      value: "x",
      severity: "critical",
      confirmed: true,
      ...over,
    };
  }

  test("JS-string reflection in a JS response suggests a JS-only breakout, not </script>", () => {
    const out = generateReport(makeParam({ isJsResponse: true }));
    expect(out).toContain("String breakout");
    expect(out).not.toContain("</script>");
    expect(out).not.toContain("script escape via `<`");
    expect(out).toContain('Test: `"-alert(1)-"`');
  });

  test("the same reflection inline (not a JS response) keeps the </script> PoC", () => {
    const out = generateReport(makeParam({ isJsResponse: false }));
    expect(out).toContain("script escape via `<`");
    expect(out).toContain('Test: `"</script><svg onload=alert(1)>`');
  });

  test("code-position reflection in a JS response suggests direct execution", () => {
    const out = generateReport(
      makeParam({ context: "js", aggressive: [";", "(", ")"], isJsResponse: true }),
    );
    expect(out).toContain("executable script position");
    expect(out).toContain("Test: `;alert(1)//`");
  });

  test.each([
    [["*/"], "Block comment ended by `*/`: code execution", "*/alert(1)/*"],
    [["\n"], "Line comment ended by `\\n`: code execution", "%0Aalert(1)//"],
    [["\u2028"], "Line comment ended by `U+2028`: code execution", "%E2%80%A8alert(1)//"],
  ])(
    "a comment ended by %j names it and closes it in the payload",
    (chars, assessment, payload) => {
      const out = generateReport(
        makeParam({ context: "js", aggressive: chars, isJsResponse: true }),
      );
      expect(out).toContain(assessment);
      expect(out).toContain(`Test: \`${payload}\``);
    },
  );
});

describe("generateReport server-side templates", () => {
  function report(context: string, evidence?: string, severity: SeverityTier = "critical") {
    return generateReport(
      {
        name: "q",
        matches: [[0, 0]],
        context,
        severity,
        confirmed: true,
        source: "URL",
        aggressive: ["{{", "}}"],
        evidence,
      },
      "<html><body>baseline body text</body></html>",
    );
  }

  test("evaluated arithmetic names the syntax and suggests a fingerprint", () => {
    const out = report(
      "Server-Side Template Injection ({{ }}, Jinja2/Twig/Nunjucks)",
      "Hello 7006652",
    );
    expect(out).toContain("The server evaluated `{{ }}` arithmetic (Jinja2/Twig/Nunjucks)");
    expect(out).toContain("Test: `{{7*'7'}}`");
    expect(out).toContain("**Probe response:** `Hello 7006652`");
  });

  test("the baseline body is not shown as a snippet", () => {
    expect(report("Server-Side Template Injection (<%= %>, ERB/EJS)")).not.toContain("Snippets");
  });

  test("ERB gets an output tag payload", () => {
    expect(report("Server-Side Template Injection (<%= %>, ERB/EJS)")).toContain(
      "Test: `<%= 7*7 %>`",
    );
  });

  test("an engine error is a gadget with no payload", () => {
    const out = report("Template Error (Handlebars)", undefined, "low");
    expect(out).toContain("A template engine fails on template syntax here (Handlebars)");
    expect(out).not.toContain("Test:");
  });
});

describe("generateReport quote of a quoted context", () => {
  test("a single-quoted script string breaks out with ' even when \" arrives too", () => {
    const out = generateReport({
      name: "q",
      matches: [[0, 0]],
      context: "Script String (')",
      severity: "critical",
      confirmed: true,
      source: "URL",
      aggressive: ['"', "'"],
    });
    expect(out).toContain("String breakout via `'`");
    expect(out).toContain("Test: `'-alert(1)-'`");
  });
});

describe("generateReport subdomain redirects and snippet escaping", () => {
  function redirect(aggressive: string[]) {
    return generateReport({
      name: "r",
      matches: [[0, 0]],
      context: "Response Header",
      severity: "high",
      confirmed: true,
      source: "URL",
      aggressive,
      headers: ["Location"],
      redirectPosition: "subdomain",
    });
  }

  test("names the chars that break out of the subdomain", () => {
    expect(redirect(["?", "\\", "<"])).toContain(
      "Open redirect — subdomain breakout via `?`, `\\\\`",
    );
  });

  test("without a breakout char it is subdomain injection", () => {
    expect(redirect(["<"])).toContain("Subdomain injection");
  });

  test("a value that ends the host needs no breakout char", () => {
    const out = generateReport({
      name: "r",
      matches: [[0, 0]],
      context: "Response Header",
      severity: "high",
      confirmed: true,
      source: "URL",
      aggressive: [],
      headers: ["Location"],
      redirectPosition: "host-suffix",
    });
    expect(out).toContain("the value ends the host: `.evil.com` makes it an attacker's subdomain");
    expect(out).toContain("Test: `.evil.com`");
  });

  test("snippets escape backticks, pipes and backslashes", () => {
    const out = generateReport(
      {
        name: "q",
        matches: [[0, 3]],
        context: "html",
        severity: "high",
        confirmed: true,
        source: "URL",
        value: "abc",
        aggressive: ["<"],
      },
      "abc|`\\",
    );
    expect(out).toContain("`abc\\|\\`\\\\` (offset 0)");
  });
});

describe("generateReport encodings that got through", () => {
  function report(variants: Record<string, EncodingVariant[]> | undefined, refusedForms?: number) {
    return generateReport(
      {
        name: "q",
        matches: [[0, 1]],
        context: "HTML",
        severity: "high",
        confirmed: true,
        source: "URL",
        aggressive: ["<", ">"],
        ...(variants ? { variants } : {}),
        ...(refusedForms ? { refusedForms } : {}),
      },
      "",
    );
  }

  test("the test payload uses a browser-layer form before an earlier server-layer one", () => {
    const out = report({
      "<": [
        { form: "&#60;", via: "html-entity", layer: "server" },
        { form: "%3C", via: "double-url", layer: "browser" },
      ],
      ">": [{ form: "&#62;", via: "html-entity", layer: "server" }],
    });
    expect(out).toContain("Test: `%3Cimg src=x onerror=alert(1)&#62;`");
  });

  test("lists every form in a table, escaping | and fencing a backtick", () => {
    const out = report({
      "<": [
        { form: "a|b", via: "x", layer: "server" },
        { form: "`", via: "y", layer: "browser" },
      ],
    });
    expect(out).toContain(
      "**Encodings that got through:**\n\n| Char | Form | Encoding | Decoded by |\n|---|---|---|---|\n",
    );
    expect(out).toContain("| `<` | `a\\|b` | x | server |\n| `<` | `` ` `` | y | browser |\n");
  });

  test("a form's backslash is shown once; a control char as its escape", () => {
    const out = report({
      "'": [{ form: "\\u{27}", via: "js-unicode-braced", layer: "server" }],
      "<": [{ form: "a\tb\u0001", via: "z", layer: "browser" }],
    });
    expect(out).toContain("| `'` | `\\u{27}` | js-unicode-braced | server |");
    expect(out).toContain("| `<` | `a\\tb\\u0001` | z | browser |");
  });

  test("no table and no refused line when every char arrived raw", () => {
    const out = report(undefined);
    expect(out).not.toContain("Encodings that got through");
    expect(out).not.toContain("Refused forms");
  });

  test("counts refused forms, singular and plural", () => {
    expect(report(undefined, 1)).toContain(
      "**Refused forms:** 1 encoded form made the server refuse the value\n",
    );
    expect(report(undefined, 7)).toContain(
      "**Refused forms:** 7 encoded forms made the server refuse the value\n",
    );
  });

  test("REFLECTOR_DATA carries variants in place of via", () => {
    const variants: Record<string, EncodingVariant[]> = {
      "<": [{ form: "&#60;", via: "html-entity", layer: "server" }],
    };
    const block = buildStructuredDataBlock([
      {
        name: "q",
        matches: [[0, 1]],
        context: "HTML",
        severity: "high",
        confirmed: true,
        aggressive: ["<"],
        variants,
      },
    ]);
    expect(block).toContain(`"variants":${JSON.stringify(variants)}`);
    expect(block).not.toContain('"via":{');
  });
});

describe("trapped handler and javascript: URL values", () => {
  function report(context: string, aggressive: string[], jsTrap?: JsTrap) {
    return generateReport(
      {
        name: "(param name)",
        matches: [[0, 1]],
        context,
        severity: "critical",
        confirmed: true,
        source: "ParamName",
        aggressive,
        ...(jsTrap ? { jsTrap } : {}),
      },
      "",
    );
  }
  const PAREN_FREE = ["'", "=", ">", "{", "}", ",", "+", "/", "*"];

  test("a quoted string whose quote and parens arrive breaks out with a call", () => {
    const out = report("JavaScript URI", ["'", "(", ")", ";"], "'");
    expect(out).toContain("Value sits in a '-quoted string of the JS the javascript: URL runs");
    expect(out).toContain("Test: `'-alert(1)-'`");
    expect(out).not.toContain("direct XSS");
  });

  test("blocked parens describe a paren-free call when its chars arrive", () => {
    const out = report("JavaScript URI", PAREN_FREE, "'");
    expect(out).toContain("`(` `)` are blocked, but a call without them works");
    expect(out).toContain("`x=x=>{throw/**/onerror=alert,1}`");
    expect(out).toContain("`window+''`");
    expect(out).not.toContain("Test:");
  });

  test("without a comment, the paren-free call uses a space", () => {
    const out = report(
      "JavaScript URI",
      PAREN_FREE.filter((char) => char !== "*"),
      "'",
    );
    expect(out).toContain("`x=x=>{throw onerror=alert,1}`");
  });

  test("blocked parens without the paren-free chars say so and give no payload", () => {
    const out = report("JavaScript URI", ["'", "//", ";"], "'");
    expect(out).toContain("the chars for a call without them did not all arrive");
    expect(out).not.toContain("Test:");
  });

  test("a // comment in a javascript: URL ends with an encoded line break", () => {
    const out = report("JavaScript URI", ["\n", "("], "comment");
    expect(out).toContain("Value sits in a // comment of the JS the javascript: URL runs");
    expect(out).toContain("Test: `%0Aalert(1)//`");
  });

  test("an event handler string uses its own quote and an entity line break", () => {
    expect(report("Event Handler Attribute", ['"', "("], '"')).toContain('Test: `"-alert(1)-"`');
    expect(report("Event Handler Attribute", ["\n", "("], "comment")).toContain(
      "Test: `&#10;alert(1)//`",
    );
  });

  test("a trap whose delimiter did not arrive keeps the context's own report", () => {
    const out = report("Event Handler Attribute", ['"'], "'");
    expect(out).toContain("Event handler injection");
    expect(out).not.toContain("Value sits in");
  });

  test("no trap keeps the javascript: URL report", () => {
    expect(report("JavaScript URI", ["("])).toContain("JavaScript URI injection (direct XSS)");
  });
});
