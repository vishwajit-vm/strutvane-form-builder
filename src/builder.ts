/**
 * `FormBuilder`: the package's app-facing API, by id (RFC-0040 §1), and what the HTTP handlers
 * use for every write that touches files as well as rows.
 *
 * App code is trusted, like the ORM: these methods check shapes and state, not policies. Every
 * call runs in the caller's tenant (inside a request: the request's team; in a command: wrap it in
 * `runWithTenant`).
 *
 * @module
 */
import { FormBuilderError } from './errors.ts'
import type { Row } from './orm.ts'
import { type FormService, type FormView, type VersionView, viewOf } from './service.ts'
import { type SubmissionService, type SubmissionView, tenantNow } from './submissions.ts'
import { deleteFiles, sweepForm } from './uploads.ts'

/**
 * The app-facing form builder.
 *
 * @example
 * const form = await forms().create({ name: 'Contact', access: 'public', fields: [...] })
 * await forms().publish(form.id)
 */
export class FormBuilder {
  /** The forms service (lower level: works on loaded rows). */
  readonly forms: FormService
  /** The submissions service. */
  readonly submissions: SubmissionService

  constructor(forms: FormService, submissions: SubmissionService) {
    this.forms = forms
    this.submissions = submissions
  }

  /**
   * Create a form (`{ name, access?, fields?, settings? }`, checked like the API's body).
   *
   * @throws FormBuilderError `form_builder_validation_failed`
   * @example
   * await forms().create({ name: 'Contact', access: 'public' })
   */
  create(body: unknown, options: { readonly createdBy?: string } = {}): Promise<FormView> {
    return this.forms.create(body, options.createdBy ?? null)
  }

  /**
   * One form, or `undefined`.
   *
   * @example
   * await forms().find(3)
   */
  async find(id: number | string): Promise<FormView | undefined> {
    const row = await this.forms.row(id)
    return row === undefined ? undefined : viewOf(row)
  }

  /**
   * Change a form (`{ name?, access?, status?, fields?, settings? }`).
   *
   * @throws FormBuilderError `form_builder_not_found`, `form_builder_validation_failed`
   * @example
   * await forms().update(3, { status: 'closed' })
   */
  async update(id: number | string, body: unknown): Promise<FormView> {
    return this.forms.update(await this.#row(id), body)
  }

  /**
   * Publish the draft as the next version.
   *
   * @throws FormBuilderError `form_builder_not_found`, `form_builder_empty_form`, `form_builder_conflict`
   * @example
   * await forms().publish(3)
   */
  async publish(
    id: number | string,
    options: { readonly createdBy?: string } = {},
  ): Promise<FormView> {
    return this.forms.publish(await this.#row(id), options.createdBy ?? null)
  }

  /**
   * One published version, or `undefined`.
   *
   * @example
   * await forms().version(3, 1)
   */
  async version(id: number | string, version: number): Promise<VersionView | undefined> {
    const row = await this.forms.row(id)
    return row === undefined ? undefined : this.forms.version(row, version)
  }

  /**
   * Delete a form with its versions, submissions and their files. Returns how many files the disk
   * refused to delete (they stay as orphans; the caller logs the count).
   *
   * @throws FormBuilderError `form_builder_not_found`
   * @example
   * await forms().delete(3)
   */
  async delete(id: number | string): Promise<number> {
    return this.deleteRow(await this.#row(id))
  }

  /**
   * {@link FormBuilder.delete} for a loaded row.
   *
   * @example
   * await builder.deleteRow(row)
   */
  async deleteRow(row: Row): Promise<number> {
    // Keys first: once the rows are gone (cascade), nothing says which files were theirs.
    const formId = Number(row['id'])
    const keys = await this.submissions.fileKeysOfForm(formId)
    await this.forms.delete(row)
    const place = this.submissions.place()
    const failed = (await deleteFiles(place, keys)).length
    // Then the whole folder: files no row named (a submission racing the delete, a crash
    // between storing a file and writing its row) must not outlive the form either.
    return failed + (await sweepForm(place, formId))
  }

  /**
   * One submission, or `undefined`.
   *
   * @example
   * await forms().submission(12)
   */
  async submission(id: number | string): Promise<SubmissionView | undefined> {
    const row = await this.submissions.row(id)
    return row === undefined ? undefined : this.submissions.view(row)
  }

  /**
   * Delete one submission and its files. Returns the number of files the disk refused to delete.
   *
   * @throws FormBuilderError `form_builder_not_found`
   * @example
   * await forms().deleteSubmission(12)
   */
  async deleteSubmission(id: number | string): Promise<number> {
    const row = await this.submissions.row(id)
    if (row === undefined) throw new FormBuilderError('form_builder_not_found')
    return this.submissions.delete(row)
  }

  /** The current tenant (`null` without one). */
  tenant(): string | null {
    return tenantNow()
  }

  async #row(id: number | string): Promise<Row> {
    const row = await this.forms.row(id)
    if (row === undefined) throw new FormBuilderError('form_builder_not_found')
    return row
  }
}
