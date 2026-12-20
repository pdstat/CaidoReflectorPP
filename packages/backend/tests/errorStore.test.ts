import { ErrorParamsStore } from "#stores/errorStore";
import { engineStateStore } from "#stores/engineStateStore";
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

describe("ErrorParamsStore", () => {
  let store = new ErrorParamsStore();
  beforeEach(() => {
    store = new ErrorParamsStore();
  });

  test("the plugin's engine state forgets errored params on reset()", () => {
    const param = makeParam({ key: "err" });
    engineStateStore.get().erroredParams.addParam("http://e/x", param);
    engineStateStore.reset();
    expect(engineStateStore.get().erroredParams.paramErrored("http://e/x", param)).toBe(false);
  });

  test("paramErrored false before add then true after", () => {
    const endpoint = "http://e/x";
    const param = makeParam({ key: "err" });
    expect(store.paramErrored(endpoint, param)).toBe(false);
    store.addParam(endpoint, param);
    expect(store.paramErrored(endpoint, param)).toBe(true);
  });

  test("value differences do not affect identity (dedup)", () => {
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
    const endpoint = "http://e/w";
    store.addParam(endpoint, makeParam({ key: "m", method: "GET", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "m", method: "POST", source: "URL" }));
    store.addParam(endpoint, makeParam({ key: "m", method: "POST", source: "Cookie" }));
    const internal = trackedAt(store, endpoint);
    expect(internal.length).toBe(3);
  });
});
