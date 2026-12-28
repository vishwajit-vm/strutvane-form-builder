/**
 * The server-side validator compiled from a form definition (RFC-0040 §5).
 *
 * `compileForm(definition)` returns a **Standard Schema V1** validator: the interface Zod 4,
 * Valibot and ArkType implement, so anything that accepts a Zod schema through Standard Schema
 * accepts this one. It is built by hand because the framework depends on Zod but does not export
 * it, and a second copy of Zod in every app is the wrong trade (RFC-0040 §11 gap 3).
 *
 * The validator is pure (no I/O) and deterministic: the same definition and answers always give
 * the same result. It reports every issue at once, with catalog messages that never echo input.
 * The browser never decides validity: a UI may use the same rules for hints, the server re-checks.
 *
 * Accepted shapes are the same for JSON bodies and multipart forms: numbers may come as decimal
 * strings, checkboxes as `on`/`true`/`1`/`false`/`0`, a multiselect as an array of values.
 *
 * @module
 */
import { isActiveContent, mimeMatches } from '@strutvane/framework'
import type { StandardSchemaV1, ValidationIssue } from '@strutvane/framework/contracts'
import {
  type FieldDefinition,
  type FormDefinition,
  isCalendarDate,
  isPlainObject,
  MAX_NUMBER,
  TEXT_LIMITS,
} from './definition.ts'
import { issue } from './errors.ts'
import { codePoints, hasForbiddenCharacters } from './text.ts'

/**
 * A file as the validator sees it: measured and type-sniffed by the framework's multipart parser
 * (`UploadedFile` satisfies it). `detectedMime` is what the bytes say; the client's claim is never
 * used.
 *
 * @example
 * const file: FileLike = { size: 1024, detectedMime: 'application/pdf', clientName: 'cv.pdf' }
 */
export interface FileLike {
  readonly size: number
  readonly detectedMime: string
  readonly clientName: string
}

/**
 * One validated answer.
 *
 * @example
 * const answer: AnswerValue = ['sales', 'support']
 */
export type AnswerValue<TFile extends FileLike = FileLike> =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly TFile[]
  | null

/**
 * Validated answers: every field of the definition, by name. Missing optional answers are `null`
 * (text, number, select, date), `false` (checkbox) or `[]` (multiselect, file).
 *
 * @example
 * const answers: Answers = { email: 'ada@example.com', topic: 'sales', agree: true }
 */
export type Answers<TFile extends FileLike = FileLike> = Readonly<
  Record<string, AnswerValue<TFile>>
>

/**
 * The result of {@link FormValidator.check}: the answers, or every issue (RFC-0003 shape).
 *
 * @example
 * const result = validator.check(body)
 * if (!result.ok) throw invalid(result.issues)
 */
export type CheckResult<TFile extends FileLike = FileLike> =
  | { readonly ok: true; readonly value: Answers<TFile> }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

/**
 * A compiled form validator: Standard Schema V1, plus `check()` with RFC-0003 issues (codes and
 * params) for the HTTP layer.
 *
 * @example
 * const validator = compileForm(definition)
 * const result = await validator['~standard'].validate({ email: 'ada@example.com' })
 */
export interface FormValidator<TFile extends FileLike = FileLike>
  extends StandardSchemaV1<Readonly<Record<string, unknown>>, Answers<TFile>> {
  /** Validate synchronously, with RFC-0003 issues. */
  check(input: unknown): CheckResult<TFile>
  /** The names of the fields, in order. */
  readonly fields: readonly string[]
}

/**
 * Options for {@link compileForm}.
 *
 * @example
 * compileForm(definition, { extraKeys: ['website'] })
 */
export interface CompileOptions {
  /** Keys accepted (and ignored) besides the fields, such as the honeypot. */
  readonly extraKeys?: readonly string[]
}

/** The vendor name the validator reports under `~standard`. */
export const VALIDATOR_VENDOR = 'strutvane-form-builder'

/** The longest email address accepted (RFC 5321 path limit). */
export const MAX_EMAIL = 254

/** How many UTF-16 units per allowed character a raw answer may have before NFC and trimming. */
const RAW_SLACK = 4
/** Extra raw units allowed for surrounding whitespace. */
const RAW_PADDING = 64

const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const TLD = /^[A-Za-z]{2,63}$/
const DECIMAL = /^-?\d{1,16}(?:\.\d{1,6})?$/
const TRUE_TEXT: ReadonlySet<string> = new Set(['on', 'true', '1'])
const FALSE_TEXT: ReadonlySet<string> = new Set(['off', 'false', '0', ''])

/**
 * Compile a checked definition (see `checkDefinition`) into a validator.
 *
 * @example
 * const validator = compileForm({ fields: [{ name: 'email', type: 'email', label: 'Email', required: true }] })
 * validator.check({ email: 'ada@example.com' }) // { ok: true, value: { email: 'ada@example.com' } }
 */
