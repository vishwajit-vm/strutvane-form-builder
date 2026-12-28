/**
 * `config/form-builder.ts`, validated once at boot (RFC-0040 §12).
 *
 * Unknown keys are refused (a typo such as `ratelimit` must not silently switch spam protection
 * off), and so is every value outside its documented shape: a wrong setup is a boot error that
 * names the setting, never a quiet hole.
 *
 * @module
 */
import { parseBytes } from '@strutvane/framework'
import { FormBuilderError } from './errors.ts'
import { DEFAULT_HONEYPOT, FIELD_NAME, RESERVED_NAMES } from './names.ts'

/** The config key (`config/form-builder.ts` is listed as `formBuilder` in `config/index.ts`). */
export const CONFIG_KEY = 'formBuilder'

/** The default API path. Its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_forms'

/**
 * The default path of the admin screens. Never `/forms`: RFC-0016 §3.4 stops the boot when a
 * screen path meets a resource's UI path, and `forms` is a common table name.
 */
export const DEFAULT_UI_PATH = '/form-builder'

/** The default permission the admin screens need (RFC-0040 §6.5). */
export const DEFAULT_VIEW_PERMISSION: `${string}.${string}` = 'form_builder.view'

/** The default and the largest number of upload bytes one form accepts per hour. */
export const DEFAULT_BYTES_PER_FORM_PER_HOUR: number = 500 * 1024 * 1024
export const MAX_BYTES_PER_FORM_PER_HOUR: number = 1024 * 1024 * 1024 * 1024

/** The default and the largest upload size per file, in bytes. */
export const DEFAULT_MAX_FILE_SIZE: number = 10 * 1024 * 1024
export const MAX_MAX_FILE_SIZE: number = 25 * 1024 * 1024

/** The default and the largest number of rows one CSV export writes. */
export const DEFAULT_EXPORT_ROWS = 50_000
export const MAX_EXPORT_ROWS = 1_000_000

/** The longest retention, in days (ten years). */
export const MAX_RETENTION_DAYS = 3650

/**
 * Rate limits for public links (RFC-0040 §6.3).
 *
 * @example
 * const limits: RateLimitSettings = { perAddress: 10, perAddressWindowSeconds: 600, perAddressAllForms: 30, perAddressAllFormsWindowSeconds: 600, perForm: 500, perFormWindowSeconds: 3600 }
 */
export interface RateLimitSettings {
  /** Attempts one address may make on one form per window. */
  readonly perAddress: number
  readonly perAddressWindowSeconds: number
  /**
   * Requests one address may make on any link (`GET` and `POST`) per its own window, counted
   * before the link is looked up (so made-up links are limited too). An IPv6 address counts by
   * its /64.
   */
  readonly perAddressAllForms: number
  readonly perAddressAllFormsWindowSeconds: number
  /** Accepted submissions (valid, not caught by the honeypot) one form takes per window. */
  readonly perForm: number
  readonly perFormWindowSeconds: number
}

/**
 * Who submission mails may go to, how many, and how they are delivered (RFC-0040 §9).
 *
 * @example
 * const notify: NotifySettings = { allowedDomains: ['example.com'], anyAddress: false, perTenantPerHour: 100, perAddressPerHour: 20, queue: 'default' }
 */
