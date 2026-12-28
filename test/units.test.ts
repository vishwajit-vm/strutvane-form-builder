import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { answerCell, BOM, csvCell, csvLine } from '../src/csv.ts'
import {
  FormBuilderError,
  issue,
  isTenantRequired,
  isUniqueViolation,
  MAX_ISSUES,
} from '../src/errors.ts'
import { checkChange, checkCreate, settingsOf, storedSettings } from '../src/input.ts'
import { isPublicKey, newPublicKey } from '../src/keys.ts'
import { idOf } from '../src/names.ts'
import { notifySubmission } from '../src/notify.ts'
import type { Row } from '../src/orm.ts'
import { keysetPage, MAX_SCAN } from '../src/page.ts'
import { actorIdOf, formGuard, mayForm } from '../src/policy.ts'
import {
  addressBucket,
  countAccepted,
  countAddress,
  countForm,
  type Limiter,
  saltOf,
  takeMail,
} from '../src/ratelimit.ts'
import { formBuilderScreens, formsScreen, submissionsScreen } from '../src/screens.ts'
import { DEFAULT_RATE_LIMIT, resolveSettings } from '../src/settings.ts'
import { codePoints, hasForbiddenCharacters, plainText } from '../src/text.ts'
import { contentDisposition, fileKeysOf, filesOf } from '../src/uploads.ts'

const limits = { maxFileSize: 10 * 1024 * 1024, honeypot: 'website' }

function failure(work: () => unknown): FormBuilderError {
  try {
    work()
  } catch (error) {
    if (error instanceof FormBuilderError) return error
    throw error
  }
  throw new Error('expected a FormBuilderError')
}

describe('resolveSettings', () => {
  it('fills every default', () => {
    expect(resolveSettings(undefined)).toEqual({
      path: '/api/_forms',
      disk: 'local',
      honeypot: 'website',
      retentionDays: null,
      rateLimit: DEFAULT_RATE_LIMIT,
      maxFileSize: 10 * 1024 * 1024,
      exportMaxRows: 50_000,
      routes: true,
      screens: true,
    })
  })

  it('reads every setting', () => {
    expect(
      resolveSettings({
        path: '/admin/_forms',
        disk: 'private',
        honeypot: 'homepage',
        retentionDays: 30,
        rateLimit: {
          perAddress: 2,
          perAddressWindowSeconds: 60,
          perForm: 5,
          perFormWindowSeconds: 120,
        },
        uploads: { maxFileSize: '1MB' },
        export: { maxRows: 10 },
        routes: false,
        screens: false,
      }),
    ).toMatchObject({
      path: '/admin/_forms',
      retentionDays: 30,
      maxFileSize: 1024 * 1024,
      exportMaxRows: 10,
      routes: false,
    })
    expect(
      resolveSettings({ uploads: { maxFileSize: 2048 }, retentionDays: null }).maxFileSize,
    ).toBe(2048)
  })

  it('refuses every wrong value, naming it', () => {
    const cases: [unknown, string][] = [
      ['x', '(root)'],
      [{ ratelimit: {} }, 'ratelimit'],
      [{ path: 'api' }, 'path'],
      [{ path: '/api/forms' }, 'last segment'],
      [{ disk: '../x' }, 'disk'],
      [{ honeypot: 'Web Site' }, 'honeypot'],
      [{ honeypot: '__proto__' }, 'honeypot'],
      [{ retentionDays: 0 }, 'retentionDays'],
      [{ rateLimit: { perAddress: 0 } }, 'rateLimit.perAddress'],
      [{ rateLimit: { burst: 1 } }, 'rateLimit.burst'],
      [{ rateLimit: [] }, 'rateLimit'],
      [{ uploads: { maxFileSize: '26MB' } }, 'uploads.maxFileSize'],
      [{ uploads: { maxFileSize: 'huge' } }, 'uploads.maxFileSize'],
      [{ uploads: { maxFileSize: true } }, 'uploads.maxFileSize'],
      [{ export: { maxRows: 1.5 } }, 'export.maxRows'],
      [{ routes: 'yes' }, 'routes'],
    ]
    for (const [input, name] of cases) {
      const error = failure(() => resolveSettings(input))
      expect(error.code).toBe('form_builder_invalid_config')
      expect(error.message).toContain(name)
    }
  })
})

