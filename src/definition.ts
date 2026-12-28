/**
 * The form definition (RFC-0040 §4): its types, and the one check every write goes through.
 *
 * A definition is data an admin writes and other people's answers are judged by, so it is checked
 * as strictly as a request body: exact key lists, plain text only, every rule type-checked against
 * its field type, hard limits on sizes, and every problem reported at once.
 *
 * @module
 */
import { isActiveContent } from '@strutvane/framework'
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { invalid, issue } from './errors.ts'
import { FIELD_NAME, OPTION_VALUE, RESERVED_NAMES } from './names.ts'
import { plainText } from './text.ts'

/**
 * The nine field types of 0.1.
 *
 * @example
 * const type: FieldType = 'email'
 */
export type FieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'email'
  | 'select'
  | 'multiselect'
  | 'checkbox'
  | 'date'
  | 'file'

/** Every field type, in documentation order. */
export const FIELD_TYPES: readonly FieldType[] = Object.freeze([
  'text',
  'textarea',
  'number',
  'email',
  'select',
  'multiselect',
  'checkbox',
  'date',
  'file',
])

/**
 * One option of a `select` or `multiselect` field.
 *
 * @example
 * const option: FieldOption = { value: 'sales', label: 'Sales' }
 */
export interface FieldOption {
  readonly value: string
  readonly label: string
}

/**
 * Rules per field. Each rule applies to some types only (`rule_not_supported` otherwise).
 *
 * @example
 * const rules: FieldRules = { maxLength: 2000 }
 */
export interface FieldRules {
  /** `text`, `textarea`, `email`: length in code points. */
  readonly minLength?: number
  readonly maxLength?: number
  /** `number`: inclusive bounds, and whether only whole numbers are accepted. */
  readonly min?: number
  readonly max?: number
  readonly integer?: boolean
  /** `date`: inclusive bounds, `YYYY-MM-DD`. */
  readonly after?: string
  readonly before?: string
  /** `multiselect`: how many options may be chosen. */
  readonly minItems?: number
  readonly maxItems?: number
  /** `file`: allowed sniffed MIME types (`image/*` wildcards), bytes per file, files per field. */
  readonly accept?: readonly string[]
  readonly maxSize?: number
  readonly maxFiles?: number
}

/**
 * One field of a form.
 *
 * @example
 * const email: FieldDefinition = { name: 'email', type: 'email', label: 'Your email', required: true }
 */
export interface FieldDefinition {
  readonly name: string
  readonly type: FieldType
  readonly label: string
  readonly help?: string
  readonly placeholder?: string
  readonly required?: boolean
  readonly options?: readonly FieldOption[]
  readonly rules?: FieldRules
}

/**
 * A form's definition: its fields, in order.
 *
 * @example
 * const definition: FormDefinition = { fields: [{ name: 'email', type: 'email', label: 'Email' }] }
 */
export interface FormDefinition {
  readonly fields: readonly FieldDefinition[]
}

/** The most fields one form may have. */
export const MAX_FIELDS = 50
/** The most options one select or multiselect field may have. */
export const MAX_OPTIONS = 100
/** Label, placeholder and option label length, in code points. */
export const MAX_LABEL = 200
/** Help text length, in code points. */
export const MAX_HELP = 500
/** The largest definition, as JSON bytes. */
export const MAX_DEFINITION_BYTES: number = 128 * 1024
/** Upper and default `maxLength` per text type. */
export const TEXT_LIMITS: Readonly<
  Record<'text' | 'textarea' | 'email', { readonly max: number; readonly default: number }>
> = Object.freeze({
  text: { max: 1000, default: 255 },
  email: { max: 254, default: 254 },
  textarea: { max: 10_000, default: 5000 },
})
/** The most files one file field may take. */
export const MAX_FILES_PER_FIELD = 5
/** The most MIME patterns one file field may list. */
export const MAX_ACCEPT = 20
/** The largest magnitude a number rule or answer may have (exact in a double). */
export const MAX_NUMBER = 1e15

/**
 * The types a file field's `accept` may name: exactly what the framework's sniffer (`detectMime`)
 * can produce from a file's bytes, minus active content (RFC-0040 §4.2). A type the sniffer never
 * produces would refuse every upload, so naming one is an error that says so on write instead of
 * a form nobody can fill in. `image/*` is the one wildcard (active SVG is refused separately).
 */
export const SNIFFABLE_TYPES: readonly string[] = Object.freeze([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'application/zip',
  'application/gzip',
  'video/mp4',
  'text/plain',
  'image/*',
])

