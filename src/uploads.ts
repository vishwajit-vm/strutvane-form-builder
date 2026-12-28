/**
 * Uploaded answers: storing, describing, reading back and deleting (RFC-0040 §8).
 *
 * Files are accepted by the framework's multipart parser (sizes enforced while streaming, the type
 * sniffed from the bytes) and judged by the compiled validator; this module only stores the ones
 * that passed. Keys are random (`form-builder/<form uuid>/<uuid>.<ext>`): the client's file name is
 * kept for display only and never becomes part of a path. In a tenancy app every file goes to the
 * tenant's prefix of the disk (`StorageManager.forTenant`).
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { StorageManager } from '@strutvane/framework'
import type { StorageDisk } from '@strutvane/framework/contracts'
import { isPlainObject } from './definition.ts'
import { corrupt } from './errors.ts'
import { uuidOf } from './names.ts'

/**
 * What a submission keeps of one stored file.
 *
 * @example
 * const file: StoredAnswerFile = { key: 'form-builder/1/0190….pdf', name: 'cv.pdf', size: 1024, type: 'application/pdf', sha256: '…' }
 */
export interface StoredAnswerFile {
  readonly key: string
  readonly name: string
  readonly size: number
  readonly type: string
  readonly sha256: string
}

/**
 * A file as the multipart parser hands it over (`UploadedFile` satisfies it).
 *
 * @example
 * const file: StorableFile = uploaded
 */
export interface StorableFile {
  readonly clientName: string
  readonly detectedMime: string
  readonly size: number
  store(
    directory: string,
    options: {
      readonly storage: StorageManager
      readonly disk?: string
      readonly id: () => string
      readonly tenantId?: string
      readonly visibility?: 'private' | 'public'
    },
  ): Promise<{
    readonly key: string
    readonly size: number
    readonly contentType: string
    readonly sha256: string
  }>
}

/**
 * Where files of one tenant live.
 *
 * @example
 * const place: FilePlace = { storage, disk: 'local', tenant: null }
 */
export interface FilePlace {
  readonly storage: StorageManager
  readonly disk: string
  readonly tenant: string | null
}

/**
 * The disk of a place (the tenant's prefix in a tenancy app).
 *
 * @example
 * await diskOf(place).get(file.key)
 */
export function diskOf(place: FilePlace): StorageDisk {
  return place.tenant === null
    ? place.storage.disk(place.disk)
    : place.storage.forTenant(place.tenant, place.disk)
}

/**
 * A form's file folder, `form-builder/<uuid>`. The uuid comes from a stored row: one that isn't
 * a canonical uuid (a hand-edited or half-migrated row) would name a shared folder such as
 * `form-builder/null`, which a sweep would then empty for other forms, so it is refused (503,
 * logged) before anything is stored or swept.
 *
 * @throws FormBuilderError `form_builder_unavailable` for a malformed uuid
 * @example
 * folderOf('0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b') // 'form-builder/0190a6c2-…'
 */
export function folderOf(formId: string): string {
  const id = uuidOf(formId)
  if (id === undefined) throw corrupt('(malformed)', 'uuid')
  return `form-builder/${id}`
}

/**
 * Store one form's files, privately. On any failure, the files stored so far are deleted before
 * the error is rethrown, so a failed submission leaves nothing behind.
 *
 * @example
 * const stored = await storeFiles(place, form.uuid, files)
 */
export async function storeFiles(
  place: FilePlace,
  formId: string,
  files: readonly StorableFile[],
): Promise<StoredAnswerFile[]> {
  const folder = folderOf(formId)
  const stored: StoredAnswerFile[] = []
  try {
    for (const file of files) {
      const result = await file.store(folder, {
        storage: place.storage,
        disk: place.disk,
        id: randomUUID,
        visibility: 'private',
        ...(place.tenant === null ? {} : { tenantId: place.tenant }),
      })
      stored.push(
        Object.freeze({
          key: result.key,
          name: file.clientName,
          size: result.size,
          type: result.contentType,
          sha256: result.sha256,
        }),
      )
    }
    return stored
  } catch (error) {
    await deleteFiles(
      place,
      stored.map((file) => file.key),
    )
    throw error
  }
}

