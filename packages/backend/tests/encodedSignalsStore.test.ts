import { addEncodedSignal, getEncodedSignals } from "../src/analysis/encodedSignalsStore.js";

describe("encodedSignalsStore", () => {
  test("addEncodedSignal creates and dedupes context/evidence within each entry", () => {
    const holder: any = {};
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
    const signals = getEncodedSignals(holder)!;
    expect(signals.length).toBe(2);
    const p = signals.find((s) => s.name === "p")!;
    expect(p.contexts.sort()).toEqual(["a", "b"]);
    expect(p.evidence.sort()).toEqual(["%22", "%3C"]);
  });

  test("empty holder returns undefined", () => {
    const holder: any = {};
    expect(getEncodedSignals(holder)).toBeUndefined();
  });
});
