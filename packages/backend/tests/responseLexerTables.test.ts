import { standardHooks } from "#core/hooks";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";
import JsonResponseBodyPayloadGenerator from "#payload/jsonResponseBodyPayloadGenerator";

// Default sort order: UTF-16 code units.
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

// The JS / JSON response generators classify every occurrence by lexer state, computed
// once per body. These pin the state at the edges: backslash runs, comment pairs, line
// terminators, and many occurrences in one body.

const sdk = { hooks: standardHooks((_message: string): void => {}) };
function jsContexts(body: string, value: string): string[] {
  return new JsResponseBodyPayloadGenerator(body).generate(sdk, value).context.toSorted(byCodeUnit);
}
function jsonDetect(body: string, pre: string, char: string, suf: string): string[] {
  return new JsonResponseBodyPayloadGenerator(body)
    .detect(sdk, { context: [] }, pre, char, suf)
    .map((result) => result.context)
    .toSorted(byCodeUnit);
}

describe("JS response lexer state", () => {
  test.each([
    ['a = "x\\" VAL";', ["jsInQuote"]],
    ['a = "x\\\\"; f(VAL);', ["js"]],
    ['a = "x\\\\\\" VAL";', ["jsInQuote"]],
    ["a = 'it' + VAL;", ["js"]],
    ["t = `a ${b} VAL`;", ["jsTemplateLiteral"]],
    ["// VAL\n", []],
    ["/* VAL */", []],
    ["/* c */ VAL", ["js"]],
    ["// c\u2028VAL", ["js"]],
    ["// c VAL", []],
    ["re = /a\\/\\//; VAL", ["js"]],
  ])("%j -> %j", (body, expected) => {
    const ctx = jsContexts(body, "VAL");
    // No match in a comment falls back to "js"; only assert the comment cases yield nothing else.
    expect(ctx).toEqual(expected.length ? expected.toSorted(byCodeUnit) : ["js"]);
  });

  test("a comment-only occurrence adds no context beside a code occurrence in a string", () => {
    expect(jsContexts('// VAL\nx = "VAL";', "VAL")).toEqual(["jsInQuote"]);
  });

  test("every one of many occurrences in a large body is classified", () => {
    const lines: string[] = [];
    for (let i = 0; i < 3000; i++) {
      lines.push(`f${String(i)}("s\\"${String(i)}", true); // true`);
    }
    lines.push("x = `true`;");
    expect(jsContexts(lines.join("\n"), "true")).toEqual(["js", "jsTemplateLiteral"]);
  });

  test("a probe char on the second char of // is already in the comment", () => {
    const generator = new JsResponseBodyPayloadGenerator("x = 1; P//S\n");
    expect(generator.detect(sdk, { context: [] }, "P/", "/", "S")).toEqual([]);
    expect(
      generator.detect(sdk, { context: [] }, "", "P", "//S").map((result) => result.context),
    ).toEqual(["js"]);
  });

  test("isInScriptOutsideString agrees with the lexer, repeatedly on one instance", () => {
    const generator = new JsResponseBodyPayloadGenerator('a = "IN"; b = OUT; /* CMT */');
    expect(generator.isInScriptOutsideString("OUT")).toBe(true);
    expect(generator.isInScriptOutsideString("IN")).toBe(false);
    expect(generator.isInScriptOutsideString("CMT")).toBe(false);
    expect(generator.isInScriptOutsideString("OUT")).toBe(true);
  });
});

describe("JSON response string state", () => {
  test.each([
    ['{"k":"P"S"}', ["jsonString"]],
    ['{"k":"a\\"P"S"}', ["jsonString"]],
    ['{"k":"a\\\\"P"S}', ["jsonStructure"]],
    ['{"k":"a\\\\\\"P"S"}', ["jsonString"]],
    ['{"k":1,P"S:2}', ["jsonStructure"]],
  ])("%j -> %j", (body, expected) => {
    expect(jsonDetect(body, "P", '"', "S")).toEqual(expected);
  });

  test("every one of many occurrences in a large body is classified", () => {
    const items: string[] = [];
    for (let i = 0; i < 3000; i++) {
      items.push(`{"n":"item \\"${String(i)}\\"","v":"true"}`);
    }
    items.push(`{"raw":true}`);
    const generator = new JsonResponseBodyPayloadGenerator(`[${items.join(",")}]`);
    expect(generator.generate(sdk, "true").context.toSorted(byCodeUnit)).toEqual([
      "jsonString",
      "jsonStructure",
    ]);
  });
});
