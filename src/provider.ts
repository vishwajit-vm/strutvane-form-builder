/**
 * `FormBuilderServiceProvider`: binds the form builder, serves its routes, registers its
 * screens, messages, notification and the prune command (RFC-0040).
 *
 * Connections used (integration map): container tokens (`PolicyRegistryToken`, `LoggerToken`,
 * `ClockToken`, `IdGeneratorToken`, `MessagesToken`, `StorageManagerToken`, `CacheToken`,
 * `KeyringToken`, `NotificationManagerToken`, `ScreenRegistryToken`, and its own
 * `FormBuilderServiceToken`), HTTP routes, the manifest's screens, a console command and the
 * installer.
 *
 * At boot it refuses (`form_builder_invalid_config`) a disk that isn't private (RFC-0040 §8) and
 * an app without a keyring to key its rate-limit counters (§6.3): both would be quiet holes.
 *
 * @module
 */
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
  IdGeneratorToken,
  LoggerToken,
  MessagesToken,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import { FormBuilder } from './builder.ts'
import { pruneCommand } from './commands.ts'
import { diskIsPrivate } from './disks.ts'
import { FormBuilderError } from './errors.ts'
import { type AdminHandlers, createAdminHandlers } from './http/admin.ts'
import { createPublicHandlers, type PublicHandlers } from './http/public.ts'
import { FORM_BUILDER_MESSAGES, FORM_BUILDER_MESSAGES_EN } from './messages.ts'
import { TABLES } from './names.ts'
import { submittedNotification } from './notify.ts'
import { tableExists } from './orm.ts'
import type { CounterKey, Limiter } from './ratelimit.ts'
import { FORM_BUILDER_PACKAGE, formBuilderScreens } from './screens.ts'
import { FormService } from './service.ts'
import { CONFIG_KEY, type FormBuilderSettings, resolveSettings } from './settings.ts'
import { SubmissionService, tenantNow } from './submissions.ts'
import { FormBuilderServiceToken } from './tokens.ts'

export { FORM_BUILDER_TARGET } from './policy.ts'
export { FormBuilderServiceToken } from './tokens.ts'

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
  #secret: CounterKey | undefined
  #notification: ReturnType<typeof submittedNotification> | undefined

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
    const tenancy = tenancyOn(app)
    const forms = new FormService(settings, {
      tenancy,
      ids: () => app.make(IdGeneratorToken)(),
    })
    const notification = submittedNotification(settings.notify.queue)
    this.#notification = notification
    const submissions = new SubmissionService(forms, () => ({
      storage: app.make(StorageManagerToken),
      disk: settings.disk,
      tenant: tenantNow(),
    }))
    const builder = new FormBuilder(forms, submissions)
    app.container.value(FormBuilderServiceToken, builder)
    app.addMessages(FORM_BUILDER_MESSAGES_EN)

    if (settings.routes) {
      // Resolved on first use: the logger, policies, cache and notifications are bound by the
      // time a request arrives.
      let admin: AdminHandlers | undefined
      let open: PublicHandlers | undefined
      let limiter: Limiter | undefined
      const logger = () => app.make(LoggerToken).child({ module: 'form-builder' })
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
          // Derived at boot (refused there when missing): never a fallback key.
          secret: this.#secret ?? counterKey(app),
          trustedOrigins: trustedOrigins(app),
          notifications: () =>
            app.container.has(NotificationManagerToken)
              ? app.make(NotificationManagerToken)
              : undefined,
          notification,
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
    checkDisk(app, settings.disk)
    this.#secret = counterKey(app)
    if (this.#notification !== undefined && app.container.has(NotificationManagerToken))
      // So a queue worker of this app can render a queued submission mail.
      app.make(NotificationManagerToken).register(this.#notification)
    if (settings.screens && settings.routes && app.container.has(ScreenRegistryToken)) {
      const screens = app.make(ScreenRegistryToken).for(FORM_BUILDER_PACKAGE)
      for (const registration of formBuilderScreens(
        {
          path: settings.path,
          uiPath: settings.uiPath,
          permission: settings.viewPermission,
          tenancy: tenancyOn(app),
        },
        () => app.make(PolicyRegistryToken),
      ))
        screens.add(registration)
    }
  }
}

export default FormBuilderServiceProvider

/**
 * The key of the rate-limit counters: 32 bytes the app's keyring derives for
 * `form-builder.rate-limit` (its own purpose, so never the app key itself). Required: every
 * process sharing the cache must count the same buckets, and the hashes must not be reversible
 * with a known key, so there is no per-process fallback (RFC-0040 §6.3).
 *
 * @throws FormBuilderError `form_builder_invalid_config` without a usable keyring
 * @example
 * counterKey(app)
 */
export function counterKey(app: Application): CounterKey {
  try {
    if (app.container.has(KeyringToken))
      return app.make(KeyringToken).derive('form-builder.rate-limit')
  } catch (error) {
    throw new FormBuilderError('form_builder_invalid_config', {
      message:
        'The form builder keys its rate-limit counters with the app keyring, which could not derive a key. Set APP_KEY (node strut key:generate).',
      hint: error instanceof Error ? error.name : 'Set APP_KEY.',
    })
  }
  throw new FormBuilderError('form_builder_invalid_config', {
    message:
      'The form builder keys its rate-limit counters with the app keyring (KeyringToken), which is not bound. Set APP_KEY (node strut key:generate).',
  })
}

/**
 * The app's own origin from `config/app.ts` `url` (`APP_URL`), for the public same-origin check:
 * behind a proxy that rewrites `Host` the request alone names another origin. Empty when unset or
 * not a URL.
 *
 * @example
 * trustedOrigins(app) // ['https://crm.example.com']
 */
export function trustedOrigins(app: Application): readonly string[] {
  const repository = app.configRepository
  const config = repository.has('app') ? repository.get('app') : undefined
  const url =
    typeof config === 'object' && config !== null ? (config as { url?: unknown }).url : undefined
  if (typeof url !== 'string') return []
  try {
    return [new URL(url).origin]
  } catch {
    return []
  }
}

/**
 * Refuse a disk that isn't declared, or isn't private (RFC-0040 §8): uploaded answers are
 * personal data, served to staff only after a policy check.
 *
 * @throws FormBuilderError `form_builder_invalid_config`, naming `disk`
 * @example
 * checkDisk(app, 'local')
 */
export function checkDisk(app: Application, disk: string): void {
  const storage = app.make(StorageManagerToken)
  if (!storage.names().includes(disk))
    throw new FormBuilderError('form_builder_invalid_config', {
      message: `config/form-builder.ts: disk must name a disk from config/filesystems.ts (one of: ${storage.names().join(', ')}).`,
    })
  const repository = app.configRepository
  const filesystems = repository.has('filesystems') ? repository.get('filesystems') : undefined
  if (!diskIsPrivate(storage, disk, { basePath: app.basePath, filesystems }))
    throw new FormBuilderError('form_builder_invalid_config', {
      message:
        'config/form-builder.ts: disk must be a private disk declared in config/filesystems.ts (no url, not public, not served under public/ or a storage:link folder); uploaded answers are personal data.',
    })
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
