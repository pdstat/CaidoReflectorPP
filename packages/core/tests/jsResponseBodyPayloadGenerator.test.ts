import { standardHooks } from "#core/hooks";
import JsResponseBodyPayloadGenerator from "#payload/jsResponseBodyPayloadGenerator";

function sdk() {
  return { hooks: standardHooks(vi.fn()) };
}

function det(body: string, prefix: string, payload: string, suffix: string) {
  return new JsResponseBodyPayloadGenerator(body).detect(
    sdk(),
    { context: [] },
    prefix,
    payload,
    suffix,
  );
}

function gen(body: string, reflected = "REF") {
  return new JsResponseBodyPayloadGenerator(body).generate(sdk(), reflected);
}

describe("JsResponseBodyPayloadGenerator.generate()", () => {
  test("reports js (code) when the reflection is in call position", () => {
    const { payload, context } = gen(`REF({"status":"ok"});`);
    expect(context).toContain("js");
    expect(context).not.toContain("jsInQuote");
    // dangerous-only probe set
    expect(payload).toEqual(expect.arrayContaining(['"', "'", "`", "\\", "(", ";", "<", "/"]));
  });

  test("reports jsInQuote (double) inside a double-quoted string", () => {
    const { context } = gen(`var u = "REF";`);
    expect(context).toContain("jsInQuote");
    expect(context).not.toContain("jsInSQuote");
  });

  test("reports jsInSQuote inside a single-quoted string", () => {
    const { context } = gen(`var u = 'REF';`);
    expect(context).toEqual(expect.arrayContaining(["jsInQuote", "jsInSQuote"]));
  });

  test("reports jsTemplateLiteral inside backticks", () => {
    const { context } = gen("var u = `hi REF`;");
    expect(context).toContain("jsTemplateLiteral");
  });

  test("an escaped quote inside a closed string does not leak into code position", () => {
    // body is: var s = "a\"b"; REF  -- the \" is escaped and stays in the string,
    // the string closes at the second unescaped ", so REF is in code position.
    const { context } = gen(`var s = "a\\"b"; REF`);
    expect(context).toContain("js");
  });

  test("the quote of a )]}' guard line opens no string: the value is in its JSON string", () => {
    const body = `)]}'\n["REF'\`/{}$();",[],[],[],{"google:suggesttype":[]}]`;
    expect(gen(body).context).toEqual(["jsInQuote"]);
    const survivor = det(body, "REF", "'", "`/{}$();");
    expect(survivor.map((result) => result.context)).toEqual(["jsInQuote"]);
  });
});

describe("JsResponseBodyPayloadGenerator.detect()", () => {
  test("detects a code-position breakout char", () => {
    const res = det(`cb(1);AAAAA;ZZZZZ`, "AAAAA", ";", "ZZZZZ");
    expect(res.map((result) => result.context)).toContain("js");
    expect(res.map((result) => result.char)).toContain(";");
  });

  test("detects a surviving quote inside a string literal", () => {
    const res = det(`var u = "AAAAA"ZZZZZ";`, "AAAAA", '"', "ZZZZZ");
    expect(res.map((result) => result.context)).toContain("jsInQuote");
  });
});

describe("JsResponseBodyPayloadGenerator.isInScriptOutsideString()", () => {
  test("true for a marker in code position", () => {
    expect(
      new JsResponseBodyPayloadGenerator(`cb();MARKER`).isInScriptOutsideString("MARKER"),
    ).toBe(true);
  });

  test("false for a marker inside a string literal", () => {
    expect(
      new JsResponseBodyPayloadGenerator(`var x = "MARKER";`).isInScriptOutsideString("MARKER"),
    ).toBe(false);
  });
});

describe("JsResponseBodyPayloadGenerator comments", () => {
  test("a char reflected inside a // line comment is not a code-position survivor", () => {
    const body = `run();//# sourceMappingURL=https://x/sym.map?version=AAAAA/BBBBB&v=1\n//abc`;
    expect(det(body, "AAAAA", "/", "BBBBB")).toEqual([]);
  });

  test("a char reflected inside a /* block */ comment is not a code-position survivor", () => {
    const body = `/* build AAAAA;BBBBB */ run();`;
    expect(det(body, "AAAAA", ";", "BBBBB")).toEqual([]);
  });

  test("code after a line comment ends is still code", () => {
    const body = `// header\nAAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB").map((result) => result.context)).toEqual(["js"]);
  });

  test("code after a block comment closes is still code", () => {
    const body = `/* a */ AAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB").map((result) => result.context)).toEqual(["js"]);
  });

  test("// inside a string literal is not a comment", () => {
    const body = `var u = "https://x/AAAAA'BBBBB";`;
    expect(det(body, "AAAAA", "'", "BBBBB").map((result) => result.context)).toEqual(["jsInQuote"]);
  });

  test("an apostrophe inside a comment does not flip later code into a string", () => {
    const body = `// don't\nAAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB").map((result) => result.context)).toEqual(["js"]);
  });

  test("an escaped slash (regex /a\\/\\//) does not start a comment", () => {
    const body = `var r = /a\\/\\//; AAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB").map((result) => result.context)).toEqual(["js"]);
  });

  test("isInScriptOutsideString is false inside a comment", () => {
    const generator = new JsResponseBodyPayloadGenerator(`x();// NEEDLE`);
    expect(generator.isInScriptOutsideString("NEEDLE")).toBe(false);
  });
});

