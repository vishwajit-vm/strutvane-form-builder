/**
 * `node strut install:form-builder [--tenancy | --no-tenancy]` (RFC-0040 §12): writes the
 * config, the deny-all policy and the migration (each only when missing), then lists the provider
 * and the config. Idempotent and order-independent; uninstall keeps files and tables.
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'

const PROVIDER = {
  specifier: '@strutvane/form-builder/provider',
  name: 'FormBuilderServiceProvider',
}
const CONFIG = { specifier: './form-builder.ts', name: 'formBuilder' }

/**
 * The installer the devkit runs.
 *
 * @example
 * await installer.install(ctx)
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/form-builder',
  description: 'Form builder: config, policy, migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (await ctx.fs.exists(MIGRATION_PATH))
      ctx.log.info(`${MIGRATION_PATH} exists; kept as it is.`)
    else {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      ctx.log.info(
        tenancy
          ? `Tenancy is on: forms and answers get the tenant column ${column} (and row-level security on PostgreSQL).`
          : 'Tenancy is off: forms are shared by the whole app. If the app has teams, run install:form-builder --tenancy before migrating.',
      )
    }
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the form builder tables.')
    ctx.log.info(`Say who may design forms and read answers in ${POLICY_PATH}.`)
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, the migration and the tables (they hold answers). Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Does the app have tenancy, and which column? `--tenancy` / `--no-tenancy` win; else
 * `config/tenancy.ts` (comments stripped) saying `enabled: true`.
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  const tenancy = typeof answer === 'boolean' ? answer : /\benabled\s*:\s*true\b/.test(code)
  return { tenancy, column }
}
