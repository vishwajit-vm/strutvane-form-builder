/**
 * Responses: JSON, RFC 9457 problems, CSV and file downloads, every one with the same
 * defensive headers (`no-store`, `nosniff`, no framing, `default-src 'none'`).
 *
 * @module
 */
import { type FormBuilderError, type FormBuilderErrorCode, PROBLEMS } from '../errors.ts'

/**
 * Headers on every answer: nothing is cached (submissions hold personal data), nothing is
 * sniffed, framed or allowed to run.
 *
 * @example
 * new Response(body, { headers: { ...BASE_HEADERS } })
 */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * A JSON answer (`application/problem+json` from 400 up; no body for 204).
 *
 * @example
 * json(200, { data })
 */
export function json(status: number, value: unknown): Response {
  if (status === 204) return new Response(null, { status, headers: { ...BASE_HEADERS } })
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * A problem from the catalog, with no detail.
 *
 * @example
 * problem('form_builder_not_found')
 */
export function problem(code: FormBuilderErrorCode): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    hint: known.hint,
  })
}

/**
 * A problem from a thrown {@link FormBuilderError}: its message, hint, issues (with
 * `fieldErrors` keyed by field) and, for 429, `Retry-After`.
 *
 * @example
 * problemFrom(new FormBuilderError('form_builder_closed'))
 */
export function problemFrom(error: FormBuilderError): Response {
  const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const item of error.issues) {
    const list = fieldErrors[item.field] ?? []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  const response = json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
    ...(error.issues.length === 0 ? {} : { issues: error.issues, fieldErrors }),
  })
  if (error.retryAfter !== undefined) response.headers.set('retry-after', String(error.retryAfter))
  return response
}

/**
 * A streamed attachment (CSV export, uploaded file), with a sandboxing CSP so a browser that
 * opens it anyway runs nothing.
 *
 * @example
 * attachment(stream, 'text/csv; charset=utf-8', 'attachment; filename="form-3.csv"')
 */
export function attachment(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  disposition: string,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'content-type': contentType,
      'content-disposition': disposition,
      ...extra,
    },
  })
}
