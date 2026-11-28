import type { Lang } from '../i18n'

/**
 * The meeting line for the glasses: `пн 30.11 12:00–13:00` (EN `Mon 30.11 …`).
 * The backend writes the event in Moscow time, so the screen reads it in Moscow
 * time too — the phone may be in another zone, the meeting must not move.
 */
const MSK = 'Europe/Moscow'

function parts(date: Date, options: Intl.DateTimeFormatOptions): Record<string, string> {
  const out: Record<string, string> = {}
  // `en-GB` only for the digits: day and month are composed by hand, because
  // the spec's date is `30.11` and locales differ between `30/11` and `11/30`.
  for (const part of new Intl.DateTimeFormat('en-GB', { ...options, timeZone: MSK }).formatToParts(date)) {
    out[part.type] = part.value
  }
  return out
}

function weekday(date: Date, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'ru' ? 'ru-RU' : 'en-GB', {
    weekday: 'short',
    timeZone: MSK,
  })
    .format(date)
    .replace(/\.$/, '')
}

function clock(date: Date): string {
  const p = parts(date, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return `${p.hour}:${p.minute}`
}

export function eventStamp(fromIso: string, toIso: string, lang: Lang): string {
  const from = new Date(fromIso)
  const to = new Date(toIso)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return ''
  const day = parts(from, { day: '2-digit', month: '2-digit' })
  return `${weekday(from, lang)} ${day.day}.${day.month} ${clock(from)}–${clock(to)}`
}
