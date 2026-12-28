/**
 * The error boundary every handler runs in.
 *
 * - Our own errors become their catalog problem.
 * - A missing tenant becomes `403 form_builder_tenant_required`.
 * - Request errors the framework raises (413, 415, malformed JSON, multipart limits) are
 *   rethrown, so they keep the framework's own rendering.
 * - Anything else is logged by name and code only (never a message, which may hold data) and
 *   answered `503 form_builder_unavailable`: a missing table or a database outage never leaks
 *   SQL or a stack trace.
 *
 * @module
 */
import type { Logger } from '@strutvane/framework/contracts'
import { isFormBuilderError, isTenantRequired } from '../errors.ts'
import { problem, problemFrom } from './respond.ts'

/**
 * Run `work`, mapping every failure to a problem.
 *
 * @example
 * return boundary(logger, 'list', () => work())
 */
export async function boundary(
  logger: Logger,
  action: string,
  work: () => Promise<Response>,
): Promise<Response> {
  try {
    return await work()
  } catch (error) {
    if (isFormBuilderError(error)) return problemFrom(error)
    if (isTenantRequired(error)) return problem('form_builder_tenant_required')
    if (isRequestError(error)) throw error
    logger.warn('form-builder: a request failed', {
      action,
      error: error instanceof Error ? error.name : typeof error,
      code: errorCode(error),
    })
    return problem('form_builder_unavailable')
  }
}

/**
 * Is `error` a client error the framework renders itself (it carries a 4xx `status`)?
 *
 * @example
 * isRequestError(Object.assign(new Error('x'), { status: 413 })) // true
 */
export function isRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}

function errorCode(error: unknown): string | undefined {
  const code = error instanceof Error ? (error as { readonly code?: unknown }).code : undefined
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : undefined
}
