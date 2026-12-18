import { BaseTrackedParamStore } from "#stores/baseTrackedParamStore";
import type { TrackedParam } from "#stores/trackedParam";

// Test-visible subclass exposing protected internals through thin wrappers
class TestStore extends BaseTrackedParamStore {
  public constructor() {
    super();
  }
  addParam(endpoint: string, param: TrackedParam, isValueSensitive = false) {
    this.add(endpoint, param, isValueSensitive);
  }
  hasParam(endpoint: string, param: TrackedParam, isValueSensitive = false) {
    return this.has(endpoint, param, isValueSensitive);
  }
  count(endpoint: string) {
    return (this.reqParams.get(endpoint) || []).length;
  }
}

function makeParam(over: Partial<TrackedParam> = {}): TrackedParam {
  return {
    key: over.key ?? "p",
    value: over.value,
    source: over.source ?? "URL",
    method: over.method ?? "GET",
    code: over.code ?? 200,
  };
}

describe("BaseTrackedParamStore", () => {
  test("adds first param and prevents duplicate with same identity fields", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/a";
    const param = makeParam({ key: "x" });
    expect(store.hasParam(endpoint, param)).toBe(false);
    store.addParam(endpoint, param);
    expect(store.hasParam(endpoint, param)).toBe(true);
    expect(store.count(endpoint)).toBe(1);
    // duplicate add ignored
    store.addParam(endpoint, { ...param, value: "DIFFERENTVALUE" });
    expect(store.count(endpoint)).toBe(1); // value not part of identity
  });

  test("different code considered distinct", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/b";
    store.addParam(endpoint, makeParam({ key: "k", code: 200 }));
    store.addParam(endpoint, makeParam({ key: "k", code: 404 }));
    expect(store.count(endpoint)).toBe(2);
  });

  test("different method considered distinct", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/c";
    store.addParam(endpoint, makeParam({ key: "m", method: "GET" }));
    store.addParam(endpoint, makeParam({ key: "m", method: "POST" }));
    expect(store.count(endpoint)).toBe(2);
  });

  test("different source considered distinct", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/d";
    store.addParam(endpoint, makeParam({ key: "s", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "s", source: "Cookie" }));
    store.addParam(endpoint, makeParam({ key: "s", source: "Body" }));
    expect(store.count(endpoint)).toBe(3);
  });

  test("value-sensitive mode: a different value is a distinct entry", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/vs";
    store.addParam(endpoint, makeParam({ key: "q", value: "aaa" }), true);
    store.addParam(endpoint, makeParam({ key: "q", value: "bbb" }), true);
    expect(store.count(endpoint)).toBe(2);
    expect(store.hasParam(endpoint, makeParam({ key: "q", value: "ccc" }), true)).toBe(false);
    expect(store.hasParam(endpoint, makeParam({ key: "q", value: "aaa" }), true)).toBe(true);
  });

  test("value-insensitive mode: a different value is deduped", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/vi";
    store.addParam(endpoint, makeParam({ key: "q", value: "aaa" }), false);
    store.addParam(endpoint, makeParam({ key: "q", value: "bbb" }), false);
    expect(store.count(endpoint)).toBe(1);
    expect(store.hasParam(endpoint, makeParam({ key: "q", value: "zzz" }), false)).toBe(true);
  });

  test("multiple mixed distinct variations accumulate correctly", () => {
    const store = new TestStore();
    const endpoint = "http://example.com/e";
    store.addParam(endpoint, makeParam({ key: "combo", code: 200, method: "GET", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "combo", code: 201, method: "GET", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "combo", code: 201, method: "POST", source: "URL" }));
    store.addParam(
      endpoint,
      makeParam({ key: "combo", code: 201, method: "POST", source: "Cookie" }),
    );
    // duplicate of first (different value) ignored
    store.addParam(
      endpoint,
      makeParam({ key: "combo", code: 200, method: "GET", source: "URL", value: "alt" }),
    );
    expect(store.count(endpoint)).toBe(4);
  });
});
