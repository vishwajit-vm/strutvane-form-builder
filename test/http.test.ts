/**
 * The admin API against a real booted app, on SQLite and PGlite.
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { actor, type FormsApp, formsApp } from './helpers/app.ts'

const admin = actor('admin-1', ['admin'])
const editor = actor('editor-1', ['editor'])
const reader = actor('reader-1', ['reader'])
const nobody = actor('nobody-1', [])

/** Well-formed ids no row has. */
const NO_ID = '0190a6c2-7f3e-7b51-9f0e-000000000999'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const FIELDS = [
  { name: 'email', type: 'email', label: 'Email', required: true },
  { name: 'message', type: 'textarea', label: 'Message' },
]

async function createForm(t: FormsApp, body: Record<string, unknown> = {}) {
  const created = await t.json('POST', '/api/_forms', {
    actor: admin,
    body: { name: 'Contact', access: 'public', fields: FIELDS, ...body },
  })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  return created.body['data'] as { id: string; publicKey: string; name: string }
}

async function publish(t: FormsApp, id: string) {
  const published = await t.json('POST', `/api/_forms/${id}/publish`, { actor: admin })
  expect(published.status, JSON.stringify(published.body)).toBe(200)
  return published.body['data'] as { currentVersion: number; status: string }
}

async function submit(t: FormsApp, key: string, body: unknown, ip?: string) {
  return t.json('POST', `/api/_forms/public/${key}`, { body, ...(ip === undefined ? {} : { ip }) })
}

