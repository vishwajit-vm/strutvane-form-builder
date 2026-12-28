/**
 * Submissions: store, list, read, delete, export and prune (RFC-0040 §3, §6, §7, §10).
 *
 * A submission holds only the declared fields of the version it was made with, normalised by the
 * compiled validator (files as descriptors of the stored copies), and, for members forms, the
 * submitter's actor id. No address, user agent or other request metadata is kept.
 *
 * @module
 */
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import { isPlainObject, MAX_ANSWERS_BYTES } from './definition.ts'
import { FormBuilderError } from './errors.ts'
import { uuidOf } from './names.ts'
import type { Row } from './orm.ts'
import { keysetPage, type Page } from './page.ts'
import type { FormSubject } from './policy.ts'
import { type FormService, isoOf, type LiveVersion, subjectOf } from './service.ts'
import {
  deleteFiles,
  type FilePlace,
  fileKeysOf,
  filesOf,
  type StorableFile,
  type StoredAnswerFile,
  storeFiles,
} from './uploads.ts'
import type { Answers, AnswerValue } from './validator.ts'

/** The nil uuid: below every tenant id (the paging floor of prune). */
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

/** Rows read per batch by export, prune and form deletion. */
export const BATCH_SIZE = 500

/**
 * A submission as the admin API answers it. File answers list `{ name, size, type }` only; the
 * download route serves the bytes.
 *
 * @example
 * const view: SubmissionView = await submissions.view(row)
 */
export interface SubmissionView {
  /** The submission's public id (a UUIDv7). */
  readonly id: string
  /** The form's uuid. */
  readonly formId: string
  readonly version: number
  readonly answers: Readonly<Record<string, unknown>>
  readonly submitterId: string | null
  readonly createdAt: string | null
}

/**
 * Options of {@link SubmissionService.list}.
 *
 * @example
 * await submissions.list({ limit: 25, form: 3, visible: async () => true })
 */
export interface SubmissionListOptions {
  /** Only this form's submissions (its row number; the caller checked it). */
  readonly form?: number
  /** The `nextCursor` of a previous page (a submission uuid). */
  readonly cursor?: string
  readonly limit: number
  /** May the reader see this form's submissions? Asked once per form. */
  readonly visible: (form: FormSubject) => Promise<boolean>
}

/**
 * The submissions service.
 *
 * @example
 * const submissions = new SubmissionService(forms, () => storage)
 */
export class SubmissionService {
  readonly #forms: FormService
  readonly #place: () => FilePlace

  /**
   * @param forms the forms service (models and settings)
   * @param place where this tenant's files live (resolved per call: the tenant comes from the
   *   async context)
   */
  constructor(forms: FormService, place: () => FilePlace) {
    this.#forms = forms
    this.#place = place
  }

  /** Where the current tenant's files live. */
  place(): FilePlace {
    return this.#place()
  }

