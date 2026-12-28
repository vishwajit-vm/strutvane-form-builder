import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  checkDefinition,
  type DefinitionLimits,
  isCalendarDate,
  isPlainObject,
  largestAnswersBytes,
  MAX_ANSWERS_BYTES,
  MAX_FIELDS,
  readDefinition,
  SNIFFABLE_TYPES,
} from '../src/definition.ts'
import { FormBuilderError, isFormBuilderError } from '../src/errors.ts'

const limits: DefinitionLimits = { maxFileSize: 10 * 1024 * 1024, honeypot: 'website' }

function issuesOf(input: unknown): { code: string; field: string }[] {
  try {
    checkDefinition(input, limits)
  } catch (error) {
    if (error instanceof FormBuilderError)
      return error.issues.map(({ code, field }) => ({ code, field }))
    throw error
  }
  return []
}

const field = (extra: Record<string, unknown>): Record<string, unknown> => ({
  name: 'f',
  type: 'text',
  label: 'F',
  ...extra,
})

describe('checkDefinition', () => {
  it('accepts every field type and fills defaults', () => {
    const definition = checkDefinition(
      {
        fields: [
          { name: 'name', type: 'text', label: '  Your name  ', required: true },
          { name: 'bio', type: 'textarea', label: 'Bio', help: 'About you', placeholder: '…' },
          { name: 'age', type: 'number', label: 'Age', rules: { min: 0, max: 150, integer: true } },
          { name: 'email', type: 'email', label: 'Email' },
          { name: 'topic', type: 'select', label: 'Topic', options: [{ value: 'a', label: 'A' }] },
          {
            name: 'tags',
            type: 'multiselect',
            label: 'Tags',
            options: [
              { value: 'x', label: 'X' },
              { value: 'y', label: 'Y' },
            ],
            rules: { minItems: 1, maxItems: 2 },
          },
          { name: 'agree', type: 'checkbox', label: 'Agree', required: true },
          {
            name: 'day',
            type: 'date',
            label: 'Day',
            rules: { after: '2026-01-01', before: '2026-12-31' },
          },
          {
            name: 'cv',
            type: 'file',
            label: 'CV',
            rules: { accept: ['application/pdf', 'image/*'], maxFiles: 2 },
          },
        ],
      },
      limits,
    )
    expect(definition.fields).toHaveLength(9)
    expect(definition.fields[0]).toMatchObject({
      label: 'Your name',
      required: true,
      rules: { maxLength: 255 },
    })
    expect(definition.fields[1]).toMatchObject({ rules: { maxLength: 5000 }, help: 'About you' })
    expect(definition.fields[3]).toMatchObject({ rules: { maxLength: 254 } })
    expect(definition.fields[8]).toMatchObject({
      rules: { maxSize: limits.maxFileSize, maxFiles: 2 },
    })
    expect(Object.isFrozen(definition.fields[0])).toBe(true)
  })

  it('drops empty optional texts', () => {
    const [only] = checkDefinition(
      { fields: [field({ help: '  ', placeholder: '' })] },
      limits,
    ).fields
    expect(only).not.toHaveProperty('help')
    expect(only).not.toHaveProperty('placeholder')
  })

  it('refuses shapes that are not a definition', () => {
    expect(issuesOf(null)).toEqual([{ code: 'invalid_type', field: '' }])
    expect(issuesOf([])).toEqual([{ code: 'invalid_type', field: '' }])
    expect(issuesOf({ fields: 'x' })).toEqual([{ code: 'invalid_type', field: 'fields' }])
    expect(issuesOf({ fields: [], extra: 1 })).toEqual([{ code: 'unknown_key', field: 'extra' }])
    expect(
      issuesOf({
        fields: Array.from({ length: MAX_FIELDS + 1 }, (_, i) => field({ name: `f${i}` })),
      }),
    ).toEqual([{ code: 'too_many', field: 'fields' }])
    expect(
      issuesOf({
        fields: [field({ help: 'x'.repeat(400) })].concat(
          Array.from({ length: 49 }, (_, i) =>
            field({
              name: `g${i}`,
              label: 'y'.repeat(200),
              help: 'z'.repeat(500),
              placeholder: 'w'.repeat(200),
            }),
          ),
          [
            field({
              name: 'last',
              type: 'select',
              options: Array.from({ length: 100 }, (_, i) => ({
                value: `v${i}`,
                label: 'q'.repeat(200),
              })),
            }),
          ],
        ),
      }),
    ).toEqual([{ code: 'too_many', field: 'fields' }])
  })

  it('refuses a definition larger than its byte cap', () => {
    const fields = Array.from({ length: 45 }, (_, i) =>
      field({
        name: `s${i}`,
        type: 'select',
        options: Array.from({ length: 20 }, (_, j) => ({ value: `v${j}`, label: 'é'.repeat(100) })),
      }),
    )
    expect(issuesOf({ fields })).toEqual([{ code: 'too_large', field: 'fields' }])
  })

  it('refuses a cyclic or unserialisable list', () => {
    const cyclic: Record<string, unknown> = field({})
    cyclic['self'] = cyclic
    expect(issuesOf({ fields: [cyclic] })).toEqual([{ code: 'invalid_type', field: 'fields' }])
  })

  it('checks names, types and texts', () => {
    expect(issuesOf({ fields: [field({ name: 'Bad Name' })] })).toEqual([
      { code: 'invalid_name', field: 'fields.0.name' },
    ])
    expect(issuesOf({ fields: [field({ name: 'website' })] })).toEqual([
      { code: 'reserved', field: 'fields.0.name' },
    ])
    expect(issuesOf({ fields: [field({ name: 'constructor' })] })).toEqual([
      { code: 'reserved', field: 'fields.0.name' },
    ])
    expect(issuesOf({ fields: [field({ type: 'html' })] })).toEqual([
      { code: 'invalid_type', field: 'fields.0.type' },
    ])
    expect(issuesOf({ fields: [field({ label: '' })] })).toEqual([
      { code: 'required', field: 'fields.0.label' },
    ])
    expect(issuesOf({ fields: [field({ label: 'x'.repeat(201) })] })).toEqual([
      { code: 'too_long', field: 'fields.0.label' },
    ])
    expect(issuesOf({ fields: [field({ label: 'a\u202eb' })] })).toEqual([
      { code: 'invalid_characters', field: 'fields.0.label' },
    ])
    expect(issuesOf({ fields: [field({ label: 3 })] })).toEqual([
      { code: 'invalid_type', field: 'fields.0.label' },
    ])
    expect(issuesOf({ fields: [field({ required: 'yes' })] })).toEqual([
      { code: 'invalid_type', field: 'fields.0.required' },
    ])
    expect(issuesOf({ fields: [field({ onclick: 'x' })] })).toEqual([
      { code: 'unknown_key', field: 'fields.0.onclick' },
    ])
    expect(issuesOf({ fields: ['x'] })).toEqual([{ code: 'invalid_type', field: 'fields.0' }])
    expect(issuesOf({ fields: [field({}), field({})] })).toEqual([
      { code: 'duplicate', field: 'fields.1.name' },
    ])
  })

  it('stores labels as plain text: markup is kept as characters, never interpreted', () => {
    const [only] = checkDefinition(
      { fields: [field({ label: '<img src=x onerror=alert(1)>' })] },
      limits,
    ).fields
    expect(only?.label).toBe('<img src=x onerror=alert(1)>')
  })

  it('checks options', () => {
    expect(issuesOf({ fields: [field({ type: 'select' })] })).toEqual([
      { code: 'required', field: 'fields.0.options' },
    ])
    expect(issuesOf({ fields: [field({ options: [] })] })).toEqual([
      { code: 'rule_not_supported', field: 'fields.0.options' },
    ])
    expect(
      issuesOf({
        fields: [
          field({
            type: 'select',
            options: Array.from({ length: 101 }, (_, i) => ({ value: `v${i}`, label: 'x' })),
          }),
        ],
      }),
    ).toEqual([{ code: 'too_many', field: 'fields.0.options' }])
    expect(
      issuesOf({
        fields: [
          field({
            type: 'select',
            options: [
              'x',
              { value: 'a b', label: 'A' },
              { value: 'a', label: 'A', extra: 1 },
              { value: 'a', label: '' },
            ],
          }),
        ],
      }),
    ).toEqual([
      { code: 'invalid_type', field: 'fields.0.options.0' },
      { code: 'invalid_name', field: 'fields.0.options.1.value' },
      { code: 'unknown_key', field: 'fields.0.options.2.extra' },
      { code: 'duplicate', field: 'fields.0.options.3.value' },
      { code: 'required', field: 'fields.0.options.3.label' },
    ])
  })

  it('checks rules per type', () => {
    expect(issuesOf({ fields: [field({ rules: 'x' })] })).toEqual([
      { code: 'invalid_type', field: 'fields.0.rules' },
    ])
    expect(issuesOf({ fields: [field({ rules: { pattern: '.*' } })] })).toEqual([
      { code: 'unknown_key', field: 'fields.0.rules.pattern' },
    ])
    expect(issuesOf({ fields: [field({ rules: { min: 1 } })] })).toEqual([
      { code: 'rule_not_supported', field: 'fields.0.rules.min' },
    ])
    expect(issuesOf({ fields: [field({ rules: { maxLength: 1001 } })] })).toEqual([
      { code: 'out_of_range', field: 'fields.0.rules.maxLength' },
    ])
    expect(issuesOf({ fields: [field({ rules: { minLength: 10, maxLength: 5 } })] })).toEqual([
      { code: 'invalid_rule', field: 'fields.0.rules.minLength' },
    ])
    expect(issuesOf({ fields: [field({ type: 'email', rules: { minLength: 3 } })] })).toEqual([
      { code: 'rule_not_supported', field: 'fields.0.rules.minLength' },
    ])
    expect(
      issuesOf({ fields: [field({ type: 'number', rules: { min: 5, max: 1, integer: 'y' } })] }),
    ).toEqual([
      { code: 'invalid_type', field: 'fields.0.rules.integer' },
      { code: 'invalid_rule', field: 'fields.0.rules.min' },
    ])
    expect(
      issuesOf({
        fields: [field({ type: 'number', rules: { min: Number.POSITIVE_INFINITY, max: 1e16 } })],
      }),
    ).toEqual([
      { code: 'out_of_range', field: 'fields.0.rules.min' },
      { code: 'out_of_range', field: 'fields.0.rules.max' },
    ])
    expect(
      issuesOf({ fields: [field({ type: 'date', rules: { after: '2026-02-30', before: 7 } })] }),
    ).toEqual([
      { code: 'invalid_date', field: 'fields.0.rules.after' },
      { code: 'invalid_date', field: 'fields.0.rules.before' },
    ])
    expect(
      issuesOf({
        fields: [field({ type: 'date', rules: { after: '2027-01-01', before: '2026-01-01' } })],
      }),
    ).toEqual([{ code: 'invalid_rule', field: 'fields.0.rules.after' }])
    const options = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ]
    expect(
      issuesOf({
        fields: [field({ type: 'multiselect', options, rules: { minItems: 2, maxItems: 1 } })],
      }),
    ).toEqual([{ code: 'invalid_rule', field: 'fields.0.rules.minItems' }])
    expect(
      issuesOf({ fields: [field({ type: 'multiselect', options, rules: { maxItems: 3 } })] }),
    ).toEqual([{ code: 'out_of_range', field: 'fields.0.rules.maxItems' }])
  })

  it('checks file rules: the accept list is required, active content is refused, sizes are capped', () => {
    expect(issuesOf({ fields: [field({ type: 'file' })] })).toEqual([
      { code: 'required', field: 'fields.0.rules.accept' },
    ])
    expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: [] } })] })).toEqual([
      { code: 'out_of_range', field: 'fields.0.rules.accept' },
    ])
    for (const type of [
      'text/html',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/javascript',
      'application/vnd.foo+xml',
    ])
      expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: [type] } })] })).toEqual([
        { code: 'file_type_not_allowed', field: 'fields.0.rules.accept.0' },
      ])
    // Catch-alls and executables are never accepted, whatever an admin names.
    for (const type of [
      '*/*',
      'application/*',
      'application/octet-stream',
      'application/x-msdownload',
      'application/x-executable',
    ])
      expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: [type] } })] })).toEqual([
        { code: 'file_type_not_allowed', field: 'fields.0.rules.accept.0' },
      ])
    // Only types the sniffer can produce: anything else would refuse every upload.
    for (const type of ['application/msword', 'text/*', 'audio/mpeg', 'text/csv', 'video/*'])
      expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: [type] } })] })).toEqual([
        { code: 'file_type_not_sniffable', field: 'fields.0.rules.accept.0' },
      ])
    for (const type of SNIFFABLE_TYPES)
      expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: [type] } })] })).toEqual([])
    expect(issuesOf({ fields: [field({ type: 'file', rules: { accept: ['pdf', 3] } })] })).toEqual([
      { code: 'invalid_rule', field: 'fields.0.rules.accept.0' },
      { code: 'invalid_rule', field: 'fields.0.rules.accept.1' },
    ])
    expect(
      issuesOf({
        fields: [
          field({
            type: 'file',
            rules: { accept: ['image/png'], maxSize: limits.maxFileSize + 1, maxFiles: 6 },
          }),
        ],
      }),
    ).toEqual([
      { code: 'out_of_range', field: 'fields.0.rules.maxSize' },
      { code: 'out_of_range', field: 'fields.0.rules.maxFiles' },
    ])
    const [only] = checkDefinition(
      {
        fields: [
          field({ type: 'file', rules: { accept: ['IMAGE/PNG', 'image/png', 'text/plain'] } }),
        ],
      },
      limits,
    ).fields
    expect(only?.rules?.accept).toEqual(['image/png', 'text/plain'])
  })

  it('refuses a definition whose largest answers would not fit the stored answers cap', () => {
    const textarea = (n: number) =>
      field({ name: `t${n}`, type: 'textarea', rules: { maxLength: 10_000 } })
    // 6 × 10,000 code points × 4 bytes fits in 256 KB; 7 does not.
    const six = { fields: Array.from({ length: 6 }, (_, n) => textarea(n)) }
    const seven = { fields: Array.from({ length: 7 }, (_, n) => textarea(n)) }
    expect(issuesOf(six)).toEqual([])
    expect(largestAnswersBytes(checkDefinition(six, limits))).toBeLessThanOrEqual(MAX_ANSWERS_BYTES)
    expect(issuesOf(seven)).toEqual([{ code: 'too_large', field: 'fields' }])
    // A file field counts its largest descriptors; a checkbox a handful of bytes.
    expect(
      largestAnswersBytes(
        checkDefinition({ fields: [field({ name: 'ok', type: 'checkbox' })] }, limits),
      ),
    ).toBeLessThan(20)
    expect(
      largestAnswersBytes(
        checkDefinition(
          {
            fields: [
              field({
                name: 'cv',
                type: 'file',
                rules: { accept: ['application/pdf'], maxFiles: 5 },
              }),
            ],
          },
          limits,
        ),
      ),
    ).toBeGreaterThan(5 * 1000)
  })

  it('never throws anything but a FormBuilderError, whatever it is given', () => {
    fc.assert(
      fc.property(fc.anything({ withObjectString: true, withNullPrototype: true }), (value) => {
        try {
          checkDefinition({ fields: [value] }, limits)
          checkDefinition(value, limits)
        } catch (error) {
          expect(isFormBuilderError(error)).toBe(true)
        }
      }),
      { numRuns: 300 },
    )
  })

  it('readDefinition collects issues instead of throwing', () => {
    const issues: never[] = []
    expect(readDefinition({ fields: [] }, limits, issues)?.fields).toEqual([])
    expect(issues).toEqual([])
  })
})

describe('isCalendarDate', () => {
  it('accepts real days only', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true)
    expect(isCalendarDate('2026-02-29')).toBe(false)
    expect(isCalendarDate('2026-13-01')).toBe(false)
    expect(isCalendarDate('0000-01-01')).toBe(false)
    expect(isCalendarDate('2026-01-00')).toBe(false)
    expect(isCalendarDate('2026-1-1')).toBe(false)
  })
})

describe('isPlainObject', () => {
  it('accepts plain and null-prototype objects only', () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(new Date())).toBe(false)
    expect(isPlainObject(null)).toBe(false)
  })
})
