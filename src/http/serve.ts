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
 * - A request body the handler never read (an early 401, 404 or 429) is cancelled, so the
 *   server can discard the rest instead of leaving it half-read.
 *
 * @module
 */
import type { Logger } from '@strutvane/framework/contracts'
import { isFormBuilderError, isTenantRequired } from '../errors.ts'
import { problem, problemFrom } from './respond.ts'

/**
 * Run `work`, mapping every failure to a problem. With `request`, a body `work` left unread is
 * cancelled once it is done (see {@link releaseBody}).
 *
 * @example
 * return boundary(logger, 'list', () => work(), ctx.request)
 */
export async function boundary(
  logger: Logger,
  action: string,
  work: () => Promise<Response>,
  request?: Request,
): Promise<Response> {
  try {
    return await work()
  } catch (error) {
    if (isFormBuilderError(error)) {
      if (error.logFields !== undefined)
        logger.warn('form-builder: a stored value failed its checks', {
          action,
          ...error.logFields,
          hint: 'Edit the form through the API (or app code) to write it again; the row was changed outside the package.',
        })
      return problemFrom(error)
    }
    if (isTenantRequired(error)) return problem('form_builder_tenant_required')
    if (isRequestError(error)) throw error
    logger.warn('form-builder: a request failed', {
      action,
      error: error instanceof Error ? error.name : typeof error,
      code: errorCode(error),
    })
    return problem('form_builder_unavailable')
  } finally {
    if (request !== undefined) await releaseBody(request)
  }
}

/**
 * Cancel a request body nobody has started reading. A stream a reader holds (the multipart
 * parser, which cancels on its own limits) or one already read is left alone; a failing cancel
 * is ignored, since the response is already decided.
 *
 * @example
 * await releaseBody(ctx.request)
 */
export async function releaseBody(request: Request): Promise<void> {
  const body = request.body
  if (body === null || body.locked || request.bodyUsed) return
  try {
    await body.cancel()
  } catch {
    // Nothing to do: the stream is gone either way.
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
