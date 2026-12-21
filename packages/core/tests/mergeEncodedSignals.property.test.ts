import { type EncodedSignalEntry, mergeEncodedSignals } from "#analysis/mergeEncodedSignals";
import { fc, test } from "@fast-check/vitest";

const signal: fc.Arbitrary<EncodedSignalEntry> = fc.record({
  name: fc.constantFrom("q", "id", "next"),
  source: fc.constantFrom("URL", "Body", "Cookie"),
  contexts: fc.array(fc.constantFrom("html", "attributeEscaped", "jsonEscaped", "js")),
  evidence: fc.array(fc.constantFrom("%22", "%3C", "&lt;", "\\u003c")),
  count: fc.nat({ max: 50 }),
});

const shuffledSignals = fc
  .array(signal, { maxLength: 12 })
  .chain((list) =>
    fc
      .shuffledSubarray(list, { minLength: list.length })
      .map((shuffled): [EncodedSignalEntry[], EncodedSignalEntry[]] => [list, shuffled]),
  );

function summary(signals: EncodedSignalEntry[]): Record<string, unknown> {
  const merged = mergeEncodedSignals(signals);
  return Object.fromEntries(
    [...merged].map(([name, entry]) => [
      name,
      { contexts: entry.contexts, evidence: entry.evidence, count: entry.count },
    ]),
  );
}

// The merged source is the first one seen for the name, so it depends on the order; the rest
// must not.
test.prop([shuffledSignals])(
  "merged contexts, evidence and counts do not depend on signal order",
  ([signals, shuffled]) => {
    expect(summary(shuffled)).toEqual(summary(signals));
  },
);

test.prop([fc.array(signal, { maxLength: 12 })])(
  "merging keeps every name, count and source it was given",
  (signals) => {
    const merged = mergeEncodedSignals(signals);
    expect(new Set(merged.keys())).toEqual(new Set(signals.map((one) => one.name)));
    for (const [name, entry] of merged) {
      const own = signals.filter((one) => one.name === name);
      expect(entry.count).toBe(own.reduce((sum, one) => sum + one.count, 0));
      expect(entry.source).toBe(own[0]?.source);
      expect(entry.contexts).toEqual(new Set(own.flatMap((one) => one.contexts)));
      expect(entry.evidence).toEqual(new Set(own.flatMap((one) => one.evidence)));
    }
  },
);
