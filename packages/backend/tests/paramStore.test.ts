import { reqParamsStore, headerParamsStore } from "#stores/paramStore";
import type { TrackedParam } from "#stores/trackedParam";
import { TESTED_VALUE_WINDOW, UNCONFIRMED_VALUE_CAP } from "#core/constants";

function makeParam(over: Partial<TrackedParam> = {}): TrackedParam {
  return {
    key: over.key ?? "k",
    value: over.value,
    source: over.source ?? "URL",
    method: over.method ?? "GET",
    code: over.code ?? 200,
  };
}

const ENDPOINT = "http://ex/page";

describe("reqParamsStore", () => {
  beforeEach(() => {
    reqParamsStore.reset();
    headerParamsStore.reset();
  });

  test("get() returns same singleton instance", () => {
    expect(reqParamsStore.get()).toBe(reqParamsStore.get());
  });

  test("reset() forgets every tested param", () => {
    const param = makeParam({ key: "t1", value: "v" });
    reqParamsStore.get().addParam(ENDPOINT, param);
    reqParamsStore.reset();
    expect(reqParamsStore.get().paramTested(ENDPOINT, param)).toBe(false);
  });

  test("paramTested false before add then true after", () => {
    const store = reqParamsStore.get();
    const param = makeParam({ key: "t1", value: "v" });
    expect(store.paramTested(ENDPOINT, param)).toBe(false);
    store.addParam(ENDPOINT, param);
    expect(store.paramTested(ENDPOINT, param)).toBe(true);
  });

  test("value-sensitive: a different value is a distinct test (money, then money')", () => {
    const store = reqParamsStore.get();
    store.addParam(ENDPOINT, makeParam({ key: "q", value: "money" }));
    expect(store.paramTested(ENDPOINT, makeParam({ key: "q", value: "money'" }))).toBe(false);
    expect(store.paramTested(ENDPOINT, makeParam({ key: "q", value: "money" }))).toBe(true);
  });

  test("markConfirmed: after a confirmed finding, later values dedupe by name", () => {
    const store = reqParamsStore.get();
    const payload = makeParam({ key: "qs", value: "money'" });
    store.addParam(ENDPOINT, payload);
    store.markConfirmed(ENDPOINT, payload);
    expect(store.paramTested(ENDPOINT, makeParam({ key: "qs", value: "brandnew" }))).toBe(true);
    expect(store.paramTested(ENDPOINT, makeParam({ key: "other", value: "x" }))).toBe(false);
  });

  test.each([
    ["code", { code: 500 }],
    ["method", { method: "POST" }],
    ["source", { source: "Cookie" }],
    ["endpoint", {}],
  ])("a different %s is a separate identity", (field, over) => {
    const store = reqParamsStore.get();
    const base = makeParam({ key: "c", value: "v" });
    store.addParam(ENDPOINT, base);
    store.markConfirmed(ENDPOINT, base);
    const endpoint = field === "endpoint" ? "http://ex/other" : ENDPOINT;
    expect(store.paramTested(endpoint, makeParam({ key: "c", value: "v", ...over }))).toBe(false);
  });

  test(`keeps only the ${String(TESTED_VALUE_WINDOW)} most recent values per param`, () => {
    const store = reqParamsStore.get();
    for (let i = 0; i <= TESTED_VALUE_WINDOW; i++) {
      store.addParam(ENDPOINT, makeParam({ value: `v${String(i)}` }));
    }
    expect(store.paramTested(ENDPOINT, makeParam({ value: "v0" }))).toBe(false);
    expect(store.paramTested(ENDPOINT, makeParam({ value: "v1" }))).toBe(true);
    expect(
      store.paramTested(ENDPOINT, makeParam({ value: `v${String(TESTED_VALUE_WINDOW)}` })),
    ).toBe(true);
  });

  test("release: forgets the released values and confirmations only", () => {
    const store = reqParamsStore.get();
    const paramA = makeParam({ key: "a", value: "1" });
    const paramB = makeParam({ key: "b", value: "2" });
    store.addParam(ENDPOINT, paramA);
    store.addParam(ENDPOINT, paramB);
    store.markConfirmed(ENDPOINT, paramA);
    store.release(ENDPOINT, [paramA]);
    expect(store.paramTested(ENDPOINT, paramA)).toBe(false);
    expect(store.paramTested(ENDPOINT, makeParam({ key: "a", value: "other" }))).toBe(false);
    expect(store.paramTested(ENDPOINT, paramB)).toBe(true);
    expect(() => {
      store.release("http://ex/unknown", [paramA]);
    }).not.toThrow();
  });
});

