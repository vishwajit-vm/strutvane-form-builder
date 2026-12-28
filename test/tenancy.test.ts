/**
 * Tenancy on both engines, and row-level security on PostgreSQL (PGlite) as a non-owner runtime
 * role (ADR-0007 rule 4): each tenant sees only its own forms and submissions, a guest's
 * submission lands in the form owner's tenant, and prune works tenant by tenant.
 */
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { actor, type FormsApp, formsApp, TENANT_A, TENANT_B } from './helpers/app.ts'

const adminA = actor('admin-a', ['admin'], TENANT_A)
const adminB = actor('admin-b', ['admin'], TENANT_B)
const memberA = actor('member-a', ['member'], TENANT_A)
const memberB = actor('member-b', ['member'], TENANT_B)
const FIELDS = [{ name: 'a', type: 'text', label: 'A' }]

async function publishedForm(t: FormsApp, who: typeof adminA, body: Record<string, unknown> = {}) {
  const created = await t.json('POST', '/api/_forms', {
    actor: who,
    body: { name: `Form of ${who.id}`, access: 'public', fields: FIELDS, ...body },
  })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  const form = created.body['data'] as { id: number; publicKey: string }
  expect((await t.json('POST', `/api/_forms/${form.id}/publish`, { actor: who })).status).toBe(200)
  return form
}

describe.each([
  ['sqlite', false],
  ['pglite', true],
] as const)('tenancy (%s, runtime role %s)', (engine, runtimeRole) => {
  it('keeps forms and submissions per tenant, and asks for a tenant', async () => {
    const t = await formsApp({ engine, tenancy: true, runtimeRole })
    const a = await publishedForm(t, adminA)
    const b = await publishedForm(t, adminB)
    // A guest answers both; each submission lands in its form owner's tenant.
    expect(
      (await t.json('POST', `/api/_forms/public/${a.publicKey}`, { body: { a: 'for A' } })).status,
    ).toBe(201)
    expect(
      (await t.json('POST', `/api/_forms/public/${b.publicKey}`, { body: { a: 'for B' } })).status,
    ).toBe(201)
    const listA = await t.json('GET', '/api/_forms', { actor: adminA })
    expect((listA.body['data'] as { name: string }[]).map((f) => f.name)).toEqual([
      'Form of admin-a',
    ])
    const subsA = await t.json('GET', '/api/_forms/submissions', { actor: adminA })
    expect(subsA.body['data']).toMatchObject([{ answers: { a: 'for A' } }])
    const subsB = await t.json('GET', '/api/_forms/submissions', { actor: adminB })
    expect(subsB.body['data']).toMatchObject([{ answers: { a: 'for B' } }])
    // The other tenant's ids answer 404, like ids that don't exist.
    expect((await t.json('GET', `/api/_forms/${b.id}`, { actor: adminA })).status).toBe(404)
    expect((await t.json('DELETE', `/api/_forms/${b.id}`, { actor: adminA })).status).toBe(404)
    expect((await t.json('GET', `/api/_forms/${b.id}/export`, { actor: adminA })).status).toBe(404)
    const bSubmission = (subsB.body['data'] as { id: number }[])[0]?.id ?? 0
    expect(
      (await t.json('GET', `/api/_forms/submissions/${bSubmission}`, { actor: adminA })).status,
    ).toBe(404)
    expect(
      (await t.json('DELETE', `/api/_forms/submissions/${bSubmission}`, { actor: adminA })).status,
    ).toBe(404)
    // No tenant: a clear 403 that says why, never another tenant's rows.
    const none = await t.json('GET', '/api/_forms', { actor: actor('root', ['admin']) })
    expect(none.status).toBe(403)
    expect(none.body['code']).toBe('form_builder_tenant_required')
    // The export of A holds A's answer only.
    const csv = await (await t.call('GET', `/api/_forms/${a.id}/export`, { actor: adminA })).text()
    expect(csv).toContain('for A')
    expect(csv).not.toContain('for B')
  })

  it('keeps uploads per tenant: another team’s admin gets the same 404 for a file', async () => {
    const t = await formsApp({ engine, tenancy: true, runtimeRole })
    const form = await publishedForm(t, adminA, {
      fields: [{ name: 'cv', type: 'file', label: 'CV', rules: { accept: ['application/pdf'] } }],
    })
    const data = new FormData()
    data.append('cv', new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF\n')]), 'cv.pdf')
    expect(
      (await t.call('POST', `/api/_forms/public/${form.publicKey}`, { raw: data })).status,
    ).toBe(201)
    const [submission] = (await t.json('GET', '/api/_forms/submissions', { actor: adminA })).body[
      'data'
    ] as { id: number }[]
    const path = `/api/_forms/submissions/${submission?.id}/files/cv/0`
    expect((await t.call('GET', path, { actor: adminA })).status).toBe(200)
    expect((await t.call('GET', path, { actor: adminB })).status).toBe(404)
  })

  it('lets only members of the owner tenant answer a members form', async () => {
    const t = await formsApp({ engine, tenancy: true, runtimeRole })
    const form = await publishedForm(t, adminA, { access: 'members' })
    const path = `/api/_forms/public/${form.publicKey}`
    const unknown = await t.json('GET', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA')
    for (const who of [null, memberB]) {
      const response = await t.json('POST', path, { actor: who, body: { a: 'x' } })
      expect(response.status).toBe(404)
      expect(response.body).toEqual(unknown.body)
      expect((await t.json('GET', path, { actor: who })).status).toBe(404)
    }
    expect((await t.json('POST', path, { actor: memberA, body: { a: 'x' } })).status).toBe(201)
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminA })).body['data'],
    ).toMatchObject([{ submitterId: 'member-a' }])
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminB })).body['data'],
    ).toEqual([])
  })

  it('prunes each tenant by its own forms’ retention', async () => {
    const t = await formsApp({
      engine,
      tenancy: true,
      runtimeRole,
      settings: { retentionDays: 30 },
    })
    const a = await publishedForm(t, adminA)
    const b = await publishedForm(t, adminB, { settings: { retentionDays: 3650 } })
    await t.json('POST', `/api/_forms/public/${a.publicKey}`, { body: { a: '1' } })
    await t.json('POST', `/api/_forms/public/${b.publicKey}`, { body: { a: '2' } })
    t.clock.advance(60 * 86_400_000)
    const command = t.app.commands.find((c) => c.name === 'form-builder:prune') as
      | { run(ctx: unknown): Promise<{ data: Record<string, unknown> }> }
      | undefined
    const result = await command?.run({
      args: {},
      flags: {},
      out: { success: () => {}, info: () => {} },
    })
    expect(result?.data).toMatchObject({ deleted: 1 })
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminA })).body['data'],
    ).toEqual([])
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminB })).body['data'],
    ).toMatchObject([{ answers: { a: '2' } }])
  })
})

