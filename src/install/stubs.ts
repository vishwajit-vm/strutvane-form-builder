/**
 * The files `node strut install:form-builder` writes (RFC-0040 §12).
 *
 * @module
 */

/** The config file. */
export const CONFIG_PATH = 'config/form-builder.ts'

/** The policy file (denies everything until the app says who may). */
export const POLICY_PATH = 'app/policies/form-builder.policy.ts'

/** The migration's fixed file name: installing twice never writes a second copy. */
export const MIGRATION_FILE_NAME = '2026_12_28_000000_create_form_builder_tables.ts'

/** The migration's path. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/** `config/form-builder.ts`. */
export const CONFIG_SOURCE: string = `// Form builder (@strutvane/form-builder): admin-designed forms, public or members-only links,
// submissions per team, CSV export. Every value has a safe default; delete what you don't change.
//
// Who may design forms and read answers: app/policies/form-builder.policy.ts (denies everything
// until you edit it). Delete old answers on a schedule, in routes/console.ts:
//   schedule.command('form-builder:prune').daily()
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  // Where the API is served. The last segment starts with _ so it never meets a resource route.
  path: '/api/_forms',
  // Where the admin screens live in the UI, and the permission they need (grant it in your role
  // map; every API call is still checked by app/policies/form-builder.policy.ts).
  uiPath: '/form-builder',
  permissions: { view: 'form_builder.view' },
  // Uploaded answers go to this disk. It must be private (no url, not public, not served under
  // public/): the app refuses to boot otherwise. Submissions hold personal data.
  disk: env.string('FORM_BUILDER_DISK', 'local'),
  // The hidden field bots fill in (a form field may not use this name).
  honeypot: 'website',
  // Days answers are kept (null: until deleted; consider 365). A form's own retentionDays wins.
  retentionDays: null,
  // Public links: requests per address on any link (an IPv6 address counts by its /64), attempts
  // per address and form, and accepted answers per form. Behind a proxy, set trustProxy in
  // config/app.ts, or every visitor shares one address.
  rateLimit: {
    perAddressAllForms: 30,
    perAddressAllFormsWindowSeconds: 600,
    perAddress: 10,
    perAddressWindowSeconds: 600,
    perForm: 500,
    perFormWindowSeconds: 3600,
  },
  // Submission mails. With teams, notify addresses must be at one of allowedDomains (a domain
  // also allows its subdomains) unless anyAddress is true. Mails per team and per inbox per hour.
  // queue: a queue connection ('default': the app's default), or false to send after the response.
  notify: {
    allowedDomains: [],
    anyAddress: false,
    perTenantPerHour: 100,
    perAddressPerHour: 20,
    queue: 'default',
  },
  uploads: { maxFileSize: '10MB', maxBytesPerFormPerHour: '500MB' },
  export: { maxRows: 50000 },
  routes: true,
  screens: true,
}))
`

/** `app/policies/form-builder.policy.ts`. */
export const POLICY_SOURCE: string = `// Who may design forms and read their answers (@strutvane/form-builder). Deny by default:
// nobody may, until you say who. Only a literal true allows. With teams, every check already runs
// inside the caller's team: a form of another team is never passed here.
//
// The admin screens also need the permission form_builder.view (config permissions.view).
//
//   viewAny            GET /api/_forms (the form list) and the admin screens
//   view               one form; a form you may not view answers 404 everywhere
//   create             POST /api/_forms
//   update             PATCH /api/_forms/<id> and POST /api/_forms/<id>/publish
//   delete             DELETE /api/_forms/<id> (with its versions, answers and files)
//   submit             answering a members-only form (public forms need no policy)
//   viewSubmissions    reading a form's answers and their files
//   deleteSubmissions  DELETE /api/_forms/submissions/<id>
//   exportSubmissions  GET /api/_forms/<id>/export (CSV of every answer)
//
// Answers are personal data: keep viewSubmissions and exportSubmissions to the people who need them.
import type { AuthUser } from '@strutvane/framework'

interface FormSubject {
  readonly id: string // the form's uuid
  readonly name: string
  readonly status: string
  readonly access: string
}

export default class FormBuilderPolicy {
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('admin')
    void user
    return false
  }

  create(user: AuthUser | null): boolean {
    void user
    return false
  }

  view(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }

  update(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }

  delete(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }

  submit(user: AuthUser | null, form: FormSubject): boolean {
    // For example: return user !== null (any signed-in member of the form's team)
    void user
    void form
    return false
  }

  viewSubmissions(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }

  deleteSubmissions(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }

  exportSubmissions(user: AuthUser | null, form: FormSubject): boolean {
    void user
    void form
    return false
  }
}
`

