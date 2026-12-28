import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkDefinition, type FormDefinition } from '../src/definition.ts'
import {
  compileForm,
  type FileLike,
  formatBytes,
  normaliseEmail,
  VALIDATOR_VENDOR,
} from '../src/validator.ts'

const limits = { maxFileSize: 10 * 1024 * 1024, honeypot: 'website' }

const definition: FormDefinition = checkDefinition(
  {
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        required: true,
        rules: { minLength: 2, maxLength: 10 },
      },
      { name: 'bio', type: 'textarea', label: 'Bio' },
      { name: 'age', type: 'number', label: 'Age', rules: { min: 0, max: 150, integer: true } },
      { name: 'score', type: 'number', label: 'Score' },
      { name: 'email', type: 'email', label: 'Email' },
      {
        name: 'topic',
        type: 'select',
        label: 'Topic',
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      },
      {
        name: 'tags',
        type: 'multiselect',
        label: 'Tags',
        options: [
          { value: 'x', label: 'X' },
          { value: 'y', label: 'Y' },
          { value: 'z', label: 'Z' },
        ],
        rules: { minItems: 2, maxItems: 2 },
      },
      { name: 'agree', type: 'checkbox', label: 'Agree', required: true },
      { name: 'news', type: 'checkbox', label: 'News' },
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
        rules: { accept: ['application/pdf', 'image/*'], maxSize: 1000, maxFiles: 2 },
      },
    ],
  },
  limits,
)

const validator = compileForm(definition, { extraKeys: ['website'] })

const file = (extra: Partial<FileLike> = {}): FileLike => ({
  size: 10,
  detectedMime: 'application/pdf',
  clientName: 'cv.pdf',
  ...extra,
})

function codes(input: unknown): Record<string, string> {
  const result = validator.check(input)
  if (result.ok) return {}
  return Object.fromEntries(result.issues.map((issue) => [issue.field, issue.code]))
}

const minimal = { name: 'Ada', agree: true }

