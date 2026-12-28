/**
 * The public routes (RFC-0040 §6.2, §6.3): `GET` and `POST /public/{key}`.
 *
 * - **Same 404, no enumeration:** an unknown or malformed key, a draft, a deleted form and a
 *   members form the caller may not submit all answer `404 form_builder_not_found`. A closed form
 *   answers `409` (the link's holder already knows it exists).
 * - **Tenancy:** the key is resolved in the global link table; everything after that runs in the
 *   form's tenant (`runWithTenant`), so the guest needs no team and the rows stay behind RLS.
 * - **Abuse:** an address is counted on any link before the key is looked up, and per form before
 *   the body is read; a form's own budget counts accepted answers only (`ratelimit.ts`). The
 *   honeypot answers exactly like a success and stores nothing; multipart limits come from the
 *   form itself; notification mails draw on an hourly budget per team.
 * - **Validity is decided here**, by the validator compiled from the published version.
 *
 * @module
 */
import {
  type HttpContext,
  type NotificationManager,
  type PolicyRegistry,
  parseMultipart,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import type { FormBuilder } from '../builder.ts'
import { type FieldDefinition, type FormDefinition, isPlainObject } from '../definition.ts'
import { invalid, isFormBuilderError } from '../errors.ts'
import { storedSettings } from '../input.ts'
import { isPublicKey } from '../keys.ts'
import { notifySubmission } from '../notify.ts'
import type { Row } from '../orm.ts'
import { actorIdOf, mayForm } from '../policy.ts'
import { countAccepted, countAddress, countForm, type Limiter, takeMail } from '../ratelimit.ts'
import type { LiveVersion } from '../service.ts'
import { subjectOf } from '../service.ts'
import type { Handler } from './admin.ts'
import { MAX_FILES_PER_REQUEST, MAX_PARTS, MAX_TEXT_PART } from './limits.ts'
import { parseNoQuery } from './query.ts'
import { json, problem } from './respond.ts'
import { boundary } from './serve.ts'

/**
 * What the public handlers need. Services are resolved on use (bound by the time requests arrive).
 *
 * @example
 * createPublicHandlers({ builder, policies, logger, tenancy, limiter, salt, notifications, thanks })
 */
export interface PublicHandlerOptions {
  readonly builder: FormBuilder
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: boolean
  /** The rate limiter (`undefined`: no cache bound; submissions are refused as unavailable). */
  readonly limiter: () => Limiter | undefined
  /** The salt of the address hashes (derived from the app key). */
  readonly salt: string
  readonly notifications: () => NotificationManager | undefined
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

  /**
   * Resolve the key and run `work` in the form's tenant with the form row, or answer the same 404.
   */
  const open = async (
    ctx: HttpContext,
    work: (form: Row, live: LiveVersion) => Promise<Response>,
  ): Promise<Response> => {
    const key = ctx.param('key')
    const target = await forms.resolveKey(key)
    if (target === undefined) return problem('form_builder_not_found')
    if (options.tenancy && target.tenant === null) return problem('form_builder_not_found')
    const requestTenant = currentTenant()
    const inForm = async (): Promise<Response> => {
      const form = await forms.row(target.formId)
      if (form === undefined || form['public_key'] !== key || form['status'] === 'draft')
        return problem('form_builder_not_found')
      if (form['access'] !== 'public') {
        // Members only: signed in, in the form's own team, and allowed by the policy.
        if (ctx.user === null) return problem('form_builder_not_found')
        if (options.tenancy && requestTenant !== target.tenant)
          return problem('form_builder_not_found')
        if (!(await mayForm(options.policies(), 'submit', ctx.user, subjectOf(form))))
          return problem('form_builder_not_found')
      }
      if (form['status'] === 'closed') return problem('form_builder_closed')
      let live: LiveVersion | undefined
      try {
        live = await forms.currentVersion(form)
      } catch (error) {
        // A stored version that no longer passes (the honeypot setting now names one of its
        // fields, a row edited by hand): never show its issues to the public.
        if (!isFormBuilderError(error) || error.code !== 'form_builder_validation_failed')
          throw error
        logger.warn('form-builder: a published version no longer passes its checks', {
          form: Number(form['id']),
          issues: error.issues.map((item) => item.code),
          hint: 'Publish the form again, or change the setting that conflicts with it.',
        })
        return problem('form_builder_unavailable')
      }
      if (live === undefined) return problem('form_builder_not_found')
      return work(form, live)
    }
    return target.tenant === null ? inForm() : runWithTenant(target.tenant, inForm)
  }

  return {
    show: (ctx) =>
      boundary(logger, 'public.show', () =>
        open(ctx, async (form, live) => {
          parseNoQuery(ctx.query)
          const formSettings = storedSettings(form['settings'])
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
        }),
      ),

    submit: (ctx) =>
      boundary(
        logger,
        'public.submit',
        async () => {
          const key = ctx.param('key')
          if (!isPublicKey(key)) return problem('form_builder_not_found')
          const limiter = options.limiter()
          if (limiter === undefined) {
            if (!warnedNoCache)
              logger.warn(
                'form-builder: no cache is bound, so submissions can not be rate limited',
                {
                  hint: 'Configure a cache store (config/cache.ts); public submissions are refused until then.',
                },
              )
            warnedNoCache = true
            return problem('form_builder_unavailable')
          }
          const limits = settings.rateLimit
          // Before the key is resolved or the body read, and with no link key in the counter:
          // made-up links are limited like real ones and can't each start fresh counters.
          await countAddress(limiter, limits, options.salt, ctx.ip)
          return open(ctx, async (form, live) => {
            const formRef = `${currentTenant() ?? ''}:${String(form['id'])}`
            await countForm(limiter, limits, options.salt, ctx.ip, formRef)
            parseNoQuery(ctx.query)
            const formSettings = storedSettings(form['settings'])
            const thanks = formSettings.successMessage ?? options.thanks()
            const accepted = (): Response =>
              json(201, { data: { received: true, message: thanks } })
            const input = await readAnswers(ctx, live.definition, settings.maxFileSize)
            try {
              if (isPlainObject(input.values) && isFilled(input.values[settings.honeypot])) {
                logger.info('form-builder: honeypot caught a submission', {
                  form: Number(form['id']),
                })
                return accepted()
              }
              const result = live.validator.check(input.values)
              if (!result.ok) throw invalid(result.issues)
              // The form's own budget counts accepted answers only, so junk can't lock it.
              await countAccepted(limiter, limits, options.salt, formRef)
              const submitter =
                form['access'] === 'members' && ctx.user !== null ? actorIdOf(ctx.user) : null
              const id = await submissions.submit(form, live, result.value, submitter)
              logger.info('form-builder: submission received', {
                form: Number(form['id']),
                submission: id,
              })
              await notify(limiter, form, formSettings.notify, id)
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
    addresses: readonly string[],
    id: number,
  ): Promise<void> {
    if (addresses.length === 0) return
    const manager = options.notifications()
    if (manager === undefined) {
      logger.debug('form-builder: no notification manager is bound; no mail sent', {
        form: Number(form['id']),
      })
      return
    }
    // Notify addresses are typed by form editors and not verified, so each team's mail is
    // budgeted: the app's domain can't be used to send mail in bulk.
    const owner = currentTenant() ?? ''
    const allowed: string[] = []
    for (const address of addresses)
      if (await takeMail(limiter, settings.rateLimit, options.salt, owner)) allowed.push(address)
    if (allowed.length < addresses.length)
      logger.warn('form-builder: the hourly mail budget is spent; some mails were not sent', {
        form: Number(form['id']),
        submission: id,
        skipped: addresses.length - allowed.length,
        hint: 'Raise rateLimit.mailsPerHour in config/form-builder.ts if this is expected.',
      })
    if (allowed.length === 0) return
    const failed = await notifySubmission(manager, allowed, String(form['name']), id)
    if (failed > 0)
      logger.warn('form-builder: a submission mail failed', {
        form: Number(form['id']),
        submission: id,
        failed,
      })
  }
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
  const largest = Math.min(
    maxFileSize,
    Math.max(...files.map((field) => field.rules?.maxSize ?? maxFileSize)),
  )
  const parsed = await parseMultipart(ctx.request, {
    maxFiles: fileCount,
    maxFileSize: largest,
    maxTotalSize: fileCount * largest,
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
