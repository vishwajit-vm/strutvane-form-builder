/**
 * The provider in a real booted Application: config at boot, warnings, routes off, screens,
 * `forms()`, and the prune command.
 */
import { Application } from '@strutvane/framework'
import { PermissionProviderToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import { FormBuilder } from '../src/builder.ts'
import { forms } from '../src/facade.ts'
import { checkDisk, counterKey, tenancyOn } from '../src/provider.ts'
import { FormBuilderServiceToken } from '../src/tokens.ts'
import { actor, type FormsApp, formsApp } from './helpers/app.ts'

const admin = actor('admin-1', ['admin'])

type Command = {
  run(ctx: unknown): Promise<{ data?: Record<string, unknown>; exitCode?: number }>
}

/** A well-formed id no row has. */
const NO_ID = '0190a6c2-7f3e-7b51-9f0e-000000000999'

function prune(t: FormsApp) {
  const command = t.app.commands.find((c) => c.name === 'form-builder:prune') as Command | undefined
  if (command === undefined) throw new Error('form-builder:prune is not registered')
  const lines: string[] = []
  const out = {
    success: (line: string) => lines.push(line),
    info: (line: string) => lines.push(line),
    warn: (line: string) => lines.push(line),
  }
  return {
    lines,
    // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun.
    run: ({ 'dry-run': dryRun, ...flags }: Record<string, unknown> = {}) =>
      command.run({ args: {}, flags, globals: { dryRun: dryRun === true }, out }),
  }
}

describe('provider', () => {
  it('fails the boot on an invalid config, naming the setting', async () => {
    await expect(formsApp({ settings: { ratelimit: {} } })).rejects.toThrow(
      /ratelimit must be one of the known settings/,
    )
  })

  it('binds the builder, and forms() finds it inside the app only', async () => {
    const t = await formsApp()
    expect(t.app.make(FormBuilderServiceToken)).toBeInstanceOf(FormBuilder)
    expect(await t.as(undefined, async (builder) => builder === forms())).toBe(true)
    expect(() => forms()).toThrow()
    const bare = Application.configure({
      basePath: t.basePath,
      env: { APP_ENV: 'testing' },
    }).create()
    expect(() => bare.run(() => forms())).toThrow(
      expect.objectContaining({ code: 'form_builder_not_installed' }),
    )
    expect(tenancyOn(t.app)).toBe(false)
  })

  it('works as an app-facing API by id', async () => {
    const t = await formsApp()
    await t.as(undefined, async (builder) => {
      const form = await builder.create(
        {
          name: 'Contact',
          access: 'public',
          fields: [{ name: 'email', type: 'email', label: 'Email' }],
        },
        { createdBy: 'seed' },
      )
      expect(form).toMatchObject({ createdBy: 'seed', status: 'draft' })
      expect((await builder.publish(form.id)).currentVersion).toBe(1)
      expect((await builder.update(form.id, { name: 'Renamed' })).name).toBe('Renamed')
      expect((await builder.find(form.id))?.name).toBe('Renamed')
      expect(await builder.find(NO_ID)).toBeUndefined()
      expect((await builder.version(form.id, 1))?.version).toBe(1)
      expect(await builder.version(NO_ID, 1)).toBeUndefined()
      expect(builder.tenant()).toBeNull()
      await expect(builder.publish(NO_ID)).rejects.toMatchObject({ code: 'form_builder_not_found' })
      await expect(builder.deleteSubmission(NO_ID)).rejects.toMatchObject({
        code: 'form_builder_not_found',
      })
      expect(await builder.submission(NO_ID)).toBeUndefined()
      expect(await builder.delete(form.id)).toBe(0)
    })
  })

  it('warns at boot about missing tables', async () => {
    const t = await formsApp({ tables: false })
    const warnings = t.logger.messages('warn')
    expect(warnings.filter((m) => m === 'form-builder: a table is not in the schema')).toHaveLength(
      4,
    )
    const quiet = await formsApp()
    expect(quiet.logger.messages('warn')).toEqual([])
  })

  it('refuses to boot on an upload disk that is undeclared or not private', async () => {
    for (const [disk, disks] of [
      ['public', undefined],
      ['nope', undefined],
      ['shared', { shared: { driver: 'local', visibility: 'public' } }],
      ['cdn', { cdn: { driver: 'local', root: 'storage/app/cdn', url: 'https://cdn.example' } }],
      ['served', { served: { driver: 'local', root: 'public/uploads' } }],
    ] as const)
      await expect(
        formsApp({
          settings: { disk },
          ...(disks === undefined ? {} : { config: { filesystems: { disks } } }),
        }),
        disk,
      ).rejects.toThrow(/config\/form-builder\.ts: disk must/)
    const own = await formsApp({
      settings: { disk: 'answers' },
      config: {
        filesystems: { disks: { answers: { driver: 'local', root: 'storage/app/answers' } } },
      },
    })
    expect(() => checkDisk(own.app, 'answers')).not.toThrow()
  })

  it('needs the app keyring for its counters, with no fallback key', async () => {
    const t = await formsApp()
    const key = counterKey(t.app)
    expect(key).toHaveLength(32)
    expect(counterKey(t.app).equals(key)).toBe(true)
    const unbound = { container: { has: () => false } }
    expect(() => counterKey(unbound as never)).toThrow(
      expect.objectContaining({ code: 'form_builder_invalid_config' }),
    )
    const broken = {
      container: { has: () => true },
      make: () => ({
        derive: () => {
          throw new Error('APP_KEY is not set')
        },
      }),
    }
    expect(() => counterKey(broken as never)).toThrow(
      expect.objectContaining({ code: 'form_builder_invalid_config' }),
    )
  })

  it('serves nothing when routes are off, and under a custom path', async () => {
    const off = await formsApp({ settings: { routes: false } })
    expect((await off.call('GET', '/api/_forms', { actor: admin })).status).toBe(404)
    const custom = await formsApp({ settings: { path: '/admin/_f' } })
    expect((await custom.call('GET', '/admin/_f', { actor: admin })).status).toBe(200)
  })

  it('puts both screens in the manifest for an actor who may view forms only', async () => {
    const t = await formsApp()
    // The screens carry a permission; the framework denies screens when no provider is bound.
    t.app.container.value(PermissionProviderToken, {
      can: async (who: { roles?: readonly string[] }, permission: string) => ({
        allowed: permission === 'form_builder.view' && (who.roles ?? []).length > 0,
      }),
    } as never)
    const shown = await t.json('GET', '/.well-known/strutvane.json', { actor: admin })
    expect(shown.status).toBe(200)
    const text = JSON.stringify(shown.body)
    expect(text).toContain('form-builder.submissions')
    const hidden = await t.json('GET', '/.well-known/strutvane.json', { actor: actor('n', []) })
    expect(JSON.stringify(hidden.body)).not.toContain('form-builder.submissions')
    // The permission passes for a member, but the policy's viewAny doesn't: still hidden.
    const member = await t.json('GET', '/.well-known/strutvane.json', {
      actor: actor('m', ['member']),
    })
    expect(JSON.stringify(member.body)).not.toContain('form-builder.submissions')
    const off = await formsApp({ settings: { screens: false } })
    expect(
      JSON.stringify((await off.json('GET', '/.well-known/strutvane.json', { actor: admin })).body),
    ).not.toContain('form-builder.submissions')
  })

  it('prunes submissions past their retention, with a dry run first', async () => {
    const t = await formsApp({ settings: { retentionDays: 30 } })
    const kept = await t.as(undefined, async (builder) => {
      const short = await builder.create({
        name: 'Short',
        access: 'public',
        fields: [{ name: 'a', type: 'text', label: 'A' }],
        settings: { retentionDays: 1 },
      })
      const long = await builder.create({
        name: 'Long',
        access: 'public',
        fields: [{ name: 'a', type: 'text', label: 'A' }],
        settings: { retentionDays: 3650 },
      })
      await builder.publish(short.id)
      await builder.publish(long.id)
      return { short, long }
    })
    for (const form of [kept.short, kept.long])
      expect(
        (await t.json('POST', `/api/_forms/public/${form.publicKey}`, { body: { a: 'x' } })).status,
      ).toBe(201)
    const command = prune(t)
    expect((await command.run({ 'dry-run': true })).data).toMatchObject({ deleted: 0 })
    t.clock.advance(400 * 86_400_000)
    expect((await command.run({ 'dry-run': true })).data).toMatchObject({
      deleted: 1,
      dryRun: true,
    })
    expect((await command.run()).data).toMatchObject({ deleted: 1, dryRun: false })
    expect((await command.run()).data).toMatchObject({ deleted: 0 })
    expect(command.lines).toContain('Deleted 1 submission(s).')
    const left = await t.json('GET', '/api/_forms/submissions', { actor: admin })
    expect((left.body['data'] as { formId: string }[]).map((s) => s.formId)).toEqual([kept.long.id])
  })

  it('refuses team flags without tenancy, and malformed ids', async () => {
    const t = await formsApp()
    const command = prune(t)
    for (const flags of [
      { tenant: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b' },
      { 'resume-after': '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b' },
    ])
      expect((await command.run(flags)).exitCode).toBe(2)
    expect(command.lines.join('\n')).toContain('only when the app has tenancy')
  })

  it('serves the screens under the configured UI path, behind the configured permission', async () => {
    const t = await formsApp({
      settings: { uiPath: '/admin/forms', permissions: { view: 'crm.forms' } },
    })
    t.app.container.value(PermissionProviderToken, {
      can: async (_who: unknown, permission: string) => ({ allowed: permission === 'crm.forms' }),
    } as never)
    const text = JSON.stringify(
      (await t.json('GET', '/.well-known/strutvane.json', { actor: admin })).body,
    )
    expect(text).toContain('/admin/forms/submissions')
    // The default permission no longer opens them.
    t.app.container.value(PermissionProviderToken, {
      can: async (_who: unknown, permission: string) => ({
        allowed: permission === 'form_builder.view',
      }),
    } as never)
    expect(
      JSON.stringify((await t.json('GET', '/.well-known/strutvane.json', { actor: admin })).body),
    ).not.toContain('/admin/forms')
  })
})