/**
 * Types and wildcards never accepted, whatever an admin names: catch-alls that would take any
 * bytes, and executables (RFC-0040 §4.2). Active content is refused through the framework's own
 * list (`isActiveContent`).
 */
const NEVER_ACCEPTED: ReadonlySet<string> = new Set([
  '*/*',
  'application/*',
  'application/octet-stream',
  'application/x-msdownload',
  'application/x-executable',
  'application/x-sh',
  'application/x-elf',
  'application/x-mach-binary',
  'application/vnd.microsoft.portable-executable',
  'application/java-archive',
])

/** The largest stored answers document, as JSON bytes (RFC-0040 §6.3). */
export const MAX_ANSWERS_BYTES: number = 256 * 1024

/**
 * A stored file descriptor's largest JSON size: its key (tenant prefix, form folder, a uuid and
 * an extension), the client's name (sanitised by the framework, at most 255 characters, each up
 * to 4 bytes), the sniffed type, the size and a SHA-256, with the JSON punctuation.
 */
const FILE_DESCRIPTOR_BYTES = 1600

const FIELD_KEYS = [
  'name',
  'type',
  'label',
  'help',
  'placeholder',
  'required',
  'options',
  'rules',
] as const

const RULES_BY_TYPE: Readonly<Record<FieldType, readonly (keyof FieldRules)[]>> = Object.freeze({
  text: ['minLength', 'maxLength'],
  textarea: ['minLength', 'maxLength'],
  email: ['maxLength'],
  number: ['min', 'max', 'integer'],
  select: [],
  multiselect: ['minItems', 'maxItems'],
  checkbox: [],
  date: ['after', 'before'],
  file: ['accept', 'maxSize', 'maxFiles'],
})

const ALL_RULES: readonly (keyof FieldRules)[] = [
  'minLength',
  'maxLength',
  'min',
  'max',
  'integer',
  'after',
  'before',
  'minItems',
  'maxItems',
  'accept',
  'maxSize',
  'maxFiles',
]

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]{0,63})$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * What a definition is checked against: the app's upload cap and its honeypot field name.
 *
 * @example
 * const limits: DefinitionLimits = { maxFileSize: 10 * 1024 * 1024, honeypot: 'website' }
 */
export interface DefinitionLimits {
  /** The largest file a `file` field may accept, in bytes (config `uploads.maxFileSize`). */
  readonly maxFileSize: number
  /** The honeypot field name: no field may take it. */
  readonly honeypot: string
}

/**
 * Check a definition and return it normalised (text NFC and trimmed, defaults filled, frozen).
 *
 * @throws FormBuilderError `form_builder_validation_failed` with every issue, paths relative to
 *   `prefix` (default `['fields']`)
 * @example
 * checkDefinition({ fields: [{ name: 'email', type: 'email', label: 'Email' }] }, limits)
 */
export function checkDefinition(input: unknown, limits: DefinitionLimits): FormDefinition {
  const issues: ValidationIssue[] = []
  const definition = readDefinition(input, limits, issues)
  if (issues.length > 0 || definition === undefined) throw invalid(issues)
  return definition
}

/**
 * The fields part of {@link checkDefinition}, collecting issues instead of throwing (used where a
 * definition is one member of a larger body).
 *
 * @example
 * const issues: ValidationIssue[] = []
 * const definition = readDefinition(body.fields === undefined ? undefined : { fields: body.fields }, limits, issues)
 */
export function readDefinition(
  input: unknown,
  limits: DefinitionLimits,
  issues: ValidationIssue[],
): FormDefinition | undefined {
  if (!isPlainObject(input)) {
    issues.push(issue([], 'invalid_type', {}, 'definition'))
    return undefined
  }
  for (const key of Object.keys(input))
    if (key !== 'fields') issues.push(issue([key.slice(0, 64)], 'unknown_key'))
  const raw = input['fields']
  if (!Array.isArray(raw)) {
    issues.push(issue(['fields'], 'invalid_type', {}, 'fields'))
    return undefined
  }
  if (raw.length > MAX_FIELDS) {
    issues.push(issue(['fields'], 'too_many', { max: MAX_FIELDS }, 'fields'))
    return undefined
  }
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  } catch {
    issues.push(issue(['fields'], 'invalid_type', {}, 'fields'))
    return undefined
  }
  if (size > MAX_DEFINITION_BYTES) {
    issues.push(issue(['fields'], 'too_large', {}, 'fields'))
    return undefined
  }
  const seen = new Set<string>()
  const fields: FieldDefinition[] = []
  raw.forEach((item: unknown, index) => {
    const field = readField(item, ['fields', index], limits, issues)
    if (field === undefined) return
    if (seen.has(field.name)) issues.push(issue(['fields', index, 'name'], 'duplicate', {}, 'name'))
    seen.add(field.name)
    fields.push(field)
  })
  const definition: FormDefinition = Object.freeze({ fields: Object.freeze(fields) })
  // Only once every field passed: the estimate reads the filled-in rules.
  if (fields.length === raw.length && largestAnswersBytes(definition) > MAX_ANSWERS_BYTES)
    issues.push(issue(['fields'], 'too_large', {}, 'fields'))
  return definition
}

