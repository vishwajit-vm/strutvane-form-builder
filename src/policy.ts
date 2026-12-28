/**
 * The form builder's policy target and the one place its abilities are asked (RFC-0040 §6.1).
 *
 * Deny by default: only a literal `true` from the app's policy allows; anything else (false,
 * undefined, a truthy object, a throw, a missing policy) denies. The installer writes
 * `app/policies/form-builder.policy.ts` denying everything until the app says who may.
 *
 * @module
 */
import type { AuthUser, PolicyRegistry, PolicyTarget } from '@strutvane/framework'

/**
 * The policy target: `app/policies/form-builder.policy.ts` registers against this name.
 *
 * @example
 * await registry.allows(FORM_BUILDER_TARGET, 'viewAny', user)
 */
export const FORM_BUILDER_TARGET: PolicyTarget = Object.freeze({ name: 'FormBuilder' })

/**
 * Every ability the form builder asks.
 *
 * @example
 * const ability: FormAbility = 'exportSubmissions'
 */
export type FormAbility = (typeof FORM_ABILITIES)[number]

/**
 * Every ability the form builder asks, in the order the policy stub explains them (RFC-0040
 * §6.1). `viewAny` and `create` take no form; the others take the {@link FormSubject}.
 *
 * @example
 * FORM_ABILITIES.includes('submit') // true
 */
export const FORM_ABILITIES: readonly [
  'viewAny',
  'view',
  'create',
  'update',
  'delete',
  'submit',
  'viewSubmissions',
  'deleteSubmissions',
  'exportSubmissions',
] = [
  'viewAny',
  'view',
  'create',
  'update',
  'delete',
  'submit',
  'viewSubmissions',
  'deleteSubmissions',
  'exportSubmissions',
] as const

/**
 * What a policy sees of a form: no draft, settings or link key.
 *
 * @example
 * const form: FormSubject = { id: '0190a6c2-7f3e-7b51-9f0e-1c2d3e4f5a6b', name: 'Contact', status: 'published', access: 'public' }
 */
export interface FormSubject {
  /** The form's uuid. */
  readonly id: string
  readonly name: string
  readonly status: string
  readonly access: string
}

/**
 * Ask the app's policy. `true` only when the policy answered exactly `true`.
 *
 * @example
 * if (!(await mayForm(registry, 'view', user, subject))) throw new FormBuilderError('form_builder_not_found')
 */
export async function mayForm(
  registry: PolicyRegistry,
  ability: FormAbility,
  user: AuthUser | null,
  form?: FormSubject,
): Promise<boolean> {
  try {
    const answer =
      form === undefined
        ? await registry.allows(FORM_BUILDER_TARGET, ability, user)
        : await registry.allows(FORM_BUILDER_TARGET, ability, user, { ...form })
    return answer === true
  } catch {
    return false
  }
}

/**
 * A per-request, memoised view check: list endpoints ask it per row, and the same form is asked
 * once.
 *
 * @example
 * const guard = formGuard(registry, user)
 * await guard('view', subject)
 */
export function formGuard(
  registry: PolicyRegistry,
  user: AuthUser | null,
): (ability: FormAbility, form: FormSubject) => Promise<boolean> {
  const seen = new Map<string, Promise<boolean>>()
  return (ability, form) => {
    const key = `${ability}:${form.id}`
    let answer = seen.get(key)
    if (answer === undefined) {
      answer = mayForm(registry, ability, user, form)
      seen.set(key, answer)
    }
    return answer
  }
}

/**
 * The actor id stored with a form or a submission (`created_by`, `submitter_id`): the user's id
 * as text, at most 64 characters; `null` when the user has none.
 *
 * @example
 * actorIdOf(ctx.user) // 'user-1'
 */
export function actorIdOf(user: unknown): string | null {
  if (typeof user !== 'object' || user === null) return null
  const id = (user as { readonly id?: unknown }).id
  return typeof id === 'string' || typeof id === 'number' ? String(id).slice(0, 64) : null
}
