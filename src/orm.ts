/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment). So the package calls `Model` through this one audited
 * cast and describes only the members it calls (RFC-0040 §11 gap 7, closed by RFC-0029's
 * `packageModel()` in framework 0.6). At runtime it is the real ORM: tenant scope, row-level
 * security on PostgreSQL, JSON and timestamp casts, the connection of the current app.
 *
 * @module
 */
import { Model } from '@strutvane/framework/database'
import { ENDPOINTS_TABLE, FORMS_TABLE, SUBMISSIONS_TABLE, VERSIONS_TABLE } from './names.ts'

/** A row as a model instance: its columns as properties. */
export interface Row {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/**
 * The query-builder members this package uses.
 *
 * @example
 * const rows = await forms.query().where('status', 'published').orderBy('id', 'desc').limit(10).get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '<=' | '>' | '>=' | '=', value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<Row[]>
  first(): Promise<Row | undefined>
  find(key: unknown): Promise<Row | undefined>
  count(): Promise<number>
}

/** A column of the app's schema snapshot, as far as this package reads it. */
export interface ColumnFacts {
  readonly kind: string
  readonly tenant?: boolean
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await forms.forceCreate({ name: 'Contact', status: 'draft' })
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The table's facts from the app's schema snapshot (throws when the table is missing). */
  info(): { readonly columns: ReadonlyMap<string, ColumnFacts> }
}

type UntypedModel = (table: string) => RowModel

const untyped = Model as unknown as UntypedModel

/**
 * The four models of the package (real ORM classes over its tables).
 *
 * @example
 * const { forms } = models()
 */
export interface FormModels {
  readonly forms: RowModel
  readonly versions: RowModel
  readonly submissions: RowModel
  readonly endpoints: RowModel
}

/**
 * Build the package's models. Each call makes new classes; the service builds them once.
 *
 * @example
 * const { forms, submissions } = models()
 */
export function models(): FormModels {
  return Object.freeze({
    forms: untyped(FORMS_TABLE),
    versions: untyped(VERSIONS_TABLE),
    submissions: untyped(SUBMISSIONS_TABLE),
    endpoints: untyped(ENDPOINTS_TABLE),
  })
}

/**
 * Is `table` in the app's schema snapshot (its migration has run)?
 *
 * @example
 * if (!tableExists('form_builder_forms')) logger.warn('…')
 */
export function tableExists(table: string): boolean {
  try {
    untyped(table).info()
    return true
  } catch {
    return false
  }
}
