/**
 * One rule for every wall-clock time that comes from the model or the client.
 *
 * `Date.parse('2026-12-01T12:00')` reads the string in the *host's* zone: on a
 * UTC server "12:00" would become 15:00 MSK, and the calendar wave would look at
 * the wrong hour. An offset-less time therefore means Moscow wall time — the
 * clock the model quotes and the only zone the glasses show.
 */

/** RFC 3339 requires the offset; `Z`/`z` and `+03:00`/`+0300` are the accepted forms. */
const EXPLICIT_OFFSET = /(?:[Zz]|[+-]\d{2}:?\d{2})$/

/** Moscow is UTC+3 all year: there is no daylight saving to look up. */
const MSK_SUFFIX = '+03:00'

/**
 * Epoch milliseconds of a time written with or without an offset, or `null` when
 * the string is not a time at all. No offset → Moscow, a bare date → midnight MSK.
 */
export function parseMsk(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0) return null
  const iso = EXPLICIT_OFFSET.test(text)
    ? text
    : `${text.includes('T') ? text : `${text}T00:00`}${MSK_SUFFIX}`
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : null
}
