/**
 * Tenancy on both engines, and row-level security on PostgreSQL (PGlite) as a non-owner runtime
 * role (ADR-0007 rule 4): each tenant sees only its own forms and submissions, a guest's
 * submission lands in the form owner's tenant, and prune works tenant by tenant.
 */

import { NotificationManagerToken } from '@strutvane/framework'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it, vi } from 'vitest'
import { submittedNotification } from '../src/notify.ts'
import { SubmissionService } from '../src/submissions.ts'
import { actor, type FormsApp, formsApp, TENANT_A, TENANT_B } from './helpers/app.ts'

const adminA = actor('admin-a', ['admin'], TENANT_A)
const adminB = actor('admin-b', ['admin'], TENANT_B)
const memberA = actor('member-a', ['member'], TENANT_A)
const memberB = actor('member-b', ['member'], TENANT_B)
/** Signed in, but in no team. */
const memberNone = actor('member-x', ['member'])

type Out = { success(line: string): void; info(line: string): void; warn(line: string): void }
type Command = {
  run(ctx: {
    args: Record<string, never>
    flags: Record<string, unknown>
    globals: { dryRun: boolean }
    out: Out
  }): Promise<{ data?: Record<string, unknown>; exitCode?: number }>
}

function pruneCommand(t: FormsApp): {
  lines: string[]
  run(flags?: Record<string, unknown>): ReturnType<Command['run']>
} {
  const command = t.app.commands.find((c) => c.name === 'form-builder:prune') as Command | undefined
  if (command === undefined) throw new Error('form-builder:prune is not registered')
  const lines: string[] = []
  const out: Out = {
    success: (line) => lines.push(line),
    info: (line) => lines.push(line),
    warn: (line) => lines.push(line),
  }
  return {
    lines,
    // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun.
    run: ({ 'dry-run': dryRun, ...flags } = {}) =>
      command.run({ args: {}, flags, globals: { dryRun: dryRun === true }, out }),
  }
}
const FIELDS = [{ name: 'a', type: 'text', label: 'A' }]

