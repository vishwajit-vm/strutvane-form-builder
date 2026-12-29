/**
 * The admin routes (RFC-0040 §6.1): signed-in, tenant-scoped, policy-checked.
 *
 * Order of checks on every route: signed in (401) → in a team when the app has tenancy (403
 * `form_builder_tenant_required`, before anything is read, so forms of other teams can't be told
 * apart from missing ones) → the form exists **and** may be viewed, else the same 404 → the
 * route's own ability (403).
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AuthUser, HttpContext, PolicyRegistry } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import type { FormBuilder } from '../builder.ts'
import { answerCell, BOM, csvLine } from '../csv.ts'
import { isPlainObject } from '../definition.ts'
import { FormBuilderError } from '../errors.ts'
import { FIELD_NAME } from '../names.ts'
import type { Row } from '../orm.ts'
import { actorIdOf, type FormAbility, formGuard, mayForm } from '../policy.ts'
import { subjectOf, viewOf } from '../service.ts'
import { contentDisposition, diskOf, filesOf } from '../uploads.ts'
import { parseFormsQuery, parseNoQuery, parseSubmissionsQuery } from './query.ts'
import { attachment, json, problem } from './respond.ts'
import { boundary } from './serve.ts'

/**
 * What the admin handlers need.
 *
 * @example
 * createAdminHandlers({ builder, policies: () => registry, logger, tenancy: true })
 */
export interface AdminHandlerOptions {
  readonly builder: FormBuilder
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: boolean
}

/** A route handler. */
export type Handler = (ctx: HttpContext) => Promise<Response>

/**
 * The admin handlers, by route.
 *
 * @example
 * router.get('/', handlers.list)
 */
export interface AdminHandlers {
  readonly list: Handler
  readonly create: Handler
  readonly show: Handler
  readonly update: Handler
  readonly publish: Handler
  readonly destroy: Handler
  readonly version: Handler
  readonly exportCsv: Handler
  readonly submissions: Handler
  readonly submission: Handler
  readonly destroySubmission: Handler
  readonly file: Handler
}

/**
 * Build the admin handlers.
 *
 * @example
 * const handlers = createAdminHandlers(options)
 */