describe('checkCreate / checkChange', () => {
  it('creates members-only forms unless told otherwise', () => {
    expect(checkCreate({ name: ' Contact ' }, limits)).toMatchObject({
      name: 'Contact',
      access: 'members',
      draft: { fields: [] },
      settings: { notify: [], successMessage: null, retentionDays: null },
    })
  })

  it('never lets a body set columns the service owns', () => {
    const error = failure(() =>
      checkCreate(
        JSON.parse(
          '{"name":"x","tenant_id":"other","public_key":"k","current_version":9,"__proto__":{"admin":true}}',
        ),
        limits,
      ),
    )
    expect(error.issues.map((item) => item.field)).toEqual([
      'tenant_id',
      'public_key',
      'current_version',
      '__proto__',
    ])
    // A body whose prototype isn't Object's is not a plain object: refused as a whole.
    expect(failure(() => checkCreate(Object.create({ name: 'x' }), limits)).issues[0]?.code).toBe(
      'invalid_type',
    )
  })

  it('reports every issue at once', () => {
    const error = failure(() =>
      checkCreate(
        {
          name: '',
          access: 'everyone',
          fields: 'x',
          settings: { notify: ['nope'], retentionDays: 0, successMessage: 3 },
        },
        limits,
      ),
    )
    expect(error.issues.map((item) => `${item.field}:${item.code}`)).toEqual([
      'name:required',
      'access:invalid_type',
      'fields:invalid_type',
      'settings.notify.0:invalid_email',
      'settings.successMessage:invalid_type',
      'settings.retentionDays:out_of_range',
    ])
    expect(failure(() => checkCreate(null, limits)).issues[0]?.code).toBe('invalid_type')
  })

  it('checks changes', () => {
    expect(checkChange({ status: 'closed', name: 'New' }, limits)).toEqual({
      status: 'closed',
      name: 'New',
    })
    expect(checkChange({ fields: [], access: 'public', settings: {} }, limits)).toMatchObject({
      access: 'public',
      draft: { fields: [] },
    })
    expect(failure(() => checkChange({}, limits)).issues[0]?.code).toBe('nothing_to_change')
    expect(failure(() => checkChange({ status: 'draft' }, limits)).issues[0]?.code).toBe(
      'invalid_status',
    )
    expect(failure(() => checkChange({ public_key: 'x' }, limits)).issues[0]?.code).toBe(
      'unknown_key',
    )
  })

  it('normalises settings and reads stored ones leniently', () => {
    const issues: never[] = []
    expect(
      settingsOf(
        { notify: ['A@Example.com', 'a@example.com'], successMessage: '  ', retentionDays: 7 },
        issues,
      ),
    ).toEqual({
      notify: ['A@example.com', 'a@example.com'],
      successMessage: null,
      retentionDays: 7,
    })
    const list: { code: string }[] = []
    settingsOf(
      { notify: Array.from({ length: 11 }, () => 'a@b.io'), successMessage: 'x'.repeat(501) },
      list as never[],
    )
    expect(list.map((item) => item.code)).toEqual(['too_many', 'too_long'])
    expect(storedSettings('garbage')).toEqual({
      notify: [],
      successMessage: null,
      retentionDays: null,
    })
    expect(storedSettings(null).notify).toEqual([])
  })
})

