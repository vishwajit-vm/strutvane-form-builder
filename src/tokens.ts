/**
 * The container token of the form builder (integration map mechanism 2).
 *
 * **App code only:** no add-on may consume it (add-ons never depend on each other, RFC-0040
 * §6.6). App code reaches it through `forms()`.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { FormBuilder } from './builder.ts'

/**
 * The app's {@link FormBuilder}, bound by `FormBuilderServiceProvider`.
 *
 * @example
 * await app.make(FormBuilderServiceToken).publish(form.id)
 */
export const FormBuilderServiceToken: Token<FormBuilder> = token<FormBuilder>(
  'strutvane.form-builder.service',
)
