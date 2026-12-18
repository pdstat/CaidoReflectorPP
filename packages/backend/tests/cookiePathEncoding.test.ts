import type { AnalyzedReflectedParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { runFixture, type EscapeSpec, type ReflectionSpec } from "./replay/replayHarness.js";

// Gap plan E10: Cookie and Path values take the encoded-form sweep and the decoded baseline.
const page = (inner: string) =>
  `<html><head><meta charset="utf-8"></head><body>${inner}</body></html>`;
const template = page(`<p>__REFLECT__</p>`);
const decodeEntities = (v: string) =>
  v
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(+n))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
const stripThenDecode: EscapeSpec = { map: { "<": "drop", ">": "drop" }, custom: decodeEntities };
const firstVia = (f: AnalyzedReflectedParameter | undefined, ch: string): string | undefined =>
  f?.variants?.[ch]?.[0]?.via;

type Source = {
  request: { cookies?: string; path: string };
  reflection: Pick<ReflectionSpec, "source" | "param">;
};
const COOKIE = (value: string): Source => ({
  request: { cookies: `u=${value}`, path: "/p" },
  reflection: { source: "Cookie", param: "u" },
});
const PATH = (value: string): Source => ({
  request: { path: `/p/${value}` },
  reflection: { source: "Path", param: "1" },
});

function found(name: string, source: Source, baselineValue: string, escape: EscapeSpec) {
  return runFixture({
    name,
    request: { host: `${name}.cookiepath.example.com`, ...source.request },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace("__REFLECT__", baselineValue),
    },
    reflection: { ...source.reflection, bodyTemplate: template, escape },
  }).then((r) => r.body.find((p) => p.source === source.reflection.source));
}

beforeEach(() => configStore.set("extendedProbes", true));

describe.each([
  ["Cookie", COOKIE],
  ["Path", PATH],
] as const)("a %s value", (_name, source) => {
  test("with < stripped and entities decoded is high via an entity", async () => {
    const f = await found(`sweep${_name}`, source("refval123"), "refval123", stripThenDecode);
    expect(f).toMatchObject({ confirmed: true, severity: "high" });
    expect(f?.aggressive).toContain("<");
    expect(firstVia(f, "<")).toBe("html-entity");
  });

  test("sent entity-encoded and reflected decoded is found by the decoded baseline", async () => {
    const value = _name === "Cookie" ? "refval123%26lt%3Bx" : "refval123&lt;x";
    const wire = _name === "Cookie" ? value : encodeURIComponent(value);
    const f = await found(`decoded${_name}`, source(wire), "refval123<x", stripThenDecode);
    expect(f).toMatchObject({ confirmed: true, serverDecodes: "entity" });
  });
});