export function compileForm<TFile extends FileLike = FileLike>(
  definition: FormDefinition,
  options: CompileOptions = {},
): FormValidator<TFile> {
  const fields = definition.fields
  const known = new Set<string>([
    ...fields.map((field) => field.name),
    ...(options.extraKeys ?? []),
  ])
  const check = (input: unknown): CheckResult<TFile> => {
    if (!isPlainObject(input))
      return { ok: false, issues: [issue([], 'invalid_type', {}, 'answers')] }
    const issues: ValidationIssue[] = []
    for (const key of Object.keys(input))
      if (!known.has(key)) issues.push(issue([key.slice(0, 64)], 'unknown_key'))
    const out: Record<string, AnswerValue<TFile>> = Object.create(null) as Record<
      string,
      AnswerValue<TFile>
    >
    for (const field of fields) {
      const raw = Object.hasOwn(input, field.name) ? input[field.name] : undefined
      out[field.name] = answerOf<TFile>(field, raw, issues)
    }
    if (issues.length > 0) return { ok: false, issues }
    return { ok: true, value: Object.freeze(out) }
  }
  return Object.freeze({
    fields: Object.freeze(fields.map((field) => field.name)),
    check,
    '~standard': Object.freeze({
      version: 1 as const,
      vendor: VALIDATOR_VENDOR,
      validate: (value: unknown) => {
        const result = check(value)
        return result.ok
          ? { value: result.value }
          : { issues: result.issues.map((item) => ({ message: item.message, path: item.path })) }
      },
    }),
  })
}

function answerOf<TFile extends FileLike>(
  field: FieldDefinition,
  raw: unknown,
  issues: ValidationIssue[],
): AnswerValue<TFile> {
  const at = [field.name]
  const label = field.name
  const required = field.required === true
  const rules = field.rules ?? {}
  const missing = (): null => {
    if (required) issues.push(issue(at, 'required', {}, label))
    return null
  }
  const wrong = (code = 'invalid_type'): null => {
    issues.push(issue(at, code, {}, label))
    return null
  }
  switch (field.type) {
    case 'text':
    case 'textarea':
    case 'email': {
      if (raw === undefined || raw === null) return missing()
      if (typeof raw !== 'string') return wrong()
      const multiline = field.type === 'textarea'
      const max = rules.maxLength ?? TEXT_LIMITS[field.type].default
      // Refuse far-too-long input before the per-character scan and NFC: their cost grows with
      // the raw length. The slack (4x, plus room for padding) keeps decomposed text that NFC
      // shrinks back under the limit from being refused here.
      if (raw.length > max * RAW_SLACK + RAW_PADDING) {
        issues.push(issue(at, 'too_long', { max }, label))
        return null
      }
      if (hasForbiddenCharacters(raw, { multiline })) return wrong('invalid_characters')
      const value = raw.normalize('NFC').trim()
      if (value === '') return missing()
      const length = codePoints(value)
      if (length > max) {
        issues.push(issue(at, 'too_long', { max }, label))
        return null
      }
      if (rules.minLength !== undefined && length < rules.minLength) {
        issues.push(issue(at, 'too_short', { min: rules.minLength }, label))
        return null
      }
      if (field.type === 'email') {
        const email = normaliseEmail(value)
        return email ?? wrong('invalid_email')
      }
      return value
    }
    case 'number': {
      if (raw === undefined || raw === null || raw === '') return missing()
      let value: number
      if (typeof raw === 'number') value = raw
      else if (typeof raw === 'string' && DECIMAL.test(raw.trim())) value = Number(raw.trim())
      else return wrong('invalid_type')
      if (!Number.isFinite(value) || Math.abs(value) > MAX_NUMBER) return wrong('invalid_type')
      if (rules.integer === true && !Number.isInteger(value)) return wrong('not_integer')
      const min = rules.min ?? -MAX_NUMBER
      const max = rules.max ?? MAX_NUMBER
      if (value < min) {
        issues.push(issue(at, 'too_small', { min }, label))
        return null
      }
      if (value > max) {
        issues.push(issue(at, 'too_big', { max }, label))
        return null
      }
      // -0 is stored as 0: JSON has no negative zero, and a CSV cell "-0" would look like text.
      return value === 0 ? 0 : value
    }
    case 'select': {
      if (raw === undefined || raw === null || raw === '') return missing()
      if (typeof raw !== 'string') return wrong()
      if (!(field.options ?? []).some((option) => option.value === raw)) return wrong('not_in_list')
      return raw
    }
    case 'multiselect': {
      if (raw === undefined || raw === null) {
        if (required) issues.push(issue(at, 'required', {}, label))
        return Object.freeze([])
      }
      const list = typeof raw === 'string' ? [raw] : raw
      if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) return wrong()
      const options = field.options ?? []
      if (list.length > options.length) {
        issues.push(issue(at, 'too_big', { max: rules.maxItems ?? options.length }, label))
        return null
      }
      const chosen = new Set(list as string[])
      if (chosen.size !== list.length) return wrong('invalid_type')
      if (![...chosen].every((value) => options.some((option) => option.value === value)))
        return wrong('not_in_list')
      // Definition order, so the same choice always stores the same array.
      const value = options.map((option) => option.value).filter((item) => chosen.has(item))
      if (value.length === 0 && required) {
        issues.push(issue(at, 'required', {}, label))
        return null
      }
      if (rules.minItems !== undefined && value.length < rules.minItems && value.length > 0) {
        issues.push(issue(at, 'too_small', { min: rules.minItems }, label))
        return null
      }
      if (rules.maxItems !== undefined && value.length > rules.maxItems) {
        issues.push(issue(at, 'too_big', { max: rules.maxItems }, label))
        return null
      }
      return Object.freeze(value)
    }
    case 'checkbox': {
      let value: boolean
      if (raw === undefined || raw === null) value = false
      else if (typeof raw === 'boolean') value = raw
      else if (typeof raw === 'string' && TRUE_TEXT.has(raw.toLowerCase())) value = true
      else if (typeof raw === 'string' && FALSE_TEXT.has(raw.toLowerCase())) value = false
      else return wrong()
      if (required && !value) {
        // An "I agree" box: required means checked (the framework's `required` code).
        issues.push(issue(at, 'required', {}, label))
        return null
      }
      return value
    }
    case 'date': {
      if (raw === undefined || raw === null || raw === '') return missing()
      if (typeof raw !== 'string' || !isCalendarDate(raw)) return wrong('invalid_date')
      if (rules.after !== undefined && raw < rules.after) {
        issues.push(issue(at, 'too_small', { min: rules.after }, label))
        return null
      }
      if (rules.before !== undefined && raw > rules.before) {
        issues.push(issue(at, 'too_big', { max: rules.before }, label))
        return null
      }
      return raw
    }
    case 'file': {
      if (raw === undefined || raw === null) {
        if (required) issues.push(issue(at, 'required', {}, label))
        return Object.freeze([])
      }
      if (!Array.isArray(raw) || !raw.every(isFileLike)) return wrong()
      const files = raw as TFile[]
      if (files.length === 0) {
        if (required) issues.push(issue(at, 'required', {}, label))
        return Object.freeze([])
      }
      const maxFiles = rules.maxFiles ?? 1
      if (files.length > maxFiles) {
        issues.push(issue(at, 'too_many_files', { max: maxFiles }, label))
        return null
      }
      let ok = true
      files.forEach((file, index) => {
        const where = [field.name, index]
        if (file.size < 1) {
          issues.push(issue(where, 'file_empty', {}, label))
          ok = false
        } else if (rules.maxSize !== undefined && file.size > rules.maxSize) {
          issues.push(issue(where, 'file_too_large', { max: formatBytes(rules.maxSize) }, label))
          ok = false
        } else if (isActiveContent(file.detectedMime)) {
          // Even when an `accept` pattern would match: content that runs in a browser is never
          // kept (RFC-0040 §8).
          issues.push(
            issue(
              where,
              'file_type_not_allowed',
              { accept: (rules.accept ?? []).join(', ') },
              label,
            ),
          )
          ok = false
        } else if (rules.accept !== undefined && !mimeMatches(file.detectedMime, rules.accept)) {
          issues.push(
            issue(where, 'file_type_not_allowed', { accept: rules.accept.join(', ') }, label),
          )
          ok = false
        }
      })
      return ok ? Object.freeze([...files]) : null
    }
    default:
      return wrong()
  }
}

