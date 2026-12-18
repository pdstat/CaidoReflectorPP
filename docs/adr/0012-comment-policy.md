# 0012. Comment policy

## Status

Accepted

## Context

About one line in nine of the source was a comment. Many recorded browser behaviour the logic
relies on; some carried history that belongs in git.

## Decision

| Kind                                | Home                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| What the code does                  | Nowhere: rename or extract instead                                            |
| History                             | The commit message                                                            |
| Decisions and rejected alternatives | An ADR                                                                        |
| Browser or specification facts      | A test named for the fact, or a comment of one or two lines citing its source |
| Public API documentation            | Google-style docstrings                                                       |

`scripts/check-comments.ts` checks the lines a change adds, in a git hook and on pull requests: it
fails on history markers ("used to", "previously", "no longer"), pull request numbers, dates and
comment blocks longer than three lines. `eslint-comments/require-description` requires a reason on
every disable directive. sonarjs's `todo-tag` and `fixme-tag` reject TODO and FIXME: the work goes
in an issue.

## Alternatives considered

- Capping comment density: crude, and encourages cramming.
- Docstrings only: loses facts that cannot be expressed as names.

## Consequences

Existing comments are brought in line as their files are changed (ADR-0004).
