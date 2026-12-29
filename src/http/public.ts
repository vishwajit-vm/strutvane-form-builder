/**
 * The public routes (RFC-0040 §6.2, §6.3): `GET` and `POST /public/{key}`.
 *
 * - **Same 404, no enumeration:** an unknown or malformed key, a draft, a deleted form and a
 *   members form the caller may not submit all answer `404 form_builder_not_found`. A closed form
 *   answers `409` (the link's holder already knows it exists).
 * - **Same origin only:** a `POST` another site sends through a visitor's browser
 *   (`Sec-Fetch-Site` other than `same-origin`, or a foreign `Origin`) is the same 404, checked
 *   before anything else (0.1 has no cross-origin embedding).
 * - **The link table is an index, never the authority:** the key's hash is looked up in the global
 *   link table (its own statement; no transaction is open when the tenant switch starts), then the
 *   presented key is compared with the form's own key inside the form's tenant, in constant time.
 *   A mismatch (a tampered index row) is the same 404 and a warning. **Members forms never switch
 *   tenant:** the request's own tenant must already be the form's.
 * - **Abuse:** an address is counted on any link (`GET` and `POST`) before the key is looked up,
 *   and per form before the body is read; a form's own budget counts accepted answers only, and
 *   its upload bytes per hour are budgeted (`ratelimit.ts`). The honeypot answers exactly like a
 *   success and stores nothing; multipart limits come from the form itself; mails draw on a
 *   team budget and an inbox budget.
 * - **Validity is decided here**, by the validator compiled from the published version; a
 *   submission rendered from an older version is `409 form_builder_conflict`.
 *
 * @module
 */