describe('compileForm', () => {
  it('accepts valid answers and normalises them', () => {
    const result = validator.check({
      name: '  Ada  ',
      bio: 'line one\nline two',
      age: '42',
      score: -0,
      email: 'Ada@Example.COM',
      topic: 'b',
      tags: ['y', 'x'],
      agree: 'on',
      news: 'false',
      day: '2026-06-01',
      cv: [file(), file({ detectedMime: 'image/png' })],
      website: '',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toMatchObject({
      name: 'Ada',
      age: 42,
      score: 0,
      email: 'Ada@example.com',
      tags: ['x', 'y'],
      agree: true,
      news: false,
    })
    expect(Object.is(result.value['score'], -0)).toBe(false)
  })

  it('fills missing optional answers', () => {
    const result = validator.check(minimal)
    expect(result).toMatchObject({
      ok: true,
      value: {
        bio: null,
        age: null,
        email: null,
        topic: null,
        tags: [],
        news: false,
        day: null,
        cv: [],
      },
    })
  })

  it('refuses non-objects, unknown keys and missing required answers', () => {
    expect(codes(null)).toEqual({ '': 'invalid_type' })
    expect(codes([])).toEqual({ '': 'invalid_type' })
    expect(codes({ ...minimal, role: 'admin' })).toEqual({ role: 'unknown_key' })
    expect(codes({})).toEqual({ name: 'required', agree: 'must_accept' })
    expect(codes({ ...minimal, name: '   ' })).toEqual({ name: 'required' })
  })

  it('checks text', () => {
    expect(codes({ ...minimal, name: 'A' })).toEqual({ name: 'too_short' })
    expect(codes({ ...minimal, name: 'x'.repeat(11) })).toEqual({ name: 'too_long' })
    expect(codes({ ...minimal, name: 5 })).toEqual({ name: 'invalid_type' })
    expect(codes({ ...minimal, name: 'a\u0000b' })).toEqual({ name: 'invalid_characters' })
    expect(codes({ ...minimal, name: 'a\nb' })).toEqual({ name: 'invalid_characters' })
    expect(codes({ ...minimal, bio: 'x'.repeat(5001) })).toEqual({ bio: 'too_long' })
    // Far too long: refused before the character scan, whatever it holds.
    expect(codes({ ...minimal, bio: `${'\u0000'.repeat(25_000)}` })).toEqual({ bio: 'too_long' })
    // Decomposed text that NFC brings back under the limit is still accepted.
    const decomposed = 'e\u0301'.repeat(10)
    expect(
      compileForm(
        checkDefinition(
          { fields: [{ name: 'n', type: 'text', label: 'N', rules: { maxLength: 10 } }] },
          limits,
        ),
      ).check({ n: decomposed }).ok,
    ).toBe(true)
  })

  it('keeps markup in answers as plain characters (escaping is the renderer’s job)', () => {
    const result = validator.check({ ...minimal, bio: '<script>alert(1)</script>' })
    expect(result).toMatchObject({ ok: true, value: { bio: '<script>alert(1)</script>' } })
  })

  it('checks numbers', () => {
    expect(codes({ ...minimal, age: 'x' })).toEqual({ age: 'invalid_number' })
    expect(codes({ ...minimal, age: '1e3' })).toEqual({ age: 'invalid_number' })
    expect(codes({ ...minimal, age: 1.5 })).toEqual({ age: 'not_integer' })
    expect(codes({ ...minimal, age: 151 })).toEqual({ age: 'out_of_range' })
    expect(codes({ ...minimal, score: Number.NaN })).toEqual({ score: 'invalid_number' })
    expect(codes({ ...minimal, score: 1e16 })).toEqual({ score: 'invalid_number' })
    expect(codes({ ...minimal, score: true })).toEqual({ score: 'invalid_number' })
    expect(validator.check({ ...minimal, score: '' })).toMatchObject({
      ok: true,
      value: { score: null },
    })
  })

  it('checks emails', () => {
    for (const bad of [
      'ada',
      'a@b',
      '@x.io',
      'a@@x.io',
      'a b@x.io',
      'a@-x.io',
      'a@x.1',
      'a..b@x.io',
      `${'a'.repeat(65)}@x.io`,
    ])
      expect(codes({ ...minimal, email: bad }), bad).toEqual({ email: 'invalid_email' })
  })

  it('checks select and multiselect', () => {
    expect(codes({ ...minimal, topic: 'c' })).toEqual({ topic: 'not_an_option' })
    expect(codes({ ...minimal, topic: ['a'] })).toEqual({ topic: 'invalid_type' })
    expect(codes({ ...minimal, tags: ['x'] })).toEqual({ tags: 'too_few' })
    expect(codes({ ...minimal, tags: ['x', 'y', 'z'] })).toEqual({ tags: 'too_many' })
    expect(codes({ ...minimal, tags: ['x', 'x'] })).toEqual({ tags: 'invalid_type' })
    expect(codes({ ...minimal, tags: ['x', 'q'] })).toEqual({ tags: 'not_an_option' })
    expect(codes({ ...minimal, tags: [1, 2] })).toEqual({ tags: 'invalid_type' })
    expect(codes({ ...minimal, tags: ['x', 'y', 'z', 'x'] })).toEqual({ tags: 'too_many' })
    expect(validator.check({ ...minimal, tags: 'x' })).toMatchObject({ ok: false })
  })

  it('checks checkboxes', () => {
    expect(codes({ ...minimal, agree: false })).toEqual({ agree: 'must_accept' })
    expect(codes({ ...minimal, agree: 'off' })).toEqual({ agree: 'must_accept' })
    expect(codes({ ...minimal, news: 'maybe' })).toEqual({ news: 'invalid_type' })
    expect(validator.check({ ...minimal, news: true })).toMatchObject({
      ok: true,
      value: { news: true },
    })
  })

  it('checks dates', () => {
    expect(codes({ ...minimal, day: '2025-12-31' })).toEqual({ day: 'date_too_early' })
    expect(codes({ ...minimal, day: '2027-01-01' })).toEqual({ day: 'date_too_late' })
    expect(codes({ ...minimal, day: '2026-02-30' })).toEqual({ day: 'invalid_date' })
  })

  it('judges files by their sniffed type, size and count', () => {
    expect(codes({ ...minimal, cv: [file({ size: 0 })] })).toEqual({ 'cv.0': 'file_empty' })
    expect(codes({ ...minimal, cv: [file({ size: 1001 })] })).toEqual({ 'cv.0': 'file_too_large' })
    expect(codes({ ...minimal, cv: [file({ detectedMime: 'application/zip' })] })).toEqual({
      'cv.0': 'file_type_not_allowed',
    })
    expect(codes({ ...minimal, cv: [file({ detectedMime: 'image/svg+xml' })] })).toEqual({
      'cv.0': 'active_content',
    })
    expect(codes({ ...minimal, cv: [file({ detectedMime: 'text/html' })] })).toEqual({
      'cv.0': 'active_content',
    })
    expect(codes({ ...minimal, cv: [file(), file(), file()] })).toEqual({ cv: 'too_many_files' })
    expect(codes({ ...minimal, cv: ['cv.pdf'] })).toEqual({ cv: 'invalid_type' })
    expect(codes({ ...minimal, cv: file() })).toEqual({ cv: 'invalid_type' })
    expect(validator.check({ ...minimal, cv: [] })).toMatchObject({ ok: true, value: { cv: [] } })
  })

  it('reports required multiselect and file answers', () => {
    const strict = compileForm(
      checkDefinition(
        {
          fields: [
            {
              name: 'tags',
              type: 'multiselect',
              label: 'Tags',
              required: true,
              options: [{ value: 'x', label: 'X' }],
            },
            {
              name: 'cv',
              type: 'file',
              label: 'CV',
              required: true,
              rules: { accept: ['application/pdf'] },
            },
          ],
        },
        limits,
      ),
    )
    const result = strict.check({ tags: [], cv: [] })
    expect(result.ok ? [] : result.issues.map((issue) => issue.code)).toEqual([
      'required',
      'required',
    ])
    const missing = strict.check({})
    expect(missing.ok ? [] : missing.issues.map((issue) => issue.code)).toEqual([
      'required',
      'required',
    ])
  })

  it('implements Standard Schema V1', async () => {
    const standard = validator['~standard']
    expect(standard.version).toBe(1)
    expect(standard.vendor).toBe(VALIDATOR_VENDOR)
    expect(await standard.validate(minimal)).toMatchObject({ value: { name: 'Ada' } })
    expect(await standard.validate({})).toMatchObject({
      issues: [{ path: ['name'] }, { path: ['agree'] }],
    })
    expect(validator.fields).toContain('cv')
  })

  it('never throws, whatever it is given', () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...validator.fields, 'website', 'x'), fc.anything()),
        (value) => {
          const result = validator.check(value)
          expect(typeof result.ok).toBe('boolean')
        },
      ),
      { numRuns: 500 },
    )
  })
})

describe('normaliseEmail', () => {
  it('lowercases the domain only and refuses long input fast', () => {
    expect(normaliseEmail('Ada.Lovelace+x@Example.CO.UK')).toBe('Ada.Lovelace+x@example.co.uk')
    const started = performance.now()
    expect(normaliseEmail(`${'a.'.repeat(5000)}@x.io`)).toBeUndefined()
    expect(normaliseEmail(`${'a'.repeat(60)}@${'b-'.repeat(90)}.io`)).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe('formatBytes', () => {
  it('formats sizes', () => {
    expect(formatBytes(500)).toBe('500 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
  })
})
