/**
 * The whole prompt is built here, and it carries no identity: message text and
 * an in/out mark, nothing else. No chat title, no account name, no phone, no
 * user id — the model never learns who is talking.
 *
 * The language is declared, not requested (see `lang.ts`): "write in the
 * language of the conversation" makes the model follow the instruction's own
 * language, so the line is `Пиши по-русски.` / `Write in English.` and the
 * prompt itself stays Russian.
 */

import type { ChatMessage } from './provider.js'
import type { PromptLang } from './lang.js'

export type Tone = 'short' | 'warm' | 'formal'

/** One message per 500 characters, ten messages per request (task §4). */
export const CONTEXT_MESSAGES = 10
export const MESSAGE_CHARS = 500

/**
 * §4 p.7: ten messages, or `unread + 5` when that is smaller. An unknown
 * counter (0) keeps the full ten rather than starving the prompt.
 */
export function contextWindow(unread: number): number {
  if (!Number.isFinite(unread) || unread <= 0) return CONTEXT_MESSAGES
  return Math.min(CONTEXT_MESSAGES, Math.floor(unread) + 5)
}

export function toneOf(raw: string | null | undefined): Tone {
  return raw === 'warm' || raw === 'formal' ? raw : 'short'
}

export function langOfSettings(raw: string | null | undefined): PromptLang {
  return raw === 'ru' ? 'ru' : 'en'
}

const TONE_LINE: Record<Tone, string> = {
  short: 'Тон — short: 5–10 слов, коротко и по делу, без приветствия и лишних слов.',
  warm: 'Тон — warm: тепло и дружелюбно, с обращением к собеседнику; можно один эмодзи.',
  formal:
    'Тон — formal: вежливо, на «вы», без смайлов, без сокращений и сленга, полными фразами.',
}

export function buildSystem(
  lang: PromptLang,
  tone: Tone,
  long: boolean,
  now: string | null,
): string {
  const language = lang === 'ru' ? 'Пиши по-русски.' : 'Write in English.'
  const summary = long
    ? 'summary — краткое содержание сообщения, не более 90 знаков.'
    : 'summary — пустая строка "" (сообщение короткое).'
  const lines = [
    'Ты помогаешь быстро ответить в мессенджере. Верни json по схеме.',
    'Схема: {"summary": "...", "replies": ["..."], "calendar": {"from": "ISO", "to": "ISO"} | null}',
    language,
    TONE_LINE[tone],
    summary,
    'replies — один или два разных варианта ответа, каждый не более 120 знаков, без нумерации и без кавычек.',
    // The window is not optional: without it the second wave never runs, and the
    // first options are left guessing about availability (measured 28.11: the
    // model answered «в 12 не могу» with no calendar data at all).
    'Если в переписке спрашивают про встречу, конкретное время или планы — calendar обязателен: верни окно, о котором спрашивают.',
    'calendar — ISO-время с часовым поясом +03:00, например {"from": "2026-11-30T12:00:00+03:00", "to": "2026-11-30T13:00:00+03:00"}; если времени не спрашивают — null.',
    'Не выдумывай факты: если в переписке нет ответа, варианты — уточняющий вопрос.',
    'Никаких ссылок, e-mail и телефонов, которых нет в переписке.',
    // The rules below are what keep an answer from inventing free time: the
    // first wave has no busy data, so «могу/не могу» there would be a guess.
    'Без данных о занятости не утверждай, что можешь или не можешь, свободен или занят. Тогда варианты — «сейчас гляну календарь», «уточню и напишу».',
    'Упоминай занятость, только если в переписке спрашивают про время или встречу. В остальных ответах про календарь не говори.',
    'Если названной даты нет в данных — не утверждай, что свободен или занят; предложи уточнить.',
    'Если данных о занятости нет вовсе — не выдумывай свободное время.',
    // v0.8.2: the second call may name the event that occupies the window, but
    // only as much as a person would say out loud. Without a title the model
    // knows just busy/free and must not pretend otherwise.
    'Если в данных календаря есть название события, можешь коротко сказать, чем занят («у меня пара»), но не пересказывай чужие встречи без нужды; без названий — только «занято/свободно».',
  ]
  if (now !== null) lines.push(now)
  return lines.join('\n')
}

export interface TranscriptItem {
  text: string
  out: boolean
}

/**
 * The last messages up to (and including) the one being answered, each on one
 * line, media already a word. Cutting is by word so a sentence does not end
 * mid-word for no reason.
 */
export function buildUser(messages: readonly TranscriptItem[]): string {
  const window = messages.slice(-CONTEXT_MESSAGES)
  const lines = window.map((message) => {
    const who = message.out ? 'Исходящее' : 'Входящее'
    return `${who}: ${cutWords(flatten(message.text), MESSAGE_CHARS)}`
  })
  return [
    'Переписка, старые сообщения сверху:',
    ...lines,
    'Ответь на последнее входящее сообщение. Верни только json.',
  ].join('\n')
}

