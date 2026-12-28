/**
 * Rate limits for public submissions (RFC-0040 §6.3).
 *
 * Two windows, counted with the framework's `RateLimiter` in the app cache (global scope, so a
 * guest without a tenant is counted too):
 *
 * - per address and form (default 10 per 10 minutes), counted **before** the body is read, so a
 *   flood of huge or invalid bodies is limited as well;
 * - per form (default 500 per hour), so many addresses can't bury one form.
 *
 * The address is never stored: the key is `sha256(salt + address)`, the salt derived from
 * `APP_KEY`, so cache entries can't be turned back into addresses, and they expire with the window.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { RateLimiter } from '@strutvane/framework'
import { FormBuilderError } from './errors.ts'
import type { RateLimitSettings } from './settings.ts'

/**
 * The limiter this module needs (the framework's `RateLimiter` satisfies it).
 *
 * @example
 * const limiter: Limiter = new RateLimiter(app.make(CacheToken).store())
 */
export type Limiter = Pick<RateLimiter, 'hit' | 'availableIn'>

/**
 * Count one attempt for `address` on form `formKey` (the link key), and refuse over either limit.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countAttempt(limiter, settings.rateLimit, salt, ctx.ip, key)
 */
export async function countAttempt(
  limiter: Limiter,
  limits: RateLimitSettings,
  salt: string,
  address: string,
  formKey: string,
): Promise<void> {
  const addressKey = `form-builder:a:${digest(salt, `${formKey}\u0000${address}`)}`
  const formCounter = `form-builder:f:${digest(salt, formKey)}`
  const byAddress = await limiter.hit(addressKey, limits.perAddressWindowSeconds)
  if (byAddress > limits.perAddress) throw await limited(limiter, addressKey)
  const byForm = await limiter.hit(formCounter, limits.perFormWindowSeconds)
  if (byForm > limits.perForm) throw await limited(limiter, formCounter)
}

/**
 * The salt of the address hashes, derived from the app key (never the key itself).
 *
 * @example
 * saltOf(process.env.APP_KEY ?? '')
 */
export function saltOf(appKey: string): string {
  return createHash('sha256')
    .update(`strutvane/form-builder/rate-limit\u0000${appKey}`)
    .digest('hex')
}

function digest(salt: string, value: string): string {
  return createHash('sha256').update(salt).update('\u0000').update(value).digest('base64url')
}

async function limited(limiter: Limiter, key: string): Promise<FormBuilderError> {
  const seconds = await limiter.availableIn(key)
  return new FormBuilderError('form_builder_rate_limited', {
    retryAfter: Math.max(1, Math.ceil(seconds)),
  })
}