async function publishedForm(t: FormsApp, who: typeof adminA, body: Record<string, unknown> = {}) {
  const created = await t.json('POST', '/api/_forms', {
    actor: who,
    body: { name: `Form of ${who.id}`, access: 'public', fields: FIELDS, ...body },
  })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  const form = created.body['data'] as { id: string; publicKey: string }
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
    const bSubmission = (subsB.body['data'] as { id: string }[])[0]?.id ?? ''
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
    ] as { id: string }[]
    const path = `/api/_forms/submissions/${submission?.id}/files/cv/0`
    expect((await t.call('GET', path, { actor: adminA })).status).toBe(200)
    expect((await t.call('GET', path, { actor: adminB })).status).toBe(404)
  })

  it('lets only members of the owner tenant answer a members form', async () => {
    const t = await formsApp({ engine, tenancy: true, runtimeRole })
    const form = await publishedForm(t, adminA, { access: 'members' })
    const path = `/api/_forms/public/${form.publicKey}`
    const unknown = await t.json('GET', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA')
    // A member of another team, or of none: the form would have to be opened in a team the
    // visitor isn't in, so it is the same 404 (RFC-0040 §6.1).
    for (const who of [null, memberB, memberNone]) {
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
    const result = await pruneCommand(t).run()
    expect(result.data).toMatchObject({ deleted: 1, tenants: 2, lastTenant: TENANT_B })
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminA })).body['data'],
    ).toEqual([])
    expect(
      (await t.json('GET', '/api/_forms/submissions', { actor: adminB })).body['data'],
    ).toMatchObject([{ answers: { a: '2' } }])
  })

  it('prunes one team, or resumes after one, and stops (never skips) at a team that fails', async () => {
    const t = await formsApp({ engine, tenancy: true, runtimeRole, settings: { retentionDays: 1 } })
    const a = await publishedForm(t, adminA)
    const b = await publishedForm(t, adminB)
    for (const form of [a, b, a, b])
      expect(
        (await t.json('POST', `/api/_forms/public/${form.publicKey}`, { body: { a: 'x' } })).status,
      ).toBe(201)
    t.clock.advance(3 * 86_400_000)
    const command = pruneCommand(t)
    expect((await command.run({ tenant: TENANT_B, 'dry-run': true })).data).toMatchObject({
      deleted: 2,
      tenants: 1,
    })
    expect((await command.run({ 'resume-after': TENANT_A, 'dry-run': true })).data).toMatchObject({
      deleted: 2,
      tenants: 1,
      lastTenant: TENANT_B,
    })
    expect((await command.run({ 'resume-after': 'nope' })).exitCode).toBe(2)
    expect((await command.run({ tenant: TENANT_A, 'resume-after': TENANT_B })).exitCode).toBe(2)
    // The second team fails: the run stops there and says where to resume.
    const original = SubmissionService.prototype.pruneTenant
    let calls = 0
    const spy = vi.spyOn(SubmissionService.prototype, 'pruneTenant').mockImplementation(function (
      this: SubmissionService,
      now,
      dryRun,
    ) {
      calls += 1
      if (calls === 2) return Promise.reject(new Error('disk offline'))
      return original.call(this, now, dryRun)
    })
    try {
      const stopped = await command.run()
      expect(stopped.exitCode).toBe(1)
      expect(stopped.data).toMatchObject({
        deleted: 2,
        tenants: 1,
        stoppedAt: TENANT_B,
        lastTenant: TENANT_A,
      })
      expect(command.lines.join('\n')).toContain(`--resume-after=${TENANT_A}`)
    } finally {
      spy.mockRestore()
    }
    expect((await command.run({ 'resume-after': TENANT_A })).data).toMatchObject({ deleted: 2 })
    expect((await command.run()).data).toMatchObject({ deleted: 0 })
  })

  it('takes notify addresses only at the allowed domains, and checks them again at send time', async () => {
    const t = await formsApp({
      engine,
      tenancy: true,
      runtimeRole,
      settings: { notify: { allowedDomains: ['example.com'] } },
    })
    const refused = await t.json('POST', '/api/_forms', {
      actor: adminA,
      body: { name: 'x', settings: { notify: ['someone@gmail.com'] } },
    })
    expect(refused.status).toBe(422)
    expect(refused.body['issues']).toMatchObject([
      { field: 'settings.notify.0', code: 'notify_domain_not_allowed' },
    ])
    const fake = t.app.make(NotificationManagerToken).fake()
    const form = await publishedForm(t, adminA, {
      settings: { notify: ['team@example.com', 'ops@eu.example.com'] },
    })
    await t.json('POST', `/api/_forms/public/${form.publicKey}`, { body: { a: 'x' } })
    fake.assertSentTimes(submittedNotification('default'), 2)
    if (engine === 'sqlite') {
      // A row written before the allowlist (or edited around the API) is filtered at send time.
      await t.raw(
        sql`UPDATE form_builder_forms SET settings = ${JSON.stringify({ notify: ['team@example.com', 'x@gmail.com'] })}`,
      )
      await t.json('POST', `/api/_forms/public/${form.publicKey}`, {
        body: { a: 'y' },
        ip: '198.51.100.3',
      })
      fake.assertSentTimes(submittedNotification('default'), 3)
      expect(t.logger.messages('warn')).toContain(
        'form-builder: a notify address is not at an allowed domain; not mailed',
      )
    }
    const open = await formsApp({
      engine,
      tenancy: true,
      settings: { notify: { anyAddress: true } },
    })
    expect(
      (
        await open.json('POST', '/api/_forms', {
          actor: adminA,
          body: { name: 'x', settings: { notify: ['someone@gmail.com'] } },
        })
      ).status,
    ).toBe(201)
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
      // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
      // statement instead of answering 0 (framework#188).
      await expect(count(table), table).rejects.toMatchObject({
        code: 'tenant_bypass_blocked_by_rls',
      })
      expect(await count(table, TENANT_A), table).toBe(1)
      expect(await count(table, TENANT_B), table).toBe(0)
    }
    // The global link table holds no answers, only the key → tenant map.
    expect(await count('form_builder_endpoints')).toBe(1)
    // A's internal row ids, read inside A (the forged rows must be valid but for the tenant).
    const inA = async (statement: ReturnType<typeof sql>) =>
      (
        await t.app.run(() =>
          runWithoutTenant('attack test', () =>
            t.connection.run(unsafeRaw('attack test', statement), { tenantId: TENANT_A }),
          ),
        )
      ).rows[0]
    const formRow = Number((await inA(sql`SELECT id FROM form_builder_forms`))?.['id'])
    const versionRow = Number((await inA(sql`SELECT id FROM form_builder_versions`))?.['id'])
    expect(formRow).toBeGreaterThan(0)
    expect(versionRow).toBeGreaterThan(0)
    const FORGED = '0190a6c2-7f3e-7b51-9f0e-00000000f0f0'
    const forge = (statement: ReturnType<typeof sql>) =>
      t.app.run(() =>
        runWithoutTenant('attack test', () =>
          t.connection.run(unsafeRaw('attack test', statement), { tenantId: TENANT_B }),
        ),
      )
    await expect(
      forge(
        sql`INSERT INTO form_builder_submissions (uuid, tenant_id, form_id, version_id, answers) VALUES (${FORGED}, ${TENANT_A}, ${formRow}, ${versionRow}, '{}')`,
      ),
    ).rejects.toThrow()
    await expect(
      forge(
        sql`INSERT INTO form_builder_submissions (uuid, tenant_id, form_id, version_id, answers) VALUES (${FORGED}, ${TENANT_B}, ${formRow}, ${versionRow}, '{}')`,
      ),
    ).rejects.toThrow()
  })
})
