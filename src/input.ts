/**
 * Checks for the bodies that create and change forms (RFC-0040 §4.3, §6.1): exact key lists,
 * every issue at once, normalised output built fresh from checked fields only (so `tenant_id`,
 * `public_key`, `current_version` or `__proto__` in a body can never reach a row).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import {
  type DefinitionLimits,
  type FormDefinition,
  isPlainObject,
  readDefinition,
} from './definition.ts'
import { invalid, issue } from './errors.ts'
import { MAX_RETENTION_DAYS } from './settings.ts'
import { plainText } from './text.ts'
import { normaliseEmail } from './validator.ts'

/** Who may submit a form. */
export type FormAccess = 'public' | 'members'

/** A form's lifecycle state. */
export type FormStatus = 'draft' | 'published' | 'closed'

/** Every access value. */
export const FORM_ACCESS: readonly FormAccess[] = Object.freeze(['public', 'members'])

/** Every status value. */
export const FORM_STATUSES: readonly FormStatus[] = Object.freeze(['draft', 'published', 'closed'])

/** The longest form name, in code points. */
export const MAX_NAME = 200
/** The longest success message, in code points. */
export const MAX_SUCCESS_MESSAGE = 500
/** The most notification addresses per form. */
export const MAX_NOTIFY = 10

/**
 * Per-form settings.
 *
 * @example
 * const settings: FormSettings = { notify: ['team@example.com'], successMessage: 'Thanks!', retentionDays: 180 }
 */
export interface FormSettings {
  /** Addresses that get a mail per submission (the form's name and the submission id only). */
  readonly notify: readonly string[]
  /** Shown to the submitter after a successful submission. */
  readonly successMessage: string | null
  /** Days submissions are kept; `null` uses the app's `retentionDays`. */
  readonly retentionDays: number | null
}

/** Settings of a new form. */
export const DEFAULT_FORM_SETTINGS: FormSettings = Object.freeze({
  notify: Object.freeze([]),
  successMessage: null,
  retentionDays: null,
})

/**
 * A checked create body.
 *
 * @example
 * const input: FormCreate = { name: 'Contact', access: 'public', draft: { fields: [] }, settings: DEFAULT_FORM_SETTINGS }
 */
export interface FormCreate {
  readonly name: string
  readonly access: FormAccess
  readonly draft: FormDefinition
  readonly settings: FormSettings
}

/**
 * A checked change body: only the members that were sent.
 *
 * @example
 * const change: FormChange = { status: 'closed' }
 */
export interface FormChange {
  readonly name?: string
  readonly access?: FormAccess
  /** Only `published` and `closed`: `draft` is the state of a form never published. */
  readonly status?: 'published' | 'closed'
  readonly draft?: FormDefinition
  readonly settings?: FormSettings
}

/**
 * Who a form's `notify` may name (RFC-0040 §9). `restricted` in a tenancy app unless the app set
 * `notify.anyAddress: true`: tenant editors are not trusted with outbound mail from the app's
 * domain, so an address must belong to one of `allowedDomains`.
 *
 * @example
 * const rules: NotifyRules = { restricted: true, allowedDomains: ['example.com'] }
 */
export interface NotifyRules {
  readonly restricted: boolean
  readonly allowedDomains: readonly string[]
}

/** No restriction (no tenancy, or `anyAddress`). */
export const ANY_ADDRESS: NotifyRules = Object.freeze({
  restricted: false,
  allowedDomains: Object.freeze([]),
})

/**
 * What create and change bodies are checked against: the definition limits and the notify rules.
 *
 * @example
 * const rules: InputRules = { maxFileSize: 10 * 1024 * 1024, honeypot: 'website', notify: ANY_ADDRESS }
 */
export interface InputRules extends DefinitionLimits {
  readonly notify: NotifyRules
}

/**
 * May a submission mail go to `address` (already normalised: the domain lowercased)? A domain
 * matches itself and its subdomains (`example.com` allows `team@example.com` and
 * `ops@eu.example.com`, never `team@notexample.com`).
 *
 * @example
 * addressAllowed('team@eu.example.com', { restricted: true, allowedDomains: ['example.com'] }) // true
 */
export function addressAllowed(address: string, rules: NotifyRules): boolean {
  if (!rules.restricted) return true
  const domain = address.slice(address.lastIndexOf('@') + 1)
  return rules.allowedDomains.some(
    (allowed) => domain === allowed || domain.endsWith(`.${allowed}`),
  )
}

const CREATE_KEYS = ['name', 'access', 'fields', 'settings'] as const
const CHANGE_KEYS = ['name', 'access', 'status', 'fields', 'settings'] as const
const SETTINGS_KEYS = ['notify', 'successMessage', 'retentionDays'] as const

/**
 * Check a create body. `access` defaults to `members` (fail closed: a form is public only when
 * someone says so).
 *
 * @throws FormBuilderError `form_builder_validation_failed`
 * @example
 * checkCreate({ name: 'Contact', access: 'public', fields: [] }, limits)
 */
export function checkCreate(input: unknown, limits: InputRules): FormCreate {
  const issues: ValidationIssue[] = []
  const body = object(input, CREATE_KEYS, issues)
  const name = nameOf(body['name'], issues, true)
  const access = accessOf(body['access'], issues) ?? 'members'
  const draft =
    body['fields'] === undefined
      ? Object.freeze({ fields: Object.freeze([]) })
      : readDefinition({ fields: body['fields'] }, limits, issues)
  const settings =
    body['settings'] === undefined
      ? DEFAULT_FORM_SETTINGS
      : settingsOf(body['settings'], issues, limits.notify)
  if (issues.length > 0 || name === undefined || draft === undefined || settings === undefined)
    throw invalid(issues)
  return Object.freeze({ name, access, draft, settings })
}