describe("unconfirmed-value cap", () => {
  beforeEach(() => {
    reqParamsStore.reset();
  });

  function fill(contexts: string[], count = UNCONFIRMED_VALUE_CAP): boolean[] {
    const store = reqParamsStore.get();
    const tripped: boolean[] = [];
    for (let i = 0; i < count; i++) {
      tripped.push(
        store.recordUnconfirmed(
          ENDPOINT,
          makeParam({ key: "tok", value: `t${String(i)}` }),
          contexts,
        ),
      );
    }
    return tripped;
  }

  test(`caps after ${String(UNCONFIRMED_VALUE_CAP)} distinct unconfirmed values, reporting the trip once`, () => {
    const store = reqParamsStore.get();
    const tripped = fill(["html-attr"], UNCONFIRMED_VALUE_CAP - 1);
    expect(tripped.every((isTripped) => !isTripped)).toBe(true);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok", value: "new" }), ["html-attr"])).toBe(
      false,
    );
    expect(
      store.recordUnconfirmed(ENDPOINT, makeParam({ key: "tok", value: "last" }), ["html-attr"]),
    ).toBe(true);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok", value: "new" }), ["html-attr"])).toBe(
      true,
    );
    expect(
      store.recordUnconfirmed(ENDPOINT, makeParam({ key: "tok", value: "more" }), ["html-attr"]),
    ).toBe(false);
  });

  test("the same value recorded twice counts once", () => {
    const store = reqParamsStore.get();
    for (let i = 0; i < UNCONFIRMED_VALUE_CAP + 2; i++) {
      store.recordUnconfirmed(ENDPOINT, makeParam({ key: "tok", value: "same" }), ["html"]);
    }
    expect(store.capped(ENDPOINT, makeParam({ key: "tok", value: "x" }), ["html"])).toBe(false);
  });

  test("a value reflecting in a new set of contexts is still probed", () => {
    const store = reqParamsStore.get();
    fill(["html-attr"]);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok" }), ["html-attr", "html"])).toBe(false);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok" }), ["js"])).toBe(false);
  });

  test("context order and duplicates do not matter", () => {
    const store = reqParamsStore.get();
    fill(["b", "a"]);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok" }), ["a", "b", "a"])).toBe(true);
  });

  test("a confirmed param counts as capped everywhere", () => {
    const store = reqParamsStore.get();
    store.markConfirmed(ENDPOINT, makeParam({ key: "tok" }));
    expect(store.capped(ENDPOINT, makeParam({ key: "tok" }), ["anything"])).toBe(true);
  });

  test("release un-counts the released values", () => {
    const store = reqParamsStore.get();
    fill(["html"]);
    store.release(ENDPOINT, [makeParam({ key: "tok", value: "t0" })]);
    expect(store.capped(ENDPOINT, makeParam({ key: "tok" }), ["html"])).toBe(false);
  });

  test("body and header stores are independent", () => {
    fill(["html"]);
    reqParamsStore.get().markConfirmed(ENDPOINT, makeParam({ key: "tok" }));
    expect(headerParamsStore.get().capped(ENDPOINT, makeParam({ key: "tok" }), ["html"])).toBe(
      false,
    );
    expect(
      headerParamsStore.get().paramTested(ENDPOINT, makeParam({ key: "tok", value: "t0" })),
    ).toBe(false);
  });
});
