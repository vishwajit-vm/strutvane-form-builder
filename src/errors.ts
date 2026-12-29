/**
 * The form builder's error codes, issue messages and its error class.
 *
 * Every problem the API answers with (RFC 9457, RFC-0003) carries a stable, lowercase `snake_case`
 * `code` and a hint that says how to fix it; a validation problem carries every issue at once.
 * Titles, hints and issue messages come from the fixed catalogs below: they never echo request
 * input, SQL or stack traces (an issue's `params` hold limits and names of ours only).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem codes (RFC-0040 §6.4).
 *
 * @example
 * const code: FormBuilderErrorCode = 'form_builder_not_found'
 */
export type FormBuilderErrorCode =
  | 'form_builder_invalid_config'
  | 'form_builder_not_installed'
  | 'form_builder_invalid_query'
  | 'form_builder_validation_failed'
  | 'form_builder_unauthenticated'
  | 'form_builder_forbidden'
  | 'form_builder_tenant_required'
  | 'form_builder_not_found'
  | 'form_builder_closed'
  | 'form_builder_empty_form'
  | 'form_builder_conflict'
  | 'form_builder_rate_limited'
  | 'form_builder_unavailable'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface FormBuilderProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.form_builder_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<FormBuilderErrorCode, FormBuilderProblem>> = Object.freeze({
  form_builder_invalid_config: {
    status: 500,
    title: 'The form builder is misconfigured',
    hint: 'Fix the setting named in the message in config/form-builder.ts.',
  },
  form_builder_not_installed: {
    status: 500,
    title: 'The form builder is not installed',
    hint: 'List FormBuilderServiceProvider in bootstrap/providers.ts (node strut install:form-builder does it).',
  },
  form_builder_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters, each once, with the documented values.',
  },
  form_builder_validation_failed: {
    status: 422,
    title: 'The request is invalid',
    hint: 'Fix every issue listed in issues.',
  },
  form_builder_unauthenticated: {
    status: 401,
    title: 'Sign in to manage forms',
    hint: 'Send the request as a signed-in user.',
  },
  form_builder_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: 'Ask for the permission in app/policies/form-builder.policy.ts.',
  },
  form_builder_tenant_required: {
    status: 403,
    title: 'Forms are kept per team',
    hint: 'Send the request as a member of a team (tenant).',
  },
  form_builder_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'It does not exist, or you may not view it.',
  },
  form_builder_closed: {
    status: 409,
    title: 'This form is closed',
    hint: 'The form no longer accepts answers. Ask its owner to reopen it.',
  },
  form_builder_empty_form: {
    status: 409,
    title: 'This form has no fields',
    hint: 'Add at least one field to the draft before publishing it.',
  },
  form_builder_conflict: {
    status: 409,
    title: 'This form changed',
    hint: 'A new version of the form was published meanwhile. Load it again and retry.',
  },
  form_builder_rate_limited: {
    status: 429,
    title: 'Too many submissions',
    hint: 'Wait for the time in Retry-After, then send it again.',
  },
  form_builder_unavailable: {
    status: 503,
    title: 'Forms are not available',
    hint: 'Run node strut migrate to create the form builder tables; the app log (module form-builder) has the details.',
  },
})

/**
 * Issue codes and their messages (`:attribute` is the field's label or name, `:max`/`:min` limits
 * of ours, `:accept` the allowed types the admin configured).
 *
 * @example
 * ISSUE_MESSAGES.too_long // 'The :attribute may have at most :max characters.'
 */
