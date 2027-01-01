# strutvane-form-builder

> **Status: 0.1 in development** (branch `feat/form-builder-0.1`, not on npm yet). Design: hub [RFC-0040](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0040-form-builder.md) (accepted, hub#96).

**Admin-designed forms** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps: contact forms, surveys, applications. Admins define the fields; the server validates every answer; submissions are kept per team (tenant) and can be read, exported and pruned.

| | |
|---|---|
| Package | `@strutvane/form-builder` |
| Needs | `@strutvane/framework` `^0.5.8 || ^0.6.0 || ^0.7.0` (peer) |
| License | MIT © Vishwajit Mall |

## What you get

- **Fields:** text, textarea, number, email, select, multiselect, checkbox, date and file upload, each with its own rules (length, range, integer, options, item counts, date bounds, accepted types, file size and count).
- **Server-side validation only:** each published version compiles to a [Standard Schema V1](https://standardschema.dev) validator. Unknown keys are refused; the client never decides what is valid.
- **Versions:** you edit a draft and publish it as an immutable version. Each submission keeps the version it was made with, so old answers still read correctly after the form changes.
- **Ids:** forms and submissions have UUIDv7 public ids; the internal integer keys never leave the package.
- **Links:** every form has an unguessable public key. `public` forms take answers from anyone with the link; `members` forms only from signed-in users of the form's own team whom your policy allows (`submit`). Unknown, draft and not-allowed links all answer the same 404, and so does a `POST` another site sends through a visitor's browser (`Sec-Fetch-Site` / `Origin`). A renderer may send the version it showed as `_version`: an older one answers `409 form_builder_conflict` ("this form changed").
- **Uploads** go through the framework's multipart parser and storage. Files are judged by their sniffed type, never the client's. A form's `accept` list takes only types the sniffer can recognise (PDF, PNG, JPEG, GIF, WebP, BMP, TIFF, `image/*`, ZIP, gzip, MP4, plain text); catch-alls, executables and active content (HTML, SVG, scripts) are refused. Accepted bytes are budgeted per form and hour (`uploads.maxBytesPerFormPerHour`). Files go to a private disk (the app refuses to boot otherwise) and are served back only as attachments to people allowed to read the answers.
- **Spam protection:** a honeypot field (a filled one gets a normal-looking reply and stores nothing) and rate limits: per address on any link (showing a form counts too) and per address and form (both before the body is read; an IPv6 client counts by its /64), and per form on accepted answers only. The counters are keyed with a key the app keyring derives (`APP_KEY` is required). No third-party CAPTCHA.
- **CSV export**, streamed, with spreadsheet formula injection neutralised (`= + - @` and tab/CR prefixes), capped at `export.maxRows`.
- **Notification mails** to each form's `notify` addresses, through the framework's notifications, queued (`notify.queue`) or sent after the response. The subject comes from the message catalog; the mail names the form and the submission id and never contains the answers. Notify addresses aren't verified, so mail is budgeted per team and per inbox (`notify.perTenantPerHour`, `notify.perAddressPerHour`), and with teams an address must be at one of `notify.allowedDomains` (or set `notify.anyAddress`).
- **Retention:** a default and a per-form `retentionDays`; `node strut form-builder:prune [--dry-run] [--tenant=<id>] [--resume-after=<id>]` deletes older answers (rows first, then files), team by team. A team that fails stops the run and the command prints where to resume.
- Two **admin screens** (forms, submissions) under `/form-builder` in the ui, behind the permission `form_builder.view` and the policy's `viewAny`, and a JSON API under `/api/_forms`. Deny by default.

## Install

```text
node strut install:form-builder    # config/form-builder.ts, app/policies/form-builder.policy.ts, the migration, FORM_BUILDER_DISK, the provider
node strut migrate
```

`install:form-builder` detects tenancy from `config/tenancy.ts` (or `--tenancy` / `--no-tenancy`) and adds `FORM_BUILDER_DISK=local` to `.env` and `.env.example`. It refuses, changing nothing, when the app already declares a table with one of its names (`form_builder_forms`, `_versions`, `_submissions`, `_endpoints`) in `database/migrations/` or `app/models/`. Installing twice changes nothing; uninstalling removes the provider and the config entry and keeps your files, keys and data.

Then say who may do what in `app/policies/form-builder.policy.ts` (it denies everything until you edit it): `viewAny`, `view`, `create`, `update`, `delete`, `submit`, `viewSubmissions`, `deleteSubmissions`, `exportSubmissions` (exported as `FORM_ABILITIES`). Only a literal `true` allows. With teams, every check already runs inside the caller's team. Grant `form_builder.view` in your role map to people who should see the screens.

Delete old answers on a schedule, in `routes/console.ts`:

```ts
schedule.command('form-builder:prune').daily()
```

## Config

`config/form-builder.ts` (every value optional; unknown keys stop the boot with a message naming them):

```ts
export default defineConfig((env) => ({
  path: '/api/_forms',     // the last segment starts with _ so it never meets a resource route
  uiPath: '/form-builder', // where the screens live in the ui
  permissions: { view: 'form_builder.view' },
  disk: env.string('FORM_BUILDER_DISK', 'local'), // must be private, or the app refuses to boot
  honeypot: 'website',
  retentionDays: null,     // keep until deleted; a form's own retentionDays wins
  rateLimit: {
    perAddressAllForms: 30, perAddressAllFormsWindowSeconds: 600,
    perAddress: 10, perAddressWindowSeconds: 600,
    perForm: 500, perFormWindowSeconds: 3600,
  },
  notify: {
    allowedDomains: [],    // with teams: notify addresses must be at one of these (or a subdomain)
    anyAddress: false,
    perTenantPerHour: 100,
    perAddressPerHour: 20,
    queue: 'default',      // a queue connection ('default': the app's), or false: after the response
  },
  uploads: { maxFileSize: '10MB', maxBytesPerFormPerHour: '500MB' },   // maxFileSize at most 25MB
  export: { maxRows: 50000 },
  routes: true,
  screens: true,
}))
```

A private disk is one declared in `config/filesystems.ts` with no `url`, not `public`, and not served under `public/` or a `storage:link` folder. The default `local` disk qualifies. With `notify.queue` set, run a queue worker; with no queue configured, set `queue: false`.

Behind a proxy, set `trustProxy` in `config/app.ts`, or every visitor shares one address for the rate limit.

## App code

```ts
import { forms } from '@strutvane/form-builder'

const form = await forms().create({
  name: 'Contact',
  access: 'public',
  fields: [
    { name: 'email', type: 'email', label: 'Email', required: true },
    { name: 'message', type: 'textarea', label: 'Message', rules: { maxLength: 2000 } },
    { name: 'cv', type: 'file', label: 'CV', rules: { accept: ['application/pdf'], maxSize: 2_000_000 } },
  ],
  settings: { notify: ['team@example.com'], successMessage: 'Thanks, we will reply soon.', retentionDays: 365 },
})
await forms().publish(form.id)       // form.id is a uuid; version 1; form.publicKey is the link
await forms().update(form.id, { status: 'closed' })
```

App code is trusted like the ORM (no policy checks) and always runs in the current tenant. Mistakes are `FormBuilderError`s with a stable `code` and, for input, every issue at once. `forms()` (or `app.make(FormBuilderServiceToken)`) throws `form_builder_not_installed` when the provider isn't listed.

## HTTP API

| Method and path | Ability | |
|---|---|---|
| `GET /api/_forms` | `viewAny` | list (keyset paging, `status`, `limit`, `cursor`) |
| `POST /api/_forms` | `create` | create a draft |
| `GET /api/_forms/<uuid>` | `view` | one form with its draft |
| `PATCH /api/_forms/<uuid>` | `update` | change the draft, name, access, settings or status |
| `POST /api/_forms/<uuid>/publish` | `update` | publish the draft as the next version |
| `GET /api/_forms/<uuid>/versions/<n>` | `view` | one published version |
| `DELETE /api/_forms/<uuid>` | `delete` | the form, its versions, answers and files |
| `GET /api/_forms/<uuid>/export` | `exportSubmissions` | CSV |
| `GET /api/_forms/submissions` | `viewSubmissions` | answers (`form`, `limit`, `cursor`) |
| `GET /api/_forms/submissions/<uuid>` | `viewSubmissions` | one answer |
| `DELETE /api/_forms/submissions/<uuid>` | `deleteSubmissions` | one answer and its files |
| `GET /api/_forms/submissions/<uuid>/files/<field>/<n>` | `viewSubmissions` | an uploaded file, as an attachment |
| `GET /api/_forms/public/<key>` | (`submit` for members forms) | the published definition, for rendering |
| `POST /api/_forms/public/<key>` | (`submit` for members forms) | answer: JSON, or `multipart/form-data` for forms with files |

Errors are RFC 9457 problems with a stable `code` (`form_builder_*`) and per-field `issues`, using the framework's issue codes (`required`, `invalid_type`, `too_small`, `too_big`, `not_in_list`, `file_type_not_allowed`, …) plus a few of the package's own (`unknown_key`, `not_integer`, `notify_domain_not_allowed`, …). A form you may not view answers 404 everywhere, never 403. A stored row that no longer passes its checks answers 503 and is logged with its id, never served.

## Privacy

Answers are personal data. Retention defaults to keeping them until deleted: set `retentionDays` (or a form's own) and schedule `form-builder:prune`. Deleting a submission or a form deletes its files. The global link table holds only hashes of the public keys.

## Databases

Tested on SQLite (`node:sqlite`) and PostgreSQL (PGlite; row-level security as a non-owner role). **MySQL and MariaDB are not tested in 0.1.** The schema is portable (the link hash is hex, so a case-insensitive collation can't merge two keys), but tenancy on MySQL has no row-level security: isolation then rests on the framework's tenant scopes alone.

## Rendering

Labels, help texts, options and answers are stored as plain text: render them as text (React does by default), never as HTML. The package keeps markup characters as typed and refuses control and invisible characters.

## Development

`npm ci`, then `npm run ci` (Biome → tsc → Vitest with coverage → tsdown). No Docker: SQLite and PGlite run in process.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
