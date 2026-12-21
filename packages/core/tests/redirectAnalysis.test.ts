import {
  detectRedirectPosition,
  getSubdomainBreakoutChars,
  classifyRedirectSeverity,
} from "#analysis/redirectAnalysis";

describe("detectRedirectPosition", () => {
  test("a backslash after the leading / reads as // (host)", () => {
    expect(detectRedirectPosition("/\\C.invalid/", "C.invalid", "Location", "https")).toBe("host");
    expect(detectRedirectPosition("https:/\\C.invalid/", "C.invalid", "Location", "https")).toBe(
      "host",
    );
  });
  // A scheme with fewer than two slashes names a host only when it is not the page's own:
  // checked in headless Chromium, where "https:/host" from an https page stays on the page.
  describe("a scheme with one / or none names a host only on a page of the other scheme", () => {
    test.each([
      ["https", "http:/C.invalid/", "host"],
      ["https", "http:C.invalid/", "host"],
      ["https", "https:/C.invalid/", "path-root"],
      ["https", "HTTPS:/C.invalid/", "path-root"],
      ["https", "https:\\C.invalid/", "path-root"],
      ["https", "https:C.invalid/", "path-root"],
      ["https", "https:/\\C.invalid/", "host"],
      ["https", "https:\\/C.invalid/", "host"],
      ["https", "https:/x/C.invalid/", "path"],
      ["https", "https:/x?C.invalid/", "query"],
      ["https", "https:x#C.invalid/", "fragment"],
      ["http", "https:/C.invalid/", "host"],
      ["http", "http:/C.invalid/", "path-root"],
      ["http", "http:C.invalid/", "path-root"],
    ] as const)("on an %s page %s is %s", (scheme, location, position) => {
      const isLeaving = new URL(location, `${scheme}://target.com/x`).host === "c.invalid";
      expect(position === "host").toBe(isLeaving);
      expect(detectRedirectPosition(location, "C.invalid", "Location", scheme)).toBe(position);
    });
  });
  test("a host before \\@ is the host, whatever follows the @", () => {
    expect(
      detectRedirectPosition("https://C.invalid\\@shop.example/", "C.invalid", "Location", "https"),
    ).toBe("host");
  });
  // Each case is checked against how a browser (the WHATWG URL parser) reads the Location:
  // the value is a host only where the browser's host is the canary's.
  describe("an @ is a user name only before the authority ends", () => {
    test.each([
      ["https://C.invalid\\@target.com/", "host"],
      ["https://user@C.invalid/", "host"],
      ["https://user:pw@C.invalid/", "host"],
      ["https://target.com\\@C.invalid/", "path"],
      ["https://target.com/@C.invalid/", "path"],
      ["https://target.com?@C.invalid/", "query"],
      ["https://target.com#@C.invalid/", "fragment"],
      ["https://target.com?q=C.invalid", "query"],
      ["https://target.com#C.invalid", "fragment"],
      ["https://target.com\\C.invalid", "path"],
      ["https://C.invalid%5C@target.com/", "userinfo"],
      ["https://C.invalid%2F@target.com/", "userinfo"],
      ["https://C.invalid:x@target.com/", "userinfo"],
      ["https://user:C.invalid@target.com/", "userinfo"],
    ])("%s is %s", (location, position) => {
      const isLeaving = new URL(location, "https://target.com/x").host === "c.invalid";
      expect(position === "host").toBe(isLeaving);
      expect(detectRedirectPosition(location, "C.invalid", "Location", "https")).toBe(position);
    });
  });

  describe("full-url control", () => {
    test("entire header value is the param", () => {
      expect(detectRedirectPosition("test123", "test123", "Location", "https")).toBe("full-url");
    });

    test("param at start with path suffix", () => {
      expect(detectRedirectPosition("test123/page", "test123", "Location", "https")).toBe(
        "full-url",
      );
    });

    test("param at start with query suffix", () => {
      expect(detectRedirectPosition("test123?x=1", "test123", "Location", "https")).toBe(
        "full-url",
      );
    });

    test("empty header returns unknown", () => {
      expect(detectRedirectPosition("", "test", "Location", "https")).toBe("unknown");
    });
  });

  describe("scheme position", () => {
    test("param before ://", () => {
      expect(
        detectRedirectPosition("test123://target.com/path", "test123", "Location", "https"),
      ).toBe("scheme");
    });

    test("param before :// with no path", () => {
      expect(detectRedirectPosition("test123://target.com", "test123", "Location", "https")).toBe(
        "scheme",
      );
    });
  });

  describe("host position", () => {
    test("param after https:// with path suffix", () => {
      expect(detectRedirectPosition("https://test123/path", "test123", "Location", "https")).toBe(
        "host",
      );
    });

    test("param after https:// with no suffix", () => {
      expect(detectRedirectPosition("https://test123", "test123", "Location", "https")).toBe(
        "host",
      );
    });

    test("param after protocol-relative //", () => {
      expect(detectRedirectPosition("//test123/page", "test123", "Location", "https")).toBe("host");
    });

    test("param after userinfo@ (host after @)", () => {
      expect(
        detectRedirectPosition("https://safe.example@test123/page", "test123", "Location", "https"),
      ).toBe("host");
    });

    test("param after user:pass@ (host after @)", () => {
      expect(
        detectRedirectPosition("https://user:pass@test123/page", "test123", "Location", "https"),
      ).toBe("host");
    });

    test("param after http://", () => {
      expect(detectRedirectPosition("http://test123/", "test123", "Location", "https")).toBe(
        "host",
      );
    });
  });

  describe("subdomain position", () => {
    test("param after https:// with dot suffix", () => {
      expect(
        detectRedirectPosition("https://test123.target.com/path", "test123", "Location", "https"),
      ).toBe("subdomain");
    });

    test("param after https:// with dot suffix and no path", () => {
      expect(
        detectRedirectPosition("https://test123.target.com", "test123", "Location", "https"),
      ).toBe("subdomain");
    });

    test("param after existing subdomain label", () => {
      expect(
        detectRedirectPosition(
          "https://sub.test123.target.com/path",
          "test123",
          "Location",
          "https",
        ),
      ).toBe("subdomain");
    });

    test("param after protocol-relative with dot suffix", () => {
      expect(
        detectRedirectPosition("//test123.target.com/path", "test123", "Location", "https"),
      ).toBe("subdomain");
    });

    test("param after userinfo@ with dot suffix", () => {
      expect(
        detectRedirectPosition(
          "https://user@test123.target.com/path",
          "test123",
          "Location",
          "https",
        ),
      ).toBe("subdomain");
    });
  });

  describe("host-suffix position: the value ends the host", () => {
    test.each([
      ["https://target.comtest123/path", "appended to the host, then a path"],
      ["https://target.comtest123", "appended to the host, nothing after"],
      ["https://www.test123?next=1", "after a label's dot, then a query"],
      ["https://target.comtest123#x", "then a fragment"],
      ["https://target.comtest123:8443/", "then a port"],
      ["//target.comtest123/path", "protocol-relative"],
    ])("%s (%s)", (url) => {
      expect(detectRedirectPosition(url, "test123", "Location", "https")).toBe("host-suffix");
    });

    test("in the middle of a label is still a subdomain", () => {
      expect(
        detectRedirectPosition("https://atest123b.target.com/", "test123", "Location", "https"),
      ).toBe("subdomain");
    });

    test("is high with no breakout char at all", () => {
      expect(classifyRedirectSeverity("host-suffix", [])).toBe("high");
    });
  });

  describe("path position", () => {
    test("param in path segment", () => {
      expect(
        detectRedirectPosition("https://target.com/test123/page", "test123", "Location", "https"),
      ).toBe("path");
    });

    test("param as entire path", () => {
      expect(
        detectRedirectPosition("https://target.com/test123", "test123", "Location", "https"),
      ).toBe("path");
    });

    test("param in relative path", () => {
      expect(detectRedirectPosition("/redirect/test123/page", "test123", "Location", "https")).toBe(
        "path",
      );
    });

    test("param right after the leading / is path-root", () => {
      expect(detectRedirectPosition("/test123", "test123", "Location", "https")).toBe("path-root");
    });

    test("path-root is high when / or \\ survives (//host), else low", () => {
      expect(classifyRedirectSeverity("path-root", ["/"])).toBe("high");
      expect(classifyRedirectSeverity("path-root", ["\\"])).toBe("high");
      expect(classifyRedirectSeverity("path-root", [".", ":"])).toBe("low");
    });
  });

  describe("query position", () => {
    test("param in query value", () => {
      expect(
        detectRedirectPosition(
          "https://target.com/page?next=test123",
          "test123",
          "Location",
          "https",
        ),
      ).toBe("query");
    });

    test("param in query with multiple params", () => {
      expect(
        detectRedirectPosition(
          "https://target.com/page?a=1&next=test123&b=2",
          "test123",
          "Location",
          "https",
        ),
      ).toBe("query");
    });

    test("param in relative URL query", () => {
      expect(detectRedirectPosition("/page?redirect=test123", "test123", "Location", "https")).toBe(
        "query",
      );
    });

    test("bare query string", () => {
      expect(detectRedirectPosition("?q=test123", "test123", "Location", "https")).toBe("query");
    });
  });

  describe("fragment position", () => {
    test("param in fragment", () => {
      expect(
        detectRedirectPosition("https://target.com/page#test123", "test123", "Location", "https"),
      ).toBe("fragment");
    });

    test("param in fragment after query", () => {
      expect(
        detectRedirectPosition(
          "https://target.com/page?q=1#test123",
          "test123",
          "Location",
          "https",
        ),
      ).toBe("fragment");
    });

    test("param in relative URL fragment", () => {
      expect(detectRedirectPosition("/page?q=1#test123", "test123", "Location", "https")).toBe(
        "fragment",
      );
    });
  });

  describe("Refresh header", () => {
    test("extracts URL after N; url= prefix", () => {
      expect(
        detectRedirectPosition("5; url=https://test123/path", "test123", "Refresh", "https"),
      ).toBe("host");
    });

    test("extracts URL after 0;url= (no space)", () => {
      expect(
        detectRedirectPosition("0;url=https://target.com/test123", "test123", "Refresh", "https"),
      ).toBe("path");
    });

    test("full URL control in Refresh", () => {
      expect(detectRedirectPosition("0; url=test123", "test123", "Refresh", "https")).toBe(
        "full-url",
      );
    });

    test("subdomain in Refresh", () => {
      expect(
        detectRedirectPosition("5; URL=https://test123.target.com/", "test123", "Refresh", "https"),
      ).toBe("subdomain");
    });
  });

  describe("edge cases", () => {
    test("empty param value returns unknown", () => {
      expect(detectRedirectPosition("https://target.com", "", "Location", "https")).toBe("unknown");
    });

    test("param not found returns unknown", () => {
      expect(
        detectRedirectPosition("https://target.com/page", "nothere", "Location", "https"),
      ).toBe("unknown");
    });

    test("case-insensitive matching", () => {
      expect(
        detectRedirectPosition("https://TEST123.target.com/", "test123", "Location", "https"),
      ).toBe("subdomain");
    });

    test("port position returns unknown", () => {
      expect(
        detectRedirectPosition("https://target.com:test123/path", "test123", "Location", "https"),
      ).toBe("unknown");
    });
  });
});

