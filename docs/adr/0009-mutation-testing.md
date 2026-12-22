# 0009. Mutation testing with Stryker

## Status

Accepted

## Context

Coverage shows code ran, not that tests would notice it breaking. Mutating all of the source against
the full suite would take hours.

## Decision

StrykerJS with the Vitest runner and per-test coverage, over the deterministic core: scoring,
context mapping and resolution, the payload generators, the JS quote table, encoded signal merging,
transforms and the utilities. Code bound to Caido I/O is excluded. A weekly run, which can also be
started by hand, tests every mutant; pull requests do not run it, so a pull request's mutants are
checked by the next weekly run. Each file's break threshold is set just under its first measured score and only rises.
More files join as they meet a threshold.

One CI job cannot test every mutant within GitHub's six-hour limit: the first full run took about
1,500 CPU-minutes, two thirds of it in `responseBodyPayloadGenerator.ts`. CI runs it in parallel
shards, which `scripts/mutation-shards.ts` plans from `packages/backend/mutation-shards.json`: that
file is cut into line ranges before named class members, since Stryker only puts a mutant in a range
that wholly contains it and no mutant spans two members; listed groups of files and one shard for
the rest of the scope follow. A final job merges the shard
reports before checking thresholds, so thresholds stay per file.

## Alternatives considered

- All of `src/` at a low threshold: slow, and a low bar hides weak tests in the code that matters.
- One CI job over the whole scope: about six hours on a four-core runner.
- Fewer property-test cases and a shorter timeout per mutant: no faster in a measured run, and the
  shorter timeout counted slow surviving mutants as killed.
- Incremental runs on pull requests against a cached weekly baseline: until a weekly run had
  cached one, every backend pull request held six runners for over an hour.

## Consequences

The mutated files, the runs and their thresholds are now in reflector-core, whose copy of this record
applies to them (ADR-0023). Nothing in this repo is mutated.

Context detection, the logic param-repeater ports, gets the strictest test check in the project.
Static mutants, those in module-level initialisers, are not tested: each one reruns the whole suite,
and in the first run they were 8% of the mutants but 41% of the time.