describe('row-level security (PGlite, runtime role)', () => {
  it('hides every tenant row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const t = await formsApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    const who = await t.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    const a = await publishedForm(t, adminA)
    await t.json('POST', `/api/_forms/public/${a.publicKey}`, { body: { a: 'x' } })
    const count = async (table: string, tenantId?: string): Promise<number> => {
      const result = await t.app.run(() =>
        runWithoutTenant('attack test', () =>
          t.connection.run(
            unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM ${sql.id(table)}`),
            tenantId === undefined ? {} : { tenantId },
          ),
        ),
      )
      return Number(result.rows[0]?.['n'])
    }
    for (const table of [
      'form_builder_forms',
      'form_builder_versions',
      'form_builder_submissions',
    ]) {
      expect(await count(table), table).toBe(0)
      expect(await count(table, TENANT_A), table).toBe(1)
      expect(await count(table, TENANT_B), table).toBe(0)
    }
    // The global link table holds no answers, only the key → tenant map.
    expect(await count('form_builder_endpoints')).toBe(1)
    const forge = (statement: ReturnType<typeof sql>) =>
      t.app.run(() =>
        runWithoutTenant('attack test', () =>
          t.connection.run(unsafeRaw('attack test', statement), { tenantId: TENANT_B }),
        ),
      )
    await expect(
      forge(
        sql`INSERT INTO form_builder_submissions (tenant_id, form_id, version_id, answers) VALUES (${TENANT_A}, ${a.id}, 1, '{}')`,
      ),
    ).rejects.toThrow()
    await expect(
      forge(
        sql`INSERT INTO form_builder_submissions (tenant_id, form_id, version_id, answers) VALUES (${TENANT_B}, ${a.id}, 1, '{}')`,
      ),
    ).rejects.toThrow()
  })
})
