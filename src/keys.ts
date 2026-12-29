/**
 * Public link keys (RFC-0040 §3): 16 random bytes as 22 characters of base64url.
 *
 * 128 bits from the operating system's CSPRNG: a key can't be guessed or enumerated, so a public
 * form's link is its only way in. Keys are compared by an indexed lookup, never by a loop over
 * secrets, and a malformed key is refused before the database is asked.
 *
 * @module
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { PUBLIC_KEY } from './names.ts'

/**
 * A new public link key.
 *
 * @example
 * newPublicKey() // 'q3Jk9w0f2Zb8LmX1vYc7Aa'
 */
export function newPublicKey(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * Is `text` shaped like a public link key?
 *
 * @example
 * isPublicKey('q3Jk9w0f2Zb8LmX1vYc7Aa') // true
 */
export function isPublicKey(text: string): boolean {
  return PUBLIC_KEY.test(text)
}

/**
 * The SHA-256 of a key, as 64 lowercase hex characters: what the global link table stores.
 *
 * The link table has no row-level security (a guest has no team yet), so it never holds the key
 * itself: a read of that table (another package's raw SQL, a dump) can't be turned into working
 * submit links. No salt is needed: a key carries 128 random bits, so a hash can't be reversed by
 * trying keys. **Hex, not base64url:** a case-insensitive collation (MySQL's default) would treat
 * two base64url hashes that differ only in case as the same value; hex has one case.
 *
 * @example
 * keyHash('q3Jk9w0f2Zb8LmX1vYc7Aa') // 64 hex characters
 */
export function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/**
 * Does the `presented` key equal the form's own `stored` key? Compared in constant time over
 * their SHA-256 digests (equal length whatever the inputs), so the time taken says nothing about
 * how much of a key matched. This is the check that makes the global link table an index only
 * (RFC-0040 §6.2): a row that points a hash at the wrong form never opens it.
 *
 * @example
 * keysMatch(String(form['public_key']), ctx.param('key')) // true or false
 */
export function keysMatch(stored: string, presented: string): boolean {
  const left = createHash('sha256').update(stored).digest()
  const right = createHash('sha256').update(presented).digest()
  return timingSafeEqual(left, right)
}
