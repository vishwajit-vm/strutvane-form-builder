/**
 * The container token of the form builder (integration map mechanism 2).
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { FormBuilder } from './builder.ts'

/**
 * The app's {@link FormBuilder}, bound by `FormBuilderServiceProvider`.
 *
 * @example
 * app.make(FormBuilderToken).publish(3)
 */
export const FormBuilderToken: Token<FormBuilder> = token<FormBuilder>('strutvane.form-builder')
