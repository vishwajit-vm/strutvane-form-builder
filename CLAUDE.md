# CLAUDE.md: Strutvane Form builder (`@strutvane/form-builder`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Admin-designed forms for Strutvane apps: versioned definitions (draft → publish → immutable versions), a server-side validator compiled from each version to a Standard Schema V1 object, public (secret link) and members-only submission endpoints, per-tenant submissions with uploads, CSV export, notification mails, honeypot + rate limits, and retention. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.5.8) through its public subpaths, never on another add-on. Design: hub RFC-0040 (`docs/rfcs/0040-form-builder.md`, draft hub#96).

## Status

- 0.1 in development on `feat/form-builder-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Boundaries (non-negotiable)

- Connections used: container tokens (`PolicyRegistryToken`, `LoggerToken`, `ClockToken`, `StorageManagerToken`, `CacheToken`, `NotificationManagerToken`, `ScreenRegistryToken`; its own `FormBuilderToken`), HTTP routes (`app.addRoutes`), the manifest's screens (RFC-0016), a console command, the installer.

## Code map

- `src/definition.ts` + `src/validator.ts`: field definitions and the compiled Standard Schema validator. `src/input.ts`: create/change bodies.
- `src/service.ts` (forms, versions, links), `src/submissions.ts` (answers, export batches, prune), `src/builder.ts` (the app-facing API, `forms()`).
- `src/http/`: admin and public handlers; `src/uploads.ts`, `src/csv.ts`, `src/ratelimit.ts`, `src/notify.ts`, `src/screens.ts`.
- `src/provider.ts`, `src/installer.ts`, `src/install/stubs.ts`, `src/commands.ts`.
- Tests boot a real Application (`test/helpers/app.ts`) on SQLite or PGlite; `test/tenancy.test.ts` runs RLS as a non-owner role.
