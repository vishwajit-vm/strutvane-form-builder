/**
 * Query-string parsing for the admin routes: only the documented parameters, each once, with
 * the documented values; anything else is `400 form_builder_invalid_query`.
 *
 * @module
 */
import { FormBuilderError } from '../errors.ts'
import { FORM_STATUSES, type FormStatus } from '../input.ts'
import { uuidOf } from '../names.ts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../page.ts'

/**
 * The forms list query.
 *
 * @example
 * parseFormsQuery(new URLSearchParams('status=published&limit=10'))
 */
export interface FormsQuery {
  readonly status: FormStatus | undefined
  readonly cursor: string | undefined
  readonly limit: number
}

/**
 * The submissions list query.
 *
 * @example
 * parseSubmissionsQuery(new URLSearchParams('form=3'))
 */
export interface SubmissionsQuery {
  readonly form: string | undefined
  readonly cursor: string | undefined
  readonly limit: number
}

/**
 * Parse `GET /?status=&cursor=&limit=`.
 *
 * @throws FormBuilderError `form_builder_invalid_query`
 * @example
 * parseFormsQuery(ctx.query)
 */
export function parseFormsQuery(params: URLSearchParams): FormsQuery {
  const values = single(params, ['status', 'cursor', 'limit'])
  const status = values.get('status')
  if (status !== undefined && !(FORM_STATUSES as readonly string[]).includes(status))
    bad(`status must be one of ${FORM_STATUSES.join(', ')}`)
  return {
    status: status as FormStatus | undefined,
    cursor: idParam(values.get('cursor'), 'cursor'),
    limit: limitParam(values.get('limit')),
  }
}

/**
 * Parse `GET /submissions?form=&cursor=&limit=`.
 *
 * @throws FormBuilderError `form_builder_invalid_query`
 * @example
 * parseSubmissionsQuery(ctx.query)
 */
export function parseSubmissionsQuery(params: URLSearchParams): SubmissionsQuery {
  const values = single(params, ['form', 'cursor', 'limit'])
  return {
    form: idParam(values.get('form'), 'form'),
    cursor: idParam(values.get('cursor'), 'cursor'),
    limit: limitParam(values.get('limit')),
  }
}

/**
 * Refuse any query parameter.
 *
 * @throws FormBuilderError `form_builder_invalid_query`
 * @example
 * parseNoQuery(ctx.query)
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

function idParam(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  const id = uuidOf(value)
  if (id === undefined) bad(`${name} must be an id from this API (a lowercase uuid)`)
  return id
}

function limitParam(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE
  const n = /^[0-9]{1,4}$/.test(value) ? Number(value) : 0
  if (n < 1 || n > MAX_PAGE_SIZE) bad(`limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  return n
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name))
      bad(
        allowed.length === 0
          ? 'this route takes no query parameters'
          : `unknown parameter (allowed: ${allowed.join(', ')})`,
      )
    if (values.has(name)) bad(`${name} may be given once`)
    values.set(name, value)
  }
  return values
}

function bad(message: string): never {
  throw new FormBuilderError('form_builder_invalid_query', { message })
}