/**
 * The largest JSON the answers to `definition` can take once stored, in bytes: every field at
 * its largest (text at `maxLength` code points of 4 UTF-8 bytes each, the most a code point the
 * validator accepts takes, since control characters, the only ones JSON escapes longer, are
 * refused; a multiselect with every option; a file field with `maxFiles` descriptors). A
 * definition whose largest answers exceed {@link MAX_ANSWERS_BYTES} is refused on write, so no
 * valid submission is ever refused for size (RFC-0040 §4.2).
 *
 * @example
 * largestAnswersBytes({ fields: [{ name: 'ok', type: 'checkbox', label: 'OK' }] }) // 14
 */
export function largestAnswersBytes(definition: FormDefinition): number {
  let total = 2
  for (const field of definition.fields) {
    // "name": plus a comma.
    total += field.name.length + 4
    const rules = field.rules ?? {}
    switch (field.type) {
      case 'text':
      case 'textarea':
      case 'email':
        total += 2 + 4 * (rules.maxLength ?? TEXT_LIMITS[field.type].default)
        break
      case 'number':
        total += 24
        break
      case 'select':
        total += 2 + Math.max(4, ...(field.options ?? []).map((o) => o.value.length))
        break
      case 'multiselect':
        total += 2 + (field.options ?? []).reduce((sum, o) => sum + o.value.length + 3, 0)
        break
      case 'checkbox':
        total += 5
        break
      case 'date':
        total += 12
        break
      case 'file':
        total += 2 + (rules.maxFiles ?? 1) * (FILE_DESCRIPTOR_BYTES + 1)
        break
    }
  }
  return total
}

function readField(
  input: unknown,
  at: readonly (string | number)[],
  limits: DefinitionLimits,
  issues: ValidationIssue[],
): FieldDefinition | undefined {
  if (!isPlainObject(input)) {
    issues.push(issue(at, 'invalid_type', {}, 'field'))
    return undefined
  }
  const before = issues.length
  for (const key of Object.keys(input))
    if (!(FIELD_KEYS as readonly string[]).includes(key))
      issues.push(issue([...at, key.slice(0, 64)], 'unknown_key'))
  const name = input['name']
  if (typeof name !== 'string' || !FIELD_NAME.test(name))
    issues.push(issue([...at, 'name'], 'invalid_name', {}, 'name'))
  else if (RESERVED_NAMES.has(name) || name === limits.honeypot)
    issues.push(issue([...at, 'name'], 'reserved', {}, 'name'))
  const type = input['type']
  const knownType =
    typeof type === 'string' && (FIELD_TYPES as readonly string[]).includes(type)
      ? (type as FieldType)
      : undefined
  if (knownType === undefined) issues.push(issue([...at, 'type'], 'invalid_type', {}, 'type'))
  const label = text(input['label'], MAX_LABEL, [...at, 'label'], 'label', issues, false)
  const help = text(input['help'], MAX_HELP, [...at, 'help'], 'help', issues, true)
  const placeholder = text(
    input['placeholder'],
    MAX_LABEL,
    [...at, 'placeholder'],
    'placeholder',
    issues,
    true,
  )
  const required = input['required']
  if (required !== undefined && typeof required !== 'boolean')
    issues.push(issue([...at, 'required'], 'invalid_type', {}, 'required'))
  if (knownType === undefined) return undefined
  const options = readOptions(input['options'], knownType, [...at, 'options'], issues)
  const rules = readRules(input['rules'], knownType, options, [...at, 'rules'], limits, issues)
  if (issues.length > before || typeof name !== 'string' || label === undefined) return undefined
  return Object.freeze({
    name,
    type: knownType,
    label,
    ...(help === undefined || help === '' ? {} : { help }),
    ...(placeholder === undefined || placeholder === '' ? {} : { placeholder }),
    required: required === true,
    ...(options === undefined ? {} : { options }),
    rules,
  })
}

