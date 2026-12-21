import { fc } from "@fast-check/vitest";

// docs/adr/0010-property-based-testing.md: pull requests run every property with one fixed
// seed; the weekly deep run sets FC_SEED=random and FC_NUM_RUNS high. A failure prints its
// seed and path, which replay it here: FC_SEED=<seed> FC_PATH=<path>.
const PULL_REQUEST_SEED = 20_261_217;
const PULL_REQUEST_RUNS = 100;

const SEED = process.env["FC_SEED"];
const REPLAY_PATH = process.env["FC_PATH"];

fc.configureGlobal({
  numRuns: Number(process.env["FC_NUM_RUNS"] ?? PULL_REQUEST_RUNS),
  ...(SEED === "random" ? {} : { seed: Number(SEED ?? PULL_REQUEST_SEED) }),
  ...(REPLAY_PATH === undefined ? {} : { path: REPLAY_PATH }),
});
