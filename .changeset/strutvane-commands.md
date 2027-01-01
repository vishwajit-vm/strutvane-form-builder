---
"@strutvane/form-builder": patch
---

`node strut form-builder:prune` now exists (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so the command answered "Unknown command" and the daily schedule the README suggests never deleted old answers. The new `dist/cli.mjs` module exposes the provider's command, which boots the app and runs the command the provider registered; a missing provider is a configuration error (exit 3) that says to add `FormBuilderServiceProvider`. The README status line no longer says "not on npm yet".
