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
 * usually holds whole) and never stored: keys are `HMAC-SHA256(key, …)` with a key the app's
 * keyring derives for this purpose only (`form-builder.rate-limit`), so cache entries can't be
 * turned back into addresses, every process sharing the cache counts the same bucket, and the
 * entries expire with the window. There is no fallback key: without the keyring the provider
 * refuses to boot (RFC-0040 §6.3).
 *
 * The same counters budget what a form costs: accepted upload bytes per form per hour
 * ({@link countUploadBytes}) and submission mails per team and per address ({@link takeMail}).
 *
 * @module
 */
import { createHmac } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import type { RateLimiter } from '@strutvane/framework'
import { FormBuilderError } from './errors.ts'
import type { NotifySettings, RateLimitSettings } from './settings.ts'

/**
 * The secret the counter keys are made with: 32 bytes the keyring derives for
 * `form-builder.rate-limit`.
 *
 * @example
 * const secret: CounterKey = keyring.derive('form-builder.rate-limit')
 */
export type CounterKey = Buffer

/**
 * The limiter this module needs (the framework's `RateLimiter` satisfies it).
 *
 * @example
 * const limiter: Limiter = new RateLimiter(app.make(CacheToken).store())
 */
export type Limiter = Pick<RateLimiter, 'hit' | 'availableIn'>

/** The window of the mail and upload budgets. */
const HOUR_SECONDS = 3600

/**
 * Count one attempt from `address` on any link, and refuse over `perAddressAllForms`.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countAddress(limiter, settings.rateLimit, secret, ctx.ip)
 */
export async function countAddress(
  limiter: Limiter,
  limits: RateLimitSettings,
  secret: CounterKey,
  address: string,
): Promise<void> {
  const key = `form-builder:a:${digest(secret, `a\u0000${addressBucket(address)}`)}`
  if ((await limiter.hit(key, limits.perAddressAllFormsWindowSeconds)) > limits.perAddressAllForms)
    throw await limited(limiter, key)
}

/**
 * Count one attempt from `address` on the form `formRef` (a stable id of an existing form), and
 * refuse over `perAddress`.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countForm(limiter, settings.rateLimit, secret, ctx.ip, 'tenant:3')
 */
export async function countForm(
  limiter: Limiter,
  limits: RateLimitSettings,
  secret: CounterKey,
  address: string,
  formRef: string,
): Promise<void> {
  const key = `form-builder:af:${digest(secret, `af\u0000${formRef}\u0000${addressBucket(address)}`)}`
  if ((await limiter.hit(key, limits.perAddressWindowSeconds)) > limits.perAddress)
    throw await limited(limiter, key)
}

/**
 * Count one accepted submission on the form `formRef`, and refuse over `perForm`. `onSpent` is
 * called once per window, on the first refusal.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countAccepted(limiter, settings.rateLimit, secret, 'tenant:3')
 */
export async function countAccepted(
  limiter: Limiter,
  limits: RateLimitSettings,
  secret: CounterKey,
  formRef: string,
  onSpent?: () => void,
): Promise<void> {
  const key = `form-builder:f:${digest(secret, `f\u0000${formRef}`)}`
  const count = await limiter.hit(key, limits.perFormWindowSeconds)
  if (count <= limits.perForm) return
  // Valid answers from many addresses can spend a form's budget and close it to everyone for
  // the window (a residual risk, RFC-0040 §13): the first refusal of a window is reported once.
  if (count === limits.perForm + 1) onSpent?.()
  throw await limited(limiter, key)
}

/**
 * Count `bytes` of accepted uploads on the form `formRef`, and refuse over
 * `uploads.maxBytesPerFormPerHour` (RFC-0040 §6.3): a form can't be used to fill the disk.
 *
 * @throws FormBuilderError `form_builder_rate_limited` with `retryAfter`
 * @example
 * await countUploadBytes(limiter, settings.maxBytesPerFormPerHour, secret, 'tenant:0190…', 52_431)
 */
export async function countUploadBytes(
  limiter: Limiter,
  budget: number,
  secret: CounterKey,
  formRef: string,
  bytes: number,
): Promise<void> {
  if (bytes <= 0) return
  const key = `form-builder:b:${digest(secret, `b\u0000${formRef}`)}`
  if ((await limiter.hit(key, HOUR_SECONDS, bytes)) > budget) throw await limited(limiter, key)
}

/** The app-wide cap on one inbox, as a multiple of `perAddressPerHour` (a backstop only). */
export const INBOX_BACKSTOP_FACTOR = 10

/**
 * Take one submission mail from the budgets: the team's (`perTenantPerHour`), the team's per
 * inbox (`perAddressPerHour`), and an app-wide backstop per inbox
 * (`INBOX_BACKSTOP_FACTOR × perAddressPerHour`). Per team first, so one team can't use up another
 * team's mail to a shared inbox; the backstop still keeps the app's domain from mailing one inbox
 * in bulk through many teams. `false`: not sent. The inbox is keyed lowercased and hashed.
 *
 * @example
 * if (await takeMail(limiter, settings.notify, secret, tenant, 'team@example.com')) send()
 */
export async function takeMail(
  limiter: Limiter,
  notify: NotifySettings,
  secret: CounterKey,
  owner: string,
  address: string,
): Promise<boolean> {
  const inboxId = address.toLowerCase()
  const team = `form-builder:mt:${digest(secret, `mt\u0000${owner}`)}`
  const teamInbox = `form-builder:ma:${digest(secret, `ma\u0000${owner}\u0000${inboxId}`)}`
  const inbox = `form-builder:mg:${digest(secret, `mg\u0000${inboxId}`)}`
  // All are counted even when one is spent: a refused mail still used an attempt, so a flood
  // can't probe which budget is left.
  const teamCount = await limiter.hit(team, HOUR_SECONDS)
  const teamInboxCount = await limiter.hit(teamInbox, HOUR_SECONDS)
  const inboxCount = await limiter.hit(inbox, HOUR_SECONDS)
  return (
    teamCount <= notify.perTenantPerHour &&
    teamInboxCount <= notify.perAddressPerHour &&
    inboxCount <= notify.perAddressPerHour * INBOX_BACKSTOP_FACTOR
  )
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

function digest(secret: CounterKey, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url')
}

async function limited(limiter: Limiter, key: string): Promise<FormBuilderError> {
  const seconds = await limiter.availableIn(key)
  return new FormBuilderError('form_builder_rate_limited', {
    retryAfter: Math.max(1, Math.ceil(seconds)),
  })
}