describe('csv', () => {
  it('neutralises formulas and quotes per RFC 4180', () => {
    expect(csvCell('=1+1')).toBe("'=1+1")
    expect(csvCell('+1')).toBe("'+1")
    expect(csvCell('-1')).toBe("'-1")
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(csvCell('\t=1')).toBe("'\t=1")
    expect(csvCell('\r=1')).toBe(`"'\r=1"`)
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`)
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"')
    expect(csvCell(' padded ')).toBe('" padded "')
    expect(csvCell(-3)).toBe('-3')
    expect(csvCell(Number.NaN)).toBe('')
    expect(csvCell(true)).toBe('true')
    expect(csvCell(null)).toBe('')
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"')
    expect(csvLine(['id', 'x'])).toBe('id,x\r\n')
    expect(BOM).toBe('\ufeff')
  })

  it('never lets a text cell start with a formula character', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (text) => {
        const cell = csvCell(text)
        const inner = cell.startsWith('"') ? cell.slice(1) : cell
        expect(/^[=+\-@\t\r]/.test(inner)).toBe(false)
        if (cell.startsWith('"')) expect(cell.endsWith('"')).toBe(true)
      }),
      { numRuns: 1000 },
    )
  })

  it('turns answers into cells', () => {
    expect(answerCell(['a', 'b'])).toBe('a; b')
    expect(answerCell([{ name: 'cv.pdf', key: 'form-builder/1/x.pdf' }])).toBe('cv.pdf')
    expect(answerCell(3)).toBe(3)
  })
})

describe('uploads helpers', () => {
  it('builds a safe Content-Disposition', () => {
    expect(contentDisposition('résumé.pdf')).toBe(
      `attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
    )
    expect(contentDisposition('a"b\\c/d\r\ne.txt')).toBe(
      `attachment; filename="abcde.txt"; filename*=UTF-8''abcde.txt`,
    )
    expect(contentDisposition('')).toBe(`attachment; filename="file"; filename*=UTF-8''file`)
    expect(contentDisposition("it's (1)*.txt")).toContain(
      "filename*=UTF-8''it%27s%20%281%29%2A.txt",
    )
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (name) => {
        const value = contentDisposition(name)
        expect(/[\r\n]/.test(value)).toBe(false)
        expect(value.startsWith('attachment; filename="')).toBe(true)
      }),
      { numRuns: 500 },
    )
  })

  it('reads stored descriptors leniently and never trusts odd keys', () => {
    const good = {
      key: 'form-builder/1/a.pdf',
      name: 'a.pdf',
      size: 1,
      type: 'application/pdf',
      sha256: 'x',
    }
    expect(
      filesOf([
        good,
        { ...good, key: '../etc/passwd' },
        { ...good, key: 'form-builder/../x' },
        'x',
        { key: 1 },
      ]),
    ).toEqual([good])
    expect(filesOf('x')).toEqual([])
    expect(fileKeysOf({ cv: [good], name: 'Ada' })).toEqual(['form-builder/1/a.pdf'])
    expect(fileKeysOf(null)).toEqual([])
  })
})

