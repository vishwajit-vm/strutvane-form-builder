import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { answerCell, BOM, csvCell, csvLine } from '../src/csv.ts'
import { diskIsPrivate } from '../src/disks.ts'
import {
  FormBuilderError,
  issue,
  isTenantRequired,
  isUniqueViolation,
  MAX_ISSUES,
} from '../src/errors.ts'
import { crossOrigin } from '../src/http/public.ts'
import {
  ANY_ADDRESS,
  addressAllowed,
  checkChange,
  checkCreate,
  type InputRules,
  settingsOf,
  storedSettings,
} from '../src/input.ts'
import { formTablesIn } from '../src/install/clash.ts'
import { isPublicKey, keyHash, keysMatch, newPublicKey } from '../src/keys.ts'
import { idOf, uuidOf } from '../src/names.ts'
import {
  notifySubmission,
  SUBMITTED_TYPE,
  submittedNotification,
  withinBudget,
} from '../src/notify.ts'
import type { Row } from '../src/orm.ts'
import { keysetPage, MAX_SCAN } from '../src/page.ts'
import { actorIdOf, formGuard, mayForm } from '../src/policy.ts'
import {
  addressBucket,
  countAccepted,
  countAddress,
  countForm,
  countUploadBytes,
  type Limiter,
  takeMail,
} from '../src/ratelimit.ts'
import { formBuilderScreens, formsScreen, submissionsScreen } from '../src/screens.ts'
import {
  DEFAULT_NOTIFY,
  DEFAULT_RATE_LIMIT,
  DEFAULT_VIEW_PERMISSION,
  resolveSettings,
} from '../src/settings.ts'
import { codePoints, hasForbiddenCharacters, plainText } from '../src/text.ts'
import { contentDisposition, fileKeysOf, filesOf, folderOf } from '../src/uploads.ts'

