/**
 * `FormBuilderServiceProvider`: binds the form builder, serves its routes, registers its
 * screens, messages and the prune command (RFC-0040).
 *
 * Connections used (integration map): container tokens (`PolicyRegistryToken`, `LoggerToken`,
 * `ClockToken`, `MessagesToken`, `StorageManagerToken`, `CacheToken`, `KeyringToken`, `NotificationManagerToken`,
 * `ScreenRegistryToken`, and its own `FormBuilderToken`), HTTP routes, the manifest's screens, a
 * console command and the installer.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import {
  type Application,
  CacheToken,
  KeyringToken,
  NotificationManagerToken,
  PolicyRegistryToken,
  RateLimiter,
  ServiceProvider,
  StorageManagerToken,
} from '@strutvane/framework'
import {
  ClockToken,
  LoggerToken,
  MessagesToken,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import { FormBuilder } from './builder.ts'
import { pruneCommand } from './commands.ts'
import { type AdminHandlers, createAdminHandlers } from './http/admin.ts'
import { createPublicHandlers, type PublicHandlers } from './http/public.ts'
import { FORM_BUILDER_MESSAGES, FORM_BUILDER_MESSAGES_EN } from './messages.ts'
import { TABLES } from './names.ts'
import { tableExists } from './orm.ts'
import type { Limiter } from './ratelimit.ts'
import { saltOf } from './ratelimit.ts'
import { FORM_BUILDER_PACKAGE, formBuilderScreens } from './screens.ts'
import { FormService } from './service.ts'
import { CONFIG_KEY, type FormBuilderSettings, resolveSettings } from './settings.ts'
import { SubmissionService, tenantNow } from './submissions.ts'
import { FormBuilderToken } from './tokens.ts'

export { FORM_BUILDER_TARGET } from './policy.ts'
export { FormBuilderToken } from './tokens.ts'

/**
 * The provider. Listed in `bootstrap/providers.ts` by `node strut install:form-builder`.
 *
 * @example
 * // bootstrap/providers.ts
 * import { FormBuilderServiceProvider } from '@strutvane/form-builder/provider'
 * export default [FormBuilderServiceProvider]
 */
export class FormBuilderServiceProvider extends ServiceProvider {
  #settings: FormBuilderSettings | undefined

  /** The resolved settings (after `register`). */
  get settings(): FormBuilderSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    const forms = new FormService(settings)
    const submissions = new SubmissionService(forms, () => ({
      storage: app.make(StorageManagerToken),
      disk: settings.disk,
      tenant: tenantNow(),
    }))
    const builder = new FormBuilder(forms, submissions)
    app.container.value(FormBuilderToken, builder)
    app.addMessages(FORM_BUILDER_MESSAGES_EN)

    if (settings.routes) {
      // Resolved on first use: the logger, policies, cache and notifications are bound by the
      // time a request arrives.
      let admin: AdminHandlers | undefined
      let open: PublicHandlers | undefined
      let limiter: Limiter | undefined
      const logger = () => app.make(LoggerToken).child({ module: 'form-builder' })
      const tenancy = tenancyOn(app)
      const adminReady = (): AdminHandlers => {
        admin ??= createAdminHandlers({
          builder,
          policies: () => app.make(PolicyRegistryToken),
          logger: logger(),
          tenancy,
        })
        return admin
      }
      const publicReady = (): PublicHandlers => {
        open ??= createPublicHandlers({
          builder,
          policies: () => app.make(PolicyRegistryToken),
          logger: logger(),
          tenancy,
          limiter: () => {
            if (limiter === undefined && app.container.has(CacheToken))
              limiter = new RateLimiter(app.make(CacheToken).store())
            return limiter
          },
          salt: rateLimitSalt(app),
          notifications: () =>
            app.container.has(NotificationManagerToken)
              ? app.make(NotificationManagerToken)
              : undefined,
          thanks: () =>
            app.container.has(MessagesToken)
              ? app.make(MessagesToken).format('form-builder.submit.thanks')
              : (FORM_BUILDER_MESSAGES['form-builder.submit.thanks'] ?? ''),
        })
        return open
      }
      app.addRoutes(
        (router) => {
          // Static segments first, so `/submissions` and `/public/…` never read as a `{form}` id.
          router.get('/', (ctx) => adminReady().list(ctx)).name('form-builder.index')
          router.post('/', (ctx) => adminReady().create(ctx)).name('form-builder.store')
          router
            .get('/submissions', (ctx) => adminReady().submissions(ctx))
            .name('form-builder.submissions.index')
          router
            .get('/submissions/{submission}', (ctx) => adminReady().submission(ctx))
            .name('form-builder.submissions.show')
          router
            .delete('/submissions/{submission}', (ctx) => adminReady().destroySubmission(ctx))
            .name('form-builder.submissions.destroy')
          router
            .get('/submissions/{submission}/files/{field}/{index}', (ctx) => adminReady().file(ctx))
            .name('form-builder.submissions.file')
          router
            .get('/public/{key}', (ctx) => publicReady().show(ctx))
            .name('form-builder.public.show')
          router
            .post('/public/{key}', (ctx) => publicReady().submit(ctx))
            .name('form-builder.public.submit')
          router.get('/{form}', (ctx) => adminReady().show(ctx)).name('form-builder.show')
          router.patch('/{form}', (ctx) => adminReady().update(ctx)).name('form-builder.update')
          router.delete('/{form}', (ctx) => adminReady().destroy(ctx)).name('form-builder.destroy')
          router
            .post('/{form}/publish', (ctx) => adminReady().publish(ctx))
            .name('form-builder.publish')
          router
            .get('/{form}/versions/{version}', (ctx) => adminReady().version(ctx))
            .name('form-builder.version')
          router
            .get('/{form}/export', (ctx) => adminReady().exportCsv(ctx))
            .name('form-builder.export')
        },
        { prefix: settings.path, group: 'api' },
      )
    }