describe('small pieces', () => {
  it('makes unguessable keys', () => {
    const keys = new Set(Array.from({ length: 200 }, newPublicKey))
    expect(keys.size).toBe(200)
    for (const key of keys) expect(isPublicKey(key)).toBe(true)
    expect(isPublicKey('short')).toBe(false)
    expect(isPublicKey(`${'a'.repeat(21)}/`)).toBe(false)
  })

  it('parses ids strictly', () => {
    expect(idOf('12')).toBe(12)
    expect(idOf(7)).toBe(7)
    for (const bad of ['0', '012', '-1', '1.5', '1e3', ' 1', '9'.repeat(16), ''])
      expect(idOf(bad)).toBeUndefined()
  })

  it('checks plain text', () => {
    expect(plainText('  ok ', 5)).toEqual({ ok: true, value: 'ok' })
    expect(plainText('e\u0301', 1)).toEqual({ ok: true, value: 'é' })
    expect(plainText('', 5, { optional: true })).toEqual({ ok: true, value: '' })
    expect(plainText('\ud800', 5)).toEqual({ ok: false, code: 'invalid_characters' })
    expect(plainText('a\tb', 5)).toEqual({ ok: false, code: 'invalid_characters' })
    expect(plainText('a\tb', 5, { multiline: true })).toEqual({ ok: true, value: 'a\tb' })
    expect(hasForbiddenCharacters('a\u200db')).toBe(false)
    expect(hasForbiddenCharacters('a\u200bb')).toBe(true)
    expect(hasForbiddenCharacters('\ue000')).toBe(true)
    expect(codePoints('😀a')).toBe(2)
  })

  it('builds issues from the catalog and caps them', () => {
    expect(issue(['a', 0], 'too_long', { max: 3 }, 'label')).toEqual({
      path: ['a', 0],
      field: 'a.0',
      code: 'too_long',
      params: { max: 3 },
      message: 'The label may have at most 3 characters.',
    })
    expect(issue([], 'mystery').message).toBe('The value is invalid.')
    const many = Array.from({ length: MAX_ISSUES + 5 }, () => issue([], 'required'))
    expect(
      new FormBuilderError('form_builder_validation_failed', { issues: many }).issues,
    ).toHaveLength(MAX_ISSUES)
  })

  it('recognises tenant and unique errors by name and code', () => {
    expect(isTenantRequired(Object.assign(new Error('x'), { name: 'TenantRequiredError' }))).toBe(
      true,
    )
    expect(isTenantRequired(Object.assign(new Error('x'), { code: 'tenant_required' }))).toBe(true)
    expect(isTenantRequired('x')).toBe(false)
    for (const code of ['unique_violation', '23505', 'SQLITE_CONSTRAINT_UNIQUE', 'ER_DUP_ENTRY'])
      expect(isUniqueViolation(Object.assign(new Error('x'), { code }))).toBe(true)
    expect(isUniqueViolation(Object.assign(new Error('x'), { name: 'UniqueViolationError' }))).toBe(
      true,
    )
    expect(isUniqueViolation(new Error('x'))).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
  })

  it('reads actor ids', () => {
    expect(actorIdOf({ id: 7 })).toBe('7')
    expect(actorIdOf({ id: 'x'.repeat(80) })).toHaveLength(64)
    expect(actorIdOf({})).toBeNull()
    expect(actorIdOf(null)).toBeNull()
  })
})

describe('mayForm', () => {
  const registry = (answer: () => unknown) =>
    ({ allows: async () => answer() }) as unknown as Parameters<typeof mayForm>[0]

  it('allows only on a literal true', async () => {
    expect(
      await mayForm(
        registry(() => true),
        'view',
        null,
        { id: 1, name: 'x', status: 'draft', access: 'public' },
      ),
    ).toBe(true)
    for (const answer of [false, 'true', 1, {}, undefined])
      expect(
        await mayForm(
          registry(() => answer),
          'viewAny',
          null,
        ),
      ).toBe(false)
    expect(
      await mayForm(
        registry(() => {
          throw new Error('policy bug')
        }),
        'viewAny',
        null,
      ),
    ).toBe(false)
  })

  it('asks once per form and ability', async () => {
    const allows = vi.fn(async () => true)
    const guard = formGuard({ allows } as unknown as Parameters<typeof formGuard>[0], null)
    const form = { id: 1, name: 'x', status: 'draft', access: 'public' }
    await guard('view', form)
    await guard('view', form)
    await guard('viewSubmissions', form)
    expect(allows).toHaveBeenCalledTimes(2)
  })
})