import {
  type DefinedNotification,
  defer,
  exactOrigin,
  type HttpContext,
  type NotificationManager,
  type PolicyRegistry,
  parseMultipart,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import type { FormBuilder } from '../builder.ts'
import { type FieldDefinition, type FormDefinition, isPlainObject } from '../definition.ts'
import { FormBuilderError, invalid, issue } from '../errors.ts'
import { addressAllowed, type FormSettings } from '../input.ts'
import { isPublicKey, keysMatch } from '../keys.ts'
import { VERSION_KEY } from '../names.ts'
import {
  AFTER_RESPONSE_BUDGET_MS,
  notifySubmission,
  type SubmittedData,
  withinBudget,
} from '../notify.ts'
import type { Row } from '../orm.ts'
import { actorIdOf, mayForm } from '../policy.ts'
import {
  addressBucket,
  type CounterKey,
  countAccepted,
  countAddress,
  countForm,
  countUploadBytes,
  type Limiter,
  takeMail,
} from '../ratelimit.ts'
import type { LiveVersion } from '../service.ts'
import { settingsOfRow, subjectOf } from '../service.ts'
import type { Answers } from '../validator.ts'
import type { Handler } from './admin.ts'
import { MAX_FILES_PER_REQUEST, MAX_PARTS, MAX_TEXT_PART } from './limits.ts'
import { parseNoQuery } from './query.ts'
import { json, problem } from './respond.ts'
import { boundary } from './serve.ts'

/**
 * What the public handlers need. Services are resolved on use (bound by the time requests arrive).
 *
 * @example
 * createPublicHandlers({ builder, policies, logger, tenancy, limiter, secret, notifications, notification, thanks })
 */
export interface PublicHandlerOptions {
  readonly builder: FormBuilder
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: boolean
  /** The rate limiter (`undefined`: no cache bound; public requests are refused as unavailable). */
  readonly limiter: () => Limiter | undefined
  /** The key of the counters (the keyring's `form-builder.rate-limit`). */
  readonly secret: CounterKey
  /**
   * Origins the app also answers on besides the one a request names (`APP_URL`'s), as the
   * framework's CSRF check trusts them: a proxy that rewrites `Host` or ends TLS still passes.
   */
  readonly trustedOrigins: readonly string[]
  readonly notifications: () => NotificationManager | undefined
  /** The submission notification (built from `notify.queue`). */
  readonly notification: DefinedNotification<SubmittedData>
  /** The default thank-you text (catalog). */
  readonly thanks: () => string
}

/**
 * The public handlers.
 *
 * @example
 * router.get('/public/{key}', handlers.show)
 */
export interface PublicHandlers {
  readonly show: Handler
  readonly submit: Handler
}

/**
 * Did another site send this request through a visitor's browser? `Sec-Fetch-Site` present and
 * not `same-origin`, or an `Origin` present and neither the app's own (the scheme the client used
 * and the `Host` it asked for, already checked against the app's host allowlist by the kernel, as
 * the framework's CSRF check computes it) nor one of `trusted` (`APP_URL`'s origin). A request
 * with neither header (an older browser, a server posting on someone's behalf) passes: the rate
 * limits and the honeypot still apply.
 *
 * @example
 * if (crossOrigin(ctx, ['https://forms.example.com'])) return problem('form_builder_not_found')
 */
export function crossOrigin(ctx: HttpContext, trusted: readonly string[] = []): boolean {
  const headers = ctx.request.headers
  const site = headers.get('sec-fetch-site')
  if (site !== null && site.trim().toLowerCase() !== 'same-origin') return true
  const origin = headers.get('origin')
  if (origin === null) return false
  const sent = exactOrigin(origin)
  if (sent === undefined) return true
  const own = exactOrigin(
    `${ctx.state.secure ? 'https' : 'http'}://${headers.get('host') ?? ctx.url.host}`,
  )
  if (own !== undefined && sent === own) return false
  return !trusted.some((candidate) => exactOrigin(candidate) === sent)
}

/**
 * Build the public handlers.
 *
 * @example
 * const handlers = createPublicHandlers(options)
 */
export function createPublicHandlers(options: PublicHandlerOptions): PublicHandlers {
  const { builder, logger } = options
  const { forms, submissions } = builder
  const settings = forms.settings
  /** The "no cache" warning is logged once, not on every anonymous request. */
  let warnedNoCache = false

  /** The limiter, or `undefined` (warned once): public requests then answer 503. */
  const limiterOrWarn = (): Limiter | undefined => {
    const limiter = options.limiter()
    if (limiter === undefined && !warnedNoCache) {
      warnedNoCache = true
      logger.warn('form-builder: no cache is bound, so public links can not be rate limited', {
        hint: 'Configure a cache store (config/cache.ts); public links answer 503 until then.',
      })
    }
    return limiter
  }

  /**
   * Resolve the key and run `work` with the form row and its live version, or answer the same
   * 404. See the module docs for the index re-check and the members rule.
   */
  const open = async (
    ctx: HttpContext,
    key: string,
    work: (form: Row, live: LiveVersion) => Promise<Response>,
  ): Promise<Response> => {
    // The index lookup is one statement of its own: no transaction is open when the tenant
    // switch below starts (a transaction bound to one tenant refuses another).
    const target = await forms.resolveKey(key)
    if (target === undefined) return problem('form_builder_not_found')
    if (options.tenancy && target.tenant === null) return problem('form_builder_not_found')
    const inForm = async (switched: boolean): Promise<Response> => {
      const form = await forms.rowById(target.formId)
      if (form === undefined) return problem('form_builder_not_found')
      if (!keysMatch(String(form['public_key']), key)) {
        logger.warn('form-builder: endpoint index mismatch', { form: String(form['uuid']) })
        return problem('form_builder_not_found')
      }
      if (form['status'] === 'draft') return problem('form_builder_not_found')
      if (form['access'] !== 'public') {
        // Members only: never in a switched tenant, signed in, and allowed by the policy.
        if (switched || ctx.user === null) return problem('form_builder_not_found')
        if (!(await mayForm(options.policies(), 'submit', ctx.user, subjectOf(form))))
          return problem('form_builder_not_found')
      }
      if (form['status'] === 'closed') return problem('form_builder_closed')
      // A stored version that no longer passes is 503 and logged with the form's uuid.
      const live = await forms.currentVersion(form)
      if (live === undefined) return problem('form_builder_not_found')
      return work(form, live)
    }
    const owner = options.tenancy ? target.tenant : null
    if (owner === null || currentTenant() === owner) return inForm(false)
    return runWithTenant(owner, () => inForm(true))
  }

  return {
    show: (ctx) =>
      boundary(
        logger,
        'public.show',
        async () => {
          const key = ctx.param('key')
          if (!isPublicKey(key)) return problem('form_builder_not_found')
          const limiter = limiterOrWarn()
          if (limiter === undefined) return problem('form_builder_unavailable')
          await countAddress(limiter, settings.rateLimit, options.secret, ctx.ip)
          return open(ctx, key, async (form, live) => {
            parseNoQuery(ctx.query)
            const formSettings = settingsOfRow(form)
            return json(200, {
              data: {
                name: String(form['name']),
                version: live.version,
                fields: live.definition.fields.map(publicField),
                honeypot: settings.honeypot,
                successMessage: formSettings.successMessage ?? options.thanks(),
                multipart: hasFiles(live.definition),
              },
            })
          })
        },
        ctx.request,
      ),

    submit: (ctx) =>
      boundary(
        logger,
        'public.submit',
        async () => {
          // First: a cross-site post is refused before anything is counted, read or looked up.
          if (crossOrigin(ctx, options.trustedOrigins)) {
            // Debug only: an operator behind an unusual proxy can tell it from a real 404.
            logger.debug('form-builder: a cross-origin post was refused', {
              hint: 'Set APP_URL to the origin visitors use, or trustProxy in config/app.ts.',
            })
            return problem('form_builder_not_found')
          }
          const key = ctx.param('key')
          if (!isPublicKey(key)) return problem('form_builder_not_found')
          const limiter = limiterOrWarn()
          if (limiter === undefined) return problem('form_builder_unavailable')
          const limits = settings.rateLimit
          // Before the key is resolved or the body read, and with no link key in the counter:
          // made-up links are limited like real ones and can't each start fresh counters.
          await countAddress(limiter, limits, options.secret, ctx.ip)
          return open(ctx, key, async (form, live) => {
            const uuid = String(form['uuid'])
            const formRef = `${currentTenant() ?? ''}:${uuid}`
            await countForm(limiter, limits, options.secret, ctx.ip, formRef)
            parseNoQuery(ctx.query)
            const formSettings = settingsOfRow(form)
            const thanks = formSettings.successMessage ?? options.thanks()
            const accepted = (): Response =>
              json(201, { data: { received: true, message: thanks } })
            const input = await readAnswers(ctx, live.definition, settings.maxFileSize)
            try {
              const values = isPlainObject(input.values) ? input.values : undefined
              if (values !== undefined && isFilled(values[settings.honeypot])) {
                logger.info('form-builder: honeypot caught a submission', { form: uuid })
                return accepted()
              }
              const answers = withoutVersion(values ?? input.values, live.version)
              const result = live.validator.check(answers)
              if (!result.ok) throw invalid(result.issues)
              // Bytes first, so an upload refused for its size spends none of the form's answers.
              // One address gets a tenth of the form's byte budget (at least one largest file),
              // so a single client can't spend it for everyone.
              const bytes = uploadBytes(live.definition, result.value)
              await countUploadBytes(
                limiter,
                addressByteShare(settings.maxBytesPerFormPerHour, settings.maxFileSize),
                options.secret,
                `${formRef}\u0000${addressBucket(ctx.ip)}`,
                bytes,
              )
              await countUploadBytes(
                limiter,
                settings.maxBytesPerFormPerHour,
                options.secret,
                formRef,
                bytes,
              )
              // The form's own budgets count accepted answers only, so junk can't lock it.
              await countAccepted(limiter, limits, options.secret, formRef, () =>
                logger.warn('form-builder: a form spent its hourly budget of answers', {
                  form: uuid,
                  hint: 'Raise rateLimit.perForm in config/form-builder.ts if this traffic is real.',
                }),
              )
              const submitter =
                form['access'] === 'members' && ctx.user !== null ? actorIdOf(ctx.user) : null
              const id = await submissions.submit(form, live, result.value, submitter)
              logger.info('form-builder: submission received', { form: uuid, submission: id })
              await notify(limiter, form, formSettings, id)
              return accepted()
            } finally {
              await input.cleanup()
            }
          })
        },
        ctx.request,
      ),
  }

  async function notify(
    limiter: Limiter,
    form: Row,
    formSettings: FormSettings,
    id: string,
  ): Promise<void> {
    const uuid = String(form['uuid'])
    if (formSettings.notify.length === 0) return
    const manager = options.notifications()
    if (manager === undefined) {
      logger.debug('form-builder: no notification manager is bound; no mail sent', { form: uuid })
      return
    }
    // Checked again at send time: an address a later config change no longer allows is skipped.
    const rules = forms.limits.notify
    const listed = formSettings.notify.filter((address) => addressAllowed(address, rules))
    if (listed.length < formSettings.notify.length)
      logger.warn('form-builder: a notify address is not at an allowed domain; not mailed', {
        form: uuid,
        skipped: formSettings.notify.length - listed.length,
        hint: 'Edit the form, or list the domain in notify.allowedDomains in config/form-builder.ts.',
      })
    // Notify addresses are typed by form editors and not verified, so each team's mail and each
    // inbox's mail is budgeted: the app's domain can't be used to send mail in bulk.
    const owner = currentTenant() ?? ''
    const allowed: string[] = []
    for (const address of listed)
      if (await takeMail(limiter, settings.notify, options.secret, owner, address))
        allowed.push(address)
    if (allowed.length < listed.length)
      logger.warn('form-builder: the hourly mail budget is spent; some mails were not sent', {
        form: uuid,
        submission: id,
        skipped: listed.length - allowed.length,
        hint: 'Raise notify.perTenantPerHour or notify.perAddressPerHour in config/form-builder.ts if this is expected.',
      })
    if (allowed.length === 0) return
    const data: SubmittedData = { form: String(form['name']), submission: id }
    const report = (failed: number): void => {
      if (failed > 0)
        logger.warn('form-builder: a submission mail failed', {
          form: uuid,
          submission: id,
          failed,
        })
    }
    if (settings.notify.queue !== false) {
      report(await notifySubmission(manager, options.notification, allowed, data, true))
      return
    }
    // After the response is written, within a total budget: a slow mail server never holds the
    // submitter's request.
    defer(async () => {
      const outcome = await withinBudget(
        () => notifySubmission(manager, options.notification, allowed, data, false),
        AFTER_RESPONSE_BUDGET_MS,
      )
      if (outcome === 'timeout')
        logger.warn('form-builder: submission mails took too long; stopped waiting', {
          form: uuid,
          submission: id,
          hint: 'Set notify.queue in config/form-builder.ts to send them through the queue.',
        })
      else report(outcome)
    })
  }
}

/**
 * One address's share of a form's hourly upload bytes: a tenth, never below one largest file.
 *
 * @example
 * addressByteShare(500 * 1024 * 1024, 10 * 1024 * 1024) // 50 MB
 */
export function addressByteShare(formBudget: number, maxFileSize: number): number {
  return Math.max(maxFileSize, Math.floor(formBudget / 10))
}

/**
 * The answers without the `_version` a renderer may send, after checking it: a version other than
 * the current one is `409 form_builder_conflict` ("this form changed; reload it"), never a list of
 * confusing field issues.
 */
function withoutVersion(values: unknown, current: number): unknown {
  if (!isPlainObject(values) || !Object.hasOwn(values, VERSION_KEY)) return values
  const sent = values[VERSION_KEY]
  const number =
    typeof sent === 'number'
      ? sent
      : typeof sent === 'string' && /^[1-9][0-9]{0,8}$/.test(sent)
        ? Number(sent)
        : Number.NaN
  if (!Number.isSafeInteger(number) || number < 1)
    throw invalid([issue([VERSION_KEY], 'invalid_type', {}, 'version')])
  if (number !== current) throw new FormBuilderError('form_builder_conflict')
  const rest: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [name, value] of Object.entries(values)) if (name !== VERSION_KEY) rest[name] = value
  return rest
}