function readOptions(
  raw: unknown,
  type: FieldType,
  at: readonly (string | number)[],
  issues: ValidationIssue[],
): readonly FieldOption[] | undefined {
  const wanted = type === 'select' || type === 'multiselect'
  if (!wanted) {
    if (raw !== undefined) issues.push(issue(at, 'rule_not_supported'))
    return undefined
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    issues.push(issue(at, 'required', {}, 'options'))
    return undefined
  }
  if (raw.length > MAX_OPTIONS) {
    issues.push(issue(at, 'too_many', { max: MAX_OPTIONS }, 'options'))
    return undefined
  }
  const values = new Set<string>()
  const out: FieldOption[] = []
  raw.forEach((item: unknown, index) => {
    const where = [...at, index]
    if (!isPlainObject(item)) {
      issues.push(issue(where, 'invalid_type', {}, 'option'))
      return
    }
    for (const key of Object.keys(item))
      if (key !== 'value' && key !== 'label')
        issues.push(issue([...where, key.slice(0, 64)], 'unknown_key'))
    const value = item['value']
    if (typeof value !== 'string' || !OPTION_VALUE.test(value)) {
      issues.push(issue([...where, 'value'], 'invalid_name', {}, 'value'))
      return
    }
    if (values.has(value)) issues.push(issue([...where, 'value'], 'duplicate', {}, 'value'))
    values.add(value)
    const label = text(item['label'], MAX_LABEL, [...where, 'label'], 'label', issues, false)
    if (label !== undefined) out.push(Object.freeze({ value, label }))
  })
  return Object.freeze(out)
}