describe("getSubdomainBreakoutChars", () => {
  test("identifies ? as breakout", () => {
    expect(getSubdomainBreakoutChars(["?", "a", "b"])).toEqual(["?"]);
  });

  test("identifies / as breakout", () => {
    expect(getSubdomainBreakoutChars(["/", "="])).toEqual(["/"]);
  });

  test("identifies # as breakout", () => {
    expect(getSubdomainBreakoutChars(["#"])).toEqual(["#"]);
  });

  test("identifies \\ as breakout", () => {
    expect(getSubdomainBreakoutChars(["\\"])).toEqual(["\\"]);
  });

  test("identifies multiple breakout chars", () => {
    expect(getSubdomainBreakoutChars(["?", "/", "#", "\\", ":", "="])).toEqual([
      "?",
      "/",
      "#",
      "\\",
    ]);
  });

  test("returns empty for non-breakout chars", () => {
    expect(getSubdomainBreakoutChars([":", "=", "&", "<"])).toEqual([]);
  });

  test("returns empty for empty input", () => {
    expect(getSubdomainBreakoutChars([])).toEqual([]);
  });
});

describe("classifyRedirectSeverity", () => {
  test("full-url is high", () => {
    expect(classifyRedirectSeverity("full-url", [])).toBe("high");
  });

  test("host is high", () => {
    expect(classifyRedirectSeverity("host", [])).toBe("high");
  });

  test("scheme is high", () => {
    expect(classifyRedirectSeverity("scheme", [])).toBe("high");
  });

  test("subdomain without breakout is medium", () => {
    expect(classifyRedirectSeverity("subdomain", [":"])).toBe("medium");
  });

  test("subdomain with ? breakout is high", () => {
    expect(classifyRedirectSeverity("subdomain", ["?"])).toBe("high");
  });

  test("subdomain with / breakout is high", () => {
    expect(classifyRedirectSeverity("subdomain", ["/", ":"])).toBe("high");
  });

  test("subdomain with # breakout is high", () => {
    expect(classifyRedirectSeverity("subdomain", ["#"])).toBe("high");
  });

  test("subdomain with \\ breakout is high", () => {
    expect(classifyRedirectSeverity("subdomain", ["\\"])).toBe("high");
  });

  test("path on a fixed host is low", () => {
    expect(classifyRedirectSeverity("path", ["/", "?", "'"])).toBe("low");
  });

  test("query is low", () => {
    expect(classifyRedirectSeverity("query", ["&", "="])).toBe("low");
  });

  test("fragment is low", () => {
    expect(classifyRedirectSeverity("fragment", [])).toBe("low");
  });

  test("unknown with / falls back to high", () => {
    expect(classifyRedirectSeverity("unknown", ["/"])).toBe("high");
  });

  test("unknown with : falls back to high", () => {
    expect(classifyRedirectSeverity("unknown", [":"])).toBe("high");
  });

  test("unknown without redirect chars is medium", () => {
    expect(classifyRedirectSeverity("unknown", ["="])).toBe("medium");
  });

  test("undefined position with / falls back to high", () => {
    expect(classifyRedirectSeverity(undefined, ["/"])).toBe("high");
  });

  test("undefined position without redirect chars is medium", () => {
    expect(classifyRedirectSeverity(undefined, ["="])).toBe("medium");
  });
});

