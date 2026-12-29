/**
 * Keyset paging with a per-row check (RFC-0040 §6.1).
 *
 * Rows are read newest first by uuid (UUIDv7 sorts by time), and each one passes a check (the policy's `view`) **before** it
 * counts towards the page, so a page, its `hasMore` and its cursor only reflect rows the reader may
 * see: a hidden row never shows up as a short page or a cursor that skips. The scan is bounded
 * ({@link MAX_SCAN}): a reader who may see few rows gets a page with a cursor to continue, never a
 * request that reads the whole table.
 *
 * @module
 */
import type { Row } from './orm.ts'

/** The default and the largest page size. */
export const DEFAULT_PAGE_SIZE = 25
export const MAX_PAGE_SIZE = 100

/** The most rows one request reads while filtering. */
export const MAX_SCAN = 500

const BATCH = 100

/**
 * One page, in the framework's `ListResult` shape.
 *
 * @example
 * const page: Page<{ id: string }> = { data: [], meta: { page: { size: 25, hasMore: false } } }
 */
export interface Page<T> {
  readonly data: readonly T[]
  readonly meta: {
    readonly page: {
      readonly size: number
      readonly hasMore: boolean
      readonly nextCursor?: string
    }
  }
}

/**
 * Read one page.
 *
 * @param fetch reads up to `size` rows with an id below `before` (all when `undefined`), newest first
 * @param keep the per-row check and projection: `undefined` hides the row
 * @example
 * await keysetPage((before, size) => query(before, size), async (row) => viewOf(row), 25, undefined)
 */
export async function keysetPage<T>(
  fetch: (before: string | undefined, size: number) => Promise<readonly Row[]>,
  keep: (row: Row) => Promise<T | undefined>,
  limit: number,
  cursor: string | undefined,
): Promise<Page<T>> {
  // One kept row past the page says whether there is more; its own check already ran, so a
  // hidden row never turns `hasMore` on.
  const kept: { readonly id: string; readonly value: T }[] = []
  let before = cursor
  let scanned = 0
  for (;;) {
    const batch = await fetch(before, BATCH)
    for (const row of batch) {
      const id = String(row['uuid'])
      before = id
      scanned += 1
      const value = await keep(row)
      if (value !== undefined) kept.push({ id, value })
      if (kept.length > limit) {
        const last = kept[limit - 1]
        return page(
          kept.slice(0, limit).map((item) => item.value),
          limit,
          true,
          last === undefined ? undefined : last.id,
        )
      }
      if (scanned >= MAX_SCAN)
        return page(
          kept.map((item) => item.value),
          limit,
          true,
          id,
        )
    }
    if (batch.length < BATCH)
      return page(
        kept.map((item) => item.value),
        limit,
        false,
        undefined,
      )
  }
}

function page<T>(
  data: readonly T[],
  size: number,
  hasMore: boolean,
  nextCursor: string | undefined,
): Page<T> {
  return {
    data,
    meta: { page: { size, hasMore, ...(nextCursor === undefined ? {} : { nextCursor }) } },
  }
}
