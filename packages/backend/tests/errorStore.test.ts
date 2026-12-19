import { errorParamsStore } from "#stores/errorStore";
import type { TrackedParam } from "#stores/trackedParam";

function makeParam(over: Partial<TrackedParam> = {}): TrackedParam {
  return {
    key: over.key ?? "k",
    value: over.value,
    source: over.source ?? "URL",
    method: over.method ?? "GET",
    code: over.code ?? 200,
  };
}

// The params the store holds for `endpoint`, read from its protected map.
function trackedAt(store: object, endpoint: string): TrackedParam[] {
  const map = Reflect.get(store, "reqParams") as Map<string, TrackedParam[]>;
  return map.get(endpoint) ?? [];
}

describe("errorParamsStore", () => {
  beforeEach(() => {
    errorParamsStore.reset();
  });

  test("get() returns singleton instance", () => {
    const first = errorParamsStore.get();
    const second = errorParamsStore.get();
    expect(first).toBe(second);
  });

  test("reset() drops the instance", () => {
    const first = errorParamsStore.get();
    errorParamsStore.reset();
    expect(errorParamsStore.get()).not.toBe(first);
  });

  test("paramErrored false before add then true after", () => {
    const store = errorParamsStore.get();
    const endpoint = "http://e/x";
    const param = makeParam({ key: "err" });
    expect(store.paramErrored(endpoint, param)).toBe(false);
    store.addParam(endpoint, param);
    expect(store.paramErrored(endpoint, param)).toBe(true);
  });

  test("value differences do not affect identity (dedup)", () => {
    const store = errorParamsStore.get();
    const endpoint = "http://e/y";
    const first = makeParam({ key: "dup", value: "one" });
    const second = makeParam({ key: "dup", value: "two" });
    store.addParam(endpoint, first);
    store.addParam(endpoint, second); // should not create second entry
    const internal = trackedAt(store, endpoint);
    expect(internal.length).toBe(1);
    expect(store.paramErrored(endpoint, second)).toBe(true);
  });

  test("different code creates distinct tracked entries", () => {
    const store = errorParamsStore.get();
    const endpoint = "http://e/z";
    const p200 = makeParam({ key: "c", code: 200 });
    const p404 = makeParam({ key: "c", code: 404 });
    store.addParam(endpoint, p200);
    store.addParam(endpoint, p404);
    const internal = trackedAt(store, endpoint);
    expect(internal.length).toBe(2);
    expect(store.paramErrored(endpoint, p200)).toBe(true);
    expect(store.paramErrored(endpoint, p404)).toBe(true);
  });

  test("different method and source create distinct entries", () => {
    const store = errorParamsStore.get();
    const endpoint = "http://e/w";
    store.addParam(endpoint, makeParam({ key: "m", method: "GET", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "m", method: "POST", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "m", method: "POST", source: "Cookie" }));
    const internal = trackedAt(store, endpoint);
    expect(internal.length).toBe(3);
  });
});