    app.addCommand(
      pruneCommand({
        submissions: () => builder.submissions,
        now: () => new Date(app.make(ClockToken).now()),
        tenancy: () => tenancyOn(app),
        run: (work) => app.run(work),
      }),
    )
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: 'form-builder' })
    for (const table of TABLES)
      if (!tableExists(table))
        logger.warn('form-builder: a table is not in the schema', {
          table,
          hint: 'Run node strut migrate (node strut install:form-builder writes the migration).',
        })
    if (diskLooksPublic(app, settings.disk))
      logger.warn('form-builder: the upload disk looks public', {
        disk: settings.disk,
        hint: 'Submissions hold personal data: set disk in config/form-builder.ts to a private disk.',
      })
    if (settings.screens && settings.routes && app.container.has(ScreenRegistryToken)) {
      const screens = app.make(ScreenRegistryToken).for(FORM_BUILDER_PACKAGE)
      for (const registration of formBuilderScreens(
        settings.path,
        () => app.make(PolicyRegistryToken),
        tenancyOn(app),
      ))
        screens.add(registration)
    }
  }
}

export default FormBuilderServiceProvider

/**
 * The salt of the rate limiter's address hashes: derived through the app's keyring (its own
 * purpose, so it is never the key itself). Without a keyring (no `APP_KEY`), a random salt for
 * this process: counters still work, and the hashes can't be reversed with a known salt.
 *
 * @example
 * rateLimitSalt(app)
 */
export function rateLimitSalt(app: Application): string {
  try {
    if (app.container.has(KeyringToken))
      return saltOf(app.make(KeyringToken).derive('form-builder.rate-limit').toString('hex'))
  } catch {
    // No usable key: fall through to a per-process salt.
  }
  return saltOf(randomBytes(32).toString('hex'))
}

/**
 * Does the app have tenancy (`config/tenancy.ts` with `enabled: true`)?
 *
 * @example
 * tenancyOn(app) // false
 */
export function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (
    typeof tenancy === 'object' &&
    tenancy !== null &&
    (tenancy as { readonly enabled?: unknown }).enabled === true
  )
}

/**
 * Is the disk named `public`, or configured with public visibility or a public URL? A heuristic
 * for a boot warning only (RFC-0040 §14 Q4); files are always written `private`.
 */
function diskLooksPublic(app: Application, disk: string): boolean {
  if (disk === 'public') return true
  const repository = app.configRepository
  const files: unknown = repository.has('filesystems') ? repository.get('filesystems') : undefined
  if (typeof files !== 'object' || files === null) return false
  const disks = (files as { readonly disks?: unknown }).disks
  if (typeof disks !== 'object' || disks === null || !Object.hasOwn(disks, disk)) return false
  const entry: unknown = (disks as Readonly<Record<string, unknown>>)[disk]
  if (typeof entry !== 'object' || entry === null) return false
  const { visibility, public: exposed } = entry as {
    readonly visibility?: unknown
    readonly public?: unknown
  }
  return (
    visibility === 'public' || exposed === true || (typeof exposed === 'object' && exposed !== null)
  )
}