/**
 * Check a change body (at least one member).
 *
 * @throws FormBuilderError `form_builder_validation_failed`
 * @example
 * checkChange({ status: 'closed' }, limits)
 */
export function checkChange(input: unknown, limits: InputRules): FormChange {
  const issues: ValidationIssue[] = []
  const body = object(input, CHANGE_KEYS, issues)
  if (issues.length === 0 && Object.keys(body).length === 0)
    issues.push(issue([], 'nothing_to_change'))
  const name = body['name'] === undefined ? undefined : nameOf(body['name'], issues, true)
  const access = accessOf(body['access'], issues)
  const status = body['status']
  if (status !== undefined && status !== 'published' && status !== 'closed')
    issues.push(issue(['status'], 'invalid_status', {}, 'status'))
  const draft =
    body['fields'] === undefined
      ? undefined
      : readDefinition({ fields: body['fields'] }, limits, issues)
  const settings =
    body['settings'] === undefined ? undefined : settingsOf(body['settings'], issues, limits.notify)
  if (issues.length > 0) throw invalid(issues)
  return Object.freeze({
    ...(name === undefined ? {} : { name }),
    ...(access === undefined ? {} : { access }),
    ...(status === 'published' || status === 'closed' ? { status } : {}),
    ...(draft === undefined ? {} : { draft }),
    ...(settings === undefined ? {} : { settings }),
  })
}

/**
 * Check per-form settings, collecting issues. Each `notify` address must pass `notify` (an
 * address outside the allowed domains is `notify_domain_not_allowed`).
 *
 * @example
 * settingsOf({ notify: ['team@example.com'] }, issues, ANY_ADDRESS)
 */
export function settingsOf(
  raw: unknown,
  issues: ValidationIssue[],
  rules: NotifyRules,
): FormSettings | undefined {
  const before = issues.length
  const input = object(raw, SETTINGS_KEYS, issues, ['settings'])
  const notify: string[] = []
  const list = input['notify']
  if (list !== undefined) {
    if (!Array.isArray(list) || list.length > MAX_NOTIFY)
      issues.push(issue(['settings', 'notify'], 'too_many', { max: MAX_NOTIFY }, 'notify'))
    else
      list.forEach((item: unknown, index) => {
        const email = typeof item === 'string' ? normaliseEmail(item.trim()) : undefined
        if (email === undefined)
          issues.push(issue(['settings', 'notify', index], 'invalid_email', {}, 'notify'))
        else if (!addressAllowed(email, rules))
          issues.push(
            issue(['settings', 'notify', index], 'notify_domain_not_allowed', {}, 'notify'),
          )
        else if (!notify.includes(email)) notify.push(email)
      })
  }
  let successMessage: string | null = null
  if (input['successMessage'] !== undefined && input['successMessage'] !== null) {
    const result = plainText(input['successMessage'], MAX_SUCCESS_MESSAGE, { optional: true })
    if (result.ok) successMessage = result.value === '' ? null : result.value
    else
      issues.push(
        issue(
          ['settings', 'successMessage'],
          result.code,
          result.code === 'too_long' ? { max: MAX_SUCCESS_MESSAGE } : {},
          'successMessage',
        ),
      )
  }
  let retentionDays: number | null = null
  const days = input['retentionDays']
  if (days !== undefined && days !== null) {
    if (
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > MAX_RETENTION_DAYS
    )
      issues.push(
        issue(
          ['settings', 'retentionDays'],
          'out_of_range',
          { min: 1, max: MAX_RETENTION_DAYS },
          'retentionDays',
        ),
      )
    else retentionDays = days
  }
  if (issues.length > before) return undefined
  return Object.freeze({ notify: Object.freeze(notify), successMessage, retentionDays })
}

/**
 * Read stored settings (a row's JSON) through the same check as a write (RFC-0040 §3), or
 * `undefined` when they no longer pass: the caller answers `503 form_builder_unavailable` and logs
 * the form's uuid. The allowlist is not applied here: an address a later config change no longer
 * allows is skipped when mail is sent, never a reason to break the form.
 *
 * @example
 * storedSettings({ notify: ['a@example.com'] })?.notify // ['a@example.com']
 */
export function storedSettings(raw: unknown): FormSettings | undefined {
  const issues: ValidationIssue[] = []
  return settingsOf(raw, issues, ANY_ADDRESS)
}

function nameOf(raw: unknown, issues: ValidationIssue[], required: boolean): string | undefined {
  if (raw === undefined && !required) return undefined
  const result = plainText(raw, MAX_NAME)
  if (result.ok) return result.value
  issues.push(
    issue(['name'], result.code, result.code === 'too_long' ? { max: MAX_NAME } : {}, 'name'),
  )
  return undefined
}

function accessOf(raw: unknown, issues: ValidationIssue[]): FormAccess | undefined {
  if (raw === undefined) return undefined
  if (raw === 'public' || raw === 'members') return raw
  issues.push(issue(['access'], 'invalid_type', {}, 'access'))
  return undefined
}

function object(
  raw: unknown,
  keys: readonly string[],
  issues: ValidationIssue[],
  at: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  if (!isPlainObject(raw)) {
    issues.push(issue(at, 'invalid_type', {}, at.at(-1) ?? 'body'))
    return {}
  }
  for (const key of Object.keys(raw))
    if (!keys.includes(key)) issues.push(issue([...at, key.slice(0, 64)], 'unknown_key'))
  return raw
}
