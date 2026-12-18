import { errorParamsStore } from "#stores/errorStore";
import type { TrackedParam } from "#stores/trackedParam";

const makeParam = (over: Partial<TrackedParam> = {}): TrackedParam => ({
  key: over.key ?? "k",
  value: over.value,
  source: over.source ?? "URL",
  method: over.method ?? "GET",
  code: over.code ?? 200,
});

// The params the store holds for `endpoint`, read from its protected map.
function trackedAt(store: object, endpoint: string): TrackedParam[] {
  const map = Reflect.get(store, "reqParams") as Map<string, TrackedParam[]>;
  return map.get(endpoint) ?? [];
}

describe("errorParamsStore", () => {
  beforeEach(() => {
    // Reset singleton between tests to ensure isolation
    Reflect.set(errorParamsStore, "_store", undefined);
  });

  test("get() returns singleton instance", () => {
    const a = errorParamsStore.get();
    const b = errorParamsStore.get();
    expect(a).toBe(b);
  });

  test("paramErrored false before add then true after", () => {
    const store = errorParamsStore.get();
    const ep = "http://e/x";
    const p = makeParam({ key: "err" });
    expect(store.paramErrored(ep, p)).toBe(false);
    store.addParam(ep, p);
    expect(store.paramErrored(ep, p)).toBe(true);
  });

  test("value differences do not affect identity (dedup)", () => {
    const store = errorParamsStore.get();
    const ep = "http://e/y";
    const p1 = makeParam({ key: "dup", value: "one" });
    const p2 = makeParam({ key: "dup", value: "two" });
    store.addParam(ep, p1);
    store.addParam(ep, p2); // should not create second entry
    const internal = trackedAt(store, ep);
    expect(internal.length).toBe(1);
    expect(store.paramErrored(ep, p2)).toBe(true);
  });

  test("different code creates distinct tracked entries", () => {
    const store = errorParamsStore.get();
    const ep = "http://e/z";
    const p200 = makeParam({ key: "c", code: 200 });
    const p404 = makeParam({ key: "c", code: 404 });
    store.addParam(ep, p200);
    store.addParam(ep, p404);
    const internal = trackedAt(store, ep);
    expect(internal.length).toBe(2);
    expect(store.paramErrored(ep, p200)).toBe(true);
    expect(store.paramErrored(ep, p404)).toBe(true);
  });

  test("different method and source create distinct entries", () => {
    const store = errorParamsStore.get();
    const ep = "http://e/w";
    store.addParam(ep, makeParam({ key: "m", method: "GET", source: "URL" }));
    store.addParam(ep, makeParam({ key: "m", method: "POST", source: "URL" }));
    store.addParam(ep, makeParam({ key: "m", method: "POST", source: "Cookie" }));
    const internal = trackedAt(store, ep);
    expect(internal.length).toBe(3);
  });
});