export interface NotifySettings {
  /**
   * With tenancy, the domains a form's `notify` addresses must belong to (a domain matches
   * itself and its subdomains). Tenant editors are not trusted with mail from the app's domain.
   */
  readonly allowedDomains: readonly string[]
  /** With tenancy, allow any address (an explicit opt-in; default `false`). */
  readonly anyAddress: boolean
  /** Mails one team (the whole app without teams) sends per hour. */
  readonly perTenantPerHour: number
  /** Mails one address receives per hour, across every team. */
  readonly perAddressPerHour: number
  /**
   * The queue connection mails go through (`'default'`: the app's default connection), or
   * `false` to send after the response is written.
   */
  readonly queue: string | false
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings(undefined).path // '/api/_forms'
 */
export interface FormBuilderSettings {
  readonly path: string
  /** Where the admin screens live in the UI (default `/form-builder`). */
  readonly uiPath: string
  /** The permission the admin screens need (default `form_builder.view`). */
  readonly viewPermission: `${string}.${string}`
  /** The storage disk uploads go to. It must be private: submissions hold personal data. */
  readonly disk: string
  readonly honeypot: string
  /** Days a submission is kept by default (`null`: until deleted). Forms may override it. */
  readonly retentionDays: number | null
  readonly rateLimit: RateLimitSettings
  readonly notify: NotifySettings
  readonly maxFileSize: number
  /** Upload bytes one form accepts per hour (counted after validation). */
  readonly maxBytesPerFormPerHour: number
  readonly exportMaxRows: number
  /** Serve the HTTP API (default `true`). */
  readonly routes: boolean
  /** Register the admin screens (default `true`). */
  readonly screens: boolean
}

const KNOWN_KEYS = [
  'path',
  'uiPath',
  'permissions',
  'disk',
  'honeypot',
  'retentionDays',
  'rateLimit',
  'notify',
  'uploads',
  'export',
  'routes',
  'screens',
] as const

const RATE_KEYS = [
  'perAddress',
  'perAddressWindowSeconds',
  'perAddressAllForms',
  'perAddressAllFormsWindowSeconds',
  'perForm',
  'perFormWindowSeconds',
] as const

const NOTIFY_KEYS = [
  'allowedDomains',
  'anyAddress',
  'perTenantPerHour',
  'perAddressPerHour',
  'queue',
] as const

/** The default rate limits. */
export const DEFAULT_RATE_LIMIT: RateLimitSettings = Object.freeze({
  perAddress: 10,
  perAddressWindowSeconds: 600,
  perAddressAllForms: 30,
  perAddressAllFormsWindowSeconds: 600,
  perForm: 500,
  perFormWindowSeconds: 3600,
})

/** The default notify settings. */
export const DEFAULT_NOTIFY: NotifySettings = Object.freeze({
  allowedDomains: Object.freeze([]),
  anyAddress: false,
  perTenantPerHour: 100,
  perAddressPerHour: 20,
  queue: 'default',
})

/**
 * Validate `config/form-builder.ts` (or nothing: every value has a default).
 *
 * @throws FormBuilderError `form_builder_invalid_config`, naming the setting
 * @example
 * resolveSettings({ retentionDays: 365, rateLimit: { perAddress: 5 } })
 */
export function resolveSettings(input: unknown): FormBuilderSettings {
  const raw = input ?? {}
  if (!isRecord(raw)) throw setting('(root)', 'an object')
  for (const key of Object.keys(raw))
    if (!(KNOWN_KEYS as readonly string[]).includes(key))
      throw setting(key.slice(0, 64), `one of the known settings (${KNOWN_KEYS.join(', ')})`)
  const uploads = section(raw['uploads'], 'uploads', ['maxFileSize', 'maxBytesPerFormPerHour'])
  const exports = section(raw['export'], 'export', ['maxRows'])
  const permissions = section(raw['permissions'], 'permissions', ['view'])
  const maxFileSize = fileSize(uploads['maxFileSize'])
  const maxBytesPerFormPerHour = bytes(
    uploads['maxBytesPerFormPerHour'],
    'uploads.maxBytesPerFormPerHour',
    maxFileSize,
    MAX_BYTES_PER_FORM_PER_HOUR,
    Math.max(DEFAULT_BYTES_PER_FORM_PER_HOUR, maxFileSize),
  )
  return Object.freeze({
    path: path(raw['path']),
    uiPath: uiPath(raw['uiPath']),
    viewPermission: permission(permissions['view']),
    disk: disk(raw['disk']),
    honeypot: honeypot(raw['honeypot']),
    retentionDays: retention(raw['retentionDays']),
    rateLimit: rateLimit(raw['rateLimit']),
    notify: notify(raw['notify']),
    maxFileSize,
    maxBytesPerFormPerHour,
    exportMaxRows: whole(
      exports['maxRows'],
      'export.maxRows',
      1,
      MAX_EXPORT_ROWS,
      DEFAULT_EXPORT_ROWS,
    ),
    routes: bool(raw['routes'], 'routes', true),
    screens: bool(raw['screens'], 'screens', true),
  })
}

function path(raw: unknown): string {
  if (raw === undefined) return DEFAULT_PATH
  if (typeof raw !== 'string' || !/^(?:\/[A-Za-z0-9_-]{1,50}){1,5}$/.test(raw))
    throw setting('path', `a path such as ${DEFAULT_PATH} (segments of letters, digits, _ and -)`)
  if (!(raw.split('/').at(-1) ?? '').startsWith('_'))
    throw setting(
      'path',
      `a path whose last segment starts with _ (such as ${DEFAULT_PATH}), so it never shadows a resource route`,
    )
  return raw
}

function uiPath(raw: unknown): string {
  if (raw === undefined) return DEFAULT_UI_PATH
  if (typeof raw !== 'string' || !/^(?:\/[a-z0-9][a-z0-9_-]{0,49}){1,3}$/.test(raw))
    throw setting('uiPath', `a path such as ${DEFAULT_UI_PATH} (lowercase segments)`)
  return raw
}

function permission(raw: unknown): `${string}.${string}` {
  if (raw === undefined) return DEFAULT_VIEW_PERMISSION
  if (typeof raw !== 'string' || !/^[a-z][a-z0-9_]{0,63}(?:\.[a-z][a-z0-9_]{0,63}){1,3}$/.test(raw))
    throw setting('permissions.view', `a permission name such as ${DEFAULT_VIEW_PERMISSION}`)
  return raw as `${string}.${string}`
}

/** A domain of an allowlist: lowercase LDH labels with a dot (no wildcards, no ports). */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

function notify(raw: unknown): NotifySettings {
  const input = section(raw, 'notify', NOTIFY_KEYS)
  const list = input['allowedDomains']
  let allowedDomains: readonly string[] = DEFAULT_NOTIFY.allowedDomains
  if (list !== undefined) {
    if (
      !Array.isArray(list) ||
      list.length > 100 ||
      !list.every((item) => typeof item === 'string' && DOMAIN.test(item))
    )
      throw setting(
        'notify.allowedDomains',
        "a list of at most 100 lowercase domains such as ['example.com'] (a domain also matches its subdomains)",
      )
    allowedDomains = Object.freeze([...new Set(list as string[])])
  }
  const queue = input['queue']
  if (
    queue !== undefined &&
    queue !== false &&
    (typeof queue !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(queue))
  )
    throw setting(
      'notify.queue',
      "a queue connection name ('default': the app's default), or false to send after the response",
    )
  return Object.freeze({
    allowedDomains,
    anyAddress: bool(input['anyAddress'], 'notify.anyAddress', DEFAULT_NOTIFY.anyAddress),
    perTenantPerHour: whole(
      input['perTenantPerHour'],
      'notify.perTenantPerHour',
      1,
      1_000_000,
      DEFAULT_NOTIFY.perTenantPerHour,
    ),
    perAddressPerHour: whole(
      input['perAddressPerHour'],
      'notify.perAddressPerHour',
      1,
      1_000_000,
      DEFAULT_NOTIFY.perAddressPerHour,
    ),
    queue: queue === undefined ? DEFAULT_NOTIFY.queue : (queue as string | false),
  })
}

function disk(raw: unknown): string {
  if (raw === undefined) return 'local'
  if (typeof raw !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(raw))
    throw setting('disk', 'the name of a disk in config/filesystems.ts')
  return raw
}

function honeypot(raw: unknown): string {
  if (raw === undefined) return DEFAULT_HONEYPOT
  if (typeof raw !== 'string' || !FIELD_NAME.test(raw) || RESERVED_NAMES.has(raw))
    throw setting('honeypot', 'a lowercase field name such as website')
  return raw
}

function retention(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null
  return whole(raw, 'retentionDays', 1, MAX_RETENTION_DAYS, 1)
}

function rateLimit(raw: unknown): RateLimitSettings {
  const input = section(raw, 'rateLimit', RATE_KEYS)
  return Object.freeze({
    perAddress: whole(
      input['perAddress'],
      'rateLimit.perAddress',
      1,
      100_000,
      DEFAULT_RATE_LIMIT.perAddress,
    ),
    perAddressWindowSeconds: whole(
      input['perAddressWindowSeconds'],
      'rateLimit.perAddressWindowSeconds',
      1,
      86_400,
      DEFAULT_RATE_LIMIT.perAddressWindowSeconds,
    ),
    perAddressAllForms: whole(
      input['perAddressAllForms'],
      'rateLimit.perAddressAllForms',
      1,
      1_000_000,
      DEFAULT_RATE_LIMIT.perAddressAllForms,
    ),
    perAddressAllFormsWindowSeconds: whole(
      input['perAddressAllFormsWindowSeconds'],
      'rateLimit.perAddressAllFormsWindowSeconds',
      1,
      86_400,
      DEFAULT_RATE_LIMIT.perAddressAllFormsWindowSeconds,
    ),
    perForm: whole(
      input['perForm'],
      'rateLimit.perForm',
      1,
      10_000_000,
      DEFAULT_RATE_LIMIT.perForm,
    ),
    perFormWindowSeconds: whole(
      input['perFormWindowSeconds'],
      'rateLimit.perFormWindowSeconds',
      1,
      86_400,
      DEFAULT_RATE_LIMIT.perFormWindowSeconds,
    ),
  })
}

function fileSize(raw: unknown): number {
  if (raw === undefined) return DEFAULT_MAX_FILE_SIZE
  let bytes: number
  try {
    if (typeof raw !== 'number' && typeof raw !== 'string') throw new RangeError('type')
    bytes = parseBytes(raw)
  } catch {
    throw setting('uploads.maxFileSize', "a size such as '10MB' or a number of bytes")
  }
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_MAX_FILE_SIZE)
    throw setting('uploads.maxFileSize', 'at most 25MB')
  return bytes
}

function bytes(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  let value: number
  try {
    if (typeof raw !== 'number' && typeof raw !== 'string') throw new RangeError('type')
    value = parseBytes(raw)
  } catch {
    throw setting(name, "a size such as '500MB' or a number of bytes")
  }
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw setting(name, `a size from uploads.maxFileSize (${min} bytes) to 1TB`)
  return value
}

function section(
  raw: unknown,
  name: string,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw setting(name, 'an object')
  for (const key of Object.keys(raw))
    if (!keys.includes(key))
      throw setting(`${name}.${key.slice(0, 64)}`, `one of ${keys.join(', ')}`)
  return raw
}

function whole(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)
    throw setting(name, `a whole number from ${min} to ${max}`)
  return raw
}

function bool(raw: unknown, name: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw setting(name, 'true or false')
  return raw
}

function setting(name: string, expected: string): FormBuilderError {
  return new FormBuilderError('form_builder_invalid_config', {
    message: `config/form-builder.ts: ${name} must be ${expected}.`,
  })
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