describe('keysetPage', () => {
  const rows = (count: number): Row[] =>
    Array.from({ length: count }, (_, index) => ({
      id: count - index,
      save: async () => 0,
      delete: async () => {},
    }))
  const source = (all: Row[]) => async (before: number | undefined, size: number) =>
    all.filter((row) => before === undefined || Number(row['id']) < before).slice(0, size)

  it('pages with a cursor and hasMore', async () => {
    const all = rows(7)
    const first = await keysetPage(source(all), async (row) => Number(row['id']), 3, undefined)
    expect(first).toEqual({
      data: [7, 6, 5],
      meta: { page: { size: 3, hasMore: true, nextCursor: '5' } },
    })
    const last = await keysetPage(source(all), async (row) => Number(row['id']), 10, 3)
    expect(last).toEqual({ data: [2, 1], meta: { page: { size: 10, hasMore: false } } })
  })

  it('filters before paging, so hidden rows never show as a short page or a false hasMore', async () => {
    const all = rows(250)
    const even = await keysetPage(
      source(all),
      async (row) => (Number(row['id']) % 2 === 0 ? Number(row['id']) : undefined),
      5,
      undefined,
    )
    expect(even.data).toEqual([250, 248, 246, 244, 242])
    const tail = await keysetPage(
      source(rows(4)),
      async (row) => (Number(row['id']) === 4 ? 4 : undefined),
      1,
      undefined,
    )
    expect(tail).toEqual({ data: [4], meta: { page: { size: 1, hasMore: false } } })
  })

  it('stops after MAX_SCAN rows with a cursor to continue', async () => {
    const all = rows(MAX_SCAN + 50)
    const page = await keysetPage(source(all), async () => undefined, 5, undefined)
    expect(page.data).toEqual([])
    expect(page.meta.page).toEqual({ size: 5, hasMore: true, nextCursor: String(51) })
  })
})

describe('rate limits', () => {
  function memoryLimiter(): Limiter & { readonly keys: string[] } {
    const counts = new Map<string, number>()
    const keys: string[] = []
    return {
      keys,
      async hit(key) {
        keys.push(key)
        const next = (counts.get(key) ?? 0) + 1
        counts.set(key, next)
        return next
      },
      async availableIn() {
        return 42.2
      },
    }
  }
  const salt = saltOf('derived-secret')
  const limits = {
    perAddress: 2,
    perAddressWindowSeconds: 60,
    perAddressAllForms: 3,
    perForm: 2,
    perFormWindowSeconds: 60,
    mailsPerHour: 2,
  }

  it('counts an address on any link, without the link in the key', async () => {
    const limiter = memoryLimiter()
    for (let n = 0; n < 3; n += 1) await countAddress(limiter, limits, salt, '198.51.100.7')
    await expect(countAddress(limiter, limits, salt, '198.51.100.7')).rejects.toMatchObject({
      code: 'form_builder_rate_limited',
      retryAfter: 43,
    })
    await countAddress(limiter, limits, salt, '198.51.100.8')
    expect(new Set(limiter.keys).size).toBe(2)
    expect(limiter.keys.some((key) => key.includes('198.51.100'))).toBe(false)
  })

  it('counts an address per form, and accepted answers per form', async () => {
    const limiter = memoryLimiter()
    await countForm(limiter, limits, salt, '198.51.100.7', ':1')
    await countForm(limiter, limits, salt, '198.51.100.7', ':1')
    await expect(countForm(limiter, limits, salt, '198.51.100.7', ':1')).rejects.toMatchObject({
      code: 'form_builder_rate_limited',
    })
    await countForm(limiter, limits, salt, '198.51.100.7', ':2')
    await countAccepted(limiter, limits, salt, ':1')
    await countAccepted(limiter, limits, salt, ':1')
    await expect(countAccepted(limiter, limits, salt, ':1')).rejects.toMatchObject({
      code: 'form_builder_rate_limited',
    })
  })

  it('budgets mail per owner', async () => {
    const limiter = memoryLimiter()
    expect(await takeMail(limiter, limits, salt, 'a')).toBe(true)
    expect(await takeMail(limiter, limits, salt, 'a')).toBe(true)
    expect(await takeMail(limiter, limits, salt, 'a')).toBe(false)
    expect(await takeMail(limiter, limits, salt, 'b')).toBe(true)
  })

  it('groups IPv6 by /64 and maps IPv4-mapped addresses to IPv4', () => {
    expect(addressBucket('198.51.100.7')).toBe('198.51.100.7')
    expect(addressBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64')
    expect(addressBucket('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(addressBucket('2001:DB8:1:2:ffff::')).toBe('2001:db8:1:2::/64')
    expect(addressBucket('[2001:db8:1:2::9]')).toBe('2001:db8:1:2::/64')
    expect(addressBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(addressBucket('2001:db8::')).toBe('2001:db8:0:0::/64')
    expect(addressBucket('::')).toBe('0:0:0:0::/64')
    expect(addressBucket('::ffff:198.51.100.7')).toBe('198.51.100.7')
    expect(addressBucket('::ffff:c633:6407')).toBe('198.51.100.7')
    expect(addressBucket('64:ff9b::198.51.100.7')).toBe('64:ff9b:0:0::/64')
    expect(addressBucket('unknown')).toBe('unknown')
    expect(addressBucket('not:an:ip')).toBe('not:an:ip')
    expect(saltOf('a')).not.toBe(saltOf('b'))
  })

  it('never throws on any address, and buckets every address of one /64 together', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(typeof addressBucket(text)).toBe('string')
      }),
      { numRuns: 500 },
    )
    fc.assert(
      fc.property(fc.ipV6(), (address) => {
        const bucket = addressBucket(address)
        expect(bucket.endsWith('::/64') || /^\d+\.\d+\.\d+\.\d+$/.test(bucket)).toBe(true)
      }),
      { numRuns: 500 },
    )
  })
})

