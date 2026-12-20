import { buildEndpoint } from "#utils/http";
import { fakeRequest } from "#fakes/caido";
import { passesContentTypeGating, isJsContentType } from "#utils/http";

const HTML_TYPES = ["text/html", "application/xhtml+xml"];

describe("buildEndpoint", () => {
  // Add a test for building the http endpoint
  it("should build correct HTTP endpoint", () => {
    const req = fakeRequest({ url: "http://example.com/test" });
    const endpoint = buildEndpoint(req);
    expect(endpoint).toBe("http://example.com/test");
  });

  // Add a test for building the https endpoint
  it("should build correct HTTPS endpoint", () => {
    const req = fakeRequest({ url: "https://secure.example.com/secure" });
    const endpoint = buildEndpoint(req);
    expect(endpoint).toBe("https://secure.example.com/secure");
  });
});

describe("isJsContentType", () => {
  test("recognizes JS content types regardless of params/case", () => {
    expect(isJsContentType("application/javascript")).toBe(true);
    expect(isJsContentType("text/javascript; charset=UTF-8")).toBe(true);
    expect(isJsContentType("Application/X-JavaScript")).toBe(true);
    expect(isJsContentType(["text/javascript"])).toBe(true);
  });
  test("rejects non-JS content types", () => {
    expect(isJsContentType("text/html")).toBe(false);
    expect(isJsContentType("application/json")).toBe(false);
    expect(isJsContentType(undefined)).toBe(false);
    expect(isJsContentType("")).toBe(false);
  });
  test("does not pass standard content-type gating (JS is handled separately)", () => {
    expect(passesContentTypeGating("application/javascript", undefined, HTML_TYPES)).toBe(false);
    expect(passesContentTypeGating("text/javascript", undefined, HTML_TYPES)).toBe(false);
  });
});

describe("passesContentTypeGating", () => {
  test("returns true for explicit html content-type", () => {
    expect(passesContentTypeGating("text/html; charset=UTF-8", undefined, HTML_TYPES)).toBe(true);
  });

  test("returns true for xhtml+xml (html-like)", () => {
    expect(passesContentTypeGating("application/xhtml+xml", undefined, HTML_TYPES)).toBe(true);
  });

  test("returns true when content-type missing and no nosniff header (sniffable)", () => {
    expect(passesContentTypeGating(undefined, undefined, HTML_TYPES)).toBe(true);
    expect(passesContentTypeGating([], [], HTML_TYPES)).toBe(true);
  });

  test("returns false for non html-like type with nosniff present", () => {
    expect(passesContentTypeGating("application/json", "nosniff", HTML_TYPES)).toBe(false);
    // nosniff in list + mixed casing
    expect(passesContentTypeGating(["application/json"], ["X", "NoSnIfF"], HTML_TYPES)).toBe(false);
  });

  test("returns false for non html-like when nosniff absent (present non-html CT blocks)", () => {
    expect(passesContentTypeGating("application/json", undefined, HTML_TYPES)).toBe(false);
  });

  test("array inputs pick first non-empty CT value", () => {
    expect(passesContentTypeGating(["", "text/html"], undefined, HTML_TYPES)).toBe(true);
    // second element non html-like with CT present -> blocked
    expect(passesContentTypeGating(["   ", "application/json"], undefined, HTML_TYPES)).toBe(false);
  });

  test("nosniff detection is case-insensitive and comma tolerant", () => {
    expect(passesContentTypeGating("application/json", "X-NoSnIfF, something", HTML_TYPES)).toBe(
      false,
    );
  });
});
