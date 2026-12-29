/**
 * CSV for exports (RFC-0040 §7): RFC 4180 quoting, and no formula injection.
 *
 * Answers are typed by strangers and opened by staff in spreadsheet programs, which run a cell
 * that starts with `=`, `+`, `-`, `@`, a tab or a carriage return as a formula (OWASP "CSV
 * injection"). Such cells get a leading `'`, which spreadsheets show as text. Numbers the
 * validator produced are written as numbers (a negative number is data, not a formula).
 *
 * @module
 */

const FORMULA_START = /^[=+\-@\t\r]/
const NEEDS_QUOTES = /[",\r\n]/

/** The byte-order mark that makes Excel read the file as UTF-8. */
export const BOM = '\ufeff'

/**
 * One CSV cell.
 *
 * @example
 * csvCell('=HYPERLINK("http://x")') // `"'=HYPERLINK(""http://x"")"`
 * csvCell(-3) // '-3'
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  let text = typeof value === 'string' ? value : JSON.stringify(value)
  if (FORMULA_START.test(text)) text = `'${text}`
  return NEEDS_QUOTES.test(text) || text !== text.trim() ? `"${text.replaceAll('"', '""')}"` : text
}

/**
 * One CSV line (CRLF-terminated, as RFC 4180 says).
 *
 * @example
 * csvLine(['id', 'email']) // 'id,email\r\n'
 */
export function csvLine(values: readonly unknown[]): string {
  return `${values.map(csvCell).join(',')}\r\n`
}

/**
 * An answer as one cell: lists joined with `; `, files by their names, `true`/`false`.
 *
 * @example
 * answerCell(['sales', 'support']) // 'sales; support'
 */
export function answerCell(value: unknown): unknown {
  if (Array.isArray(value))
    return (value as unknown[])
      .map((item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { name?: unknown }).name === 'string'
          ? (item as { name: string }).name
          : String(item),
      )
      .join('; ')
  return value
}
