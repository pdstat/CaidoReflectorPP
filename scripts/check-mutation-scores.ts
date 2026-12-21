import { readFileSync, writeFileSync } from "node:fs";

// docs/adr/0009: each mutated file has a break threshold in mutation-thresholds.json, set just
// under its measured score; it only rises. `--ratchet` raises thresholds to the latest scores.
// Reports named as arguments, one per CI shard (scripts/mutation-shards.ts), are merged first.
const REPORT_PATH = "packages/core/reports/mutation/mutation.json";
const THRESHOLDS_PATH = "packages/core/mutation-thresholds.json";
// Timeouts make a score move by a mutant or two between runs; a threshold sits this far below.
const MARGIN_IN_POINTS = 1;
const PERCENT = 100;
const SCORE_COLUMN_WIDTH = 5;
const RATCHET_FLAG = "--ratchet";

const DETECTED = new Set(["Killed", "Timeout"]);
const UNDETECTED = new Set(["Survived", "NoCoverage"]);

interface MutationReport {
  files: Record<string, { mutants: Array<{ status: string }> }>;
}

function readJson(path: string, hint: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${hint}`, { cause: error });
  }
}

/** Killed and timed-out mutants over all valid ones, in percent; undefined with none valid. */
function scoreOf(mutants: Array<{ status: string }>): number | undefined {
  const detected = mutants.filter((mutant) => DETECTED.has(mutant.status)).length;
  const undetected = mutants.filter((mutant) => UNDETECTED.has(mutant.status)).length;
  const valid = detected + undetected;
  return valid === 0 ? undefined : (detected / valid) * PERCENT;
}

function thresholdFor(score: number): number {
  return Math.max(0, Math.floor(score) - MARGIN_IN_POINTS);
}

/** The mutants of every report, by file: shards of one file each hold some of its mutants. */
function mergedReport(paths: string[]): MutationReport {
  const merged: MutationReport = { files: {} };
  for (const path of paths) {
    const report = readJson(
      path,
      'run "pnpm --filter @pdstat/reflector-core test:mutation".',
    ) as MutationReport;
    for (const [file, { mutants }] of Object.entries(report.files)) {
      merged.files[file] = { mutants: [...(merged.files[file]?.mutants ?? []), ...mutants] };
    }
  }
  return merged;
}

const reportPaths = process.argv.slice(2).filter((arg) => arg !== RATCHET_FLAG);
const report = mergedReport(reportPaths.length > 0 ? reportPaths : [REPORT_PATH]);
const thresholds = readJson(THRESHOLDS_PATH, "the file is missing.") as Record<string, number>;
const IS_RATCHET = process.argv.includes(RATCHET_FLAG);

const failures: string[] = [];
const next: Record<string, number> = { ...thresholds };
const files = Object.entries(report.files).sort(([left], [right]) => left.localeCompare(right));
for (const file of Object.keys(thresholds)) {
  if (!(file in report.files)) {
    failures.push(`${file}: has a threshold but was not mutated; remove it or mutate the file`);
  }
}
for (const [file, { mutants }] of files) {
  const score = scoreOf(mutants);
  if (score === undefined) {
    continue;
  }
  const threshold = thresholds[file];
  const label = threshold === undefined ? "no threshold" : `threshold ${String(threshold)}`;
  console.log(`${score.toFixed(1).padStart(SCORE_COLUMN_WIDTH)}  ${file}  (${label})`);
  if (threshold !== undefined && score < threshold) {
    failures.push(`${file}: ${score.toFixed(1)} is below ${String(threshold)}`);
  }
  next[file] = Math.max(threshold ?? 0, thresholdFor(score));
}

if (IS_RATCHET) {
  writeFileSync(THRESHOLDS_PATH, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Wrote ${THRESHOLDS_PATH}.`);
}
if (failures.length > 0) {
  console.error(
    `Mutation score below threshold:\n  ${failures.join("\n  ")}\n` +
      "Add tests that kill the surviving mutants (see reports/mutation/mutation.html).",
  );
  process.exit(1);
}
