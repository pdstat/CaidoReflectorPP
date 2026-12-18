import { readFileSync } from "node:fs";
import typescript from "typescript";

// docs/adr/0009: the full mutation run is too long for one CI job, so it runs in shards. One file
// holds most of the mutants; it is cut into line ranges at named class members, since a mutant
// only joins a shard when it lies wholly inside the range, and none spans two members. The rest
// of stryker.config.json's scope is the listed groups plus one shard for whatever is left.
// Prints the shards as a JSON array for the workflow's matrix.
const BACKEND = "packages/backend";
const STRYKER_CONFIG_PATH = `${BACKEND}/stryker.config.json`;
const SHARDS_PATH = `${BACKEND}/mutation-shards.json`;
const FIRST_LINE = 1;

interface ShardPlan {
  split: { file: string; cutBefore: string[] };
  groups: string[][];
}

interface Shard {
  name: string;
  mutate: string;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The 1-based line each named class member starts on; fails on a name not found exactly once. */
function memberLines(file: string, names: string[]): number[] {
  const source = typescript.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    typescript.ScriptTarget.Latest,
  );
  const starts = new Map<string, number[]>();
  function visit(node: typescript.Node): void {
    if (
      typescript.isClassElement(node) &&
      node.name !== undefined &&
      typescript.isIdentifier(node.name)
    ) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      starts.set(node.name.text, [...(starts.get(node.name.text) ?? []), line]);
    }
    typescript.forEachChild(node, visit);
  }
  visit(source);
  return names.map((name) => {
    const found = starts.get(name) ?? [];
    const [line] = found;
    if (found.length !== 1 || line === undefined) {
      throw new Error(
        `${SHARDS_PATH}: cut point "${name}" is ${String(found.length)} class members of ` +
          `${file}, not one; name a member that exists once.`,
      );
    }
    return line;
  });
}

function splitShards(file: string, cutBefore: string[]): Shard[] {
  const lineCount = readFileSync(`${BACKEND}/${file}`, "utf8").split("\n").length;
  const cuts = memberLines(`${BACKEND}/${file}`, cutBefore);
  const starts = [FIRST_LINE, ...cuts];
  const ends = [...cuts.map((line) => line - 1), lineCount];
  return starts.map((start, index) => {
    const end = ends[index] ?? lineCount;
    if (end < start) {
      throw new Error(`${SHARDS_PATH}: list the cut points of ${file} in source order.`);
    }
    return {
      name: `split-${String(index + 1)}`,
      mutate: `${file}:${String(start)}-${String(end)}`,
    };
  });
}

const plan = readJson(SHARDS_PATH) as ShardPlan;
const scope = (readJson(STRYKER_CONFIG_PATH) as { mutate: string[] }).mutate;
const grouped = plan.groups.flat();
const shards: Shard[] = [
  ...splitShards(plan.split.file, plan.split.cutBefore),
  ...plan.groups.map((files, index) => ({
    name: `group-${String(index + 1)}`,
    mutate: files.join(","),
  })),
  {
    name: "rest",
    mutate: [...scope, ...[plan.split.file, ...grouped].map((file) => `!${file}`)].join(","),
  },
];
console.log(JSON.stringify(shards));
