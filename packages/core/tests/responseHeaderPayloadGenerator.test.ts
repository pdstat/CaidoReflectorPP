import { ResponseHeaderPayloadGenerator } from "#payload/responseHeaderPayloadGenerator";
import { standardHooks } from "#core/hooks";

const HOOKS = standardHooks(() => undefined);

describe("ResponseHeaderPayloadGenerator.buildPlan", () => {
  test("single header (Location) includes expected chars with no duplicates", () => {
    const plan = ResponseHeaderPayloadGenerator.buildPlan(HOOKS, ["Location"]);
    // Expected base chars for Location header (from implementation)
    const expected = new Set([":", "/", "?", "#", "&", "=", "%", " ", "<", '"', "'", "\\"]);
    const chars = plan.markers.map((marker) => marker.ch);
    // All expected present
    for (const char of expected) {
      expect(chars).toContain(char);
    }
    // No duplicate characters
    expect(new Set(chars).size).toBe(chars.length);
    // injectedValue is concatenation of all marker needles in order
    const concatenated = plan.markers.map((marker) => marker.needle).join("");
    expect(plan.injectedValue).toBe(concatenated);
    // Each marker needle should wrap an encoded char (encodeURIComponent) between random pre/suf
    for (const marker of plan.markers) {
      // Basic shape: pre + encoded(ch) + suf
      expect(marker.needle.startsWith(marker.pre)).toBe(true);
      expect(marker.needle.endsWith(marker.suf)).toBe(true);
      const inner = marker.needle.slice(
        marker.pre.length,
        marker.needle.length - marker.suf.length,
      );
      expect(inner.length).toBeGreaterThan(0); // encoded char length may vary
    }
  });

  test("multiple headers merge charsets & extraChars deduped", () => {
    const plan = ResponseHeaderPayloadGenerator.buildPlan(
      HOOKS,
      ["Location", "Set-Cookie"],
      ["X", ";"],
    );
    const chars = new Set(plan.markers.map((marker) => marker.ch));
    // From Location + Set-Cookie we expect semicolon, comma, etc.
    [";", ",", ":", "/", "?", "#", "&", "=", "%", " ", "<", '"', "'", "\\", "X"].forEach((char) => {
      expect(chars.has(char)).toBe(true);
    });
    // Ensure only one semicolon (dedup)
    expect(plan.markers.filter((marker) => marker.ch === ";").length).toBe(1);
    // Ensure extra char X present exactly once
    expect(plan.markers.filter((marker) => marker.ch === "X").length).toBe(1);
  });

  test.each([0, 0.1, 0.5, 0.99])(
    "the percent marker's suffix never starts with a hex digit (random %d)",
    (value) => {
      const hooks = { random: () => value };
      const plan = ResponseHeaderPayloadGenerator.buildPlan(hooks, [], ["%"]);
      const suffix = plan.markers[0]?.suf ?? "";
      expect(suffix).toMatch(/^[g-z][a-z0-9]+$/);
      expect(suffix.length).toBe(plan.markers[0]?.pre.length);
    },
  );
});

describe("ResponseHeaderPayloadGenerator.detect", () => {
  test("detects the reflected chars", () => {
    const plan = ResponseHeaderPayloadGenerator.buildPlan(HOOKS, ["Location"], []);
    const colon = plan.markers.find((marker) => marker.ch === ":");
    const slash = plan.markers.find((marker) => marker.ch === "/");
    expect(colon && slash).toBeTruthy();
    if (!colon || !slash) {
      throw new Error("the plan has no : or / marker");
    }
    // Server reflected decoded characters, so construct literal needles using pre + ch + suf
    const headerValue = [colon, slash]
      .map((marker) => marker.pre + marker.ch + marker.suf)
      .join("");
    const headers: Record<string, string> = { location: headerValue };
    const result = ResponseHeaderPayloadGenerator.detect(headers, plan.markers);
    expect(new Set(result.allowedChars)).toEqual(new Set([":", "/"]));
  });

  test("CR and LF are not char-probed: CRLF is detected structurally (analysis/crlf.ts)", () => {
    const plan = ResponseHeaderPayloadGenerator.buildPlan(HOOKS, ["Location", "X-Custom"], []);
    expect(plan.markers.some((marker) => marker.ch === "\n" || marker.ch === "\r")).toBe(false);
  });

  test("case-insensitive alphabetic detection when reflected char changes case", () => {
    const plan = ResponseHeaderPayloadGenerator.buildPlan(
      HOOKS,
      ["Access-Control-Allow-Credentials"],
      [],
    );
    // Choose one alphabetic marker, e.g., 't'
    const markerT = plan.markers.find((marker) => marker.ch === "t");
    expect(markerT).toBeTruthy();
    if (!markerT) {
      throw new Error("the plan has no t marker");
    }
    // Simulate server reflecting uppercase 'T' instead of lowercase
    const headerValue = markerT.pre + "T" + markerT.suf;
    const headers: Record<string, string> = { "access-control-allow-credentials": headerValue };
    const result = ResponseHeaderPayloadGenerator.detect(headers, plan.markers);
    expect(result.allowedChars).toContain("t");
  });
});
