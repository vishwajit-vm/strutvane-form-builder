# strutvane-form-builder

> **Status: 0.1 in development** (branch `feat/form-builder-0.1`, not on npm yet). Design: hub [RFC-0040](https://github.com/vishwajit-vm/strutvane/pull/96) (draft).

**Admin-designed forms** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps: contact forms, surveys, applications. Admins define the fields; the server validates every answer; submissions are kept per team (tenant) and can be read, exported and pruned.

| | |
|---|---|
| Package | `@strutvane/form-builder` |
| Needs | `@strutvane/framework` `^0.5.8` (peer) |
| License | MIT |

## What you get

- **Fields:** text, textarea, number, email, select, multiselect, checkbox, date and file upload, each with its own rules (length, range, integer, options, item counts, date bounds, accepted types, file size and count).
- **Server-side validation only:** each published version compiles to a [Standard Schema V1](https://standardschema.dev) validator. Unknown keys are refused; the client never decides what is valid.
- **Versions:** you edit a draft and publish it as an immutable version. Each submission keeps the version it was made with, so old answers still read correctly after the form changes.
- **Links:** every form has an unguessable public key. `public` forms take answers from anyone with the link; `members` forms only from signed-in users your policy allows (`submit`). Unknown, draft and not-allowed links all answer the same 404.
- **Uploads** go through the framework's multipart parser and storage. Files are judged by their sniffed type, never the client's; active content (HTML, SVG, scripts) is refused even if a form accepts it. Files are stored privately and served back only as attachments to people allowed to read the answers.
- **Spam protection:** a honeypot field (a filled one gets a normal-looking reply and stores nothing) and rate limits: per address on any link and per address and form (both before the body is read; an IPv6 client counts by its /64), and per form on accepted answers only. No third-party CAPTCHA.
- **CSV export**, streamed, with spreadsheet formula injection neutralised (`= + - @` and tab/CR prefixes), capped at `export.maxRows`.
- **Notification mails** to each form's `notify` addresses, through the framework's notifications. The mail names the form and the submission id; it never contains the answers. Notify addresses aren't verified, so mail is budgeted per team (`rateLimit.mailsPerHour`) and per address (30 an hour).
- **Retention:** a default and a per-form `retentionDays`; `node strut form-builder:prune [--dry-run]` deletes older answers and their files, team by team.
- Two **admin screens** (forms, submissions) in the ui manifest, and a JSON API under `/api/_forms`. Deny by default.

## Install

```text
node strut install:form-builder    # config/form-builder.ts, app/policies/form-builder.policy.ts, the migration, the provider
node strut migrate
```

`install:form-builder` detects tenancy from `config/tenancy.ts` (or `--tenancy` / `--no-tenancy`) and adds no `.env` keys. Installing twice changes nothing; uninstalling removes the provider and the config entry and keeps your files and data.

Then say who may do what in `app/policies/form-builder.policy.ts` (it denies everything until you edit it): `viewAny`, `view`, `create`, `update`, `delete`, `submit`, `viewSubmissions`, `deleteSubmissions`, `exportSubmissions`. Only a literal `true` allows. With teams, every check already runs inside the caller's team.

Delete old answers on a schedule, in `routes/console.ts`:

```ts
schedule.command('form-builder:prune').daily()
```

## Config

`config/form-builder.ts` (every value optional; unknown keys stop the boot with a message naming them):

```ts
export default defineConfig(() => ({
  path: '/api/_forms',     // the last segment starts with _ so it never meets a resource route
  disk: 'local',           // must be private: submissions hold personal data
  honeypot: 'website',
  retentionDays: null,     // keep until deleted; a form's own retentionDays wins
  rateLimit: { perAddress: 10, perAddressWindowSeconds: 600, perAddressAllForms: 30, perForm: 500, perFormWindowSeconds: 3600, mailsPerHour: 200 },
  uploads: { maxFileSize: '10MB' },   // at most 25MB
  export: { maxRows: 50000 },
  routes: true,
  screens: true,
}))
```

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
await forms().publish(form.id)       // version 1; form.publicKey is the link
await forms().update(form.id, { status: 'closed' })
```

App code is trusted like the ORM (no policy checks) and always runs in the current tenant. Mistakes are `FormBuilderError`s with a stable `code` and, for input, every issue at once.

## HTTP API

| Method and path | Ability | |
|---|---|---|
| `GET /api/_forms` | `viewAny` | list (keyset paging, `status`, `limit`, `cursor`) |
| `POST /api/_forms` | `create` | create a draft |
| `GET /api/_forms/<id>` | `view` | one form with its draft |
| `PATCH /api/_forms/<id>` | `update` | change the draft, name, access, settings or status |
| `POST /api/_forms/<id>/publish` | `update` | publish the draft as the next version |
| `GET /api/_forms/<id>/versions/<n>` | `view` | one published version |
| `DELETE /api/_forms/<id>` | `delete` | the form, its versions, answers and files |
| `GET /api/_forms/<id>/export` | `exportSubmissions` | CSV |
| `GET /api/_forms/submissions` | `viewSubmissions` | answers (`form`, `limit`, `cursor`) |
| `GET /api/_forms/submissions/<id>` | `viewSubmissions` | one answer |
| `DELETE /api/_forms/submissions/<id>` | `deleteSubmissions` | one answer and its files |
| `GET /api/_forms/submissions/<id>/files/<field>/<n>` | `viewSubmissions` | an uploaded file, as an attachment |
| `GET /api/_forms/public/<key>` | (`submit` for members forms) | the published definition, for rendering |
| `POST /api/_forms/public/<key>` | (`submit` for members forms) | answer: JSON, or `multipart/form-data` for forms with files |

Errors are RFC 9457 problems with a stable `code` (`form_builder_*`) and per-field `issues`. A form you may not view answers 404 everywhere, never 403.

## Privacy

Answers are personal data. Retention defaults to keeping them until deleted: set `retentionDays` (or a form's own) and schedule `form-builder:prune`. Deleting a submission or a form deletes its files. The global link table holds only hashes of the public keys.

## Rendering

Labels, help texts, options and answers are stored as plain text: render them as text (React does by default), never as HTML. The package keeps markup characters as typed and refuses control and invisible characters.

## Development

`npm ci`, then `npm run ci` (Biome → tsc → Vitest with coverage → tsdown). No Docker: SQLite and PGlite run in process.