describe.each(['sqlite', 'pglite'] as const)('admin API (%s)', (engine) => {
  it('requires sign-in and the policy, and hides forms the reader may not view behind the same 404', async () => {
    const t = await formsApp({ engine })
    const anonymous = await t.json('GET', '/api/_forms')
    expect(anonymous.status).toBe(401)
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer')
    expect((await t.json('GET', '/api/_forms', { actor: nobody })).body['code']).toBe(
      'form_builder_forbidden',
    )
    expect(
      (await t.json('POST', '/api/_forms', { actor: reader, body: { name: 'x' } })).status,
    ).toBe(403)
    const secret = await createForm(t, { name: 'Secret' })
    const missing = await t.json('GET', `/api/_forms/${NO_ID}`, { actor: editor })
    const hidden = await t.json('GET', `/api/_forms/${secret.id}`, { actor: editor })
    expect(hidden.status).toBe(404)
    expect(hidden.body).toEqual(missing.body)
    expect((await t.json('GET', `/api/_forms/${secret.id}`, { actor: admin })).status).toBe(200)
    expect(secret.id).toMatch(UUID)
    for (const bad of ['abc', '1', secret.id.toUpperCase(), `${secret.id}0`])
      expect((await t.json('GET', `/api/_forms/${bad}`, { actor: admin })).status, bad).toBe(404)
    // A hidden form can't be changed, published or deleted either: still 404, never 403.
    for (const [method, path] of [
      ['PATCH', `/api/_forms/${secret.id}`],
      ['POST', `/api/_forms/${secret.id}/publish`],
      ['DELETE', `/api/_forms/${secret.id}`],
      ['GET', `/api/_forms/${secret.id}/export`],
      ['GET', `/api/_forms/${secret.id}/versions/1`],
    ] as const)
      expect(
        (
          await t.json(method, path, {
            actor: editor,
            ...(method === 'GET' ? {} : { body: { name: 'x' } }),
          })
        ).status,
        `${method} ${path}`,
      ).toBe(404)
  })

  it('lists forms newest first, filtered by view before paging', async () => {
    const t = await formsApp({ engine })
    await createForm(t, { name: 'One' })
    await createForm(t, { name: 'Secret' })
    await createForm(t, { name: 'Three' })
    const page = await t.json('GET', '/api/_forms?limit=1', { actor: editor })
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({
      data: [{ name: 'Three' }],
      meta: { page: { size: 1, hasMore: true } },
    })
    const cursor = (page.body['meta'] as { page: { nextCursor: string } }).page.nextCursor
    const next = await t.json('GET', `/api/_forms?limit=1&cursor=${cursor}`, { actor: editor })
    expect(next.body).toMatchObject({ data: [{ name: 'One' }], meta: { page: { hasMore: false } } })
    const drafts = await t.json('GET', '/api/_forms?status=published', { actor: admin })
    expect(drafts.body['data']).toEqual([])
    for (const bad of [
      '?status=gone',
      '?limit=0',
      '?limit=101',
      '?cursor=x',
      '?other=1',
      '?limit=1&limit=2',
    ])
      expect((await t.json('GET', `/api/_forms${bad}`, { actor: admin })).body['code'], bad).toBe(
        'form_builder_invalid_query',
      )
    expect((await t.json('GET', '/api/_forms/1?x=1', { actor: admin })).status).toBe(400)
  })

  it('creates, edits the draft, publishes immutable versions and moves status', async () => {
    const t = await formsApp({ engine })
    const form = await createForm(t, { fields: [] })
    expect(
      (await t.json('POST', `/api/_forms/${form.id}/publish`, { actor: admin })).body['code'],
    ).toBe('form_builder_empty_form')
    expect(
      (
        await t.json('PATCH', `/api/_forms/${form.id}`, {
          actor: admin,
          body: { status: 'closed' },
        })
      ).status,
    ).toBe(422)
    expect(
      (await t.json('PATCH', `/api/_forms/${form.id}`, { actor: reader, body: { name: 'x' } }))
        .status,
    ).toBe(403)
    const edited = await t.json('PATCH', `/api/_forms/${form.id}`, {
      actor: editor,
      body: { fields: FIELDS, name: 'Contact us' },
    })
    expect(edited.body).toMatchObject({
      data: { name: 'Contact us', status: 'draft', currentVersion: 0 },
    })
    expect(await publish(t, form.id)).toMatchObject({ currentVersion: 1, status: 'published' })
    await t.json('PATCH', `/api/_forms/${form.id}`, { actor: admin, body: { fields: [FIELDS[0]] } })
    expect(await publish(t, form.id)).toMatchObject({ currentVersion: 2 })
    const v1 = await t.json('GET', `/api/_forms/${form.id}/versions/1`, { actor: reader })
    expect((v1.body['data'] as { fields: unknown[] }).fields).toHaveLength(2)
    const v2 = await t.json('GET', `/api/_forms/${form.id}/versions/2`, { actor: reader })
    expect((v2.body['data'] as { fields: unknown[] }).fields).toHaveLength(1)
    expect(
      (await t.json('GET', `/api/_forms/${form.id}/versions/3`, { actor: reader })).status,
    ).toBe(404)
    const closed = await t.json('PATCH', `/api/_forms/${form.id}`, {
      actor: admin,
      body: { status: 'closed' },
    })
    expect(closed.body).toMatchObject({ data: { status: 'closed' } })
    expect(await publish(t, form.id)).toMatchObject({ currentVersion: 3, status: 'closed' })
    const invalid = await t.json('PATCH', `/api/_forms/${form.id}`, {
      actor: admin,
      body: { fields: [{ name: 'x', type: 'html', label: 'X' }] },
    })
    expect(invalid.status).toBe(422)
    expect(invalid.body).toMatchObject({
      code: 'form_builder_validation_failed',
      fieldErrors: { 'fields.0.type': [expect.any(String)] },
    })
    expect(
      (
        await t.json('POST', '/api/_forms', {
          actor: admin,
          body: { name: 'x', public_key: 'mine' },
        })
      ).status,
    ).toBe(422)
  })

  it('keeps each submission tied to the version it was made with', async () => {
    const t = await formsApp({ engine })
    const form = await createForm(t)
    await publish(t, form.id)
    expect(
      (await submit(t, form.publicKey, { email: 'a@example.com', message: 'hi' })).status,
    ).toBe(201)
    await t.json('PATCH', `/api/_forms/${form.id}`, {
      actor: admin,
      body: { fields: [...FIELDS, { name: 'phone', type: 'text', label: 'Phone' }] },
    })
    await publish(t, form.id)
    expect(
      (await submit(t, form.publicKey, { email: 'b@example.com', phone: '=1+2' })).status,
    ).toBe(201)
    const list = await t.json('GET', `/api/_forms/submissions?form=${form.id}`, { actor: reader })
    expect(list.body).toMatchObject({
      data: [
        { version: 2, answers: { email: 'b@example.com', phone: '=1+2' } },
        { version: 1, answers: { email: 'a@example.com', message: 'hi' } },
      ],
    })
    const csv = await t.call('GET', `/api/_forms/${form.id}/export`, { actor: admin })
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(csv.headers.get('content-disposition')).toBe(
      `attachment; filename="form-${form.id}.csv"`,
    )
    expect(csv.headers.get('x-form-builder-truncated')).toBeNull()
    expect(csv.headers.get('content-security-policy')).toContain('sandbox')
    const bytes = new Uint8Array(await csv.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const lines = new TextDecoder().decode(bytes).split('\r\n')
    expect(lines[0]).toBe('id,version,submitted_at,Email,Message,Phone')
    const ids = (list.body['data'] as { id: string }[]).map((item) => item.id).reverse()
    expect(lines[1]).toMatch(
      new RegExp(`^${ids[0]},1,\\d{4}-\\d{2}-\\d{2}T[^,]+,a@example.com,hi,$`),
    )
    expect(lines[2]).toMatch(new RegExp(`^${ids[1]},2,[^,]+,b@example.com,,'=1\\+2$`))
    expect(t.logger.messages('info')).toContain('form-builder: export')
  })

  it('cuts exports at maxRows and says so in a header', async () => {
    const t = await formsApp({ engine, settings: { export: { maxRows: 2 } } })
    const form = await createForm(t)
    await publish(t, form.id)
    for (const n of [1, 2, 3]) await submit(t, form.publicKey, { email: `u${n}@example.com` })
    const csv = await t.call('GET', `/api/_forms/${form.id}/export`, { actor: admin })
    expect(csv.headers.get('x-form-builder-truncated')).toBe('true')
    expect((await csv.text()).trim().split('\r\n')).toHaveLength(3)
    expect((await t.call('GET', `/api/_forms/${form.id}/export`, { actor: reader })).status).toBe(
      403,
    )
  })

  it('reads and deletes submissions under the policy', async () => {
    const t = await formsApp({ engine })
    const form = await createForm(t)
    const secret = await createForm(t, { name: 'Secret' })
    await publish(t, form.id)
    await publish(t, secret.id)
    await submit(t, form.publicKey, { email: 'a@example.com' })
    await submit(t, secret.publicKey, { email: 'hidden@example.com' })
    const all = await t.json('GET', '/api/_forms/submissions', { actor: reader })
    expect(all.body['data']).toMatchObject([{ answers: { email: 'a@example.com' } }])
    const allAdmin = await t.json('GET', '/api/_forms/submissions', { actor: admin })
    expect((allAdmin.body['data'] as unknown[]).length).toBe(2)
    expect(
      (await t.json('GET', `/api/_forms/submissions?form=${secret.id}`, { actor: reader })).status,
    ).toBe(404)
    expect(
      (await t.json('GET', `/api/_forms/submissions?form=${form.id}`, { actor: editor })).status,
    ).toBe(403)
    const [first] = all.body['data'] as { id: string }[]
    const id = first?.id ?? ''
    expect(id).toMatch(UUID)
    expect(
      (await t.json('GET', `/api/_forms/submissions/${id}`, { actor: reader })).body,
    ).toMatchObject({ data: { id, formId: form.id } })
    expect((await t.json('GET', `/api/_forms/submissions/${id}`, { actor: editor })).status).toBe(
      404,
    )
    expect(
      (await t.json('GET', `/api/_forms/submissions/${NO_ID}`, { actor: reader })).status,
    ).toBe(404)
    expect((await t.json('GET', '/api/_forms/submissions/1', { actor: admin })).status).toBe(404)
    expect(
      (await t.json('DELETE', `/api/_forms/submissions/${id}`, { actor: reader })).status,
    ).toBe(403)
    expect(
      (await t.json('DELETE', `/api/_forms/submissions/${NO_ID}`, { actor: admin })).status,
    ).toBe(404)
    expect((await t.json('DELETE', `/api/_forms/submissions/${id}`, { actor: admin })).status).toBe(
      204,
    )
    expect((await t.json('GET', `/api/_forms/submissions/${id}`, { actor: admin })).status).toBe(
      404,
    )
  })

  it('deletes a form with its versions, submissions and link', async () => {
    const t = await formsApp({ engine })
    const form = await createForm(t)
    await publish(t, form.id)
    await submit(t, form.publicKey, { email: 'a@example.com' })
    expect((await t.json('DELETE', `/api/_forms/${form.id}`, { actor: editor })).status).toBe(403)
    expect((await t.json('DELETE', `/api/_forms/${form.id}`, { actor: admin })).status).toBe(204)
    const counts = await t.raw(sql`
      SELECT
        (SELECT count(*) FROM form_builder_forms) AS forms,
        (SELECT count(*) FROM form_builder_versions) AS versions,
        (SELECT count(*) FROM form_builder_submissions) AS submissions,
        (SELECT count(*) FROM form_builder_endpoints) AS links`)
    expect(Object.values(counts[0] ?? {}).map(Number)).toEqual([0, 0, 0, 0])
    expect((await t.json('GET', `/api/_forms/public/${form.publicKey}`)).status).toBe(404)
    expect((await t.json('GET', '/api/_forms/submissions', { actor: admin })).body['data']).toEqual(
      [],
    )
  })

  it('checks stored drafts and settings on read: a tampered row is 503 and logged, never served', async () => {
    const t = await formsApp({ engine })
    const form = await createForm(t)
    await t.raw(
      sql`UPDATE form_builder_forms SET draft = ${JSON.stringify({ fields: [{ name: 'x', type: 'html', label: 'X' }] })}`,
    )
    const shown = await t.json('GET', `/api/_forms/${form.id}`, { actor: admin })
    expect(shown.status).toBe(503)
    expect(JSON.stringify(shown.body)).not.toContain('html')
    expect(t.logger.entries).toContainEqual(
      expect.objectContaining({
        message: 'form-builder: a stored value failed its checks',
        fields: expect.objectContaining({ form: form.id, part: 'draft' }),
      }),
    )
    // Publishing re-checks the draft with today's rules: a 422 with the issues, not a version.
    const published = await t.json('POST', `/api/_forms/${form.id}/publish`, { actor: admin })
    expect(published.status).toBe(422)
    expect(published.body['issues']).toMatchObject([{ code: 'invalid_type' }])
    const other = await createForm(t, { name: 'Other' })
    await t.raw(
      sql`UPDATE form_builder_forms SET settings = ${JSON.stringify({ notify: ['not an address'] })} WHERE uuid = ${other.id}`,
    )
    expect((await t.json('GET', `/api/_forms/${other.id}`, { actor: admin })).status).toBe(503)
  })

  it('answers 503, never SQL, when the tables are missing', async () => {
    const t = await formsApp({ engine, tables: false })
    const response = await t.json('GET', '/api/_forms', { actor: admin })
    expect(response.status).toBe(503)
    expect(JSON.stringify(response.body)).not.toMatch(/select |sqlite|syntax|no such/i)
    expect(t.logger.messages('warn')).toContain('form-builder: a table is not in the schema')
    expect(t.logger.messages('warn')).toContain('form-builder: a request failed')
  })
})
