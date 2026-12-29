/**
 * Forms: create, change, publish, read and delete (RFC-0040 §3, §4, §6.1).
 *
 * The service is the only writer of the form tables (they are `{ internal: true }`, so the
 * generated CRUD API never serves them). Every method runs in the caller's tenant: the ORM adds
 * the tenant filter, and on PostgreSQL row-level security enforces it again. Policies are asked by
 * the HTTP layer; the service checks shapes and state.
 *
 * **Versions are immutable.** Publishing copies the draft into a new `form_builder_versions` row
 * (`current_version + 1`); submissions point at the version they were made with, so changing the
 * draft never changes what an old answer meant.
 *
 * @module
 */
import { currentTenant } from '@strutvane/framework/database'
import {
  checkDefinition,
  type DefinitionLimits,
  type FormDefinition,
  isPlainObject,
} from './definition.ts'
import { corrupt, FormBuilderError, isFormBuilderError, isUniqueViolation } from './errors.ts'
import {
  ANY_ADDRESS,
  checkChange,
  checkCreate,
  type FormAccess,
  type FormSettings,
  type FormStatus,
  type InputRules,
  storedSettings,
} from './input.ts'
import { isPublicKey, keyHash, newPublicKey } from './keys.ts'
import { idOf, uuidOf } from './names.ts'
import { type FormModels, models, type Row } from './orm.ts'
import { keysetPage, type Page } from './page.ts'
import type { FormSubject } from './policy.ts'
import { type FormBuilderSettings, MAX_MAX_FILE_SIZE } from './settings.ts'
import { compileForm, type FormValidator } from './validator.ts'

/**
 * A form as the admin API answers it.
 *
 * @example
 * const form: FormView = await service.create(body, actorId)
 */
export interface FormView {
  /** The form's public id (a UUIDv7): every URL and export uses it, never the row number. */
  readonly id: string
  readonly name: string
  readonly status: FormStatus
  readonly access: FormAccess
  /** The secret of the public link (`GET /public/{key}`). Admins only. */
  readonly publicKey: string
  /** 0 while never published. */
  readonly currentVersion: number
  /** The draft being edited. */
  readonly fields: FormDefinition['fields']
  readonly settings: FormSettings
  readonly createdBy: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
}

/**
 * One published version.
 *
 * @example
 * const version: VersionView = await service.version(form, 2)
 */
export interface VersionView {
  /** The form's uuid. */
  readonly formId: string
  readonly version: number
  readonly fields: FormDefinition['fields']
  readonly createdBy: string | null
  readonly createdAt: string | null
}

/**
 * A published version ready to judge answers: its validator is compiled once per version.
 *
 * @example
 * const { validator } = await service.currentVersion(form)
 */
export interface LiveVersion extends VersionView {
  /** The version row's number (internal: submissions point at it). */
  readonly rowId: number
  readonly definition: FormDefinition
  readonly validator: FormValidator
}

/**
 * Where a public link points: the form's tenant (`null` without tenancy) and id.
 *
 * @example
 * const target: LinkTarget = { tenant: '0190…', formId: 4 }
 */
export interface LinkTarget {
  readonly tenant: string | null
  readonly formId: number
}

/**
 * Options of {@link FormService.list}.
 *
 * @example
 * await service.list({ limit: 25, visible: async () => true })
 */
export interface FormListOptions {
  readonly status?: FormStatus
  /** The `nextCursor` of a previous page (a form uuid). */
  readonly cursor?: string
  readonly limit: number
  /** The per-row check (the policy's `view`). */
  readonly visible: (form: FormSubject) => Promise<boolean>
}

/** How many compiled validators the service keeps (per process). */
export const VALIDATOR_CACHE_SIZE = 200

/**
 * What the service needs besides the settings.
 *
 * @example
 * const options: FormServiceOptions = { tenancy: true, ids: () => app.make(IdGeneratorToken)() }
 */
export interface FormServiceOptions {
  /** Does the app have tenancy? (Notify addresses are then restricted, RFC-0040 §9.) */
  readonly tenancy: boolean
  /** New public ids: UUIDv7 from the app's `IdGeneratorToken`. */
  readonly ids: () => string
}

/**
 * The forms service. One per app (reached through `FormBuilderServiceToken`).
 *
 * @example
 * const forms = new FormService(settings, { tenancy: false, ids: uuidv7 })
 * const form = await forms.create({ name: 'Contact', access: 'public' }, user.id)
 */
export class FormService {
  /** The resolved `config/form-builder.ts`. */
  readonly settings: FormBuilderSettings
  readonly #options: FormServiceOptions
  #models: FormModels | undefined
  readonly #validators = new Map<string, LiveVersion>()