/** The bytes of the accepted files in validated answers (for the per-form upload budget). */
function uploadBytes(definition: FormDefinition, answers: Answers): number {
  let total = 0
  for (const field of definition.fields) {
    if (field.type !== 'file') continue
    const files = answers[field.name]
    if (Array.isArray(files))
      for (const file of files as readonly unknown[])
        if (typeof file === 'object' && file !== null)
          total += Number((file as { readonly size?: unknown }).size) || 0
  }
  return total
}

/** The answers of a request, and the temp files to remove afterwards. */
interface ReadAnswers {
  readonly values: unknown
  cleanup(): Promise<void>
}

/**
 * Read the answers: multipart for forms with file fields (limits derived from the form), JSON
 * otherwise. Fields the form doesn't have are passed on, so the validator reports them.
 */
async function readAnswers(
  ctx: HttpContext,
  definition: FormDefinition,
  maxFileSize: number,
): Promise<ReadAnswers> {
  const files = definition.fields.filter((field) => field.type === 'file')
  if (files.length === 0) {
    const body: unknown = await ctx.body()
    return { values: body, cleanup: async () => {} }
  }
  const type = ctx.request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\s*;/i.test(type))
    throw invalid([
      {
        path: [],
        field: '',
        code: 'invalid_type',
        message: 'Send this form as multipart/form-data (it has file fields).',
      },
    ])
  const fileCount = Math.min(
    MAX_FILES_PER_REQUEST,
    files.reduce((sum, field) => sum + (field.rules?.maxFiles ?? 1), 0),
  )
  const sizeOf = (field: FieldDefinition): number =>
    Math.min(maxFileSize, field.rules?.maxSize ?? maxFileSize)
  const largest = Math.max(...files.map(sizeOf))
  // The form's own sum (each field's maxFiles × maxSize), so a form of one small image field
  // never lets a request carry ten large files' worth of bytes (RFC-0040 §6.3).
  const maxTotalBytes = Math.min(
    fileCount * largest,
    files.reduce((sum, field) => sum + (field.rules?.maxFiles ?? 1) * sizeOf(field), 0),
  )
  const parsed = await parseMultipart(ctx.request, {
    maxFiles: fileCount,
    maxFileSize: largest,
    maxTotalSize: maxTotalBytes,
    maxFields: MAX_PARTS,
    maxParts: MAX_PARTS,
    maxFieldSize: MAX_TEXT_PART,
    fileFields: files.map((field) => field.name),
    totalTimeoutMs: 120_000,
  })
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const byName = new Map<string, FieldDefinition>(
    definition.fields.map((field) => [field.name, field]),
  )
  for (const [name, list] of Object.entries(parsed.fields)) {
    const field = byName.get(name)
    values[name] = field?.type === 'multiselect' || list.length > 1 ? [...list] : list[0]
  }
  for (const field of files) values[field.name] = parsed.filesIn(field.name)
  return { values, cleanup: () => parsed.cleanup() }
}

function isFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

function hasFiles(definition: FormDefinition): boolean {
  return definition.fields.some((field) => field.type === 'file')
}

/** What a renderer needs of a field (everything the definition says; nothing is secret there). */
function publicField(field: FieldDefinition): FieldDefinition {
  return {
    name: field.name,
    type: field.type,
    label: field.label,
    ...(field.help === undefined ? {} : { help: field.help }),
    ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
    required: field.required === true,
    ...(field.options === undefined ? {} : { options: field.options }),
    ...(field.rules === undefined ? {} : { rules: field.rules }),
  }
}
