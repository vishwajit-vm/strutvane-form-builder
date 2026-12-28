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
import { isPlainObject } from './definition.ts'
import { FormBuilderError } from './errors.ts'
import { idOf } from './names.ts'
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

/** The largest stored answers document, as JSON bytes. */
export const MAX_ANSWERS_BYTES: number = 256 * 1024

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
  readonly id: number
  readonly formId: number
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
  /** Only this form's submissions (already checked by the caller). */
  readonly form?: number
  readonly cursor?: number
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
   * @throws FormBuilderError `form_builder_validation_failed` when the answers are too large
   * @example
   * const id = await submissions.submit(form, live, result.value, null)
   */
  async submit(
    form: Row,
    live: LiveVersion,
    answers: Answers,
    submitterId: string | null,
  ): Promise<number> {
    const formId = Number(form['id'])
    const place = this.#place()
    const stored: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const keys: string[] = []
    try {
      for (const field of live.definition.fields) {
        const value = answers[field.name] ?? null
        if (field.type === 'file') {
          const files = await storeFiles(place, formId, storable(value))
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
      const row = await this.#forms.models.submissions.forceCreate({
        form_id: formId,
        version_id: live.id,
        answers: { ...stored },
        submitter_id: submitterId,
      })
      return Number(row['id'])
    } catch (error) {
      await deleteFiles(place, keys)
      throw error
    }
  }

  /**
   * One submission of the current tenant, or `undefined`.
   *
   * @example
   * await submissions.row('12')
   */
  async row(id: number | string): Promise<Row | undefined> {
    const key = idOf(id)
    if (key === undefined) return undefined
    return this.#forms.models.submissions.query().where('id', key).first()
  }

  /**
   * A submission row as the admin API answers it.
   *
   * @example
   * await submissions.view(row)
   */
  async view(row: Row): Promise<SubmissionView> {
    const version = await this.#forms.models.versions
      .query()
      .where('id', Number(row['version_id']))
      .first()
    return viewOf(row, version === undefined ? 0 : Number(version['version']))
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
    const allowed = new Map<number, Promise<boolean>>()
    const numbers = new Map<number, Promise<number>>()
    const visible = (formId: number): Promise<boolean> => {
      let answer = allowed.get(formId)
      if (answer === undefined) {
        answer = forms
          .query()
          .where('id', formId)
          .first()
          .then((form) => (form === undefined ? false : options.visible(subjectOf(form))))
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
        if (before !== undefined) query = query.where('id', '<', before)
        return query.orderBy('id', 'desc').limit(size).get()
      },
      async (row) => {
        if (!(await visible(Number(row['form_id'])))) return undefined
        return viewOf(row, await versionOf(Number(row['version_id'])))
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
   * `retentionDays`, else the app's). Returns how many were (or, with `dryRun`, would be) deleted.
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
        for (;;) {
          const old = await submissions
            .query()
            .where('form_id', after)
            .where('created_at', '<', cutoff)
            .orderBy('id', 'asc')
            .limit(BATCH_SIZE)
            .get()
          if (dryRun) {
            deleted += await submissions
              .query()
              .where('form_id', after)
              .where('created_at', '<', cutoff)
              .count()
            break
          }
          for (const row of old) {
            const keys = fileKeysOf(row['answers'])
            await row.delete()
            filesFailed += (await deleteFiles(this.#place(), keys)).length
            deleted += 1
          }
          if (old.length < BATCH_SIZE) break
        }
      }
      if (batch.length < BATCH_SIZE) return { deleted, filesFailed }
    }
  }

  /**
   * Prune every tenant: tenants are read from the global link table, and each is pruned in its own
   * tenant scope (row-level security stays on; nothing runs across tenants).
   *
   * @example
   * await submissions.prune(new Date(), { dryRun: true, tenancy: true })
   */
  async prune(
    now: Date,
    options: { readonly dryRun: boolean; readonly tenancy: boolean },
  ): Promise<{ deleted: number; filesFailed: number; tenants: number }> {
    if (!options.tenancy) return { ...(await this.pruneTenant(now, options.dryRun)), tenants: 0 }
    const tenants = new Set<string>()
    let after = 0
    for (;;) {
      const batch = await this.#forms.models.endpoints
        .query()
        .where('id', '>', after)
        .orderBy('id', 'asc')
        .limit(BATCH_SIZE)
        .get()
      for (const link of batch) {
        after = Number(link['id'])
        const tenant = link['owner_tenant']
        if (typeof tenant === 'string' && tenant !== '') tenants.add(tenant)
      }
      if (batch.length < BATCH_SIZE) break
    }
    let deleted = 0
    let filesFailed = 0
    for (const tenant of tenants) {
      const result = await runWithTenant(tenant, () => this.pruneTenant(now, options.dryRun))
      deleted += result.deleted
      filesFailed += result.filesFailed
    }
    return { deleted, filesFailed, tenants: tenants.size }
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

function viewOf(row: Row, version: number): SubmissionView {
  const answers: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const raw = row['answers']
  if (isPlainObject(raw))
    for (const [name, value] of Object.entries(raw))
      answers[name] =
        Array.isArray(value) && filesOf(value).length > 0 ? publicFiles(filesOf(value)) : value
  return {
    id: Number(row['id']),
    formId: Number(row['form_id']),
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
