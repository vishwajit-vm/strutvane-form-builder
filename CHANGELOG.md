# @strutvane/form-builder

## 0.1.3

### Patch Changes

- 21d91a9: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.8 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- 96d0da2: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.8 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.
- 7537fbe: `node strut form-builder:prune` now exists (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so the command answered "Unknown command" and the daily schedule the README suggests never deleted old answers. The new `dist/cli.mjs` module exposes the provider's command, which boots the app and runs the command the provider registered; a missing provider is a configuration error (exit 3) that says to add `FormBuilderServiceProvider`. The README status line no longer says "not on npm yet".

## 0.1.1

### Patch Changes

- 0a4fc99: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.8 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.0

### Minor Changes

- ec564c9: First release of `@strutvane/form-builder` for `@strutvane/framework` 0.5 (RFC-0040). Admins design forms with nine field types (text, textarea, number, email, select, multiselect, checkbox, date, file) and publish them as immutable versions; every submission keeps the version it was made with. Answers are validated on the server by a Standard Schema V1 validator compiled from the definition. Forms are public (a link with an unguessable key) or members-only; submissions are stored per tenant (row-level security on PostgreSQL), listed and shown through a policy-checked JSON API and two admin screens, exported as formula-safe CSV, deleted one by one or pruned after a retention period (`node strut form-builder:prune`). Uploads go through the framework's streaming multipart parser and are judged by their sniffed type. Forms and submissions have UUIDv7 public ids. A honeypot, a same-origin check on public posts, and per-address, per-form and upload-byte rate limits (keyed from the app keyring) keep spam out; notification mails name the form, never the answers, are budgeted per team and per inbox, and with teams go only to allowlisted domains. The upload disk must be private, or the app refuses to boot. `node strut install:form-builder` writes the config, the deny-by-default policy, the migration, `FORM_BUILDER_DISK` and the provider, and refuses when the app already has a table under one of the package's names.
