/**
 * Public link keys (RFC-0040 §3): 16 random bytes as 22 characters of base64url.
 *
 * 128 bits from the operating system's CSPRNG: a key can't be guessed or enumerated, so a public
 * form's link is its only way in. Keys are compared by an indexed lookup, never by a loop over
 * secrets, and a malformed key is refused before the database is asked.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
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
