/**
 * Names this package owns: tables, the policy target's name, field-name and key patterns.
 *
 * The tables carry the package prefix (`form_builder_`), so an app's own `forms` or `submissions`
 * table never collides with them (RFC-0040 §3).
 *
 * @module
 */

/** The forms table (one row per form, with its draft and settings). */
export const FORMS_TABLE = 'form_builder_forms'

/** Immutable published versions of a form's definition. */
export const VERSIONS_TABLE = 'form_builder_versions'

/** Submissions: the answers to one published version. */
export const SUBMISSIONS_TABLE = 'form_builder_submissions'

/**
 * Public link keys → (tenant, form). A global table in a tenancy app, so a guest without a tenant
 * can resolve a link (RFC-0040 §3, "Why a global endpoint table?").
 */
export const ENDPOINTS_TABLE = 'form_builder_endpoints'

/** Every table the installer's migration creates, in creation order. */
export const TABLES: readonly string[] = Object.freeze([
  FORMS_TABLE,
  VERSIONS_TABLE,
  SUBMISSIONS_TABLE,
  ENDPOINTS_TABLE,
])

/**
 * A field name: lowercase, digits and `_`, starting with a letter, at most 40 characters. The same
 * shape the multipart parser and CSV headers can carry without escaping.
 *
 * @example
 * FIELD_NAME.test('email') // true
 */
export const FIELD_NAME: RegExp = /^[a-z][a-z0-9_]{0,39}$/

/** Names a field may never take (prototype keys, whatever the pattern says). */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

/**
 * A public link key: 22 characters of base64url (16 random bytes).
 *
 * @example
 * PUBLIC_KEY.test('q3Jk9w0f2Zb8LmX1vYc7Aa') // true
 */
export const PUBLIC_KEY: RegExp = /^[A-Za-z0-9_-]{22}$/

/** A positive integer id as it appears in a URL (no sign, no leading zero, at most 15 digits). */
export const ID_PATTERN: RegExp = /^[1-9][0-9]{0,14}$/

/** An option value of a select or multiselect field. */
export const OPTION_VALUE: RegExp = /^[A-Za-z0-9_.:-]{1,64}$/

/** The default honeypot field name (config `honeypot`). */
export const DEFAULT_HONEYPOT = 'website'

/**
 * Parse a URL id segment: a safe positive integer, or `undefined`.
 *
 * @example
 * idOf('12') // 12
 * idOf('012') // undefined
 */
export function idOf(text: string | number): number | undefined {
  const value = String(text)
  if (!ID_PATTERN.test(value)) return undefined
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : undefined
}
