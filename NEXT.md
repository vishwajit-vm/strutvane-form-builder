# NEXT: `feat/form-builder-0.1`

Branch: `feat/form-builder-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0040 (draft hub#96).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.

## Next
- Source per RFC-0040: settings, definition checks, validator, ORM bridge, service, policies, HTTP API, uploads, CSV, notifications, screens, prune command, provider, installer.
- Tests (SQLite + PGlite, attack-style HTTP, fuzzed parsers, type-level), README.
- Gate 3x, security review, PR (held until RFC-0040 is accepted).

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
