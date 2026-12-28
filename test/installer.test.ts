/**
 * The installer through the framework's real installer kit on a skeleton-shaped app.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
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
  it('writes config, policy and migration and lists the provider and config, without env keys', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    expect(read(root, MIGRATION_PATH)).toContain("'form_builder_forms'")
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    expect(read(root, MIGRATION_PATH)).not.toContain('global: true')
    expect(read(root, '.env')).toBe('APP_NAME=Blog\n')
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

  it('uninstalls the provider and config entry, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, MIGRATION_PATH)).toContain("'form_builder_forms'")
  })
})