export function promptMessages(
  lang: PromptLang,
  tone: Tone,
  long: boolean,
  transcript: readonly TranscriptItem[],
  now: string | null = null,
): ChatMessage[] {
  return [
    { role: 'system', content: buildSystem(lang, tone, long, now) },
    { role: 'user', content: buildUser(transcript) },
  ]
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Calendar context (v0.8). Dates are rendered in Moscow time on the server:
// the model must not count days or shift hours in its head.
// ---------------------------------------------------------------------------

export interface BusyView {
  intervals: Array<{ from: number; to: number }>
  almostFull: boolean
}

/** One event of the window, as the second call may see it (v0.8.2). */
export interface EventView {
  from: number
  to: number
  /** '' when the event is private. */
  title: string
  /** The secondary calendar's name; '' for the primary one. */
  calendar: string
}

/** The data block never grows past this, whatever Google returned. */
const CALENDAR_DATA_CHARS = 400

const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'] as const
const MSK_OFFSET_MS = 3 * 60 * 60_000

/**
 * The current moment in Moscow time. It is in every prompt, not only the one
 * with busy data: the model resolves «завтра» and «в среду» from this line and
 * must never count days in its head. The busy part of the week stays out of the
 * first prompt — it arrives in the second user turn, when the model has asked
 * about a window.
 */
export function nowLine(nowMs: number): string {
  const now = new Date(nowMs + MSK_OFFSET_MS)
  return `Сейчас ${WEEKDAYS[now.getUTCDay()]} ${dateOf(nowMs)}.${now.getUTCFullYear()} ${timeOf(nowMs)} MSK.`
}

/**
 * The second user turn: what fills the window the model asked about, then the
 * request for exactly one more option. With titles the model can say *why* the
 * time is busy; without them (no events, or Google did not answer) the block is
 * the same busy/free line as before.
 */
export function calendarUserMessage(
  busy: BusyView,
  events: readonly EventView[],
  fromMs: number,
  toMs: number,
): string {
  const line = events.length > 0 ? eventsLine(busy, events) : busyLine(busy, fromMs, toMs)
  return `${line} Дай ещё один вариант, который использует это время. Если время ничего не меняет — верни {"replies": []}.`
}

function busyLine(busy: BusyView, fromMs: number, toMs: number): string {
  if (busy.almostFull) return 'Занято: почти всё время.'
  const inside = busy.intervals.filter((interval) => interval.to > fromMs && interval.from < toMs)
  return inside.length === 0
    ? 'Занято: нет; всё время свободно.'
    : `Занято: ${formatIntervals(inside)}; остальное свободно.`
}

/**
 * «В это время: 12:00–13:25 «Физика» (МГТУ). Остальное свободно.» The events
 * are dropped from the end once the block would pass its budget: a truncated
 * list is honest, a cut word in a title is not.
 */
function eventsLine(busy: BusyView, events: readonly EventView[]): string {
  const shown: string[] = []
  for (const event of events) {
    const part = formatEvent(event)
    const candidate = shown.length === 0 ? part : `${shown.join('; ')}; ${part}`
    if (candidate.length > CALENDAR_DATA_CHARS) {
      if (shown.length === 0) shown.push(cutWords(part, CALENDAR_DATA_CHARS))
      break
    }
    shown.push(part)
  }
  // "Остальное свободно" is only true when freeBusy did not call the week
  // almost full: in that case the rest of the window is unknown, not free.
  const rest = busy.almostFull ? '' : ' Остальное свободно.'
  return `В это время: ${shown.join('; ')}.${rest}`
}

function formatEvent(event: EventView): string {
  const slot = `${timeOf(event.from)}–${timeOf(event.to)}`
  const parts = [slot]
  if (event.title.length > 0) parts.push(`«${event.title}»`)
  // A calendar id that happens to be an address stays out of the prompt.
  if (event.calendar.length > 0 && !event.calendar.includes('@')) {
    parts.push(`(${event.calendar})`)
  }
  return parts.join(' ')
}

function formatIntervals(intervals: ReadonlyArray<{ from: number; to: number }>): string {
  const byDay = new Map<string, string[]>()
  for (const interval of intervals) {
    const day = dateOf(interval.from)
    const slot = `${timeOf(interval.from)}–${timeOf(interval.to)}`
    const slots = byDay.get(day)
    if (slots) slots.push(slot)
    else byDay.set(day, [slot])
  }
  return [...byDay].map(([day, slots]) => `${day} ${slots.join(', ')}`).join('; ')
}

function dateOf(ms: number): string {
  const date = new Date(ms + MSK_OFFSET_MS)
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}`
}

function timeOf(ms: number): string {
  const date = new Date(ms + MSK_OFFSET_MS)
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function cutWords(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  let end = max - 1
  for (let i = end; i > Math.max(0, end - 40); i--) {
    if (/\s/.test(chars[i] ?? '')) {
      end = i
      break
    }
  }
  const kept = chars.slice(0, end).join('').trimEnd()
  return kept.length > 0 ? `${kept}…` : chars.slice(0, max).join('')
}
