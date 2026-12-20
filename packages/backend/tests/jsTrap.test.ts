import { standardHooks } from "#core/hooks";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import type { AnalyzedReflectedParameter } from "#core/types";

function sdk() {
  return { hooks: standardHooks((): void => undefined) };
}
function generated(html: string, value = "VAL") {
  return new ResponseBodyPayloadGenerator(html).generate(sdk(), value);
}

describe("where JS run from an attribute traps the value", () => {
  test("a javascript: URL string flags its delimiter and the attribute quote", () => {
    expect(generated(`<a href="javascript:f('VAL')">x</a>`).context).toContain(
      `jsUriNestedString:'"`,
    );
  });

  test("a javascript: URL string delimited by an entity is read decoded", () => {
    expect(generated(`<a href='javascript:f(&quot;VAL&quot;)'>x</a>`).context).toContain(
      `jsUriNestedString:"'`,
    );
  });

  test("a javascript: URL string delimited by %22 is read percent-decoded", () => {
    expect(generated(`<a href="javascript:f(%22VAL%22)">x</a>`).context).toContain(
      `jsUriNestedString:""`,
    );
  });

  test("a javascript: URL // comment flags the comment and probes a line break", () => {
    const result = generated(`<a href=javascript:f()//VAL>x</a>`);
    expect(result.context).toContain("jsUriLineComment: ");
    expect(result.payload).toContain("\n");
  });

  test("a raw line break in a javascript: URL is stripped: the comment still holds the value", () => {
    expect(generated(`<a href="javascript:f()//x\nVAL">x</a>`).context).toContain(
      `jsUriLineComment:"`,
    );
  });

  test("%0A in a javascript: URL ends the comment before the value", () => {
    const context = generated(`<a href="javascript:f()//x%0AVAL">x</a>`).context;
    expect(context).toContain("jsUri");
    expect(context.some((x: string) => x.startsWith("jsUriLineComment"))).toBe(false);
  });

  test("a // inside a javascript: URL string starts no comment", () => {
    const context = generated(`<a href="javascript:f('http://VAL')">x</a>`).context;
    expect(context).toContain(`jsUriNestedString:'"`);
  });

  test("a javascript: URL value in code position is not flagged", () => {
    const context = generated(`<a href="javascript:f(VAL)">x</a>`).context;
    expect(context.some((x: string) => /^jsUri(NestedString|LineComment)/.test(x))).toBe(false);
  });

  test("an encoded quote is live in a javascript: URL, not in another URL", () => {
    function jsUriAt(html: string) {
      return new ResponseBodyPayloadGenerator(html)
        .detect(sdk(), { context: ["jsUri"] }, "AAAAA", "'", "BBBBB")
        .some((detection) => detection.context === "jsUri");
    }
    expect(jsUriAt(`<a href="javascript:f('AAAAA%27BBBBB')">x</a>`)).toBe(true);
    expect(jsUriAt(`<a href="/search?q=AAAAA%27BBBBB">x</a>`)).toBe(false);
  });

  test("a handler // comment flags the comment and probes a line break", () => {
    const result = generated(`<button onclick="f()//VAL">x</button>`);
    expect(result.context).toContain(`eventHandlerLineComment:"`);
    expect(result.payload).toContain("\n");
  });

  test("a line break in a handler ends the comment before the value", () => {
    const context = generated(`<button onclick="f()//x&#10;VAL">x</button>`).context;
    expect(context.some((x: string) => x.startsWith("eventHandlerLineComment"))).toBe(false);
  });

  test("a value in a string and in a comment is not flagged: neither trap holds both", () => {
    const context = generated(`<button onclick="f('VAL')//VAL">x</button>`).context;
    expect(context.some((x: string) => /^eventHandler(NestedString|LineComment)/.test(x))).toBe(
      false,
    );
  });

  test("a value in a comment and in code position is not flagged", () => {
    const context = generated(`<button onclick="f(VAL)//VAL">x</button>`).context;
    expect(context.some((x: string) => x.startsWith("eventHandlerLineComment"))).toBe(false);
  });
});

function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
// PHP htmlspecialchars(ENT_QUOTES).
function entities(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
// A server that percent-encodes every char but letters and digits into the URL it builds.
function percent(value: string): string {
  return value.replace(
    /[^A-Za-z0-9]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );
}

function found(
  name: string,
  template: string,
  escape: EscapeSpec,
): Promise<AnalyzedReflectedParameter[]> {
  return runFixture({
    name,
    request: { host: `${name}.jstrap.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((result) => result.body);
}

function charsOf(out: AnalyzedReflectedParameter[]): string[] | undefined {
  return out.find((param) => param.confirmed)?.aggressive;
}
function confirmed(out: AnalyzedReflectedParameter[]): boolean {
  return out.some((param) => param.confirmed);
}

const JSURL_STRING = `<html><body><a href="javascript:show('__REFLECT__')">x</a></body></html>`;
const JSURL_COMMENT = `<html><body><a href="javascript:show()//__REFLECT__">x</a></body></html>`;
const HANDLER_COMMENT = `<html><body><button onclick="show()//__REFLECT__">x</button></body></html>`;

describe("a javascript: URL string", () => {
  test("an entity-encoded string quote is live", async () => {
    expect(charsOf(await found("jsurlentity", JSURL_STRING, { custom: entities }))).toContain("'");
  });

  test("a percent-encoded string quote is live", async () => {
    expect(charsOf(await found("jsurlpct", JSURL_STRING, { custom: percent }))).toContain("'");
  });

  test("an entity-encoded attribute quote cannot end the attribute", async () => {
    const out = await found("jsurlattrquote", JSURL_STRING, {
      custom: (value) => entities(value.replace(/['&%]/g, "")),
    });
    expect(confirmed(out)).toBe(false);
  });

  test("with the quotes, & and % stripped, the chars that survive are trapped in the string", async () => {
    expect(confirmed(await found("jsurlsealed", JSURL_STRING, strip(/['"&%]/g)))).toBe(false);
  });
});

describe("a // comment in JS run from an attribute", () => {
  test("in a javascript: URL a raw line break is stripped and the comment is sealed", async () => {
    expect(confirmed(await found("jsurlcomment", JSURL_COMMENT, strip(/["&%]/g)))).toBe(false);
  });

  test("in a javascript: URL %0A ends the comment", async () => {
    expect(charsOf(await found("jsurlcommentpct", JSURL_COMMENT, { custom: percent }))).toContain(
      "\n",
    );
  });

  test("in a handler a raw line break ends the comment", async () => {
    expect(charsOf(await found("handlercomment", HANDLER_COMMENT, strip(/["&]/g)))).toContain("\n");
  });

  test("in a handler &#10; ends the comment", async () => {
    const escape = {
      custom: (value: string) => value.replace(/["&]/g, "").replace(/\n/g, "&#10;"),
    };
    expect(charsOf(await found("handlercommententity", HANDLER_COMMENT, escape))).toContain("\n");
  });

  test("in a handler with line breaks, quotes and & stripped, the comment is sealed", async () => {
    expect(confirmed(await found("handlercommentsealed", HANDLER_COMMENT, strip(/["&\n]/g)))).toBe(
      false,
    );
  });
});
