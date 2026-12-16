# 0008. A shared package for frontend and backend

## Status

Accepted

## Context

The settings defaults were defined in both the frontend and the backend, so the settings page could
show a value the backend does not use. Constants and types needed by both had no common home.

## Decision

A `packages/shared` workspace package holds pure TypeScript used by both sides: the settings schema
as one table of key, type, default and label, and shared constants and types. It imports neither
the Caido SDK nor the DOM, and nothing from the other packages. Copy-paste is caught by jscpd and
`sonarjs/no-identical-functions` in CI.

## Alternatives considered

- Frontend importing runtime values from the backend package: blurs the boundary and bundles backend
  modules into the frontend.
- Sharing types only: leaves the duplicated defaults.

## Consequences

Anything defining behaviour, such as a default or a schema, has one source from its first use.