/**
 * Delete files, best effort: a missing file is not an error, and one failure doesn't stop the
 * rest. Returns the keys that could not be deleted (the caller logs their count).
 *
 * @example
 * const failed = await deleteFiles(place, keys)
 */
export async function deleteFiles(place: FilePlace, keys: readonly string[]): Promise<string[]> {
  const failed: string[] = []
  const disk = diskOf(place)
  for (const key of keys) {
    try {
      await disk.delete(key)
    } catch {
      failed.push(key)
    }
  }
  return failed
}

/** Most list pages one sweep reads (each up to the disk's page size), so a sweep is bounded. */
export const MAX_SWEEP_PAGES = 200

/**
 * Delete every file under `form-builder/<formId>/` on the tenant's disk, best effort. A form's
 * submissions list their files, but a submission that arrived while the form was being deleted,
 * or a process that stopped between storing a file and writing its row, leaves files no row
 * names; personal data must not outlive the form, so the whole folder is swept. Returns the
 * number of files that could not be deleted (or listed).
 *
 * @example
 * const failed = await sweepForm(place, form.uuid)
 */
export async function sweepForm(place: FilePlace, formId: string): Promise<number> {
  const folder = folderOf(formId)
  const disk = diskOf(place)
  let failed = 0
  let cursor: string | undefined
  for (let page = 0; page < MAX_SWEEP_PAGES; page += 1) {
    let listed: Awaited<ReturnType<StorageDisk['list']>>
    try {
      listed = await disk.list(`${folder}/`, cursor === undefined ? {} : { cursor })
    } catch {
      return failed + 1
    }
    failed += (
      await deleteFiles(
        place,
        listed.items.map((item) => item.key),
      )
    ).length
    if (listed.nextCursor === undefined) return failed
    cursor = listed.nextCursor
  }
  return failed + 1
}

/**
 * The stored files of one answer (an array of descriptors), read leniently: anything that isn't a
 * descriptor is skipped.
 *
 * @example
 * filesOf(answers['cv'])
 */
export function filesOf(value: unknown): StoredAnswerFile[] {
  if (!Array.isArray(value)) return []
  const out: StoredAnswerFile[] = []
  for (const item of value as unknown[]) {
    if (!isPlainObject(item)) continue
    const { key, name, size, type, sha256 } = item
    if (
      typeof key === 'string' &&
      key.startsWith('form-builder/') &&
      !key.includes('..') &&
      typeof name === 'string' &&
      typeof size === 'number' &&
      typeof type === 'string' &&
      typeof sha256 === 'string'
    )
      out.push({ key, name, size, type, sha256 })
  }
  return out
}

/**
 * Every stored file key in a submission's answers.
 *
 * @example
 * fileKeysOf(row['answers'])
 */
export function fileKeysOf(answers: unknown): string[] {
  if (!isPlainObject(answers)) return []
  return Object.values(answers).flatMap((value) => filesOf(value).map((file) => file.key))
}

/**
 * A `Content-Disposition` value for a download: always `attachment`, an ASCII fallback name and
 * the UTF-8 name (RFC 6266 / RFC 8187), with quotes, backslashes and control characters removed.
 *
 * @example
 * contentDisposition('résumé.pdf') // `attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`
 */
export function contentDisposition(name: string): string {
  // Control characters, quotes, backslashes and slashes are dropped one code point at a time
  // (a regular expression with control characters is easy to get wrong).
  const kept = [...name].filter((char) => {
    const code = char.codePointAt(0) ?? 0
    return code > 0x1f && code !== 0x7f && char !== '"' && char !== '\\' && char !== '/'
  })
  const clean = (kept.join('').trim() || 'file').slice(0, 200)
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_')
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
