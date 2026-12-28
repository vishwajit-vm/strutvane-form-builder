/**
 * Rate limits for public submissions (RFC-0040 §6.3).
 *
 * Counted with the framework's `RateLimiter` in the app cache (global scope, so a guest without a
 * tenant is counted too), in three steps:
 *
 * 1. **per address, on any link** ({@link countAddress}), before the link is looked up or the
 *    body read. Its key holds no link key, so made-up links can't each start fresh counters (and
 *    can't fill the cache with them);
 * 2. **per address and form** ({@link countForm}), once the link names a form that takes
 *    answers, still before the body is read;
 * 3. **per form** ({@link countAccepted}), only for answers that passed the honeypot and the
 *    validator, so a flood of junk can't use up a form's budget and lock real visitors out.
 *
 * Addresses are grouped by {@link addressBucket} (an IPv6 address by its /64, which one client
 * usually holds whole) and never stored: keys are `sha256(salt, …)` with a salt derived from the
 * app key, so cache entries can't be turned back into addresses, and they expire with the window.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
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

/** The window of the mail budget. */
const MAIL_WINDOW_SECONDS = 3600

/**
 * Count one attempt from `address` on any link, and refuse over `perAddressAllForms`.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countAddress(limiter, settings.rateLimit, salt, ctx.ip)
 */
export async function countAddress(
  limiter: Limiter,
  limits: RateLimitSettings,
  salt: string,
  address: string,
): Promise<void> {
  const key = `form-builder:a:${digest(salt, addressBucket(address))}`
  if ((await limiter.hit(key, limits.perAddressWindowSeconds)) > limits.perAddressAllForms)
    throw await limited(limiter, key)
}

/**
 * Count one attempt from `address` on the form `formRef` (a stable id of an existing form), and
 * refuse over `perAddress`.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countForm(limiter, settings.rateLimit, salt, ctx.ip, 'tenant:3')
 */
export async function countForm(
  limiter: Limiter,
  limits: RateLimitSettings,
  salt: string,
  address: string,
  formRef: string,
): Promise<void> {
  const key = `form-builder:af:${digest(salt, `${formRef}\u0000${addressBucket(address)}`)}`
  if ((await limiter.hit(key, limits.perAddressWindowSeconds)) > limits.perAddress)
    throw await limited(limiter, key)
}

/**
 * Count one accepted submission on the form `formRef`, and refuse over `perForm`.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countAccepted(limiter, settings.rateLimit, salt, 'tenant:3')
 */
export async function countAccepted(
  limiter: Limiter,
  limits: RateLimitSettings,
  salt: string,
  formRef: string,
): Promise<void> {
  const key = `form-builder:f:${digest(salt, formRef)}`
  if ((await limiter.hit(key, limits.perFormWindowSeconds)) > limits.perForm)
    throw await limited(limiter, key)
}

/**
 * Take one mail from the hourly budget of `owner` (a tenant id, or `''` without tenancy).
 * `false` when the budget is spent: the caller skips the mail and logs it.
 *
 * @example
 * if (await takeMail(limiter, settings.rateLimit, salt, tenant ?? '')) await send()
 */
export async function takeMail(
  limiter: Limiter,
  limits: RateLimitSettings,
  salt: string,
  owner: string,
): Promise<boolean> {
  const key = `form-builder:m:${digest(salt, owner)}`
  return (await limiter.hit(key, MAIL_WINDOW_SECONDS)) <= limits.mailsPerHour
}

/**
 * The group an address is counted in: an IPv4 address as is; an IPv4-mapped IPv6 address as its
 * IPv4 address; any other IPv6 address by its /64 (the first four groups), because one client
 * usually holds a whole /64 and could otherwise rotate past every per-address limit. Anything
 * else (`unknown`, a malformed value) is counted as it is.
 *
 * @example
 * addressBucket('2001:db8:1:2:aaaa::1') // '2001:db8:1:2::/64'
 * addressBucket('::ffff:198.51.100.7')  // '198.51.100.7'
 */
export function addressBucket(address: string): string {
  const plain = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
  const zoneless = plain.split('%')[0] ?? plain
  if (isIPv4(zoneless)) return zoneless
  if (!isIPv6(zoneless)) return address
  const groups = expandIPv6(zoneless.toLowerCase())
  if (groups === undefined) return address
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff
      ? `${(groups[6] ?? 0) >> 8}.${(groups[6] ?? 0) & 255}.${(groups[7] ?? 0) >> 8}.${(groups[7] ?? 0) & 255}`
      : undefined
  if (mapped !== undefined) return mapped
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`
}

/**
 * The salt of the address hashes, derived from secret key material (never the material itself).
 *
 * @example
 * saltOf(keyring.derive('form-builder.rate-limit').toString('hex'))
 */
export function saltOf(secret: string): string {
  return createHash('sha256')
    .update(`strutvane/form-builder/rate-limit\u0000${secret}`)
    .digest('hex')
}

/** The eight 16-bit groups of an address `isIPv6` accepted (an embedded IPv4 tail included). */
function expandIPv6(address: string): number[] | undefined {
  let text = address
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (isIPv4(tail)) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split('.').map(Number)
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16))
  const front = parse(halves[0] ?? '')
  const back = halves.length === 2 ? parse(halves[1] ?? '') : []
  const zeros = halves.length === 2 ? 8 - front.length - back.length : 0
  if (zeros < 0) return undefined
  const groups = [...front, ...Array.from({ length: zeros }, () => 0), ...back]
  return groups.length === 8 &&
    groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : undefined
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
