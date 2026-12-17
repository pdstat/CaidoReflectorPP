import { SCHEME_VARIANTS, urlSchemeIsJavascript } from "../src/utils/scheme.js";

describe("urlSchemeIsJavascript", () => {
  test.each([
    "javascript:",
    "JaVaScRiPt:",
    "java\tscript:",
    "java\nscript:",
    "java\rscript:",
    "\u0001javascript:",
    "  javascript:",
    "\u0000\u001fjavascript:",
  ])("reads %j as javascript:", (prefix) => {
    expect(urlSchemeIsJavascript(prefix)).toBe(true);
  });

  test.each([
    "",
    "javascript",
    "javascript;",
    "xjavascript:",
    "/javascript:",
    "java script:",
    "javascript%3a",
  ])("does not read %j as javascript:", (prefix) => {
    expect(urlSchemeIsJavascript(prefix)).toBe(false);
  });

  test("tries the plain form first", () => {
    expect(SCHEME_VARIANTS[0]).toBe("javascript:");
  });
});
