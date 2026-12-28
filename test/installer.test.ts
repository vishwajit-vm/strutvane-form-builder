/**
 * The installer through the framework's real installer kit on a skeleton-shaped app.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { findTableClashes, formTablesIn } from '../src/install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('form-builder-install-')
  for (const dir of [
    'bootstrap',
    'config',
    join('database', 'migrations'),
    join('app', 'policies'),
  ])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  it('writes config, policy, migration and the disk key, and lists the provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    expect(read(root, MIGRATION_PATH)).toContain("'form_builder_forms'")
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    expect(read(root, MIGRATION_PATH)).not.toContain('global: true')
    expect(read(root, '.env')).toContain('FORM_BUILDER_DISK=local')
    expect(read(root, '.env.example')).toContain('FORM_BUILDER_DISK=local')
    expect(read(root, CONFIG_PATH)).toContain("env.string('FORM_BUILDER_DISK', 'local')")
    expect(read(root, MIGRATION_PATH)).toContain("t.uuid('uuid')")
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import { FormBuilderServiceProvider } from '@strutvane/form-builder/provider'",
    )
    expect(read(root, 'config/index.ts')).toContain("import formBuilder from './form-builder.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('the policy stub denies every ability', async () => {
    for (const ability of [
      'viewAny',
      'view',
      'create',
      'update',
      'delete',
      'submit',
      'viewSubmissions',
      'deleteSubmissions',
      'exportSubmissions',
    ])
      expect(POLICY_SOURCE).toMatch(
        new RegExp(`  ${ability}\\(user: AuthUser \\| null[^]*?return false`),
      )
    expect(POLICY_SOURCE).not.toMatch(/return true/)
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    expect(read(on, MIGRATION_PATH)).toContain('{ internal: true, global: true }')
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
  })

  it('uses the app’s tenant column and makes tenant keys composite', async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'), {
      timeoutMs: 60_000,
    })
    const submissions = replay.state.tables.find((t) => t.name === 'form_builder_submissions')
    expect(submissions?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    expect(submissions?.columns.find((c) => c.name === 'form_id')?.references).toMatchObject({
      table: 'form_builder_forms',
      onDelete: 'cascade',
      tenant: { column: 'team_id', parentColumn: 'team_id' },
    })
    expect(submissions?.columns.find((c) => c.name === 'version_id')?.references).toMatchObject({
      table: 'form_builder_versions',
      tenant: { column: 'team_id' },
    })
    const endpoints = replay.state.tables.find((t) => t.name === 'form_builder_endpoints')
    expect(endpoints?.global).toBe(true)
    expect(endpoints?.columns.some((c) => c.tenant === true)).toBe(false)
    for (const table of replay.state.tables) expect(table.internal, table.name).toBe(true)
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it('is idempotent and keeps the app’s own files', async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('refuses, changing nothing, when the app already has a table under one of its names', async () => {
    for (const source of [
      "schema.create('form_builder_forms', (t) => {})",
      "await schema.table('form_builder_submissions', (t) => {})",
      "schema.rename('old_forms', 'form_builder_versions')",
      'export const Forms = Model("form_builder_endpoints", {})',
      'await db.run(sql`CREATE TABLE IF NOT EXISTS public."form_builder_forms" (id int)`)',
    ]) {
      const root = skeleton()
      mkdirSync(join(root, 'database', 'migrations', 'nested'), { recursive: true })
      writeFileSync(join(root, 'database', 'migrations', 'nested', 'mine.ts'), source)
      const before = read(root, 'bootstrap/providers.ts')
      const error = await runInstaller(installer, { projectRoot: root }).then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(String(error), source).toContain('database/migrations/nested/mine.ts')
      expect(String(error), source).toContain('Nothing was changed')
      expect(read(root, 'bootstrap/providers.ts')).toBe(before)
      expect(read(root, '.env')).toBe('APP_NAME=Blog\n')
      expect(() => read(root, CONFIG_PATH)).toThrow()
    }
  })

  it('skips its own migration, mentions in column names and other tables, and reruns cleanly', async () => {
    const root = skeleton()
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    writeFileSync(
      join(root, 'app', 'models', 'note.model.ts'),
      "t.json('form_builder_forms'); Model('notes', {}); schema.create('form_builder_formsx')",
    )
    await runInstaller(installer, { projectRoot: root })
    expect(await findTableClashes(root, [MIGRATION_PATH])).toEqual([])
    // Without the skip, the package's own migration is (rightly) a declaration.
    const own = await findTableClashes(root, [])
    expect([...new Set(own.map((c) => c.path))]).toEqual([MIGRATION_PATH])
    expect(own.map((c) => c.table)).toEqual([
      'form_builder_forms',
      'form_builder_versions',
      'form_builder_submissions',
      'form_builder_endpoints',
    ])
    await runInstaller(installer, { projectRoot: root })
    expect(formTablesIn("schema.create('FORM_BUILDER_FORMS')")).toEqual(['form_builder_forms'])
    expect(formTablesIn('create table [dbo].[form_builder_versions] (x int)')).toEqual([
      'form_builder_versions',
    ])
  })

  it('uninstalls the provider and config entry, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, MIGRATION_PATH)).toContain("'form_builder_forms'")
  })
})
