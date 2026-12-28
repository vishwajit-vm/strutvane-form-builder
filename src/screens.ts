/**
 * The admin screens for `@strutvane/ui` (RFC-0016, RFC-0040 §6.5): a forms list and a
 * submissions list, both read-only `table-timeline` screens over this package's own API.
 *
 * Labels are catalog keys (`form-builder.*`, see `messages.ts`). A screen shows only to someone
 * with the `form-builder.manage` permission whom the `FormBuilder` policy allows `viewAny`; the
 * API checks every request again, so a screen is a convenience, never the access control.
 * Editing a form's fields needs an editor screen type the framework doesn't have yet (RFC-0040
 * §11 gap 1): until then, forms are designed through the JSON API.
 *
 * @module
 */
import type { PolicyRegistry } from '@strutvane/framework'
import type {
  ScreenRegistration,
  ScreenText,
  ScreenVisibilityContext,
  TableTimelineScreen,
} from '@strutvane/framework/contracts'
import { FORM_STATUSES } from './input.ts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './page.ts'
import { mayForm } from './policy.ts'

/** The package name screens are registered under. */
export const FORM_BUILDER_PACKAGE = '@strutvane/form-builder'

/** Screen ids. */
export const FORMS_SCREEN_ID = 'form-builder'
export const SUBMISSIONS_SCREEN_ID = 'form-builder.submissions'

/** The permission a screen needs (besides the policy's `viewAny`). */
export const SCREEN_PERMISSION = 'form-builder.manage'

function t(key: string): ScreenText {
  return { key }
}

/**
 * The forms screen.
 *
 * @example
 * formsScreen('/api/_forms').list.endpoint // '/api/_forms'
 */
export function formsScreen(path: string): TableTimelineScreen<ScreenText> {
  return {
    id: FORMS_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: '/forms',
    title: t('form-builder.screen.title'),
    description: t('form-builder.screen.description'),
    nav: { group: t('form-builder.screen.group'), icon: 'clipboard-list', order: 30 },
    list: {
      endpoint: path,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      order: 'newest-first',
    },
    rowKey: 'id',
    timeField: 'createdAt',
    columns: [
      { key: 'createdAt', label: t('form-builder.column.created'), format: 'datetime' },
      { key: 'name', label: t('form-builder.column.name'), format: 'text' },
      { key: 'status', label: t('form-builder.column.status'), format: 'badge' },
      { key: 'access', label: t('form-builder.column.access'), format: 'badge' },
      { key: 'currentVersion', label: t('form-builder.column.version'), format: 'number' },
    ],
    filters: [
      {
        kind: 'enum',
        param: 'status',
        label: t('form-builder.filter.status'),
        options: FORM_STATUSES.map((status) => ({
          value: status,
          label: t(`form-builder.status.${status}`),
        })),
      },
    ],
    detail: {
      endpoint: `${path}/{id}`,
      fields: [
        { key: 'id', label: t('form-builder.field.id'), format: 'id' },
        { key: 'publicKey', label: t('form-builder.field.public_key'), format: 'id' },
        { key: 'fields', label: t('form-builder.field.fields'), format: 'json' },
        { key: 'settings', label: t('form-builder.field.settings'), format: 'json' },
      ],
    },
    links: [
      {
        from: 'row',
        label: t('form-builder.link.submissions'),
        screen: SUBMISSIONS_SCREEN_ID,
        filters: { form: '{id}' },
      },
    ],
  }
}

/**
 * The submissions screen.
 *
 * @example
 * submissionsScreen('/api/_forms').list.endpoint // '/api/_forms/submissions'
 */
export function submissionsScreen(path: string): TableTimelineScreen<ScreenText> {
  return {
    id: SUBMISSIONS_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: '/forms/submissions',
    title: t('form-builder.submissions.title'),
    description: t('form-builder.submissions.description'),
    nav: { group: t('form-builder.screen.group'), icon: 'inbox', order: 31 },
    list: {
      endpoint: `${path}/submissions`,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      order: 'newest-first',
    },
    rowKey: 'id',
    timeField: 'createdAt',
    columns: [
      { key: 'createdAt', label: t('form-builder.column.created'), format: 'datetime' },
      { key: 'formId', label: t('form-builder.column.form'), format: 'id' },
      { key: 'version', label: t('form-builder.column.version'), format: 'number' },
    ],
    filters: [{ kind: 'text', param: 'form', label: t('form-builder.filter.form'), maxLength: 15 }],
    detail: {
      endpoint: `${path}/submissions/{id}`,
      fields: [
        { key: 'id', label: t('form-builder.field.id'), format: 'id' },
        { key: 'submitterId', label: t('form-builder.field.submitter'), format: 'id' },
        { key: 'answers', label: t('form-builder.field.answers'), format: 'json' },
      ],
    },
  }
}

/**
 * Both registrations.
 *
 * @example
 * for (const registration of formBuilderScreens(path, () => policies, true)) screens.add(registration)
 */
export function formBuilderScreens(
  path: string,
  policies: () => PolicyRegistry,
  tenancy: boolean,
): ScreenRegistration[] {
  const visible = (context: ScreenVisibilityContext): Promise<boolean> =>
    mayForm(policies(), 'viewAny', context.actor)
  const audience = tenancy ? 'tenant' : 'any'
  return [
    { screen: formsScreen(path), permission: SCREEN_PERMISSION, visible, audience },
    { screen: submissionsScreen(path), permission: SCREEN_PERMISSION, visible, audience },
  ]
}
