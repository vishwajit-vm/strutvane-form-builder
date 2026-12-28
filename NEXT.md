# NEXT: `feat/form-builder-0.1`

Branch: `feat/form-builder-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0040 (draft hub#96).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source per RFC-0040 (`src/`): settings, definition checks, validator (Standard Schema V1), ORM bridge, form and submission services, policy guard, admin and public HTTP handlers, uploads, CSV, notifications, screens, prune command, provider, installer.
- Tests (`test/`, 120 passing locally, coverage 96 / 90 / 97.5 / 97.4): validator and definition (fuzzed), units (CSV formula fuzz, Content-Disposition fuzz, settings, input, paging, rate limit), admin HTTP and public HTTP on SQLite + PGlite (enumeration, members forms, honeypot, rate limits, uploads, active content, notifications), tenancy on both engines + RLS as a runtime role, installer, provider, type-level.
- README.

## Half-done
- Nothing in code.

## Next
- Gate 3x (lane a), security review of the diff, fix findings with regression tests, gate 3x again.
- RFC-0040: add gaps found while testing (upload order within a field follows upload completion; notifications are sent in the request until a queue seam is used).
- PR (held until RFC-0040 is accepted).

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