const limits: InputRules = {
  maxFileSize: 10 * 1024 * 1024,
  honeypot: 'website',
  notify: ANY_ADDRESS,
}
const restricted: InputRules = {
  ...limits,
  notify: { restricted: true, allowedDomains: ['example.com'] },
}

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
      uiPath: '/form-builder',
      viewPermission: 'form_builder.view',
      disk: 'local',
      honeypot: 'website',
      retentionDays: null,
      rateLimit: DEFAULT_RATE_LIMIT,
      notify: DEFAULT_NOTIFY,
      maxFileSize: 10 * 1024 * 1024,
      maxBytesPerFormPerHour: 500 * 1024 * 1024,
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
        uploads: { maxFileSize: '1MB', maxBytesPerFormPerHour: '2GB' },
        export: { maxRows: 10 },
        routes: false,
        screens: false,
        uiPath: '/admin/forms',
        permissions: { view: 'forms.view' },
        notify: {
          allowedDomains: ['example.com', 'example.com', 'eu.example.org'],
          anyAddress: false,
          perTenantPerHour: 5,
          perAddressPerHour: 2,
          queue: false,
        },
      }),
    ).toMatchObject({
      path: '/admin/_forms',
      uiPath: '/admin/forms',
      viewPermission: 'forms.view',
      retentionDays: 30,
      maxFileSize: 1024 * 1024,
      maxBytesPerFormPerHour: 2 * 1024 * 1024 * 1024,
      exportMaxRows: 10,
      routes: false,
      notify: {
        allowedDomains: ['example.com', 'eu.example.org'],
        anyAddress: false,
        perTenantPerHour: 5,
        perAddressPerHour: 2,
        queue: false,
      },
    })
    expect(resolveSettings({ notify: { queue: 'redis' } }).notify.queue).toBe('redis')
    expect(DEFAULT_VIEW_PERMISSION).toBe('form_builder.view')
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
      [{ uploads: { maxBytesPerFormPerHour: '1KB' } }, 'uploads.maxBytesPerFormPerHour'],
      [{ uploads: { maxBytesPerFormPerHour: '2TB' } }, 'uploads.maxBytesPerFormPerHour'],
      [{ rateLimit: { mailsPerHour: 2 } }, 'rateLimit.mailsPerHour'],
      [{ uiPath: 'forms' }, 'uiPath'],
      [{ uiPath: '/a/../b' }, 'uiPath'],
      [{ permissions: { view: 'nodot' } }, 'permissions.view'],
      [{ permissions: { edit: 'a.b' } }, 'permissions.edit'],
      [{ notify: { allowedDomains: ['not a domain'] } }, 'notify.allowedDomains'],
      [{ notify: { allowedDomains: ['*.example.com'] } }, 'notify.allowedDomains'],
      [{ notify: { allowedDomains: ['Example.com'] } }, 'notify.allowedDomains'],
      [{ notify: { anyAddress: 'yes' } }, 'notify.anyAddress'],
      [{ notify: { perTenantPerHour: 0 } }, 'notify.perTenantPerHour'],
      [{ notify: { queue: '' } }, 'notify.queue'],
      [{ notify: { queue: true } }, 'notify.queue'],
      [{ notify: { cc: [] } }, 'notify.cc'],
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
        ANY_ADDRESS,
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
      ANY_ADDRESS,
    )
    expect(list.map((item) => item.code)).toEqual(['too_many', 'too_long'])
    // Stored settings are checked strictly: anything a body could not have set is refused.
    expect(storedSettings('garbage')).toBeUndefined()
    expect(storedSettings({ notify: ['nope'] })).toBeUndefined()
    expect(storedSettings({ notify: ['a@b.io'], extra: 1 })).toBeUndefined()
    expect(storedSettings(null)).toBeUndefined()
    expect(storedSettings({ notify: ['a@b.io'], retentionDays: 3 })).toEqual({
      notify: ['a@b.io'],
      successMessage: null,
      retentionDays: 3,
    })
  })

  it('with teams, takes notify addresses only at an allowed domain or its subdomains', () => {
    expect(
      checkCreate(
        { name: 'x', settings: { notify: ['team@example.com', 'ops@eu.example.com'] } },
        restricted,
      ).settings.notify,
    ).toEqual(['team@example.com', 'ops@eu.example.com'])
    const error = failure(() =>
      checkCreate(
        {
          name: 'x',
          settings: {
            notify: ['a@notexample.com', 'b@example.com.evil.io', 'c@gmail.com', 'ok@example.com'],
          },
        },
        restricted,
      ),
    )
    expect(error.issues.map((item) => `${item.field}:${item.code}`)).toEqual([
      'settings.notify.0:notify_domain_not_allowed',
      'settings.notify.1:notify_domain_not_allowed',
      'settings.notify.2:notify_domain_not_allowed',
    ])
    expect(error.issues[0]?.message).not.toContain('example.com')
    expect(
      failure(() => checkChange({ settings: { notify: ['x@gmail.com'] } }, restricted)).issues[0]
        ?.code,
    ).toBe('notify_domain_not_allowed')
    const none = { restricted: true, allowedDomains: [] }
    expect(addressAllowed('a@example.com', none)).toBe(false)
    expect(addressAllowed('a@example.com', ANY_ADDRESS)).toBe(true)
    expect(
      addressAllowed('a@EXAMPLE.com.', { restricted: true, allowedDomains: ['example.com'] }),
    ).toBe(false)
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
        {
          id: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b',
          name: 'x',
          status: 'draft',
          access: 'public',
        },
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
    const form = {
      id: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b',
      name: 'x',
      status: 'draft',
      access: 'public',
    }
    await guard('view', form)
    await guard('view', form)
    await guard('viewSubmissions', form)
    expect(allows).toHaveBeenCalledTimes(2)
  })
})

