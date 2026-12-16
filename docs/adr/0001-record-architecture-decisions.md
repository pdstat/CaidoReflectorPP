# 0001. Record architecture decisions

## Status

Accepted

## Context

Decisions about tooling, structure and conventions were scattered across code comments, pull
request descriptions and CLAUDE.md. Comments go stale, pull requests drop out of view, and none of
them say what was ruled out.

## Decision

Each decision that shapes the codebase gets an Architecture Decision Record in `docs/adr/`, named
`NNNN-kebab-case-title.md`, with the sections Status, Context, Decision, Alternatives considered
and Consequences. `scripts/check-adrs.ts` checks the names, headings and status in CI.

An accepted ADR is not rewritten. A changed decision is a new ADR whose status supersedes the old
one, and the old one's status becomes `Superseded by ADR-NNNN`.

ADRs never contain data from a test target or engagement: hosts, captured traffic, client names.
That stays in the gitignored `validation/` area.

## Alternatives considered

- One `docs/decisions.md` log: grows without bound and loses structure.
- Decisions kept outside the repository: invisible to contributors, CI and code that links to them.

## Consequences

A rule that looks arbitrary can be traced to its reason. Code comments no longer need to carry
rationale; see ADR-0012.