  constructor(settings: FormBuilderSettings, options: FormServiceOptions) {
    this.settings = settings
    this.#options = options
  }

  /** A new public id (UUIDv7). */
  newId(): string {
    return this.#options.ids()
  }

  /** The ORM models (built on first use, after the app's schema is registered). */
  get models(): FormModels {
    this.#models ??= models()
    return this.#models
  }

  /** What a definition and the settings are checked against. */
  get limits(): InputRules {
    const notify = this.settings.notify
    return {
      maxFileSize: this.settings.maxFileSize,
      honeypot: this.settings.honeypot,
      notify:
        this.#options.tenancy && !notify.anyAddress
          ? { restricted: true, allowedDomains: notify.allowedDomains }
          : ANY_ADDRESS,
    }
  }

  /**
   * Create a form from a request body (checked here). Its public link is written in the same
   * transaction.
   *
   * @throws FormBuilderError `form_builder_validation_failed`
   * @example
   * await forms.create({ name: 'Contact', access: 'public', fields: [] }, 'user-1')
   */
  async create(body: unknown, createdBy: string | null): Promise<FormView> {
    const input = checkCreate(body, this.limits)
    const { forms, endpoints } = this.models
    // A key clash is 1 in 2^128; one retry with a new key keeps that from ever reaching a user.
    for (let attempt = 0; ; attempt += 1) {
      const key = newPublicKey()
      try {
        const row = await forms.transaction(async () => {
          const created = await forms.forceCreate({
            uuid: this.newId(),
            name: input.name,
            status: 'draft',
            access: input.access,
            public_key: key,
            draft: { fields: input.draft.fields },
            current_version: 0,
            settings: input.settings,
            created_by: createdBy,
          })
          await endpoints.forceCreate({
            key_hash: keyHash(key),
            owner_tenant: currentTenant() ?? null,
            form_id: Number(created['id']),
          })
          return created
        })
        return viewOf(row)
      } catch (error) {
        if (attempt === 0 && isUniqueViolation(error)) continue
        throw error
      }
    }
  }

  /**
   * One form of the current tenant by its uuid, or `undefined` (also for a malformed id).
   *
   * @example
   * await forms.row('0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b')
   */
  async row(id: string): Promise<Row | undefined> {
    const key = uuidOf(id)
    if (key === undefined) return undefined
    return this.models.forms.query().where('uuid', key).first()
  }

  /**
   * One form of the current tenant by its row number (internal: the link index and the
   * submissions store it), or `undefined`.
   *
   * @example
   * await forms.rowById(3)
   */
  async rowById(id: number): Promise<Row | undefined> {
    const key = idOf(id)
    if (key === undefined) return undefined
    return this.models.forms.query().where('id', key).first()
  }

  /**
   * List forms newest first, each passing `visible` before it counts.
   *
   * @example
   * await forms.list({ limit: 25, visible: (form) => mayForm(registry, 'view', user, form) })
   */
  async list(options: FormListOptions): Promise<Page<FormView>> {
    const { forms } = this.models
    return keysetPage(
      (before, size) => {
        let query = forms.query()
        if (options.status !== undefined) query = query.where('status', options.status)
        if (before !== undefined) query = query.where('uuid', '<', before)
        return query.orderBy('uuid', 'desc').limit(size).get()
      },
      async (row) => ((await options.visible(subjectOf(row))) ? viewOf(row) : undefined),
      options.limit,
      options.cursor,
    )
  }

  /**
   * Apply a change body to a loaded form.
   *
   * - `fields` edit the draft only; published versions never change.
   * - `status` moves `published ↔ closed`; a form never published is published with
   *   {@link FormService.publish}.
   *
   * @throws FormBuilderError `form_builder_validation_failed`
   * @example
   * await forms.update(row, { status: 'closed' })
   */
  async update(row: Row, body: unknown): Promise<FormView> {
    const change = checkChange(body, this.limits)
    if (change.status !== undefined && Number(row['current_version']) === 0)
      throw new FormBuilderError('form_builder_validation_failed', {
        issues: [
          {
            path: ['status'],
            field: 'status',
            code: 'invalid_status',
            message: 'Publish the form first (POST …/publish); a draft has no status to change.',
          },
        ],
      })
    Object.assign(row, {
      ...(change.name === undefined ? {} : { name: change.name }),
      ...(change.access === undefined ? {} : { access: change.access }),
      ...(change.status === undefined ? {} : { status: change.status }),
      ...(change.draft === undefined ? {} : { draft: { fields: change.draft.fields } }),
      ...(change.settings === undefined ? {} : { settings: change.settings }),
    })
    await this.models.forms.transaction(() => row.save())
    return viewOf(row)
  }