/**
 * Normalise an email address, or `undefined` when it isn't one: exactly one `@`, a dot-atom local
 * part (≤ 64), a domain of LDH labels with a letters-only last label; the domain lowercased. No
 * display names, quotes, comments or IP literals. Linear in the input (no backtracking pattern
 * spans the whole address).
 *
 * @example
 * normaliseEmail('Ada@Example.COM') // 'Ada@example.com'
 */
export function normaliseEmail(text: string): string | undefined {
  if (text.length > MAX_EMAIL) return undefined
  const at = text.indexOf('@')
  if (at < 1 || at !== text.lastIndexOf('@')) return undefined
  const local = text.slice(0, at)
  const domain = text.slice(at + 1)
  if (local.length > 64) return undefined
  const atoms = local.split('.')
  if (!atoms.every((atom) => LOCAL_PART.test(atom))) return undefined
  const labels = domain.split('.')
  if (labels.length < 2) return undefined
  const last = labels.at(-1) ?? ''
  if (!TLD.test(last) || !labels.every((label) => DOMAIN_LABEL.test(label))) return undefined
  return `${local}@${domain.toLowerCase()}`
}

function isFileLike(value: unknown): value is FileLike {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Record<keyof FileLike, unknown>>
  return (
    typeof candidate.size === 'number' &&
    Number.isSafeInteger(candidate.size) &&
    typeof candidate.detectedMime === 'string' &&
    typeof candidate.clientName === 'string'
  )
}

/**
 * `10485760` → `10 MB` (for messages).
 *
 * @example
 * formatBytes(1536) // '1.5 KB'
 */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / 1024 ** 2) * 10) / 10} MB`
  if (bytes >= 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`
  return `${bytes} B`
}