export const ISSUE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  // The framework's codes (RFC-0003), used wherever one exists (RFC-0040 §5).
  required: 'The :attribute is required.',
  invalid_type: 'The :attribute has the wrong type.',
  too_short: 'The :attribute needs at least :min characters.',
  too_long: 'The :attribute may have at most :max characters.',
  too_small: 'The :attribute is below the minimum (:min).',
  too_big: 'The :attribute is above the maximum (:max).',
  not_in_list: 'Choose one of the listed options.',
  invalid_email: 'The :attribute must be an email address.',
  invalid_date: 'The :attribute must be a date (YYYY-MM-DD).',
  file_empty: 'The file is empty.',
  file_too_large: 'The file is larger than :max.',
  file_type_not_allowed: 'This type of file is not accepted (allowed: :accept).',
  too_many_files: 'At most :max files are accepted.',
  // The package's own codes.
  unknown_key: 'This field is not accepted.',
  rule_not_supported: 'This rule does not apply to this kind of field.',
  not_integer: 'The :attribute must be a whole number.',
  file_type_not_sniffable:
    'The :attribute names a type the server can not recognise from the file itself. Use one of: :sniffable (Office documents are recognised as application/zip).',
  notify_domain_not_allowed:
    'The :attribute must be an address at an allowed domain (notify.allowedDomains in config/form-builder.ts).',
  too_large: 'The :attribute is too large.',
  invalid_characters: 'The :attribute contains invisible or control characters.',
  invalid_name:
    'The :attribute must be a lowercase name (letters, digits and _), starting with a letter.',
  duplicate: 'The :attribute is used twice.',
  reserved: 'The :attribute is reserved.',
  invalid_rule: 'The :attribute rule is not valid.',
  out_of_range: 'The :attribute must be from :min to :max.',
  too_many: 'At most :max items are accepted.',
  invalid_status: 'The :attribute can not change this way.',
  invalid_cursor: 'The cursor must be the next cursor of a previous page.',
  nothing_to_change: 'Give at least one field to change.',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 50

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['fields', 0, 'label'], 'too_long', { max: 200 }, 'label')
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message = ISSUE_MESSAGES[code] ?? 'The :attribute is invalid.'
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error the form builder raises on purpose: a code, a fixed message, a hint and, for
 * validation, the issues.
 *
 * @example
 * throw new FormBuilderError('form_builder_validation_failed', { issues: [issue(['name'], 'required')] })
 */
export class FormBuilderError extends Error {
  /** The stable, lowercase code. */
  readonly code: FormBuilderErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `form_builder_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]
  /** For `form_builder_rate_limited`: seconds until another attempt is allowed. */
  readonly retryAfter: number | undefined
  /**
   * Fields for the app log, never for the client: for `form_builder_unavailable` raised on a
   * stored value that failed its checks, the form's uuid and which part (`draft`, `definition`,
   * `settings`).
   */
  readonly logFields: Readonly<Record<string, string | number>> | undefined

  constructor(
    code: FormBuilderErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
      readonly retryAfter?: number
      readonly logFields?: Readonly<Record<string, string | number>>
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(options.message ?? known.title)
    this.name = 'FormBuilderError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
    this.retryAfter = options.retryAfter
    this.logFields = options.logFields
  }
}

/**
 * A stored value (a row's JSON) that no longer passes the write checks: a hand-edited row, or a
 * setting changed since. Answered `503 form_builder_unavailable`, logged with the form's uuid,
 * never shown to the client (RFC-0040 §3).
 *
 * @example
 * throw corrupt('0190…', 'settings')
 */
export function corrupt(
  form: string,
  part: 'draft' | 'definition' | 'settings' | 'uuid',
): FormBuilderError {
  return new FormBuilderError('form_builder_unavailable', { logFields: { form, part } })
}

/**
 * Is `value` a {@link FormBuilderError}?
 *
 * @example
 * if (isFormBuilderError(error)) return problemFrom(error)
 */
export function isFormBuilderError(value: unknown): value is FormBuilderError {
  return value instanceof FormBuilderError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['name'], 'required')])
 */
export function invalid(issues: readonly ValidationIssue[]): FormBuilderError {
  return new FormBuilderError('form_builder_validation_failed', { issues })
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework 0.5.8 has two `TenantRequiredError` classes (RFC-0040 §11 gap 8).
 *
 * @example
 * if (isTenantRequired(error)) return problem('form_builder_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * Did the database refuse a duplicate (the ORM's `UniqueViolationError`, or a driver error)?
 * Matched by name and code so both shapes count.
 *
 * @example
 * if (isUniqueViolation(error)) return retry()
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    error.name === 'UniqueViolationError' ||
    code === 'unique_violation' ||
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'ER_DUP_ENTRY'
  )
}
