/**
 * The form builder's catalog texts: admin screen labels (RFC-0016 screens carry keys, never text)
 * and the notification mail. The provider registers {@link FORM_BUILDER_MESSAGES_EN} with
 * `app.addMessages(…)`; an app overrides any key in its own `lang/<locale>/` files.
 *
 * @module
 */
import { defineMessages, type MessageCatalog } from '@strutvane/framework/core'

/**
 * The English texts.
 *
 * @example
 * FORM_BUILDER_MESSAGES['form-builder.screen.title'] // 'Forms'
 */
export const FORM_BUILDER_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  'form-builder.screen.title': 'Forms',
  'form-builder.screen.description': 'Forms your team designed, with their status and versions.',
  'form-builder.screen.group': 'Content',
  'form-builder.submissions.title': 'Form submissions',
  'form-builder.submissions.description': 'Answers received through your forms.',
  'form-builder.column.created': 'Created',
  'form-builder.column.name': 'Name',
  'form-builder.column.status': 'Status',
  'form-builder.column.access': 'Who may answer',
  'form-builder.column.version': 'Version',
  'form-builder.column.form': 'Form',
  'form-builder.field.id': 'Id',
  'form-builder.field.fields': 'Draft fields',
  'form-builder.field.settings': 'Settings',
  'form-builder.field.public_key': 'Public link key',
  'form-builder.field.answers': 'Answers',
  'form-builder.field.submitter': 'Submitted by',
  'form-builder.filter.status': 'Status',
  'form-builder.filter.form': 'Form id',
  'form-builder.status.draft': 'Draft',
  'form-builder.status.published': 'Published',
  'form-builder.status.closed': 'Closed',
  'form-builder.link.submissions': 'Submissions',
  // No editor text in the subject (RFC-0040 §9): the form's name appears in the body only.
  'form-builder.mail.subject': 'A form received a new answer',
  'form-builder.mail.line': 'A new answer arrived. Form: :form. Submission: :submission.',
  'form-builder.mail.hint': 'Open the admin panel to read it. Answers are not sent by mail.',
  'form-builder.submit.thanks': 'Thank you. Your answer was received.',
})

/**
 * The catalog in the framework's form.
 *
 * @example
 * app.addMessages(FORM_BUILDER_MESSAGES_EN)
 */
export const FORM_BUILDER_MESSAGES_EN: MessageCatalog = defineMessages('en', {
  ...FORM_BUILDER_MESSAGES,
})