describe('keysetPage', () => {
  // Ids sort like UUIDv7 strings: a fixed-width, zero-padded number stands in for one.
  const idOfN = (n: number) => `0190a6c2-0000-7000-8000-${String(n).padStart(12, '0')}`
  const rows = (count: number): Row[] =>
    Array.from({ length: count }, (_, index) => ({
      uuid: idOfN(count - index),
      save: async () => 0,
      delete: async () => {},
    }))
  const source = (all: Row[]) => async (before: string | undefined, size: number) =>
    all.filter((row) => before === undefined || String(row['uuid']) < before).slice(0, size)
  const n = (row: Row) => Number(String(row['uuid']).slice(-12))

  it('pages with a cursor and hasMore', async () => {
    const all = rows(7)
    const first = await keysetPage(source(all), async (row) => n(row), 3, undefined)
    expect(first).toEqual({
      data: [7, 6, 5],
      meta: { page: { size: 3, hasMore: true, nextCursor: idOfN(5) } },
    })
    const last = await keysetPage(source(all), async (row) => n(row), 10, idOfN(3))
    expect(last).toEqual({ data: [2, 1], meta: { page: { size: 10, hasMore: false } } })
  })

  it('filters before paging, so hidden rows never show as a short page or a false hasMore', async () => {
    const all = rows(250)
    const even = await keysetPage(
      source(all),
      async (row) => (n(row) % 2 === 0 ? n(row) : undefined),
      5,
      undefined,
    )
    expect(even.data).toEqual([250, 248, 246, 244, 242])
    const tail = await keysetPage(
      source(rows(4)),
      async (row) => (n(row) === 4 ? 4 : undefined),
      1,
      undefined,
    )
    expect(tail).toEqual({ data: [4], meta: { page: { size: 1, hasMore: false } } })
  })

  it('stops after MAX_SCAN rows with a cursor to continue', async () => {
    const all = rows(MAX_SCAN + 50)
    const page = await keysetPage(source(all), async () => undefined, 5, undefined)
    expect(page.data).toEqual([])
    expect(page.meta.page).toEqual({ size: 5, hasMore: true, nextCursor: idOfN(51) })
  })
})