const TENANT_COLUMN = /^[a-z][a-z0-9_]{0,62}$/

/**
 * The migration: three tenant tables and the global link table.
 *
 * @throws TypeError for a tenant column that isn't a lowercase column name
 * @example
 * migrationSource(true, 'team_id')
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  if (!TENANT_COLUMN.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  const tenant = tenancy ? `        t.tenant('${column}')\n` : ''
  const global = tenancy ? ', global: true' : ''
  return `import { migration } from '@strutvane/framework/schema'

// The tables of @strutvane/form-builder. { internal: true }: no generated API or screen; they are
// written only through the package, which checks every definition and answer.
//
// - form_builder_forms: one row per form (its draft and settings). uuid is the public id.
// - form_builder_versions: immutable published definitions; answers point at the one they used.
// - form_builder_submissions: the answers (declared fields only; no address or user agent).
// - form_builder_endpoints: SHA-256 (hex) of a public link key -> (team, form). Global, so a
//   guest without a team can open a link; it holds no form content and never the key itself,
//   and it is only an index: the key is checked again against the form inside its team.
export default migration({
  up(schema) {
    schema.create(
      'form_builder_forms',
      (t) => {
        t.id()
        t.uuid('uuid')
${tenant}        t.string('name', 200)
        t.string('status', 16).default('draft')
        t.string('access', 16).default('members')
        t.string('public_key', 32)
        t.json('draft')
        t.integer('current_version').default(0)
        t.json('settings')
        t.string('created_by', 64).nullable()
        t.timestamps()
        t.unique(['uuid'])
        t.unique(['public_key'])
        t.index(['status'])
      },
      { internal: true },
    )
    schema.create(
      'form_builder_versions',
      (t) => {
        t.id()
${tenant}        t.foreignId('form_id').constrained('form_builder_forms').cascadeOnDelete()
        t.integer('version')
        t.json('definition')
        t.string('created_by', 64).nullable()
        t.timestamps()
        t.unique(['form_id', 'version'])
      },
      { internal: true },
    )
    schema.create(
      'form_builder_submissions',
      (t) => {
        t.id()
        t.uuid('uuid')
${tenant}        t.foreignId('form_id').constrained('form_builder_forms').cascadeOnDelete()
        t.foreignId('version_id').constrained('form_builder_versions').cascadeOnDelete()
        t.json('answers')
        t.string('submitter_id', 64).nullable()
        t.timestamps()
        t.unique(['uuid'])
        t.index(['form_id', 'id'])
        t.index(['form_id', 'uuid'])
        t.index(['created_at'])
      },
      { internal: true },
    )
    schema.create(
      'form_builder_endpoints',
      (t) => {
        t.id()
        t.string('key_hash', 64)
        t.uuid('owner_tenant').nullable()
        t.bigInteger('form_id')
        t.unique(['key_hash'])
        t.index(['form_id'])
        t.index(['owner_tenant'])
      },
      { internal: true${global} },
    )
  },
  down(schema) {
    schema.dropIfExists('form_builder_endpoints')
    schema.dropIfExists('form_builder_submissions')
    schema.dropIfExists('form_builder_versions')
    schema.dropIfExists('form_builder_forms')
  },
})
`
}