describe("short-value host collision (canary resolves the true position)", () => {
  // Server builds Location from a rurl param, then appends the top-level params.
  // The controlled reflection is the trailing &gdpr=<value>, a query position.
  const location =
    "https://sync.1rx.io/usersync3/oneview//cookieval?zcc=0&sspret=1&gdpr=1&gdpr_consent=CQxyz&gdpr=VALUE";

  test("re-searching a short value matches an incidental earlier occurrence (the trap)", () => {
    // "1" first appears inside the host "1rx.io", so the value-based search mis-reads a
    // trailing-query reflection as a subdomain-position one.
    const loc = location.replace("gdpr=VALUE", "gdpr=1");
    expect(detectRedirectPosition(loc, "1", "Location", "https")).toBe("subdomain");
  });

  test("the unique canary reflects only at the controlled trailing-query position", () => {
    const loc = location.replace("VALUE", "hdrcanary7weisdka");
    expect(detectRedirectPosition(loc, "hdrcanary7weisdka", "Location", "https")).toBe("query");
  });

  test("a canary that lands at the host start is still a real open redirect", () => {
    expect(
      detectRedirectPosition(
        "https://hdrcanary7weisdka.evil.com/p",
        "hdrcanary7weisdka",
        "Location",
        "https",
      ),
    ).toBe("subdomain");
  });
});
