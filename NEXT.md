# NEXT: `feat/form-builder-0.1`

Branch: `feat/form-builder-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0040 (draft hub#96).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source per RFC-0040 (`src/`): settings, definition checks, validator (Standard Schema V1), ORM bridge, form and submission services, policy guard, admin and public HTTP handlers, uploads, CSV, notifications, screens, prune command, provider, installer.
- Tests (`test/`, 120 passing locally, coverage 96 / 90 / 97.5 / 97.4): validator and definition (fuzzed), units (CSV formula fuzz, Content-Disposition fuzz, settings, input, paging, rate limit), admin HTTP and public HTTP on SQLite + PGlite (enumeration, members forms, honeypot, rate limits, uploads, active content, notifications), tenancy on both engines + RLS as a runtime role, installer, provider, type-level.
- README.

- Security review of the whole package: every finding fixed with a regression test (rate limits in three steps with IPv6 /64 grouping, hashed keys in the global link table, mail budgets, folder sweep on form delete, early length refusal, keyring-derived salt, 503 for a stored version that no longer passes, `WWW-Authenticate` on 401, peer floor `^0.5.8`). 142 tests locally.
- RFC-0040 (hub#96) updated to match, with gaps 10-13.

## Half-done
- Nothing in code.

- Gate 3x green at 3b33901 (lane a, 29 Dec 00:21–00:25 IST): 142 passed each run, coverage 95.47 / 89.40 / 97.64 / 97.02. PR #1 opened (held until RFC-0040 is accepted); GitHub CI green except macOS, which was cancelled without a runner and re-run.

- A coordinator gate run reported an unhandled ERR_INVALID_STATE after the upload tests. Cause: Node's fetch raises it inside its own FormData body stream when a consumer cancels that stream, which the multipart parser rightly does on an over-limit upload. It happens only with live FormData request bodies (tests); the production server feeds the parser its own cancel-safe stream. The test helper now encodes forms to bytes first. Handlers also cancel a body they never read (an early 401/404/429). `test/body.test.ts` runs the rejection paths many times with an unhandled-rejection probe; with the old helper it fails.

## Next
- Once RFC-0040 is accepted: merge PR #1, then the npm trusted publisher and `RELEASE_ENABLED` (the lead), then the version PR.
- 0.2: key rotation (`POST /{form}/rotate-key`), verified notify addresses, queued mail after commit, a CAPTCHA / proof-of-work hook, erasure lookup by submitter.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