  /**
   * Publish the draft as version `current_version + 1`. A form never published becomes
   * `published`; a closed form stays closed (reopen it with `status: 'published'`).
   *
   * Two admins publishing at once: the unique `(form_id, version)` refuses the second insert; it
   * is retried once on fresh data, then answered `409 form_builder_conflict` (RFC-0040 §11 gap 9).
   *
   * @throws FormBuilderError `form_builder_empty_form`, `form_builder_validation_failed`,
   *   `form_builder_conflict`, `form_builder_not_found`
   * @example
   * await forms.publish(row, 'user-1')
   */
  async publish(row: Row, createdBy: string | null): Promise<FormView> {
    const { forms, versions } = this.models
    const id = Number(row['id'])
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await forms.transaction(async () => {
          const fresh = await forms.query().where('id', id).first()
          if (fresh === undefined) throw new FormBuilderError('form_builder_not_found')
          // Checked again against today's limits: the draft was checked when written, but the
          // app's upload cap or honeypot name may have changed since (the issues go back to the
          // admin who publishes, so they can fix the draft).
          const definition = checkDefinition(fresh['draft'], this.limits)
          if (definition.fields.length === 0) throw new FormBuilderError('form_builder_empty_form')
          const next = Number(fresh['current_version']) + 1
          await versions.forceCreate({
            form_id: id,
            version: next,
            definition: { fields: definition.fields },
            created_by: createdBy,
          })
          Object.assign(fresh, {
            current_version: next,
            ...(fresh['status'] === 'draft' ? { status: 'published' } : {}),
          })
          await fresh.save()
          return viewOf(fresh)
        })
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        if (attempt > 0) throw new FormBuilderError('form_builder_conflict')
      }
    }
  }

  /**
   * One published version of a loaded form, or `undefined`.
   *
   * @example
   * await forms.version(row, 1)
   */
  async version(row: Row, version: number | string): Promise<VersionView | undefined> {
    const number = idOf(version)
    if (number === undefined) return undefined
    const found = await this.models.versions
      .query()
      .where('form_id', Number(row['id']))
      .where('version', number)
      .first()
    if (found === undefined) return undefined
    return versionViewOf(row, found, storedDefinition(row, found['definition']).fields)
  }

  /**
   * The current published version of a loaded form, with its compiled validator (cached per
   * tenant and version id), or `undefined` when never published.
   *
   * A stored definition is checked again before it is compiled: a row edited by hand can't turn
   * into a validator that accepts what the definition rules forbid. A definition that fails
   * (including one with a field the honeypot setting now names) is answered as unavailable and
   * logged with the form's uuid (RFC-0040 §3).
   *
   * @throws FormBuilderError `form_builder_unavailable` for a stored definition that no longer passes
   * @example
   * const live = await forms.currentVersion(row)
   */
  async currentVersion(row: Row): Promise<LiveVersion | undefined> {
    const current = Number(row['current_version'])
    if (!(current > 0)) return undefined
    const found = await this.models.versions
      .query()
      .where('form_id', Number(row['id']))
      .where('version', current)
      .first()
    if (found === undefined) return undefined
    const cacheKey = `${currentTenant() ?? ''}:${String(found['id'])}`
    const cached = this.#validators.get(cacheKey)
    if (cached !== undefined) return cached
    // Versions are immutable, but the definition is checked against today's upload cap.
    let definition: FormDefinition
    try {
      definition = checkDefinition(found['definition'], {
        maxFileSize: Math.max(this.limits.maxFileSize, maxStoredFileSize(found['definition'])),
        honeypot: this.settings.honeypot,
      })
    } catch (error) {
      if (isFormBuilderError(error)) throw corrupt(String(row['uuid']), 'definition')
      throw error
    }
    const live: LiveVersion = Object.freeze({
      ...versionViewOf(row, found, definition.fields),
      rowId: Number(found['id']),
      definition,
      validator: compileForm(definition, { extraKeys: [this.settings.honeypot] }),
    })
    if (this.#validators.size >= VALIDATOR_CACHE_SIZE) {
      const oldest = this.#validators.keys().next()
      if (oldest.done !== true) this.#validators.delete(oldest.value)
    }
    this.#validators.set(cacheKey, live)
    return live
  }

  /**
   * Resolve a public link key (global table; no tenant needed). `undefined` for a malformed or
   * unknown key.
   *
   * @example
   * await forms.resolveKey('q3Jk9w0f2Zb8LmX1vYc7Aa')
   */
  async resolveKey(key: string): Promise<LinkTarget | undefined> {
    if (!isPublicKey(key)) return undefined
    const found = await this.models.endpoints.query().where('key_hash', keyHash(key)).first()
    if (found === undefined) return undefined
    const tenant = found['owner_tenant']
    const formId = idOf(String(found['form_id']))
    if (formId === undefined) return undefined
    return { tenant: typeof tenant === 'string' && tenant !== '' ? tenant : null, formId }
  }

  /**
   * Delete a loaded form: its link, versions and submissions go with it (foreign keys cascade).
   * Files are deleted by the caller after the transaction (see `SubmissionService.deleteForm`).
   *
   * @example
   * await forms.delete(row)
   */
  async delete(row: Row): Promise<void> {
    const { forms, endpoints } = this.models
    await forms.transaction(async () => {
      // By the key's hash and the form id: never another team's link, whatever ids collide.
      const links = await endpoints
        .query()
        .where('key_hash', keyHash(String(row['public_key'])))
        .where('form_id', Number(row['id']))
        .get()
      for (const link of links) await link.delete()
      await row.delete()
    })
  }
}