export function createAdminHandlers(options: AdminHandlerOptions): AdminHandlers {
  const { builder, logger } = options
  const { forms, submissions } = builder

  const serve =
    (
      action: string,
      work: (ctx: HttpContext, user: AuthUser, registry: PolicyRegistry) => Promise<Response>,
    ): Handler =>
    (ctx) =>
      boundary(
        logger,
        action,
        async () => {
          if (ctx.user === null) {
            // RFC 9110 §15.5.2: a 401 names the scheme; the framework's own 401s say Bearer too.
            const response = problem('form_builder_unauthenticated')
            response.headers.set('www-authenticate', 'Bearer')
            return response
          }
          if (options.tenancy && currentTenant() === undefined)
            return problem('form_builder_tenant_required')
          return work(ctx, ctx.user, options.policies())
        },
        ctx.request,
      )

  /** The form of `{form}` (a uuid) if it exists and may be viewed, else the same 404. */
  const visibleForm = async (id: string, registry: PolicyRegistry, user: AuthUser): Promise<Row> =>
    viewable(await forms.row(id), registry, user)

  /** `row` if it exists and may be viewed, else the same 404. */
  const viewable = async (
    row: Row | undefined,
    registry: PolicyRegistry,
    user: AuthUser,
  ): Promise<Row> => {
    if (row === undefined || !(await mayForm(registry, 'view', user, subjectOf(row))))
      throw new FormBuilderError('form_builder_not_found')
    return row
  }

  const need = async (registry: PolicyRegistry, ability: FormAbility, user: AuthUser, row: Row) => {
    if (!(await mayForm(registry, ability, user, subjectOf(row))))
      throw new FormBuilderError('form_builder_forbidden')
  }

  /** A submission whose form may be viewed and whose submissions may be read, else 404. */
  const visibleSubmission = async (id: string, registry: PolicyRegistry, user: AuthUser) => {
    const row = await submissions.row(id)
    if (row === undefined) throw new FormBuilderError('form_builder_not_found')
    const form = await forms.rowById(Number(row['form_id']))
    if (
      form === undefined ||
      !(await mayForm(registry, 'view', user, subjectOf(form))) ||
      !(await mayForm(registry, 'viewSubmissions', user, subjectOf(form)))
    )
      throw new FormBuilderError('form_builder_not_found')
    return { row, form }
  }

  return {
    list: serve('list', async (ctx, user, registry) => {
      if (!(await mayForm(registry, 'viewAny', user))) return problem('form_builder_forbidden')
      const query = parseFormsQuery(ctx.query)
      const guard = formGuard(registry, user)
      return json(
        200,
        await forms.list({
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          limit: query.limit,
          visible: (form) => guard('view', form),
        }),
      )
    }),

    create: serve('create', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      if (!(await mayForm(registry, 'create', user))) return problem('form_builder_forbidden')
      const body: unknown = await ctx.body()
      return json(201, { data: await forms.create(body, actorIdOf(user)) })
    }),

    show: serve('show', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      return json(200, { data: viewOf(await visibleForm(ctx.param('form'), registry, user)) })
    }),

    update: serve('update', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await visibleForm(ctx.param('form'), registry, user)
      await need(registry, 'update', user, row)
      const body: unknown = await ctx.body()
      return json(200, { data: await forms.update(row, body) })
    }),

    publish: serve('publish', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await visibleForm(ctx.param('form'), registry, user)
      await need(registry, 'update', user, row)
      return json(200, { data: await forms.publish(row, actorIdOf(user)) })
    }),

    destroy: serve('destroy', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await visibleForm(ctx.param('form'), registry, user)
      await need(registry, 'delete', user, row)
      const failed = await builder.deleteRow(row)
      if (failed > 0)
        logger.warn('form-builder: some files could not be deleted', {
          form: String(row['uuid']),
          files: failed,
        })
      return json(204, null)
    }),

    version: serve('version', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await visibleForm(ctx.param('form'), registry, user)
      const version = await forms.version(row, ctx.param('version'))
      if (version === undefined) return problem('form_builder_not_found')
      return json(200, { data: version })
    }),

    exportCsv: serve('export', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await visibleForm(ctx.param('form'), registry, user)
      await need(registry, 'exportSubmissions', user, row)
      const formId = Number(row['id'])
      const formUuid = String(row['uuid'])
      const columns = await exportColumns(builder, formId)
      const max = forms.settings.exportMaxRows
      const total = await submissions.count(formId)
      const truncated = total > max
      logger.info('form-builder: export', {
        form: formUuid,
        rows: Math.min(total, max),
        actor: actorIdOf(user),
      })
      const encoder = new TextEncoder()
      const batches = submissions.batches(formId, max)
      // The stream is pulled after the handler returned, outside the request's async context:
      // each read runs in a snapshot of it (the app's connection and the tenant come from there).
      const inRequest = AsyncLocalStorage.snapshot()
      let started = false
      const stream = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            if (!started) {
              started = true
              controller.enqueue(
                encoder.encode(
                  BOM + csvLine(['id', 'version', 'submitted_at', ...columns.map((c) => c.label)]),
                ),
              )
              return
            }
            const next = await inRequest(() => batches.next())
            if (next.done === true) {
              controller.close()
              return
            }
            let chunk = ''
            for (const { row: submission, version } of next.value) {
              const answers = isPlainObject(submission['answers']) ? submission['answers'] : {}
              const created = submission['created_at']
              chunk += csvLine([
                String(submission['uuid']),
                version,
                created instanceof Date ? created.toISOString() : String(created ?? ''),
                ...columns.map((column) =>
                  answerCell(Object.hasOwn(answers, column.name) ? answers[column.name] : null),
                ),
              ])
            }
            controller.enqueue(encoder.encode(chunk))
          } catch (error) {
            logger.warn('form-builder: export failed while streaming', {
              form: formUuid,
              error: error instanceof Error ? error.name : typeof error,
            })
            controller.error(new Error('export failed'))
          }
        },
        cancel: async () => {
          await inRequest(() => batches.return(undefined))
        },
      })
      return attachment(
        stream,
        'text/csv; charset=utf-8',
        `attachment; filename="form-${formUuid}.csv"`,
        {
          ...(truncated ? { 'x-form-builder-truncated': 'true' } : {}),
        },
      )
    }),

    submissions: serve('submissions', async (ctx, user, registry) => {
      const query = parseSubmissionsQuery(ctx.query)
      let form: number | undefined
      if (query.form !== undefined) {
        const row = await visibleForm(query.form, registry, user)
        await need(registry, 'viewSubmissions', user, row)
        form = Number(row['id'])
      }
      const guard = formGuard(registry, user)
      return json(
        200,
        await submissions.list({
          ...(form === undefined ? {} : { form }),
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          limit: query.limit,
          visible: async (form) =>
            (await guard('view', form)) && (await guard('viewSubmissions', form)),
        }),
      )
    }),

    submission: serve('submission', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const { row } = await visibleSubmission(ctx.param('submission'), registry, user)
      return json(200, { data: await submissions.view(row) })
    }),

    destroySubmission: serve('destroySubmission', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const row = await submissions.row(ctx.param('submission'))
      if (row === undefined) return problem('form_builder_not_found')
      const form = await viewable(await forms.rowById(Number(row['form_id'])), registry, user)
      await need(registry, 'deleteSubmissions', user, form)
      const failed = await submissions.delete(row)
      if (failed > 0)
        logger.warn('form-builder: some files could not be deleted', {
          form: String(form['uuid']),
          submission: String(row['uuid']),
          files: failed,
        })
      return json(204, null)
    }),

    file: serve('file', async (ctx, user, registry) => {
      parseNoQuery(ctx.query)
      const { row } = await visibleSubmission(ctx.param('submission'), registry, user)
      const field = ctx.param('field')
      const index = ctx.param('index')
      const answers = isPlainObject(row['answers']) ? row['answers'] : {}
      if (
        !FIELD_NAME.test(field) ||
        !/^(?:0|[1-9][0-9]?)$/.test(index) ||
        !Object.hasOwn(answers, field)
      )
        return problem('form_builder_not_found')
      const file = filesOf(answers[field])[Number(index)]
      if (file === undefined) return problem('form_builder_not_found')
      const place = submissions.place()
      const disk = diskOf(place)
      if (!(await disk.exists(file.key))) return problem('form_builder_not_found')
      const body = await disk.get(file.key)
      return attachment(
        body,
        file.type || 'application/octet-stream',
        contentDisposition(file.name),
      )
    }),
  }
}

/** One CSV column: a field name and its label. */
interface ExportColumn {
  readonly name: string
  readonly label: string
}

/**
 * The export's field columns: the latest version's fields in order, then fields only older
 * versions had (labelled by the newest version that had them).
 */
async function exportColumns(builder: FormBuilder, formId: number): Promise<ExportColumn[]> {
  const rows = await builder.forms.models.versions
    .query()
    .where('form_id', formId)
    .orderBy('version', 'desc')
    .get()
  const seen = new Set<string>()
  const columns: ExportColumn[] = []
  for (const row of rows) {
    const definition = row['definition']
    const fields =
      isPlainObject(definition) && Array.isArray(definition['fields'])
        ? (definition['fields'] as unknown[])
        : []
    for (const field of fields) {
      if (!isPlainObject(field)) continue
      const name = field['name']
      const label = field['label']
      if (typeof name !== 'string' || !FIELD_NAME.test(name) || seen.has(name)) continue
      seen.add(name)
      columns.push({ name, label: typeof label === 'string' ? label : name })
    }
  }
  return columns
}
