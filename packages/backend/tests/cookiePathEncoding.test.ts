import type { AnalyzedReflectedParameter } from "#core/types";
import { testEngine } from "#fakes/engine";
import { runFixture, type EscapeSpec, type ReflectionSpec } from "./replay/replayHarness.js";

// Gap plan E10: Cookie and Path values take the encoded-form sweep and the decoded baseline.
function page(inner: string) {
  return `<html><head><meta charset="utf-8"></head><body>${inner}</body></html>`;
}
const TEMPLATE = page(`<p>__REFLECT__</p>`);
function decodeEntities(value: string) {
  return value
    .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(+code))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}
const stripThenDecode: EscapeSpec = { map: { "<": "drop", ">": "drop" }, custom: decodeEntities };
function firstVia(
  finding: AnalyzedReflectedParameter | undefined,
  char: string,
): string | undefined {
  return finding?.variants?.[char]?.[0]?.via;
}

type Source = {
  request: { cookies?: string; path: string };
  reflection: Pick<ReflectionSpec, "source" | "param">;
};
function cookieSource(value: string): Source {
  return {
    request: { cookies: `u=${value}`, path: "/p" },
    reflection: { source: "Cookie", param: "u" },
  };
}
function pathSource(value: string): Source {
  return {
    request: { path: `/p/${value}` },
    reflection: { source: "Path", param: "1" },
  };
}

function found(name: string, source: Source, baselineValue: string, escape: EscapeSpec) {
  return runFixture({
    name,
    request: { host: `${name}.cookiepath.example.com`, ...source.request },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: TEMPLATE.replace("__REFLECT__", baselineValue),
    },
    reflection: { ...source.reflection, bodyTemplate: TEMPLATE, escape },
  }).then((result) => result.body.find((param) => param.source === source.reflection.source));
}

beforeEach(() => {
  testEngine.setOptions({ extendedProbes: true });
});

describe.each([
  ["Cookie", cookieSource],
  ["Path", pathSource],
] as const)("a %s value", (sourceName, source) => {
  test("with < stripped and entities decoded is high via an entity", async () => {
    const finding = await found(
      `sweep${sourceName}`,
      source("refval123"),
      "refval123",
      stripThenDecode,
    );
    expect(finding).toMatchObject({ confirmed: true, severity: "high" });
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBe("html-entity");
  });

  test("sent entity-encoded and reflected decoded is found by the decoded baseline", async () => {
    const value = sourceName === "Cookie" ? "refval123%26lt%3Bx" : "refval123&lt;x";
    const wire = sourceName === "Cookie" ? value : encodeURIComponent(value);
    const finding = await found(
      `decoded${sourceName}`,
      source(wire),
      "refval123<x",
      stripThenDecode,
    );
    expect(finding).toMatchObject({ confirmed: true, serverDecodes: "entity" });
  });
});