function readRules(
  raw: unknown,
  type: FieldType,
  options: readonly FieldOption[] | undefined,
  at: readonly (string | number)[],
  limits: DefinitionLimits,
  issues: ValidationIssue[],
): FieldRules {
  if (raw !== undefined && !isPlainObject(raw)) {
    issues.push(issue(at, 'invalid_type', {}, 'rules'))
    return Object.freeze({})
  }
  const input: Readonly<Record<string, unknown>> = raw ?? {}
  const allowed = RULES_BY_TYPE[type]
  for (const key of Object.keys(input)) {
    if (!(ALL_RULES as readonly string[]).includes(key))
      issues.push(issue([...at, key.slice(0, 64)], 'unknown_key'))
    else if (!(allowed as readonly string[]).includes(key))
      issues.push(issue([...at, key], 'rule_not_supported'))
  }
  const where = (rule: string): (string | number)[] => [...at, rule]
  switch (type) {
    case 'text':
    case 'textarea':
    case 'email': {
      const cap = TEXT_LIMITS[type]
      const minLength =
        type === 'email'
          ? 0
          : (wholeNumber(input['minLength'], 0, cap.max, where('minLength'), 'minLength', issues) ??
            0)
      const maxLength =
        wholeNumber(input['maxLength'], 1, cap.max, where('maxLength'), 'maxLength', issues) ??
        cap.default
      if (minLength > maxLength)
        issues.push(issue(where('minLength'), 'invalid_rule', {}, 'minLength'))
      return Object.freeze({ ...(minLength > 0 ? { minLength } : {}), maxLength })
    }
    case 'number': {
      const min = finite(input['min'], where('min'), 'min', issues)
      const max = finite(input['max'], where('max'), 'max', issues)
      const integer = input['integer']
      if (integer !== undefined && typeof integer !== 'boolean')
        issues.push(issue(where('integer'), 'invalid_type', {}, 'integer'))
      if (min !== undefined && max !== undefined && min > max)
        issues.push(issue(where('min'), 'invalid_rule', {}, 'min'))
      return Object.freeze({
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...(integer === true ? { integer: true } : {}),
      })
    }
    case 'date': {
      const after = date(input['after'], where('after'), 'after', issues)
      const before = date(input['before'], where('before'), 'before', issues)
      if (after !== undefined && before !== undefined && after > before)
        issues.push(issue(where('after'), 'invalid_rule', {}, 'after'))
      return Object.freeze({
        ...(after === undefined ? {} : { after }),
        ...(before === undefined ? {} : { before }),
      })
    }
    case 'multiselect': {
      const count = options?.length ?? MAX_OPTIONS
      const minItems = wholeNumber(
        input['minItems'],
        0,
        count,
        where('minItems'),
        'minItems',
        issues,
      )
      const maxItems = wholeNumber(
        input['maxItems'],
        1,
        count,
        where('maxItems'),
        'maxItems',
        issues,
      )
      if (minItems !== undefined && maxItems !== undefined && minItems > maxItems)
        issues.push(issue(where('minItems'), 'invalid_rule', {}, 'minItems'))
      return Object.freeze({
        ...(minItems === undefined || minItems === 0 ? {} : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
      })
    }
    case 'file': {
      const accept = mimeList(input['accept'], where('accept'), issues)
      const maxSize =
        wholeNumber(input['maxSize'], 1, limits.maxFileSize, where('maxSize'), 'maxSize', issues) ??
        limits.maxFileSize
      const maxFiles =
        wholeNumber(
          input['maxFiles'],
          1,
          MAX_FILES_PER_FIELD,
          where('maxFiles'),
          'maxFiles',
          issues,
        ) ?? 1
      return Object.freeze({ ...(accept === undefined ? {} : { accept }), maxSize, maxFiles })
    }
    default:
      return Object.freeze({})
  }
}

function mimeList(
  raw: unknown,
  at: (string | number)[],
  issues: ValidationIssue[],
): readonly string[] | undefined {
  if (raw === undefined) {
    issues.push(issue(at, 'required', {}, 'accept'))
    return undefined
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACCEPT) {
    issues.push(issue(at, 'out_of_range', { min: 1, max: MAX_ACCEPT }, 'accept'))
    return undefined
  }
  const out = new Set<string>()
  raw.forEach((item: unknown, index) => {
    const pattern = typeof item === 'string' ? item.toLowerCase() : ''
    // An admin can't open the door to content that runs in a browser or to catch-alls, even by
    // naming them: the files are personal data served back to staff from the app's own origin.
    // Checked first, so `*/*` is named as refused rather than as malformed.
    if (NEVER_ACCEPTED.has(pattern)) {
      issues.push(
        issue(
          [...at, index],
          'file_type_not_allowed',
          { accept: SNIFFABLE_TYPES.join(', ') },
          'accept',
        ),
      )
      return
    }
    if (!MIME_PATTERN.test(pattern)) {
      issues.push(issue([...at, index], 'invalid_rule', {}, 'accept'))
      return
    }
    if (!pattern.endsWith('/*') && isActiveContent(pattern)) {
      issues.push(
        issue(
          [...at, index],
          'file_type_not_allowed',
          { accept: SNIFFABLE_TYPES.join(', ') },
          'accept',
        ),
      )
      return
    }
    // Only types the sniffer can produce: anything else would refuse every upload.
    if (!SNIFFABLE_TYPES.includes(pattern)) {
      issues.push(
        issue(
          [...at, index],
          'file_type_not_sniffable',
          { sniffable: SNIFFABLE_TYPES.join(', ') },
          'accept',
        ),
      )
      return
    }
    out.add(pattern)
  })
  return Object.freeze([...out])
}

function text(
  raw: unknown,
  max: number,
  at: readonly (string | number)[],
  attribute: string,
  issues: ValidationIssue[],
  optional: boolean,
): string | undefined {
  if (raw === undefined && optional) return undefined
  const result = plainText(raw, max, { optional })
  if (result.ok) return result.value
  issues.push(issue(at, result.code, result.code === 'too_long' ? { max } : {}, attribute))
  return undefined
}

function wholeNumber(
  raw: unknown,
  min: number,
  max: number,
  at: readonly (string | number)[],
  attribute: string,
  issues: ValidationIssue[],
): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    issues.push(issue(at, 'out_of_range', { min, max }, attribute))
    return undefined
  }
  return raw
}

function finite(
  raw: unknown,
  at: readonly (string | number)[],
  attribute: string,
  issues: ValidationIssue[],
): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || Math.abs(raw) > MAX_NUMBER) {
    issues.push(issue(at, 'out_of_range', { min: -MAX_NUMBER, max: MAX_NUMBER }, attribute))
    return undefined
  }
  return raw
}

function date(
  raw: unknown,
  at: readonly (string | number)[],
  attribute: string,
  issues: ValidationIssue[],
): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !isCalendarDate(raw)) {
    issues.push(issue(at, 'invalid_date', {}, attribute))
    return undefined
  }
  return raw
}

/**
 * Is `text` a real calendar day written `YYYY-MM-DD` (no `2026-02-30`)?
 *
 * @example
 * isCalendarDate('2028-02-29') // true
 * isCalendarDate('2026-02-29') // false
 */
export function isCalendarDate(text: string): boolean {
  const match = DATE.exec(text)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return day <= days
}

/**
 * Is `value` a plain object (not an array, a class instance or a null-prototype trap)?
 *
 * @example
 * isPlainObject({}) // true
 */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
