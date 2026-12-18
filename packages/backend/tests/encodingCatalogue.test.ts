import type { AnalyzedReflectedParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import { probeLimiter } from "#net/probeLimiter";
import { generateReport } from "#analysis/reporting";
const firstVia = (f: AnalyzedReflectedParameter | undefined, ch: string): string | undefined =>
  f?.variants?.[ch]?.[0]?.via;

const page = (inner: string) =>
  `<html><head><meta charset="utf-8"></head><body>${inner}</body></html>`;

function found(
  name: string,
  template: string,
  escape: EscapeSpec,
  probeBody?: (v: string) => string | undefined,
) {
  return runFixture({
    name,
    request: { host: `${name}.catalogue.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    ...(probeBody ? { probeBody } : {}),
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((r) => r.body.find((p) => p.confirmed));
}

const strip = (re: RegExp): EscapeSpec => ({ custom: (v) => v.replace(re, "") });
const decodeEntities = (v: string) => v.replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(+n));

beforeEach(() => configStore.set("extendedProbes", true));

describe("every probed char that did not arrive live is tried in every form", () => {
  test("a javascript: URL string with its quotes stripped is broken by %27 (sent as %2527)", async () => {
    const f = await found(
      "jsurlpct",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(f).toMatchObject({ severity: "critical" });
    expect(f?.aggressive).toContain("'");
    expect(firstVia(f, "'")).toBe("double-url");
  });

  test("a javascript: URL comment with line breaks stripped is ended by %0A", async () => {
    const f = await found(
      "jsurlcomment",
      page(`<a href="javascript:show(1)//__REFLECT__">x</a>`),
      strip(/[\r\n<>"&]/g),
    );
    expect(f?.aggressive).toContain("\n");
    expect(firstVia(f, "\n")).toBe("double-url");
  });

  test("a data: URL with < stripped is reached by %3C (sent as %253C)", async () => {
    const f = await found(
      "datapct",
      page(`<iframe src="data:text/html,__REFLECT__"></iframe>`),
      strip(/[<>"]/g),
    );
    expect(f?.aggressive).toContain("<");
    expect(firstVia(f, "<")).toBe("double-url");
  });

  test("a char that only raises nothing is still tried: > in HTML text", async () => {
    const f = await found("gt", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect([firstVia(f, "<"), firstVia(f, ">")]).toEqual(["html-entity", "html-entity"]);
  });
});

describe("every form that gets through is recorded", () => {
  test("each live form of a char, in catalogue order, decoded by the server", async () => {
    const f = await found("allforms", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect(f?.variants?.["<"]).toEqual([
      { form: "&#60;", via: "html-entity", layer: "server" },
      { form: "&#0060;", via: "html-entity-padded", layer: "server" },
    ]);
  });

  test("a form the page holds as sent and the browser decodes is the browser layer", async () => {
    const f = await found(
      "browserlayer",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(f?.variants?.["'"]?.[0]).toEqual({ form: "%27", via: "double-url", layer: "browser" });
  });
});

describe("request layout", () => {
  // A strict decoder rejects the whole value when it holds a %u escape or invalid UTF-8.
  const strict = (v: string) =>
    /%u[0-9a-f]{4}|\uFFFD/i.test(v) ? "<html><body>Bad Request</body></html>" : undefined;

  test("a %u or overlong form does not poison the forms a strict parser takes", async () => {
    const f = await found(
      "strict",
      page(`<p>__REFLECT__</p>`),
      { map: { "<": "drop", ">": "drop" }, custom: decodeEntities },
      strict,
    );
    expect(f?.aggressive).toContain("<");
    expect(firstVia(f, "<")).toBe("html-entity");
  });

  test("a lone %u or overlong form the parser rejects counts as refused", async () => {
    const f = await found(
      "strict-one",
      page(`<p>__REFLECT__</p>`),
      { map: { "<": "drop" }, custom: decodeEntities },
      strict,
    );
    expect(firstVia(f, "<")).toBe("html-entity");
    expect(f?.refusedForms).toBe(2);
  });

  test("the forms go in three requests: the parser-safe ones, %u alone, overlong alone", async () => {
    const sent: string[] = [];
    await found("layout", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (v) => {
        sent.push(v);
        return v;
      },
    });
    const withForms = sent.filter((v) => /&#60;|%u003C|\uFFFD/.test(v));
    expect(withForms).toHaveLength(3);
    expect(withForms.filter((v) => v.includes("&#60;") && /%u|\uFFFD/.test(v))).toHaveLength(0);
    expect(withForms.filter((v) => v.includes("%u003C") && v.includes("\uFFFD"))).toHaveLength(0);
  });

  test("a form with no terminator is followed by a char that cannot extend it", async () => {
    const sent: string[] = [];
    await found("unterminated", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (v) => {
        sent.push(v);
        return v;
      },
    });
    const safe = sent.find((v) => v.includes("&#60;")) ?? "";
    for (const form of ["&#60", "&#x3c", "&lt", "\\74"]) {
      expect(safe).toMatch(new RegExp(form.replace(/[\\]/g, "\\\\") + "-"));
    }
  });

  test("with Extended probes off no form is sent", async () => {
    configStore.set("extendedProbes", false);
    const sent: string[] = [];
    await found("off", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (v) => {
        sent.push(v);
        return v;
      },
    });
    expect(sent.some((v) => v.includes("&#60;"))).toBe(false);
  });
});

describe("on a backlogged domain", () => {
  afterEach(() => vi.restoreAllMocks());
  const backlogged = () => vi.spyOn(probeLimiter, "isBacklogged").mockReturnValue(true);

  test("a char that raises the severity is still tried; one that raises nothing is not", async () => {
    backlogged();
    const f = await found("backlog-gt", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect(Object.keys(f?.variants ?? {})).toEqual(["<"]);
    expect(firstVia(f, "<")).toBe("html-entity");
  });

  test("the line break that ends a javascript: URL comment is still tried", async () => {
    backlogged();
    const f = await found(
      "backlog-comment",
      page(`<a href="javascript:show(1)//__REFLECT__">x</a>`),
      strip(/[\r\n<>"&]/g),
    );
    expect(firstVia(f, "\n")).toBe("double-url");
  });

  test("the quote that ends a javascript: URL string is still tried", async () => {
    backlogged();
    const f = await found(
      "backlog-string",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(firstVia(f, "'")).toBe("double-url");
  });
});

describe("a request refused whole is split until what passes is found", () => {
  // vuln-reflector's waf-canonical filter: the raw chars and their common encodings refuse the
  // value; the server then decodes every entity spelling.
  const CANONICAL =
    /[<>"']|%(3c|3e|22|27)|%u00|&(lt|gt|quot|apos);|&#(60|62|34|39);|\\x(3c|3e|22|27)|\\u00(3c|3e|22|27)/i;
  const refuse = (v: string) =>
    CANONICAL.test(v) ? "<html><body>Forbidden</body></html>" : undefined;
  const namedEntities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'" };
  const decodeAll = (v: string) =>
    v
      .replace(/&#x([0-9a-f]+);?/gi, (_m: string, h: string) =>
        String.fromCodePoint(parseInt(h, 16)),
      )
      .replace(/&#([0-9]+);?/g, (_m: string, d: string) => String.fromCodePoint(+d))
      .replace(/&(lt|gt|quot|apos)(;?)/g, (m: string, n: string, semi: string) =>
        n === "apos" && !semi ? m : (namedEntities[n] ?? m),
      );

  test("an uncommon entity spelling the filter misses gets < through", async () => {
    const f = await found("waf-entity", page(`<p>__REFLECT__</p>`), { custom: decodeAll }, refuse);
    expect(f?.aggressive).toContain("<");
    expect(firstVia(f, "<")).toBe("html-entity-named-nosemi");
    if (!f) {
      throw new Error("no confirmed finding for waf-entity");
    }
    expect(f.refusedForms).toBeGreaterThan(0);
    expect(generateReport(f)).toMatch(
      /\*\*Refused forms:\*\* \d+ encoded forms made the server refuse the value/,
    );
  });

  test("one refused form among many costs a few requests, not one per form", async () => {
    const run = async (name: string, refused?: (v: string) => string | undefined) => {
      const sent: string[] = [];
      const f = await found(
        name,
        page(`<p>__REFLECT__</p>`),
        {
          map: { "<": "drop", ">": "drop" },
          custom: (v) => {
            sent.push(v);
            return decodeEntities(v);
          },
        },
        refused,
      );
      return { f, sent: sent.length };
    };
    const open = await run("waf-none");
    const one = await run("waf-one", (v) =>
      v.includes("&#60;") ? "<html><body>Forbidden</body></html>" : undefined,
    );
    expect(firstVia(one.f, "<")).toBe("html-entity-padded");
    expect(one.f?.refusedForms).toBe(1);
    expect(open.f).toBeDefined();
    expect(open.f?.refusedForms).toBeUndefined();
    expect(one.sent - open.sent).toBeGreaterThan(3);
    expect(one.sent - open.sent).toBeLessThan(20);
  });
});
