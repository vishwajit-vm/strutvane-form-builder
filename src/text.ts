/**
 * Plain-text rules for everything an admin writes (labels, help, placeholders, option labels, the
 * form's name, its success message) and for text answers.
 *
 * **Why refuse instead of escape:** these strings are shown to other people. They are served only
 * as JSON strings and drawn as text (never HTML), so escaping is not what keeps them safe; what
 * does harm in plain text are invisible characters: bidi overrides reorder what a reader sees
 * (Trojan Source), zero-width characters hide words, control characters break CSV and terminals.
 * So they are refused, with one issue naming the field (RFC-0040 §4.2).
 *
 * @module
 */

/** ZERO WIDTH NON-JOINER and ZERO WIDTH JOINER: needed by Indic and Persian text and by emoji. */
const JOINERS: ReadonlySet<number> = new Set([0x200c, 0x200d])

const CONTROL = /\p{Cc}/u
const FORMAT = /\p{Cf}/u
const PRIVATE_USE = /\p{Co}/u
const UNASSIGNED = /\p{Cn}/u
const SURROGATE = /\p{Cs}/u

/** Line breaks and tabs, which multi-line answers (textarea) may contain. */
const LINE_CONTROLS: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0d])

/**
 * Does `text` contain a character that must not appear in shown text? Control characters (except
 * line breaks and tabs when `multiline`), format characters other than ZWJ/ZWNJ (bidi controls,
 * zero-width spaces, the BOM), private-use, unassigned and lone-surrogate code points.
 *
 * @example
 * hasForbiddenCharacters('Name\u202Eevil') // true
 * hasForbiddenCharacters('Line one\nline two', { multiline: true }) // false
 */
export function hasForbiddenCharacters(
  text: string,
  options: { readonly multiline?: boolean } = {},
): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (CONTROL.test(char)) {
      if (options.multiline === true && LINE_CONTROLS.has(code)) continue
      return true
    }
    if (FORMAT.test(char) && !JOINERS.has(code)) return true
    if (PRIVATE_USE.test(char) || UNASSIGNED.test(char) || SURROGATE.test(char)) return true
  }
  return false
}

/**
 * The length a person sees, in code points (an emoji is one, not two UTF-16 units).
 *
 * @example
 * codePoints('héllo👋') // 6
 */
export function codePoints(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

/**
 * The outcome of {@link plainText}: the normalised text, or the issue code.
 *
 * @example
 * const result: PlainTextResult = { ok: true, value: 'Your email' }
 */
export type PlainTextResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false
      readonly code: 'invalid_type' | 'required' | 'too_long' | 'invalid_characters'
    }

/**
 * Check and normalise admin-written text: a string, NFC, trimmed, 1–`max` code points (0 allowed
 * when `optional`), no forbidden characters.
 *
 * @example
 * plainText('  Your email ', 200) // { ok: true, value: 'Your email' }
 */
export function plainText(
  raw: unknown,
  max: number,
  options: { readonly optional?: boolean; readonly multiline?: boolean } = {},
): PlainTextResult {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_type' }
  // Check before normalising: NFC never adds forbidden characters, but a lone surrogate would be
  // replaced on the way and hide the problem.
  if (hasForbiddenCharacters(raw, options)) return { ok: false, code: 'invalid_characters' }
  const value = raw.normalize('NFC').trim()
  if (value === '' && options.optional !== true) return { ok: false, code: 'required' }
  if (codePoints(value) > max) return { ok: false, code: 'too_long' }
  return { ok: true, value }
}
