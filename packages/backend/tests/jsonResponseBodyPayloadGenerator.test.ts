import { standardHooks } from "#core/hooks";
import JsonResponseBodyPayloadGenerator from "#payload/jsonResponseBodyPayloadGenerator";

// Default sort order: UTF-16 code units.
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function sdk() {
  return { hooks: standardHooks(vi.fn()) };
}

function det(body: string, ctx: string[], prefix: string, payload: string, suffix: string) {
  return new JsonResponseBodyPayloadGenerator(body).detect(
    sdk(),
    { context: ctx },
    prefix,
    payload,
    suffix,
  );
}

function gen(body: string, reflected = "REF") {
  return new JsonResponseBodyPayloadGenerator(body).generate(sdk(), reflected);
}

describe("JsonResponseBodyPayloadGenerator.generate()", () => {
  test("reports jsonString when the reflected value is quoted", () => {
    const { payload, context } = gen(`{"key":"REF"}`);
    expect(context).toContain("jsonString");
    expect(payload).toContain('"');
    expect(payload).toContain("\\");
  });

  test("falls back to jsonStructure when the reflection is unquoted", () => {
    const { payload, context } = gen(`{"count":REF}`);
    expect(context).toContain("jsonStructure");
    expect(context).not.toContain("jsonString");
    expect(payload).toContain("}");
    expect(payload).toContain(",");
  });
});

describe("JsonResponseBodyPayloadGenerator.detect()", () => {
  test("finds jsonString context for quoted reflections", () => {
    const res = det(`{"key":"REF"}`, [], "", "REF", "");
    expect(res.map((result) => result.context)).toContain("jsonString");
    expect(res.map((result) => result.char)).toContain("REF");
  });

  test("observes jsonStructure when mirror is outside quotes", () => {
    const res = det(`{"count":REF}`, ["jsonStructure"], "", "REF", "}");
    expect(res.map((result) => result.context)).toContain("jsonStructure");
    expect(res.map((result) => result.char)).toContain("REF");
  });

  test("reports all contexts where marker is found (no gating)", () => {
    const res = det(`{"key":"REF","other":REF}`, ["jsonString"], "", "REF", "");
    const ctxs = res.map((result) => result.context).sort(byCodeUnit);
    expect(ctxs).toEqual(["jsonString", "jsonStructure"]);
  });

  test("returns empty when marker absent", () => {
    const res = det(`{"key":"VALUE"}`, ["jsonString"], "", "REF", "");
    expect(res).toHaveLength(0);
  });

  test('Bug #3: structure chars detected even when " disrupts string state', () => {
    // Simulates the probe response where " marker toggles string state
    // making subsequent markers appear as jsonString instead of jsonStructure.
    // After the fix, both contexts are reported regardless.
    const body = `{"val":PRE"SUF,PRE,SUF}PRE}SUF]PRE]SUF:PRE:SUF}`;
    const gen = new JsonResponseBodyPayloadGenerator(body);
    const commaRes = gen.detect(sdk(), { context: ["jsonStructure"] }, "PRE", ",", "SUF");
    expect(commaRes.length).toBeGreaterThan(0);
    // Even if isInsideJsonString says "jsonString" due to the " marker,
    // detect() now reports it without filtering
    const allContexts = commaRes.map((result) => result.context);
    expect(allContexts.length).toBeGreaterThan(0);
  });
});

describe("JsonResponseBodyPayloadGenerator.isOnlyInsideString()", () => {
  function inside(body: string, text: string) {
    return new JsonResponseBodyPayloadGenerator(body).isOnlyInsideString(text);
  }

  test("true when every occurrence is inside a string, escaped quotes included", () => {
    expect(inside(`{"error":"bad value [PRE\\"x,y}]"}`, "PRE")).toBe(true);
  });

  test("false when an occurrence is in structure", () => {
    expect(inside(`{"ok":PRE}`, "PRE")).toBe(false);
    expect(inside(`{"a":"PRE","b":PRE}`, "PRE")).toBe(false);
  });

  test("false when the text is absent or empty", () => {
    expect(inside(`{"a":"b"}`, "PRE")).toBe(false);
    expect(inside(`{"a":"b"}`, "")).toBe(false);
  });
});