describe('ids and keys', () => {
  it('reads only canonical lowercase uuids', () => {
    const id = '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b'
    expect(uuidOf(id)).toBe(id)
    for (const bad of [id.toUpperCase(), `${id} `, '1', '', `{${id}}`, id.replaceAll('-', '')])
      expect(uuidOf(bad)).toBeUndefined()
  })

  it('stores link keys as a hex hash and compares them in constant time', () => {
    const key = newPublicKey()
    expect(keyHash(key)).toMatch(/^[0-9a-f]{64}$/)
    expect(keysMatch(key, key)).toBe(true)
    expect(keysMatch(key, `${key.slice(0, 21)}x`)).toBe(false)
    expect(keysMatch(key, '')).toBe(false)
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
  const salt = Buffer.alloc(32, 7)
  const limits = {
    perAddress: 2,
    perAddressWindowSeconds: 60,
    perAddressAllForms: 3,
    perAddressAllFormsWindowSeconds: 600,
    perForm: 2,
    perFormWindowSeconds: 60,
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
    const spent = vi.fn()
    await countAccepted(limiter, limits, salt, ':1', spent)
    await countAccepted(limiter, limits, salt, ':1', spent)
    for (let n = 0; n < 3; n += 1)
      await expect(countAccepted(limiter, limits, salt, ':1', spent)).rejects.toMatchObject({
        code: 'form_builder_rate_limited',
      })
    // Reported once per window, not once per refusal.
    expect(spent).toHaveBeenCalledTimes(1)
  })

  it('keys counters with the secret, so another key gives other buckets', async () => {
    const a = memoryLimiter()
    const b = memoryLimiter()
    await countAddress(a, limits, salt, '198.51.100.7')
    await countAddress(b, limits, Buffer.alloc(32, 8), '198.51.100.7')
    expect(a.keys[0]).not.toBe(b.keys[0])
    expect(a.keys[0]).toMatch(/^form-builder:a:[A-Za-z0-9_-]{43}$/)
  })

  it('budgets upload bytes per form and hour', async () => {
    const limiter = memoryLimiter()
    const counted: number[] = []
    const byAmount: Limiter = {
      async hit(key, decay, amount = 1) {
        counted.push(amount)
        return limiter.hit(key, decay, amount)
      },
      availableIn: limiter.availableIn,
    }
    // The memory limiter counts hits; this one counts bytes.
    let total = 0
    const bytes: Limiter = {
      async hit(_key, _decay, amount = 1) {
        total += amount
        return total
      },
      availableIn: async () => 10,
    }
    await countUploadBytes(byAmount, 100, salt, ':1', 0)
    expect(counted).toEqual([])
    await countUploadBytes(bytes, 100, salt, ':1', 60)
    await countUploadBytes(bytes, 100, salt, ':1', 40)
    await expect(countUploadBytes(bytes, 100, salt, ':1', 1)).rejects.toMatchObject({
      code: 'form_builder_rate_limited',
    })
  })

  it('budgets mail per team and per inbox, counting both every time', async () => {
    const limiter = memoryLimiter()
    const notify = { ...DEFAULT_NOTIFY, perTenantPerHour: 3, perAddressPerHour: 2 }
    expect(await takeMail(limiter, notify, salt, 'a', 'x@example.com')).toBe(true)
    expect(await takeMail(limiter, notify, salt, 'a', 'X@example.com')).toBe(true)
    expect(await takeMail(limiter, notify, salt, 'a', 'x@example.com')).toBe(false)
    expect(await takeMail(limiter, notify, salt, 'a', 'y@example.com')).toBe(false)
    expect(await takeMail(limiter, notify, salt, 'b', 'z@example.com')).toBe(true)
    // Another team's spent budget for an inbox is not this team's.
    expect(await takeMail(limiter, notify, salt, 'b', 'x@example.com')).toBe(true)
    // The app-wide backstop: one inbox mailed through many teams.
    const backstop = memoryLimiter()
    const one = { ...notify, perTenantPerHour: 100, perAddressPerHour: 1 }
    for (let n = 0; n < 10; n += 1)
      expect(await takeMail(backstop, one, salt, `team-${n}`, 'shared@example.com')).toBe(true)
    expect(await takeMail(backstop, one, salt, 'team-10', 'shared@example.com')).toBe(false)
    expect(limiter.keys.some((key) => key.includes('example.com'))).toBe(false)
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
    expect(formsScreen('/api/_forms', '/form-builder').list.endpoint).toBe('/api/_forms')
    expect(submissionsScreen('/x/_f', '/f').detail?.endpoint).toBe('/x/_f/submissions/{id}')
    const json = JSON.stringify([
      formsScreen('/api/_forms', '/form-builder'),
      submissionsScreen('/api/_forms', '/form-builder'),
    ])
    for (const label of json.matchAll(/"label":\{"key":"([^"]+)"\}/g))
      expect(label[1]).toMatch(/^form-builder\./)
  })

  it('registers both, visible only on viewAny', async () => {
    const allows = vi.fn(async () => true)
    const options = {
      path: '/api/_forms',
      uiPath: '/form-builder',
      permission: 'form_builder.view',
      tenancy: true,
    } as const
    const registrations = formBuilderScreens(options, () => ({ allows }) as never)
    expect(registrations.map((item) => [item.audience, item.permission])).toEqual([
      ['tenant', 'form_builder.view'],
      ['tenant', 'form_builder.view'],
    ])
    expect(registrations.map((item) => item.screen.path)).toEqual([
      '/form-builder',
      '/form-builder/submissions',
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
    const own = formBuilderScreens(
      { ...options, uiPath: '/admin/forms', permission: 'crm.forms', tenancy: false },
      () => ({ allows }) as never,
    )
    expect(own[0]).toMatchObject({ audience: 'any', permission: 'crm.forms' })
    expect(own[1]?.screen.path).toBe('/admin/forms/submissions')
  })
})

describe('notifySubmission', () => {
  const data = { form: 'Contact', submission: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b' }
  const manager = (calls: unknown[]) => ({
    route: (channel: string, address: string) => ({ channel, address }),
    send: async (notifiable: { address: string }) => {
      calls.push(['send', notifiable.address])
      if (notifiable.address === 'bad@example.com') throw new Error('queue down')
    },
    sendNow: async (notifiable: { address: string }) => {
      calls.push(['now', notifiable.address])
      if (notifiable.address === 'bad@example.com') throw new Error('smtp down')
      return {}
    },
  })

  it('sends one mail per address, queued or now, and counts failures without throwing', async () => {
    const notification = submittedNotification('default')
    for (const queued of [true, false]) {
      const calls: unknown[] = []
      const failed = await notifySubmission(
        manager(calls) as never,
        notification,
        ['a@example.com', 'bad@example.com'],
        data,
        queued,
      )
      expect(failed).toBe(1)
      expect(calls).toEqual([
        [queued ? 'send' : 'now', 'a@example.com'],
        [queued ? 'send' : 'now', 'bad@example.com'],
      ])
    }
  })

  it('builds one class per delivery setting, with a catalog subject and no answers', () => {
    expect(submittedNotification('default')).toBe(submittedNotification('default'))
    expect(submittedNotification(false)).not.toBe(submittedNotification('default'))
    expect(submittedNotification(false).queue).toBe(false)
    expect(submittedNotification('default').queue).toEqual({})
    expect(submittedNotification('redis').queue).toEqual({ connection: 'redis' })
    expect(submittedNotification('default').type).toBe(SUBMITTED_TYPE)
  })

  it('gives up waiting after the budget, and passes a result through', async () => {
    expect(await withinBudget(async () => 7, 1000)).toBe(7)
    expect(await withinBudget(() => new Promise(() => {}), 5)).toBe('timeout')
  })
})

describe('diskIsPrivate', () => {
  const storage = {} as never
  const facts = (disks: Record<string, unknown>) => ({
    basePath: process.cwd(),
    filesystems: { disks },
  })

  it('takes only declared local or memory disks with no url, not public and not served', () => {
    expect(
      diskIsPrivate(storage, 'local', { basePath: process.cwd(), filesystems: undefined }),
    ).toBe(true)
    expect(diskIsPrivate(storage, 'mem', facts({ mem: { driver: 'memory' } }))).toBe(true)
    expect(diskIsPrivate(storage, 'cloud', facts({ cloud: { driver: 's3' } }))).toBe(false)
    expect(diskIsPrivate(storage, 'gone', facts({}))).toBe(false)
    expect(diskIsPrivate(storage, 'toString', facts({}))).toBe(false)
    expect(
      diskIsPrivate(storage, 'x', facts({ x: { driver: 'local', root: 'public/files' } })),
    ).toBe(false)
  })

  it('asks the storage manager first when it can say', () => {
    const says = (answer: unknown) => ({ isPrivate: () => answer }) as never
    expect(diskIsPrivate(says(true), 'any', facts({}))).toBe(true)
    expect(diskIsPrivate(says('yes'), 'local', facts({ local: { driver: 'local' } }))).toBe(false)
  })
})

describe('folders, origins and clash patterns', () => {
  it('names a form folder only from a canonical uuid', () => {
    const id = '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b'
    expect(folderOf(id)).toBe(`form-builder/${id}`)
    for (const bad of ['', 'null', 'undefined', '..', `${id}/..`, id.toUpperCase()])
      expect(() => folderOf(bad), bad).toThrow(
        expect.objectContaining({ code: 'form_builder_unavailable' }),
      )
  })

  it('trusts the request’s own origin and APP_URL’s, nothing else', () => {
    const ctx = (headers: Record<string, string>, secure = false) =>
      ({
        request: new Request('http://internal:3000/x', { headers }),
        url: new URL('http://internal:3000/x'),
        state: { secure },
      }) as never
    const app = ['https://forms.example.com']
    expect(crossOrigin(ctx({ host: 'internal:3000', origin: 'http://internal:3000' }))).toBe(false)
    expect(crossOrigin(ctx({ host: 'internal:3000', origin: 'https://forms.example.com' }))).toBe(
      true,
    )
    expect(
      crossOrigin(ctx({ host: 'internal:3000', origin: 'https://forms.example.com' }), app),
    ).toBe(false)
    expect(crossOrigin(ctx({ origin: 'https://forms.example.com.evil.io' }), app)).toBe(true)
    expect(crossOrigin(ctx({ origin: 'null' }), app)).toBe(true)
    expect(crossOrigin(ctx({ 'sec-fetch-site': 'cross-site' }), app)).toBe(true)
    expect(crossOrigin(ctx({}), app)).toBe(false)
  })

  it('finds createTable calls too', () => {
    expect(formTablesIn("schema.createTable('form_builder_submissions', () => {})")).toEqual([
      'form_builder_submissions',
    ])
  })
})
