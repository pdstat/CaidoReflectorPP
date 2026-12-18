import { mergeEncodedSignals } from "#analysis/mergeEncodedSignals";

// The merged signal named `name`; a missing one fails the test.
function signalNamed(merged: ReturnType<typeof mergeEncodedSignals>, name: string) {
  const signal = merged.get(name);
  if (!signal) {
    throw new Error(`no merged signal named "${name}"`);
  }
  return signal;
}

describe("mergeEncodedSignals", () => {
  test("merges duplicates by name, unions contexts & evidence, sums counts", () => {
    const input = [
      {
        name: "param",
        source: "URL",
        contexts: ["attributeEscaped", "html"],
        evidence: ["%22"],
        count: 2,
      },
      {
        name: "param",
        source: "URL",
        contexts: ["eventHandlerEscaped", "html"],
        evidence: ["%22", "%3C"],
        count: 1,
      },
      { name: "other", source: "Body", contexts: ["jsonEscaped"], evidence: ["\\u003c"], count: 5 },
    ];
    const merged = mergeEncodedSignals(input);
    expect(merged.size).toBe(2);
    const param = signalNamed(merged, "param");
    expect(param).toBeDefined();
    expect(Array.from(param.contexts).sort()).toEqual(
      ["attributeEscaped", "eventHandlerEscaped", "html"].sort(),
    );
    expect(Array.from(param.evidence).sort()).toEqual(["%22", "%3C"].sort());
    expect(param.count).toBe(3); // 2 + 1
    const other = signalNamed(merged, "other");
    expect(other).toBeDefined();
    expect(Array.from(other.contexts)).toEqual(["jsonEscaped"]);
    expect(Array.from(other.evidence)).toEqual(["\\u003c"]);
    expect(other.count).toBe(5);
  });

  test("empty or undefined input returns empty map", () => {
    expect(mergeEncodedSignals([]).size).toBe(0);
    expect(mergeEncodedSignals(undefined).size).toBe(0);
  });

  test("single entry preserved verbatim", () => {
    const single = [
      { name: "x", source: "Cookie", contexts: ["attributeEscaped"], evidence: ["%3D"], count: 7 },
    ];
    const merged = mergeEncodedSignals(single);
    const x = signalNamed(merged, "x");
    expect(x).toBeDefined();
    expect(x.count).toBe(7);
    expect(Array.from(x.contexts)).toEqual(["attributeEscaped"]);
    expect(Array.from(x.evidence)).toEqual(["%3D"]);
  });

  test("does not mutate original input arrays", () => {
    const first = { name: "p", source: "URL", contexts: ["a"], evidence: ["e1"], count: 1 };
    const original = [
      first,
      { name: "p", source: "URL", contexts: ["b"], evidence: ["e2"], count: 2 },
    ];
    const copyContexts = first.contexts.slice();
    const copyEvidence = first.evidence.slice();
    mergeEncodedSignals(original);
    expect(first.contexts).toEqual(copyContexts);
    expect(first.evidence).toEqual(copyEvidence);
  });
});
