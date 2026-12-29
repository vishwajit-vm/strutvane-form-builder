/**
 * The public routes against a real booted app: enumeration, members forms, honeypot, rate limits,
 * validation, uploads and notifications.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { NotificationManagerToken, StorageManagerToken } from '@strutvane/framework'
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { submittedNotification } from '../src/notify.ts'
import { actor, type FormsApp, formsApp } from './helpers/app.ts'

const admin = actor('admin-1', ['admin'])
const member = actor('member-1', ['member'])
const stranger = actor('stranger-1', [])
const FormSubmitted = submittedNotification('default')

const PDF = new TextEncoder().encode(
  '%PDF-1.4\n%âãÏÓ\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n',
)
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0,
])
const HTML = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>')

async function form(t: FormsApp, body: Record<string, unknown>, publish = true) {
  const created = await t.json('POST', '/api/_forms', {
    actor: admin,
    body: { name: 'Contact', access: 'public', ...body },
  })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  const data = created.body['data'] as { id: string; publicKey: string }
  if (publish)
    expect((await t.json('POST', `/api/_forms/${data.id}/publish`, { actor: admin })).status).toBe(
      200,
    )
  return data
}

const EMAIL = [{ name: 'email', type: 'email', label: 'Email', required: true }]

describe.each(['sqlite', 'pglite'] as const)('public API (%s)', (engine) => {
  it('serves the published definition, never the draft or the settings', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: EMAIL,
      settings: { notify: ['team@example.com'], successMessage: 'Thanks!', retentionDays: 9 },
    })
    await t.json('PATCH', `/api/_forms/${f.id}`, {
      actor: admin,
      body: { fields: [...EMAIL, { name: 'draft_only', type: 'text', label: 'D' }] },
    })
    const shown = await t.json('GET', `/api/_forms/public/${f.publicKey}`)
    expect(shown.status).toBe(200)
    expect(shown.body).toEqual({
      data: {
        name: 'Contact',
        version: 1,
        fields: [
          {
            name: 'email',
            type: 'email',
            label: 'Email',
            required: true,
            rules: { maxLength: 254 },
          },
        ],
        honeypot: 'website',
        successMessage: 'Thanks!',
        multipart: false,
      },
    })
    expect(JSON.stringify(shown.body)).not.toContain('team@example.com')
    expect(shown.headers.get('cache-control')).toBe('no-store')
    expect(shown.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await t.json('GET', `/api/_forms/public/${f.publicKey}?debug=1`)).status).toBe(400)
  })

  it('answers the same 404 for unknown, malformed and draft links, and 409 for closed forms', async () => {
    const t = await formsApp({ engine })
    const draft = await form(t, { fields: EMAIL }, false)
    const closed = await form(t, { fields: EMAIL })
    await t.json('PATCH', `/api/_forms/${closed.id}`, { actor: admin, body: { status: 'closed' } })
    const unknown = await t.json('GET', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA')
    expect(unknown.status).toBe(404)
    for (const key of ['short', `${draft.publicKey}x`, draft.publicKey, '..%2F..%2Fetc'])
      for (const method of ['GET', 'POST'] as const) {
        const response = await t.json(
          method,
          `/api/_forms/public/${key}`,
          method === 'POST' ? { body: { email: 'a@b.io' } } : {},
        )
        expect(response.status, `${method} ${key}`).toBe(404)
        expect(response.body).toEqual(unknown.body)
      }
    expect((await t.json('GET', `/api/_forms/public/${closed.publicKey}`)).body['code']).toBe(
      'form_builder_closed',
    )
    expect(
      (
        await t.json('POST', `/api/_forms/public/${closed.publicKey}`, {
          body: { email: 'a@b.io' },
        })
      ).status,
    ).toBe(409)
  })

  it('lets only allowed members answer a members form; everyone else gets the same 404', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { access: 'members', fields: EMAIL })
    const unknown = await t.json('GET', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA')
    for (const who of [null, stranger]) {
      const response = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
        actor: who,
        body: { email: 'a@b.io' },
      })
      expect(response.status).toBe(404)
      expect(response.body).toEqual(unknown.body)
    }
    expect(
      (
        await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
          actor: member,
          body: { email: 'a@b.io' },
        })
      ).status,
    ).toBe(201)
    const list = await t.json('GET', '/api/_forms/submissions', { actor: admin })
    expect(list.body['data']).toMatchObject([{ submitterId: 'member-1' }])
  })

  it('never records who answered a public form', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      actor: member,
      body: { email: 'a@b.io' },
    })
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data'],
    ).toMatchObject([{ submitterId: null }])
  })

  it('validates on the server and reports every issue', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: [...EMAIL, { name: 'age', type: 'number', label: 'Age', rules: { min: 18 } }],
    })
    const bad = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'nope', age: 3, admin: true },
    })
    expect(bad.status).toBe(422)
    expect(
      (bad.body['issues'] as { field: string; code: string }[]).map((i) => `${i.field}:${i.code}`),
    ).toEqual(['admin:unknown_key', 'email:invalid_email', 'age:too_small'])
    expect(JSON.stringify(bad.body)).not.toContain('nope')
    expect(
      (await t.json('POST', `/api/_forms/public/${f.publicKey}`, { body: ['x'] })).status,
    ).toBe(422)
    const ok = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'a@b.io', age: '21' },
    })
    expect(ok).toMatchObject({
      status: 201,
      body: { data: { received: true, message: 'Thank you. Your answer was received.' } },
    })
    expect(JSON.stringify(ok.body)).not.toMatch(/"id"/)
  })

  it('answers a filled honeypot like a success and stores nothing', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    const caught = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'bot@spam.io', website: 'http://spam' },
    })
    const real = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'a@b.io', website: '' },
    })
    expect(caught.status).toBe(201)
    expect(caught.body).toEqual(real.body)
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data'],
    ).toMatchObject([{ answers: { email: 'a@b.io' } }])
  })

  it('rate limits per address and form before reading the body', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perAddress: 2 } } })
    const f = await form(t, { fields: EMAIL })
    const path = `/api/_forms/public/${f.publicKey}`
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '198.51.100.1' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'nope' }, ip: '198.51.100.1' })).status,
    ).toBe(422)
    const limited = await t.call('POST', path, {
      raw: '{"broken',
      headers: { 'content-type': 'application/json' },
      ip: '198.51.100.1',
    })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(
      (await t.json('POST', path, { body: { email: 'b@b.io' }, ip: '198.51.100.2' })).status,
    ).toBe(201)
  })

  it('limits made-up links per address, so they start no fresh counters', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perAddressAllForms: 3 } } })
    const f = await form(t, { fields: EMAIL })
    for (let n = 0; n < 3; n += 1) {
      const key = `${String(n).padStart(2, '0')}${'Z'.repeat(20)}`
      expect(
        (await t.json('POST', `/api/_forms/public/${key}`, { body: {}, ip: '198.51.100.9' }))
          .status,
      ).toBe(404)
    }
    // The real form is now refused for that address too: the counter held no link key.
    const refused = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'a@b.io' },
      ip: '198.51.100.9',
    })
    expect(refused.body['code']).toBe('form_builder_rate_limited')
    expect(
      (
        await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
          body: { email: 'a@b.io' },
          ip: '198.51.100.10',
        })
      ).status,
    ).toBe(201)
  })

  it('counts an IPv6 client by its /64, and a mapped IPv4 address as IPv4', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perAddress: 2 } } })
    const f = await form(t, { fields: EMAIL })
    const path = `/api/_forms/public/${f.publicKey}`
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '2001:db8:7:7::1' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '2001:db8:7:7:ffff::2' }))
        .status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '2001:db8:7:7:abcd::3' }))
        .status,
    ).toBe(429)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '2001:db8:7:8::1' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '203.0.113.50' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '203.0.113.50' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '::ffff:203.0.113.50' })).status,
    ).toBe(429)
  })

  it('spends a form’s own budget on accepted answers only, so junk can’t lock real visitors out', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perForm: 2 } } })
    const f = await form(t, { fields: EMAIL })
    const path = `/api/_forms/public/${f.publicKey}`
    for (let n = 1; n <= 6; n += 1) {
      expect(
        (await t.json('POST', path, { body: { email: 'nope' }, ip: `198.51.100.${n}` })).status,
      ).toBe(422)
      expect(
        (
          await t.json('POST', path, {
            body: { email: 'x@y.io', website: 'spam' },
            ip: `198.51.101.${n}`,
          })
        ).status,
      ).toBe(201)
    }
    expect(
      (await t.json('POST', path, { body: { email: 'a@b.io' }, ip: '198.51.102.1' })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', path, { body: { email: 'b@b.io' }, ip: '198.51.102.2' })).status,
    ).toBe(201)
    const third = await t.json('POST', path, { body: { email: 'c@b.io' }, ip: '198.51.102.3' })
    expect(third.body['code']).toBe('form_builder_rate_limited')
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data'],
    ).toHaveLength(2)
  })

  it('refuses prototype keys in answers and leaves Object.prototype alone', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    const response = await t.call('POST', `/api/_forms/public/${f.publicKey}`, {
      raw: '{"email":"a@b.io","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
      headers: { 'content-type': 'application/json' },
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    const multipart = new FormData()
    multipart.append('email', 'a@b.io')
    multipart.append('__proto__', 'x')
    const second = await t.call('POST', `/api/_forms/public/${f.publicKey}`, { raw: multipart })
    expect(second.status).toBeGreaterThanOrEqual(400)
    expect((await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data']).toEqual(
      [],
    )
  })

  it('answers 503 and logs, never the issues, when a stored version no longer passes', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    await t.raw(
      sql`UPDATE form_builder_versions SET definition = ${JSON.stringify({ fields: [{ name: 'x', type: 'html', label: 'X' }] })}`,
    )
    for (const method of ['GET', 'POST'] as const) {
      const response = await t.json(
        method,
        `/api/_forms/public/${f.publicKey}`,
        method === 'POST' ? { body: { x: 1 } } : {},
      )
      expect(response.status).toBe(503)
      expect(JSON.stringify(response.body)).not.toMatch(/html|fields\.0/)
    }
    const logged = t.logger.entries.find(
      (entry) => entry.message === 'form-builder: a stored value failed its checks',
    )
    expect(logged?.fields).toMatchObject({ form: f.id, part: 'definition' })
  })

  it('keeps no usable link key in the global link table', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    const rows = await t.raw(sql`SELECT * FROM form_builder_endpoints`)
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0] ?? {})).not.toContain('public_key')
    expect(JSON.stringify(rows)).not.toContain(f.publicKey)
  })

  it('stores uploads privately by sniffed type, and serves them back only as attachments', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: [
        ...EMAIL,
        {
          name: 'cv',
          type: 'file',
          label: 'CV',
          required: true,
          rules: { accept: ['application/pdf', 'image/png'], maxFiles: 2, maxSize: 4096 },
        },
        {
          name: 'topics',
          type: 'multiselect',
          label: 'Topics',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    })
    const path = `/api/_forms/public/${f.publicKey}`
    expect((await t.json('GET', path)).body).toMatchObject({ data: { multipart: true } })
    expect((await t.json('POST', path, { body: { email: 'a@b.io' } })).status).toBe(422)
    const data = new FormData()
    data.append('email', 'a@b.io')
    data.append('topics', 'a')
    data.append('topics', 'b')
    data.append('cv', new Blob([PDF], { type: 'image/png' }), 'my cv.pdf')
    data.append('cv', new Blob([PNG], { type: 'application/pdf' }), 'photo.png')
    const sent = await t.call('POST', path, { raw: data })
    expect(sent.status, await sent.clone().text()).toBe(201)
    const list = await t.json('GET', '/api/_forms/submissions', { actor: admin })
    const [submission] = list.body['data'] as { id: string; answers: Record<string, unknown> }[]
    expect(submission?.answers).toMatchObject({ email: 'a@b.io', topics: ['a', 'b'] })
    // Files of one field keep the parser's order, which is upload completion (RFC-0040 gap 10).
    const files = (submission?.answers['cv'] ?? []) as {
      name: string
      type: string
      size: number
    }[]
    const pdfIndex = files.findIndex((item) => item.name === 'my cv.pdf')
    expect([...files].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'my cv.pdf', type: 'application/pdf', size: PDF.length },
      { name: 'photo.png', type: 'image/png', size: PNG.length },
    ])
    expect(JSON.stringify(submission?.answers)).not.toContain('form-builder/')
    const file = await t.call(
      'GET',
      `/api/_forms/submissions/${submission?.id}/files/cv/${pdfIndex}`,
      { actor: admin },
    )
    expect(file.status).toBe(200)
    expect(file.headers.get('content-type')).toBe('application/pdf')
    expect(file.headers.get('content-disposition')).toMatch(/^attachment; filename="my cv.pdf"/)
    expect(file.headers.get('content-security-policy')).toContain('sandbox')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF)
    for (const bad of ['cv/2', 'cv/x', 'email/0', 'nope/0', 'CV/0', 'cv/00'])
      expect(
        (
          await t.call('GET', `/api/_forms/submissions/${submission?.id}/files/${bad}`, {
            actor: admin,
          })
        ).status,
        bad,
      ).toBe(404)
    expect(
      (
        await t.call('GET', `/api/_forms/submissions/${submission?.id}/files/cv/0`, {
          actor: actor('e', ['editor']),
        })
      ).status,
    ).toBe(404)
    // Deleting the submission deletes its files.
    expect(
      (await t.json('DELETE', `/api/_forms/submissions/${submission?.id}`, { actor: admin }))
        .status,
    ).toBe(204)
    expect(storedFiles(t)).toEqual([])
  })

  it('refuses active content and wrong types whatever the client claims, and leaves no file behind', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: [
        ...EMAIL,
        {
          name: 'cv',
          type: 'file',
          label: 'CV',
          rules: { accept: ['application/pdf', 'image/*'], maxSize: 4096 },
        },
      ],
    })
    const path = `/api/_forms/public/${f.publicKey}`
    const html = new FormData()
    html.append('email', 'a@b.io')
    html.append('cv', new Blob([HTML], { type: 'application/pdf' }), 'cv.pdf')
    const refused = await t.call('POST', path, { raw: html })
    expect(refused.status).toBe(422)
    const body = (await refused.json()) as { issues: { field: string; code: string }[] }
    expect(body.issues[0]?.field).toBe('cv.0')
    expect(body.issues[0]?.code).toBe('file_type_not_allowed')
    const invalidEmail = new FormData()
    invalidEmail.append('email', 'nope')
    invalidEmail.append('cv', new Blob([PDF]), 'cv.pdf')
    expect((await t.call('POST', path, { raw: invalidEmail })).status).toBe(422)
    const otherField = new FormData()
    otherField.append('email', 'a@b.io')
    otherField.append('avatar', new Blob([PNG]), 'x.png')
    expect((await t.call('POST', path, { raw: otherField })).status).toBeGreaterThanOrEqual(400)
    const tooBig = new FormData()
    tooBig.append('email', 'a@b.io')
    tooBig.append('cv', new Blob([PDF, new Uint8Array(5000)]), 'big.pdf')
    expect((await t.call('POST', path, { raw: tooBig })).status).toBeGreaterThanOrEqual(400)
    expect(storedFiles(t)).toEqual([])
    expect((await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data']).toEqual(
      [],
    )
  })

  it('deletes stored files with their form', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: [{ name: 'cv', type: 'file', label: 'CV', rules: { accept: ['application/pdf'] } }],
    })
    const data = new FormData()
    data.append('cv', new Blob([PDF]), 'cv.pdf')
    expect((await t.call('POST', `/api/_forms/public/${f.publicKey}`, { raw: data })).status).toBe(
      201,
    )
    const stored = storedFiles(t)
    expect(stored).toHaveLength(1)
    // The local disk's private root; the key never holds the client's file name.
    expect(stored[0]).toMatch(
      /[\\/]private[\\/]form-builder[\\/][0-9a-f-]{36}[\\/][0-9a-f-]{36}\.pdf$/,
    )
    expect((await t.json('DELETE', `/api/_forms/${f.id}`, { actor: admin })).status).toBe(204)
    expect(storedFiles(t)).toEqual([])
  })

  it('mails each notify address the form name and submission id, never the answers', async () => {
    const t = await formsApp({ engine })
    const fake = t.app.make(NotificationManagerToken).fake()
    const f = await form(t, {
      fields: EMAIL,
      settings: { notify: ['team@example.com', 'boss@example.com'] },
    })
    await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'private@person.io' },
    })
    fake.assertSentTimes(FormSubmitted, 2)
    const sent = fake.sent(FormSubmitted)
    expect(JSON.stringify(sent.map((item) => item.notification))).not.toContain('private@person.io')
  })

  it('stops mailing once the team’s hourly budget is spent', async () => {
    const t = await formsApp({ engine, settings: { notify: { perTenantPerHour: 3 } } })
    const fake = t.app.make(NotificationManagerToken).fake()
    const f = await form(t, {
      fields: EMAIL,
      settings: { notify: ['team@example.com', 'boss@example.com'] },
    })
    await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'a@b.io' },
      ip: '198.51.100.1',
    })
    await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'b@b.io' },
      ip: '198.51.100.2',
    })
    fake.assertSentTimes(FormSubmitted, 3)
    expect(t.logger.messages('warn')).toContain(
      'form-builder: the hourly mail budget is spent; some mails were not sent',
    )
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data'],
    ).toHaveLength(2)
  })

  it('limits each inbox across forms, so one address can’t be mailed in bulk', async () => {
    const t = await formsApp({ engine, settings: { notify: { perAddressPerHour: 2 } } })
    const fake = t.app.make(NotificationManagerToken).fake()
    const one = await form(t, { fields: EMAIL, settings: { notify: ['team@example.com'] } })
    const two = await form(t, { fields: EMAIL, settings: { notify: ['team@example.com'] } })
    for (const [n, f] of [one, two, one].entries())
      expect(
        (
          await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
            body: { email: 'a@b.io' },
            ip: `198.51.100.${n + 1}`,
          })
        ).status,
      ).toBe(201)
    fake.assertSentTimes(FormSubmitted, 2)
  })

  it('sends after the response, never holding the request, when notify.queue is false', async () => {
    const t = await formsApp({ engine, settings: { notify: { queue: false } } })
    const fake = t.app.make(NotificationManagerToken).fake()
    const f = await form(t, { fields: EMAIL, settings: { notify: ['team@example.com'] } })
    const response = await t.json('POST', `/api/_forms/public/${f.publicKey}`, {
      body: { email: 'a@b.io' },
    })
    expect(response.status).toBe(201)
    // The deferred send runs once the response is done.
    await new Promise((resolve) => setTimeout(resolve, 50))
    fake.assertSentTimes(submittedNotification(false), 1)
  })

  it('refuses a post another site sends through the visitor’s browser, before counting it', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perAddressAllForms: 1 } } })
    const f = await form(t, { fields: EMAIL })
    const path = `/api/_forms/public/${f.publicKey}`
    const unknown = await t.json('GET', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA', {
      ip: '198.51.100.99',
    })
    for (const headers of [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { origin: 'https://evil.example' },
      { origin: 'http://localhost.evil.example' },
      { origin: 'null' },
    ]) {
      const response = await t.call('POST', path, {
        raw: JSON.stringify({ email: 'a@b.io' }),
        headers: { 'content-type': 'application/json', ...headers },
        ip: '198.51.100.7',
      })
      expect(response.status, JSON.stringify(headers)).toBe(404)
      expect(await response.json()).toEqual(unknown.body)
    }
    // Same origin, or a client that sends neither header (a server, curl): accepted, and the
    // refused posts above spent nothing of that address's budget.
    for (const headers of [{ 'sec-fetch-site': 'same-origin', origin: 'http://localhost' }, {}])
      expect(
        (
          await t.call('POST', path, {
            raw: JSON.stringify({ email: 'a@b.io' }),
            headers: { 'content-type': 'application/json', ...headers },
            ip: headers.origin === undefined ? '198.51.100.8' : '198.51.100.7',
          })
        ).status,
      ).toBe(201)
  })

  it('counts showing a form against the address’s budget too', async () => {
    const t = await formsApp({ engine, settings: { rateLimit: { perAddressAllForms: 2 } } })
    const f = await form(t, { fields: EMAIL })
    const path = `/api/_forms/public/${f.publicKey}`
    expect((await t.json('GET', path, { ip: '198.51.100.5' })).status).toBe(200)
    expect((await t.json('GET', path, { ip: '198.51.100.5' })).status).toBe(200)
    expect((await t.json('GET', path, { ip: '198.51.100.5' })).status).toBe(429)
    expect((await t.json('GET', path, { ip: '198.51.100.6' })).status).toBe(200)
  })

  it('answers 409 when the answers were made for an older version, and takes the current one', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, { fields: EMAIL })
    await t.json('PATCH', `/api/_forms/${f.id}`, {
      actor: admin,
      body: { fields: [...EMAIL, { name: 'note', type: 'text', label: 'Note' }] },
    })
    await t.json('POST', `/api/_forms/${f.id}/publish`, { actor: admin })
    const path = `/api/_forms/public/${f.publicKey}`
    const stale = await t.json('POST', path, { body: { email: 'a@b.io', _version: 1 } })
    expect(stale.status).toBe(409)
    expect(stale.body['code']).toBe('form_builder_conflict')
    for (const bad of [0, -1, 'x', 1.5, null, '02'])
      expect(
        (await t.json('POST', path, { body: { email: 'a@b.io', _version: bad } })).body['issues'],
      ).toMatchObject([{ field: '_version', code: 'invalid_type' }])
    expect((await t.json('POST', path, { body: { email: 'a@b.io', _version: 2 } })).status).toBe(
      201,
    )
    expect((await t.json('POST', path, { body: { email: 'a@b.io', _version: '2' } })).status).toBe(
      201,
    )
    const [stored] = (await t.json('GET', '/api/_forms/submissions', { actor: admin })).body[
      'data'
    ] as { answers: Record<string, unknown>; version: number }[]
    expect(stored?.answers).not.toHaveProperty('_version')
    expect(stored?.version).toBe(2)
  })

  it('checks the key again against the form itself, so a wrong index row opens nothing', async () => {
    const t = await formsApp({ engine })
    const a = await form(t, { fields: EMAIL })
    const b = await form(t, { fields: EMAIL })
    const [rowB] = await t.raw(sql`SELECT id FROM form_builder_forms WHERE uuid = ${b.id}`)
    // Point A's index row at form B: the key is A's, the row found is B's.
    await t.raw(sql`UPDATE form_builder_endpoints SET form_id = ${Number(rowB?.['id'])}`)
    const response = await t.json('POST', `/api/_forms/public/${a.publicKey}`, {
      body: { email: 'a@b.io' },
    })
    expect(response.status).toBe(404)
    expect(t.logger.entries).toContainEqual(
      expect.objectContaining({
        message: 'form-builder: endpoint index mismatch',
        fields: { form: b.id },
      }),
    )
  })

  it('budgets upload bytes per form and hour', async () => {
    const t = await formsApp({
      engine,
      settings: { uploads: { maxFileSize: 4096, maxBytesPerFormPerHour: 5000 } },
    })
    const f = await form(t, {
      fields: [{ name: 'cv', type: 'file', label: 'CV', rules: { accept: ['application/pdf'] } }],
    })
    const send = async (n: number) => {
      const data = new FormData()
      data.append('cv', new Blob([PDF, new Uint8Array(2000)]), 'cv.pdf')
      return t.call('POST', `/api/_forms/public/${f.publicKey}`, {
        raw: data,
        ip: `198.51.100.${n}`,
      })
    }
    expect((await send(1)).status).toBe(201)
    // One address gets a share of the form's budget (here one largest file's worth).
    expect((await send(1)).status).toBe(429)
    expect((await send(2)).status).toBe(201)
    expect((await send(3)).status).toBe(429)
    expect(storedFiles(t)).toHaveLength(2)
    // A refusal for bytes spent none of the form's accepted answers.
    const list = await t.json('GET', '/api/_forms/submissions', { actor: admin })
    expect(list.body['data']).toHaveLength(2)
  })

  it('sweeps files no submission names when a form is deleted', async () => {
    const t = await formsApp({ engine })
    const f = await form(t, {
      fields: [{ name: 'cv', type: 'file', label: 'CV', rules: { accept: ['application/pdf'] } }],
    })
    const disk = t.app.make(StorageManagerToken).disk('local')
    await disk.put(`form-builder/${f.id}/orphan.pdf`, PDF, { visibility: 'private' })
    expect(storedFiles(t)).toHaveLength(1)
    expect((await t.json('DELETE', `/api/_forms/${f.id}`, { actor: admin })).status).toBe(204)
    expect(storedFiles(t)).toEqual([])
  })
})

function storedFiles(t: FormsApp): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(full)
    }
  }
  walk(join(t.basePath, 'storage', 'app'))
  return out.filter((file) => file.includes('form-builder') && !file.includes('.strutvane-disks'))
}