describe("JsResponseBodyPayloadGenerator line terminators", () => {
  test("U+2028 ends a line comment", () => {
    const body = `// note\u2028AAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB").map((result) => result.context)).toEqual(["js"]);
  });

  test("a space does not end a line comment", () => {
    const body = `// note AAAAA;BBBBB();`;
    expect(det(body, "AAAAA", ";", "BBBBB")).toEqual([]);
  });
});

describe("JsResponseBodyPayloadGenerator percent-encoded reflections", () => {
  const body = `s.ss_(window,'x',['https://a.example/p?eid\\x3d375603261%2C466465926\\x26u\\x3d1']);`;

  test("a value echoed still percent-encoded inside a string is jsInQuote, not code", () => {
    const { context } = gen(body, "375603261,466465926");
    expect(context).toContain("jsInQuote");
    expect(context).not.toContain("js");
  });

  test("the raw (encoded) form of the value is matched too", () => {
    const { context } = gen(body, "375603261%2C466465926");
    expect(context).toContain("jsInQuote");
    expect(context).not.toContain("js");
  });

  test("a value with no occurrence still falls back to js", () => {
    expect(gen(`var a = 1;`, "nothere").context).toEqual(["js"]);
  });
});

describe("JsResponseBodyPayloadGenerator.prepare()", () => {
  // Dense enough that prepare() takes several turns: quotes, template literals and
  // comments on every line, the value in each kind of position.
  const lines: string[] = [];
  for (let i = 0; i < 60_000; i++) {
    lines.push(
      i % 997 === 0
        ? `f(REF); s = "REF"; t = \`REF\`; // REF\nq = 'a\\'REF';`
        : `g${String(i)} = \`row \${a} => \${b}\` + "s\\"x" + 'y'; /* c */ // n${String(i)}`,
    );
  }
  const body = lines.join("\n");

  test("gives the same answers as lexing in one go", async () => {
    const prepared = new JsResponseBodyPayloadGenerator(body);
    await prepared.prepare(sdk().hooks);
    const fresh = new JsResponseBodyPayloadGenerator(body);
    expect(prepared.generate(sdk(), "REF")).toEqual(fresh.generate(sdk(), "REF"));
    expect(prepared.detect(sdk(), { context: [] }, "REF", "", "")).toEqual(
      fresh.detect(sdk(), { context: [] }, "REF", "", ""),
    );
    expect(prepared.isInScriptOutsideString("f(REF")).toBe(fresh.isInScriptOutsideString("f(REF"));
  });
});

describe("inside a template expression, comment or regex literal", () => {
  test("a string inside a template ${} is a quoted string, not template text", () => {
    expect(gen('var t = `a${f("REF")}b`;').context).toEqual(["jsInQuote"]);
    expect(
      det('t = `a${f("AAAAA"ZZZZZ")}b`', "AAAAA", '"', "ZZZZZ").map((result) => result.context),
    ).toContain("jsInQuote");
  });

  test("a value directly in a template ${} is code", () => {
    expect(gen("var t = `a${REF}b`;").context).toEqual(["js"]);
  });

  test.each([
    ["/* REF */ x();", "*/"],
    ["x(); // REF", "\n"],
    ["x(); // REF", "\u2028"],
    ["var r = /[']REF/g;", "/"],
  ])("%j probes %j", (body, terminator) => {
    expect(gen(body).payload).toContain(terminator);
  });

  test("a code-position value probes no comment terminator", () => {
    expect(gen("REF(1);").payload).not.toEqual(expect.arrayContaining(["*/", "\n"]));
  });

  test.each([
    ["x = 1; /* AAAAA*/ZZZZZ */", "*/"],
    ["x = 1; // AAAAA\nZZZZZ", "\n"],
    ["r = /a[']AAAAA/ZZZZZ/g;", "/"],
  ])("a terminator that puts the suffix in code is a js breakout: %j", (body, char) => {
    expect(det(body, "AAAAA", char, "ZZZZZ")).toEqual([{ char: char, context: "js" }]);
  });

  test.each([
    ['x = 1; /* AAAAA"ZZZZZ */', '"'],
    ["x = 1; // AAAAA\\nZZZZZ", "\\n"],
    ["r = /a[AAAAA/ZZZZZ]/g;", "/"],
  ])("a char that leaves the suffix inert confirms nothing: %j", (body, char) => {
    expect(det(body, "AAAAA", char, "ZZZZZ")).toEqual([]);
  });

  test("a quote inside a regex literal no longer opens a string", () => {
    expect(gen("var r = /[^']+/; var s = 'REF';").context).toEqual(["jsInQuote", "jsInSQuote"]);
    expect(gen("var r = /[^']+/; REF(1);").context).toEqual(["js"]);
  });
});