describe('screens', () => {
  it('describes both screens with catalog keys and the API paths', () => {
    expect(formsScreen('/api/_forms').list.endpoint).toBe('/api/_forms')
    expect(submissionsScreen('/x/_f').detail?.endpoint).toBe('/x/_f/submissions/{id}')
    const json = JSON.stringify([formsScreen('/api/_forms'), submissionsScreen('/api/_forms')])
    for (const label of json.matchAll(/"label":\{"key":"([^"]+)"\}/g))
      expect(label[1]).toMatch(/^form-builder\./)
  })

  it('registers both, visible only on viewAny', async () => {
    const allows = vi.fn(async () => true)
    const registrations = formBuilderScreens('/api/_forms', () => ({ allows }) as never, true)
    expect(registrations.map((item) => [item.audience, item.permission])).toEqual([
      ['tenant', 'form-builder.manage'],
      ['tenant', 'form-builder.manage'],
    ])
    const visible = registrations[0]?.visible
    expect(
      await visible?.({
        actor: null,
        tenant: undefined,
        request: new Request('http://x'),
      } as never),
    ).toBe(true)
    expect(allows).toHaveBeenCalledWith({ name: 'FormBuilder' }, 'viewAny', null)
    expect(formBuilderScreens('/api/_forms', () => ({ allows }) as never, false)[0]?.audience).toBe(
      'any',
    )
  })
})

describe('notifySubmission', () => {
  it('sends one mail per address and counts failures without throwing', async () => {
    const routes: unknown[] = []
    const manager = {
      route: (channel: string, address: string) => ({ channel, address }),
      sendNow: async (notifiable: { address: string }) => {
        routes.push(notifiable)
        if (notifiable.address === 'bad@example.com') throw new Error('smtp down')
        return {}
      },
    }
    const failed = await notifySubmission(
      manager as never,
      ['a@example.com', 'bad@example.com'],
      'Contact',
      3,
    )
    expect(failed).toBe(1)
    expect(routes).toEqual([
      { channel: 'mail', address: 'a@example.com' },
      { channel: 'mail', address: 'bad@example.com' },
    ])
  })
})
