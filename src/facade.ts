/**
 * `forms()`: the app's form builder, from anywhere in app code (Laravel facade style).
 *
 * @module
 */
import { app } from '@strutvane/framework'
import type { FormBuilder } from './builder.ts'
import { FormBuilderError } from './errors.ts'
import { FormBuilderServiceToken } from './tokens.ts'

/**
 * The app's {@link FormBuilder}.
 *
 * @throws FormBuilderError `form_builder_not_installed` when the provider isn't listed
 * @example
 * const form = await forms().create({ name: 'Contact', access: 'public' })
 */
export function forms(): FormBuilder {
  const container = app().container
  if (!container.has(FormBuilderServiceToken))
    throw new FormBuilderError('form_builder_not_installed')
  return container.make(FormBuilderServiceToken)
}
