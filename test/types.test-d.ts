/**
 * Type-level tests: the public API's types accept correct use and refuse misuse at compile time.
 */
import type { StandardSchemaV1 } from '@strutvane/framework/contracts'
import { describe, expectTypeOf, it } from 'vitest'
import type {
  FieldType,
  FormAbility,
  FormBuilderErrorCode,
  FormStatus,
  FormValidator,
  FormView,
} from '../src/index.ts'
import { compileForm, type FormBuilder, FormBuilderError, forms } from '../src/index.ts'

describe('types', () => {
  it('field types, statuses and abilities are closed unions', () => {
    expectTypeOf<'text'>().toExtend<FieldType>()
    // @ts-expect-error no raw HTML field
    expectTypeOf<'html'>().toExtend<FieldType>()
    expectTypeOf<FormStatus>().toEqualTypeOf<'draft' | 'published' | 'closed'>()
    expectTypeOf<'exportSubmissions'>().toExtend<FormAbility>()
    // @ts-expect-error not an ability
    expectTypeOf<'impersonate'>().toExtend<FormAbility>()
  })

  it('the validator is a Standard Schema', () => {
    expectTypeOf<FormValidator>().toExtend<StandardSchemaV1>()
    expectTypeOf(compileForm).returns.toExtend<FormValidator>()
    // @ts-expect-error a definition is required
    compileForm()
  })

  it('errors carry a known code only', () => {
    new FormBuilderError('form_builder_not_found')
    // @ts-expect-error unknown code
    new FormBuilderError('form_builder_exploded')
    expectTypeOf<FormBuilderError['code']>().toEqualTypeOf<FormBuilderErrorCode>()
  })

  it('the facade gives the builder, whose views are read-only', () => {
    expectTypeOf(forms).returns.toEqualTypeOf<FormBuilder>()
    expectTypeOf<FormView['id']>().toEqualTypeOf<number>()
    const view = {} as FormView
    // @ts-expect-error views are read-only
    view.status = 'closed'
    // @ts-expect-error ids are numbers or numeric strings, never objects
    void ({} as FormBuilder).find({ id: 1 })
  })
})
