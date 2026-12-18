import { runFixture, buildReplaySdk, type ReplayFixture, required } from "./replayHarness.js";
import { fakeSpec } from "#fakes/caido";
import exampleFixture from "./example.fixture.js";
import jsonBodyFixture from "./json-body.fixture.js";
import genericHeaderFixture from "./generic-header.fixture.js";
import scriptCloseFixture from "./script-close-escape.fixture.js";
import encodedTextFixture from "./encoded-text-raw-script.fixture.js";
import nestedJsonFixture from "./nested-json-script.fixture.js";
import requotedAttrFixture from "./requoted-unquoted-attr.fixture.js";
import jsResponseLtFixture from "./js-response-string-lt.fixture.js";
import jsCommentFixture from "./js-response-comment.fixture.js";
import unquotedNoBreakoutFixture from "./unquoted-attr-no-breakout.fixture.js";
import quotedAttrRawLtFixture from "./quoted-attr-raw-lt.fixture.js";
import jsEncodedInStringFixture from "./js-response-encoded-in-string.fixture.js";
import foreignQuoteFixture from "./foreign-quote-collision.fixture.js";
import jsonErrorStringFixture from "./json-structure-error-string.fixture.js";

describe("replay harness", () => {
  test("reproduces a confirmed JS-string breakout through the real detection code", async () => {
    const { body } = await runFixture(exampleFixture);
    const finding = required(body.find((param) => param.name === "u"));
    expect(finding).toBeDefined();
    expect(finding.confirmed).toBe(true);
    expect(/script/i.test(finding.context)).toBe(true);
    expect(finding.severity).toBe("critical");
    expect(finding.aggressive).toContain('"');
  });

  test("an all-escaped server yields no confirmed finding (regression-safe baseline)", async () => {
    const safe: ReplayFixture = {
      name: "example-js-string-escaped",
      request: { query: "u=refval123", host: "example.com", path: "/cfg" },
      baseline: {
        code: 200,
        headers: { "Content-Type": "text/html" },
        body: `<script>var cfg = {"u":"refval123"};</script>`,
      },
      reflection: {
        source: "URL",
        param: "u",
        bodyTemplate: `<script>var cfg = {"u":"__REFLECT__"};</script>`,
        // Server backslash-escapes the quote and drops tag-escape chars -> no breakout.
        escape: { default: "raw", map: { '"': "backslash", "<": "drop", "/": "drop" } },
      },
    };
    const { body } = await runFixture(safe);
    const finding = body.find((param) => param.name === "u");
    // Either suppressed entirely, or present only as unconfirmed/info -- never a confirmed hit.
    expect(finding?.confirmed ?? false).toBe(false);
  });

  test("confirms a JSON request-body param reflected into a JS string (FN class fixed)", async () => {
    const { body } = await runFixture(jsonBodyFixture);
    const finding = required(body.find((param) => param.name === "body.imp[0].tagid"));
    expect(finding).toBeDefined();
    expect(finding.source).toBe("BodyJsonRaw");
    expect(finding.confirmed).toBe(true);
    expect(/script/i.test(finding.context)).toBe(true);
    expect(finding.aggressive).toContain("'");
  });

  test("a generic-header reflection scores low end-to-end even with surviving chars", async () => {
    const { header } = await runFixture(genericHeaderFixture);
    const finding = required(header.find((param) => param.name === "cb"));
    expect(finding).toBeDefined();
    expect(finding.confirmed).toBe(true);
    expect(finding.severity).toBe("low");
  });

  test("an escaped </ sequence in a script string is not a script-tag breakout (FP class fixed)", async () => {
    const { body } = await runFixture(scriptCloseFixture);
    const finding = required(body.find((param) => param.name === "_from"));
    expect(finding).toBeDefined();
    expect(finding.confirmed).toBe(true);
    expect(/script string/i.test(finding.context)).toBe(true);
    expect(finding.aggressive).not.toContain("<");
    expect(finding.severity).toBe("low");
  });

  test("entity-encoded HTML text does not escalate a sealed script string to HTML (FP class fixed)", async () => {
    const { body } = await runFixture(encodedTextFixture);
    const finding = required(body.find((param) => param.name === "q"));
    expect(finding).toBeDefined();
    expect(finding.confirmed).toBe(true);
    expect(/script string/i.test(finding.context)).toBe(true);
    expect(finding.severity).toBe("low");
  });

  test("a correctly escaped nested JSON-in-JS string is not a backslash escape (FP class fixed)", async () => {
    const { body } = await runFixture(nestedJsonFixture);
    const finding = required(body.find((param) => param.name === "referrer"));
    expect(finding).toBeDefined();
    expect(finding.confirmed).toBe(true);
    expect(/script string/i.test(finding.context)).toBe(true);
    expect(finding.aggressive).not.toContain("\\");
    expect(finding.severity).toBe("low");
  });

  test("a value re-quoted once it contains a space is not an unquoted-attribute breakout (FP class fixed)", async () => {
    const { body } = await runFixture(requotedAttrFixture);
    const finding = body.find((param) => param.name === "appName");
    expect(finding?.severity ?? "info").not.toBe("high");
    expect(finding?.aggressive ?? []).not.toContain(" ");
  });

  test("a raw < inside a sealed string in a JS response is not reported (FP class fixed)", async () => {
    const { body } = await runFixture(jsResponseLtFixture);
    const finding = body.find((param) => param.name === "id");
    expect(finding?.confirmed ?? false).toBe(false);
    expect(finding?.severity ?? "info").toBe("info");
  });

  test("a reflection inside a JS-response comment is not a code-position finding (FP class fixed)", async () => {
    const { body } = await runFixture(jsCommentFixture);
    const finding = body.find((param) => param.name === "v");
    expect(finding?.confirmed ?? false).toBe(false);
    expect(finding?.severity ?? "info").toBe("info");
  });

  test("an unquoted attribute with no surviving space or > is not a confirmed finding (FP class fixed)", async () => {
    const { body } = await runFixture(unquotedNoBreakoutFixture);
    const finding = body.find((param) => param.name === "iid" && !/charset/i.test(param.context));
    expect(finding?.confirmed ?? false).toBe(false);
    expect(finding?.severity ?? "info").toBe("info");
  });

  test("a raw < inside a sealed quoted attribute is not escalated to HTML (FP class fixed)", async () => {
    const { body } = await runFixture(quotedAttrRawLtFixture);
    const finding = body.find((param) => param.name === "ref" && !/charset/i.test(param.context));
    expect(finding?.context ?? "").not.toBe("HTML");
    expect(["high", "critical"]).not.toContain(finding?.severity ?? "info");
  });

  test("a percent-encoded value inside a JS-response string is not code position (FP class fixed)", async () => {
    const { body } = await runFixture(jsEncodedInStringFixture);
    const finding = body.find((param) => param.name === "eid");
    expect(finding?.context ?? "").not.toBe("Script");
    expect(["high", "critical"]).not.toContain(finding?.severity ?? "info");
  });

  test("a quote char inside a foreign-quote JS string is not a breakout (FP class fixed)", async () => {
    const { body } = await runFixture(foreignQuoteFixture);
    const finding = body.find((param) => param.name === "oq");
    expect(["high", "critical"]).not.toContain(finding?.severity ?? "info");
  });

  test("structure chars echoed only inside a JSON error string are not structure (FP class fixed)", async () => {
    const { body } = await runFixture(jsonErrorStringFixture);
    const finding = body.find((param) => param.name === "flag");
    expect(finding?.confirmed ?? false).toBe(false);
  });

  test("a JSON structure reflection still confirms its structure chars", async () => {
    const { body } = await runFixture({
      ...jsonErrorStringFixture,
      name: "json-structure-raw",
      request: { query: "flag=true", host: "api.example.com", path: "/status-raw" },
      probeCode: () => 200,
      reflection: {
        source: "URL",
        param: "flag",
        bodyTemplate: `{"ok":__REFLECT__}`,
        escape: { default: "raw" },
      },
    });
    const finding = body.find((param) => param.name === "flag");
    expect(finding?.confirmed).toBe(true);
    expect(finding?.context).toBe("JSON Structure");
    expect(finding?.aggressive).toEqual(expect.arrayContaining([",", "}", ":"]));
  });

  test("the replay prober models the server transformation (escape map applied)", async () => {
    const sdk = buildReplaySdk(exampleFixture);
    const spec = fakeSpec({}, { getQuery: () => "u=" + encodeURIComponent('A"B<C') });
    const resp = await sdk.requests.send(spec);
    // raw escape -> the quote and tag chars survive verbatim in the reflected position.
    expect(resp.response.getBody()?.toText()).toContain('{"u":"A"B<C"}');
  });
});