/**
 * What a policy sees of a form row.
 *
 * @example
 * subjectOf(row) // { id: '0190…', name: 'Contact', status: 'published', access: 'public' }
 */
export function subjectOf(row: Row): FormSubject {
  return Object.freeze({
    id: String(row['uuid']),
    name: String(row['name']),
    status: String(row['status']),
    access: String(row['access']),
  })
}

/**
 * A form row as the admin API answers it (never the tenant column or the row number). The
 * stored draft and settings are checked again on the way out (RFC-0040 §3).
 *
 * @throws FormBuilderError `form_builder_unavailable` when a stored value no longer passes
 * @example
 * viewOf(row).publicKey
 */
export function viewOf(row: Row): FormView {
  return {
    id: String(row['uuid']),
    name: String(row['name']),
    status: statusOf(row['status']),
    access: row['access'] === 'public' ? 'public' : 'members',
    publicKey: String(row['public_key']),
    currentVersion: Number(row['current_version']),
    fields: storedDraft(row).fields,
    settings: settingsOfRow(row),
    createdBy: typeof row['created_by'] === 'string' ? row['created_by'] : null,
    createdAt: isoOf(row['created_at']),
    updatedAt: isoOf(row['updated_at']),
  }
}

/**
 * A form row's settings, checked again (RFC-0040 §3).
 *
 * @throws FormBuilderError `form_builder_unavailable` when they no longer pass
 * @example
 * settingsOfRow(row).notify
 */
export function settingsOfRow(row: Row): FormSettings {
  const settings = storedSettings(row['settings'])
  if (settings === undefined) throw corrupt(String(row['uuid']), 'settings')
  return settings
}

/**
 * A date column as ISO 8601 (`null` when empty).
 *
 * @example
 * isoOf(new Date(0)) // '1970-01-01T00:00:00.000Z'
 */
export function isoOf(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function versionViewOf(form: Row, row: Row, fields: FormDefinition['fields']): VersionView {
  return {
    formId: String(form['uuid']),
    version: Number(row['version']),
    fields,
    createdBy: typeof row['created_by'] === 'string' ? row['created_by'] : null,
    createdAt: isoOf(row['created_at']),
  }
}

function statusOf(value: unknown): FormStatus {
  return value === 'published' || value === 'closed' ? value : 'draft'
}

/**
 * The limits a stored definition is read with: its structure only. The honeypot and today's
 * upload cap matter when a definition is published or answered, not when an admin reads it back
 * (an admin must be able to see a draft to fix it).
 */
const STORED_LIMITS: DefinitionLimits = Object.freeze({
  maxFileSize: MAX_MAX_FILE_SIZE,
  honeypot: '',
})

function storedDraft(row: Row): FormDefinition {
  return storedDefinition(row, row['draft'], 'draft')
}

function storedDefinition(
  form: Row,
  value: unknown,
  part: 'draft' | 'definition' = 'definition',
): FormDefinition {
  try {
    return checkDefinition(value, STORED_LIMITS)
  } catch (error) {
    if (isFormBuilderError(error)) throw corrupt(String(form['uuid']), part)
    throw error
  }
}

function fieldsOf(value: unknown): readonly unknown[] {
  if (!isPlainObject(value)) return []
  const fields = value['fields']
  return Array.isArray(fields) ? fields : []
}

/**
 * The largest `maxSize` a stored definition names, so a version published under a larger upload
 * cap stays readable (its files were accepted under that cap) after the app lowers it.
 */
function maxStoredFileSize(value: unknown): number {
  let max = 0
  for (const field of fieldsOf(value)) {
    const size = isPlainObject(field)
      ? (field['rules'] as { maxSize?: unknown } | undefined)?.maxSize
      : undefined
    if (typeof size === 'number' && Number.isSafeInteger(size) && size > max) max = size
  }
  return Math.min(max, MAX_MAX_FILE_SIZE)
}
