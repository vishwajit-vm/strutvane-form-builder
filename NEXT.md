# NEXT: `feat/form-builder-0.1`

Branch: `feat/form-builder-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0040, accepted in hub#96 (decision #166).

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

- RFC-0040 accepted (hub#96, decision #166; Q4 refuse, Q7 allowlist, Q8 keep the index, Q9 no event). The 11 package follow-ups of RFC §17 are implemented with tests: index re-check in constant time inside the tenant and no members form in a switched tenant; notify allowlist with teams, catalog subject, per-team / per-team-inbox / app-wide inbox budgets, queued or after-response delivery (`notify.queue`); boot refusal of an undeclared or non-private disk (`src/disks.ts`, media-library's RFC-0029 §5.3 rules); sniffable `accept` allowlist, per-form and per-address hourly byte budgets, multipart total cap; same-origin check on public POSTs (own origin or APP_URL's); counter keys HMAC'd with a keyring-derived key (boot refuses without one); step 1 counted on GET; UUIDv7 public ids (`uuid` columns); `form_builder.view`, `uiPath`, `FORM_ABILITIES`; framework issue codes, strict re-check of stored drafts/settings (503 + log), `_version` → 409, answers cap at publish; hex key hash, README MySQL note, installer table-clash refusal (`src/install/clash.ts`), `FORM_BUILDER_DISK`; prune `--tenant` / `--resume-after`, stop on failure, rows before files; `FormBuilderServiceToken`.
- Security review of that delta: no critical or high; the medium (upload and mail budgets one client could spend) and the lows (proxy origins, stored-uuid folder, linked folders in the clash scan) are fixed with tests.

## Residual risks (for RFC §13, the coordinator's call)
- Valid answers from many addresses can still spend a form's hourly answer and byte budgets, and a team's mail budget, for the window (each first refusal per window is logged).

## Next
- Merge PR #1 (the coordinator), then the npm trusted publisher and `RELEASE_ENABLED` (the lead), then the version PR.
- Framework gaps (RFC-0040 §16): replace `src/disks.ts` and `src/install/clash.ts` with the framework's once framework#76 / #95 ship them.
- 0.2: key rotation (`POST /{form}/rotate-key`), verified notify addresses, queued mail after commit, a CAPTCHA / proof-of-work hook, erasure lookup by submitter.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