  /**
   * Store a validated submission. Files are stored first; if the row can't be written, they are
   * deleted again.
   *
   * @returns the new submission's uuid
   * @throws FormBuilderError `form_builder_validation_failed` when the answers are too large
   * @example
   * const id = await submissions.submit(form, live, result.value, null)
   */
  async submit(
    form: Row,
    live: LiveVersion,
    answers: Answers,
    submitterId: string | null,
  ): Promise<string> {
    const formId = Number(form['id'])
    const formUuid = String(form['uuid'])
    const place = this.#place()
    const stored: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const keys: string[] = []
    try {
      for (const field of live.definition.fields) {
        const value = answers[field.name] ?? null
        if (field.type === 'file') {
          const files = await storeFiles(place, formUuid, storable(value))
          keys.push(...files.map((file) => file.key))
          stored[field.name] = files
        } else stored[field.name] = value
      }
      if (Buffer.byteLength(JSON.stringify(stored), 'utf8') > MAX_ANSWERS_BYTES)
        throw new FormBuilderError('form_builder_validation_failed', {
          issues: [
            { path: [], field: '', code: 'too_large', message: 'The answers are too large.' },
          ],
        })
      const uuid = this.#forms.newId()
      await this.#forms.models.submissions.forceCreate({
        uuid,
        form_id: formId,
        version_id: live.rowId,
        answers: { ...stored },
        submitter_id: submitterId,
      })
      return uuid
    } catch (error) {
      await deleteFiles(place, keys)
      throw error
    }
  }

  /**
   * One submission of the current tenant by its uuid, or `undefined` (also for a malformed id).
   *
   * @example
   * await submissions.row('0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b')
   */
  async row(id: string): Promise<Row | undefined> {
    const key = uuidOf(id)
    if (key === undefined) return undefined
    return this.#forms.models.submissions.query().where('uuid', key).first()
  }

  /**
   * A submission row as the admin API answers it.
   *
   * @example
   * await submissions.view(row)
   */
  async view(row: Row): Promise<SubmissionView> {
    const { versions, forms } = this.#forms.models
    const version = await versions.query().where('id', Number(row['version_id'])).first()
    const form = await forms.query().where('id', Number(row['form_id'])).first()
    return viewOf(
      row,
      form === undefined ? '' : String(form['uuid']),
      version === undefined ? 0 : Number(version['version']),
    )
  }

  /**
   * List submissions newest first. Each row's form passes `visible` (asked once per form) before
   * it counts.
   *
   * @example
   * await submissions.list({ form: 3, limit: 25, visible: async () => true })
   */
  async list(options: SubmissionListOptions): Promise<Page<SubmissionView>> {
    const { submissions, forms, versions } = this.#forms.models
    // Per form: its uuid when the reader may see its submissions, else `undefined`.
    const allowed = new Map<number, Promise<string | undefined>>()
    const numbers = new Map<number, Promise<number>>()
    const visible = (formId: number): Promise<string | undefined> => {
      let answer = allowed.get(formId)
      if (answer === undefined) {
        answer = forms
          .query()
          .where('id', formId)
          .first()
          .then(async (form) =>
            form !== undefined && (await options.visible(subjectOf(form)))
              ? String(form['uuid'])
              : undefined,
          )
        allowed.set(formId, answer)
      }
      return answer
    }
    const versionOf = (versionId: number): Promise<number> => {
      let answer = numbers.get(versionId)
      if (answer === undefined) {
        answer = versions
          .query()
          .where('id', versionId)
          .first()
          .then((found) => (found === undefined ? 0 : Number(found['version'])))
        numbers.set(versionId, answer)
      }
      return answer
    }
    return keysetPage(
      (before, size) => {
        let query = submissions.query()
        if (options.form !== undefined) query = query.where('form_id', options.form)
        if (before !== undefined) query = query.where('uuid', '<', before)
        return query.orderBy('uuid', 'desc').limit(size).get()
      },
      async (row) => {
        const form = await visible(Number(row['form_id']))
        if (form === undefined) return undefined
        return viewOf(row, form, await versionOf(Number(row['version_id'])))
      },
      options.limit,
      options.cursor,
    )
  }

  /**
   * Delete one submission and its files. Returns the number of files the disk refused to delete
   * (the caller logs it: they stay as orphans holding personal data).
   *
   * @example
   * const failed = await submissions.delete(row)
   */
  async delete(row: Row): Promise<number> {
    const keys = fileKeysOf(row['answers'])
    await row.delete()
    return (await deleteFiles(this.#place(), keys)).length
  }

  /**
   * Every stored file key of one form's submissions (read in batches), so the caller can delete
   * them once the form's rows are gone.
   *
   * @example
   * const keys = await submissions.fileKeysOfForm(3)
   */
  async fileKeysOfForm(formId: number): Promise<string[]> {
    const keys: string[] = []
    let before: number | undefined
    for (;;) {
      let query = this.#forms.models.submissions.query().where('form_id', formId)
      if (before !== undefined) query = query.where('id', '<', before)
      const batch = await query.orderBy('id', 'desc').limit(BATCH_SIZE).get()
      for (const row of batch) {
        before = Number(row['id'])
        keys.push(...fileKeysOf(row['answers']))
      }
      if (batch.length < BATCH_SIZE) return keys
    }
  }

  /**
   * How many submissions a form has.
   *
   * @example
   * await submissions.count(3)
   */
  count(formId: number): Promise<number> {
    return this.#forms.models.submissions.query().where('form_id', formId).count()
  }

  /**
   * One form's submissions oldest first, in batches, at most `max` rows. Each `next()` runs in
   * its caller's async context (the export pulls inside a snapshot of the request's).
   *
   * @example
   * for await (const rows of submissions.batches(3, 50_000)) …
   */
  async *batches(
    formId: number,
    max: number,
  ): AsyncGenerator<readonly { readonly row: Row; readonly version: number }[]> {
    const { submissions, versions } = this.#forms.models
    const numbers = new Map<number, number>()
    let after = 0
    let left = max
    while (left > 0) {
      const read = async () => {
        const rows = await submissions
          .query()
          .where('form_id', formId)
          .where('id', '>', after)
          .orderBy('id', 'asc')
          .limit(Math.min(BATCH_SIZE, left))
          .get()
        const out: { row: Row; version: number }[] = []
        for (const row of rows) {
          const versionId = Number(row['version_id'])
          let number = numbers.get(versionId)
          if (number === undefined) {
            const found = await versions.query().where('id', versionId).first()
            number = found === undefined ? 0 : Number(found['version'])
            numbers.set(versionId, number)
          }
          out.push({ row, version: number })
        }
        return out
      }
      const rows = await read()
      if (rows.length === 0) return
      const last = rows.at(-1)
      after = last === undefined ? after : Number(last.row['id'])
      left -= rows.length
      yield rows
      if (rows.length < BATCH_SIZE) return
    }
  }

  /**
   * Delete the current tenant's submissions older than their form's retention (the form's
   * `retentionDays`, else the app's). Returns how many were (or, with `dryRun`, would be)
   * deleted.
   *
   * Per batch of {@link BATCH_SIZE}, the rows are deleted first, in one transaction (committed),
   * then their files: a crash between the two leaves files no row names (the form-folder sweep
   * removes them when the form goes), never a row pointing at a deleted file. A file the disk
   * refuses is counted, not retried (RFC-0040 §10, RFC-0029 §8.3).
   *
   * @example
   * await submissions.pruneTenant(new Date(), false)
   */
  async pruneTenant(now: Date, dryRun: boolean): Promise<{ deleted: number; filesFailed: number }> {
    const { forms, submissions } = this.#forms.models
    let deleted = 0
    let filesFailed = 0
    let after = 0
    for (;;) {
      const batch = await forms
        .query()
        .where('id', '>', after)
        .orderBy('id', 'asc')
        .limit(BATCH_SIZE)
        .get()
      for (const form of batch) {
        after = Number(form['id'])
        const settings = isPlainObject(form['settings']) ? form['settings'] : {}
        const own = settings['retentionDays']
        const days =
          typeof own === 'number' && Number.isInteger(own) && own > 0
            ? own
            : this.#forms.settings.retentionDays
        if (days === null) continue
        const cutoff = new Date(now.getTime() - days * 86_400_000)
        const old = () =>
          submissions.query().where('form_id', after).where('created_at', '<', cutoff)
        if (dryRun) {
          deleted += await old().count()
          continue
        }
        for (;;) {
          const rows = await old().orderBy('id', 'asc').limit(BATCH_SIZE).get()
          const keys: string[] = []
          await submissions.transaction(async () => {
            for (const row of rows) {
              keys.push(...fileKeysOf(row['answers']))
              await row.delete()
            }
          })
          deleted += rows.length
          filesFailed += (await deleteFiles(this.#place(), keys)).length
          if (rows.length < BATCH_SIZE) break
        }
      }
      if (batch.length < BATCH_SIZE) return { deleted, filesFailed }
    }
  }

  /**
   * Prune every tenant that has forms, or one (RFC-0040 §10, RFC-0029 §8.3).
   *
   * **Which tenants:** the distinct `owner_tenant` values of the package's own link table (exactly
   * the tenants that have forms, so no tenant directory is needed), in a stable order, a page at a
   * time, after `resumeAfter` when given; `tenant` restricts it to one. Each runs in its own
   * `runWithTenant(id)` scope, so row-level security stays on and nothing reads across tenants.
   *
   * **Stops, never skips:** a tenant id `runWithTenant` rejects, or any failing read or delete,
   * stops the run with a {@link PruneStopped} that names the last tenant finished, for
   * `--resume-after`. Without tenancy the whole app is one run.
   *
   * @throws PruneStopped when a tenant fails
   * @example
   * await submissions.prune(new Date(), { dryRun: true, tenancy: true })
   */
  async prune(now: Date, options: PruneOptions): Promise<PruneResult> {
    if (!options.tenancy)
      return { ...(await this.pruneTenant(now, options.dryRun)), tenants: 0, lastTenant: undefined }
    let deleted = 0
    let filesFailed = 0
    let tenants = 0
    let lastTenant: string | undefined
    const run = async (tenant: string): Promise<void> => {
      try {
        const result = await runWithTenant(tenant, () => this.pruneTenant(now, options.dryRun))
        deleted += result.deleted
        filesFailed += result.filesFailed
      } catch (error) {
        throw new PruneStopped(tenant, lastTenant, { deleted, filesFailed, tenants }, error)
      }
      tenants += 1
      lastTenant = tenant
    }
    if (options.tenant !== undefined) {
      await run(options.tenant)
      return { deleted, filesFailed, tenants, lastTenant }
    }
    let after = options.resumeAfter
    for (;;) {
      let page: Row[]
      try {
        // `> the nil uuid` also leaves out links without a tenant (written before tenancy was
        // on), which belong to nobody here and would otherwise sort first on SQLite and stall the
        // paging. (A uuid, not '': PostgreSQL compares a uuid column only with a uuid.)
        page = await this.#forms.models.endpoints
          .query()
          .where('owner_tenant', '>', after ?? NIL_UUID)
          .orderBy('owner_tenant', 'asc')
          .limit(BATCH_SIZE)
          .get()
      } catch (error) {
        throw new PruneStopped(undefined, lastTenant, { deleted, filesFailed, tenants }, error)
      }
      const ids: string[] = []
      for (const link of page) {
        const tenant = link['owner_tenant']
        if (typeof tenant === 'string' && tenant !== '' && ids.at(-1) !== tenant) ids.push(tenant)
      }
      for (const tenant of ids) await run(tenant)
      if (page.length < BATCH_SIZE) return { deleted, filesFailed, tenants, lastTenant }
      const last = page.at(-1)?.['owner_tenant']
      // A full page of one tenant's links moves on past it (it was pruned above).
      after = typeof last === 'string' ? last : after
    }
  }
}

/**
 * Options of {@link SubmissionService.prune}.
 *
 * @example
 * const options: PruneOptions = { dryRun: false, tenancy: true, resumeAfter: '0190…' }
 */
export interface PruneOptions {
  readonly dryRun: boolean
  readonly tenancy: boolean
  /** Prune only this tenant. */
  readonly tenant?: string
  /** Start after this tenant id (the last one a stopped run finished). */
  readonly resumeAfter?: string
}

/**
 * What a prune did.
 *
 * @example
 * const result: PruneResult = { deleted: 4, filesFailed: 0, tenants: 2, lastTenant: '0190…' }
 */
export interface PruneResult {
  readonly deleted: number
  readonly filesFailed: number
  /** Tenants finished (0 without tenancy). */
  readonly tenants: number
  /** The last tenant finished, for `--resume-after`. */
  readonly lastTenant: string | undefined
}

/**
 * A prune that stopped on a failing tenant (RFC-0029 §8.3: stop, never skip). It carries what was
 * done before it stopped and the tenant to resume after.
 *
 * @example
 * if (error instanceof PruneStopped) out.warn(`resume with --resume-after=${error.lastTenant}`)
 */
export class PruneStopped extends Error {
  override readonly name = 'PruneStopped'
  /** The tenant that failed (`undefined` when reading the tenant list failed). */
  readonly tenant: string | undefined
  /** The last tenant finished before it, if any. */
  readonly lastTenant: string | undefined
  /** What was done before the stop. */
  readonly done: {
    readonly deleted: number
    readonly filesFailed: number
    readonly tenants: number
  }

  constructor(
    tenant: string | undefined,
    lastTenant: string | undefined,
    done: { readonly deleted: number; readonly filesFailed: number; readonly tenants: number },
    cause: unknown,
  ) {
    super(
      tenant === undefined
        ? 'Pruning stopped: the list of tenants could not be read.'
        : 'Pruning stopped at a tenant that failed.',
      { cause },
    )
    this.tenant = tenant
    this.lastTenant = lastTenant
    this.done = done
  }
}

/**
 * The tenant of the current async context, as the files and links store it.
 *
 * @example
 * tenantNow() // null without tenancy
 */
export function tenantNow(): string | null {
  return currentTenant() ?? null
}

function viewOf(row: Row, form: string, version: number): SubmissionView {
  const answers: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const raw = row['answers']
  if (isPlainObject(raw))
    for (const [name, value] of Object.entries(raw))
      answers[name] =
        Array.isArray(value) && filesOf(value).length > 0 ? publicFiles(filesOf(value)) : value
  return {
    id: String(row['uuid']),
    formId: form,
    version,
    answers,
    submitterId: typeof row['submitter_id'] === 'string' ? row['submitter_id'] : null,
    createdAt: isoOf(row['created_at']),
  }
}

function publicFiles(
  files: readonly StoredAnswerFile[],
): readonly { name: string; size: number; type: string }[] {
  return files.map((file) => ({ name: file.name, size: file.size, type: file.type }))
}

/**
 * The files of a file answer, each one storable (an `UploadedFile` from the multipart parser).
 * Anything else is a programming error, refused before a row is written.
 */
function storable(value: AnswerValue): StorableFile[] {
  if (value === null) return []
  if (!Array.isArray(value)) throw new TypeError('A file answer must be a list of uploaded files.')
  return (value as readonly unknown[]).map((file) => {
    if (
      typeof file !== 'object' ||
      file === null ||
      typeof (file as { store?: unknown }).store !== 'function'
    )
      throw new TypeError('A file answer must hold uploaded files (from parseMultipart).')
    return file as StorableFile
  })
}
