import { addEncodedSignal, getEncodedSignals } from "#analysis/encodedSignalsStore";

describe("encodedSignalsStore", () => {
  test("addEncodedSignal creates and dedupes context/evidence within each entry", () => {
    const holder = {};
    addEncodedSignal(holder, {
      name: "p",
      source: "URL",
      contexts: ["a", "a", "b"],
      evidence: ["%22", "%22", "%3C"],
      count: 2,
    });
    addEncodedSignal(holder, {
      name: "q",
      source: "Body",
      contexts: ["x"],
      evidence: ["%5C"],
      count: 1,
    });
    const signals = getEncodedSignals(holder);
    expect(signals?.length).toBe(2);
    const paramSignal = signals?.find((signal) => signal.name === "p");
    expect(paramSignal?.contexts.toSorted()).toEqual(["a", "b"]);
    expect(paramSignal?.evidence.toSorted()).toEqual(["%22", "%3C"]);
  });

  test("empty holder returns undefined", () => {
    const holder = {};
    expect(getEncodedSignals(holder)).toBeUndefined();
  });
});
