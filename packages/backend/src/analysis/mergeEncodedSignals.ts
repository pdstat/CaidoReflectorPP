// Utility to merge encoded signal entries by parameter name.
// Avoids duplication between runtime exploratory mode promotion and reporting formatting.

export interface EncodedSignalEntry {
  name: string;
  source: string;
  contexts: string[];
  evidence: string[];
  count: number;
}

export interface MergedEncodedSignal {
  name: string;
  source: string; // last-seen or first-seen source (kept for potential categorization)
  contexts: Set<string>;
  evidence: Set<string>;
  count: number;
}

export function mergeEncodedSignals(
  signals: EncodedSignalEntry[] | undefined,
): Map<string, MergedEncodedSignal> {
  const out = new Map<string, MergedEncodedSignal>();
  if (!signals) {
    return out;
  }
  for (const signal of signals) {
    const existing = out.get(signal.name);
    if (existing) {
      signal.contexts.forEach((context) => existing.contexts.add(context));
      signal.evidence.forEach((evidence) => existing.evidence.add(evidence));
      existing.count += signal.count;
    } else {
      out.set(signal.name, {
        name: signal.name,
        source: signal.source,
        contexts: new Set(signal.contexts),
        evidence: new Set(signal.evidence),
        count: signal.count,
      });
    }
  }
  return out;
}
