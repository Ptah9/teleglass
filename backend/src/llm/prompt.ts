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

import type { ChatMessage, ContentPart } from './provider.js'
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
  picture = false,
): string {
  const language = lang === 'ru' ? 'Пиши по-русски.' : 'Write in English.'
  const summary = picture
    ? 'На отвечаемое сообщение пришла картинка. summary — описание ИМЕННО её, до 150 знаков: начни с «Фото, на котором» (для стикера — «Стикер:»), затем что видно. Другие фото и стикеры в переписке — только контекст: не описывай и не перечисляй их.'
    : long
      ? 'summary — краткое содержание сообщения, не более 90 знаков.'
      : 'summary — пустая строка "" (сообщение короткое).'
  const lines = [
    'Ты помогаешь быстро ответить в мессенджере. Верни json по схеме.',
    'Схема: {"summary": "...", "replies": ["..."], "calendar": {"from": "ISO", "to": "ISO"} | null}',
    language,
    TONE_LINE[tone],
    summary,
    'replies — один или два разных варианта ответа, каждый не более 120 знаков, без нумерации и без кавычек.',
    // The options are what the person sends right now. «Сейчас гляну календарь»
    // made the glasses useless on a time question: the first wave has no calendar
    // data, so that option promised a second answer nobody waits for.
    'Варианты — готовые ответы, которые человек отправит сразу. Не пиши «сейчас гляну календарь», «проверю и вернусь», «уточню и напишу»: человек ждёт ответ, а не обещание.',
    // Two ideas, not two phrasings: «давай в 12» and «давай в 12, я за» are the
    // same reply twice and give the person nothing to choose between.
    'Варианты должны различаться намерением: согласие, отказ, перенос на другое время, уточняющий вопрос. Две перефразировки одной мысли — ошибка.',
    // The window is not optional: without it the second wave never runs, and the
    // first options are left guessing about availability (measured 28.11: the
    // model answered «в 12 не могу» with no calendar data at all).
    'Если в переписке спрашивают про встречу, конкретное время или планы — calendar обязателен: верни окно, о котором спрашивают.',
    'calendar — ISO-время с часовым поясом +03:00, например {"from": "2026-11-30T12:00:00+03:00", "to": "2026-11-30T13:00:00+03:00"}; если времени не спрашивают — null.',
    // Relative dates are the one place the model keeps slipping: on Sunday it
    // read «следующий понедельник» as a week ahead (measured 29.11, it gave
    // 07.12 for «привет давай в следующий понедельник в 12 встретимся?»), the
    // window fell outside the week and the second wave never ran.
    '«Завтра» — следующий день после сегодняшнего, «в понедельник» и «в следующий понедельник» — ближайший будущий понедельник, а не через неделю: если сегодня воскресенье, ближайший понедельник — завтра.',
    'Дни недели и даты бери из строки «Сейчас … Завтра …» в конце этого сообщения, а не считай в уме.',
    'Не выдумывай факты: если в переписке нет ответа, варианты — уточняющий вопрос.',
    'Никаких ссылок, e-mail и телефонов, которых нет в переписке.',
    // The old rule told the model to answer «сейчас гляну календарь» instead of
    // an opinion. That is the one answer a person cannot send: it moves the
    // decision to a second message they never get. Now the first wave offers a
    // yes and a no-with-another-time; the calendar wave only refines them.
    'На просьбу о встрече один вариант — согласие («да, давай в понедельник в 12»), другой — отказ с другим временем («в 12 не смогу, давай в 15:35»). Это намерение человека, а не проверка календаря: занятость ты не видишь и не утверждаешь «свободен» или «занят».',
    'Упоминай занятость, только если в переписке спрашивают про время или встречу. В остальных ответах про календарь не говори.',
    'Если названной даты нет в данных — не утверждай, что свободен или занят; предложи уточнить.',
    'Если данных о занятости нет вовсе — не выдумывай свободное время.',
    // v0.8.2: the second call may name the event that occupies the window, but
    // only as much as a person would say out loud. Without a title the model
    // knows just busy/free and must not pretend otherwise.
    'Если в данных календаря есть название события, можешь коротко сказать, чем занят («у меня пара»), но не пересказывай чужие встречи без нужды; без названий — только «занято/свободно».',
    // v0.8.3: the model has the busy block and one explicit free moment. Any
    // other "alternative" it invents tends to land inside a busy hour.
    'Не предлагай время внутри «Занято». Если предлагаешь альтернативу, бери только «Свободно с …».',
  ]
  if (now !== null) lines.push(now)
  return lines.join('\n')
}

export interface TranscriptItem {
  text: string
  out: boolean
  /**
   * A picture of this message and its number in the request, `'hidden'` for a
   * photo behind a spoiler (never downloaded) or `'lost'` when the download
   * failed. Absent on a text message (v0.9).
   */
  image?: number | 'hidden' | 'lost'
}

/**
 * The last messages up to (and including) the one being answered, each on one
 * line, media already a word. Cutting is by word so a sentence does not end
 * mid-word for no reason.
 *
 * A picture is marked in the line itself (`[фото 1]`): the image blocks travel
 * next to this text, and the model has to know which line they belong to.
 */
export function buildUser(messages: readonly TranscriptItem[]): string {
  const window = messages.slice(-CONTEXT_MESSAGES)
  const lines = window.map((message) => {
    const who = message.out ? 'Исходящее' : 'Входящее'
    const marker = imageMarker(message.image)
    const body = cutWords(flatten(message.text), MESSAGE_CHARS)
    return `${who}: ${marker === null ? body : `${marker} ${body}`}`
  })
  return [
    'Переписка, старые сообщения сверху:',
    ...lines,
    'Ответь на последнее входящее сообщение. Верни только json.',
  ].join('\n')
}

/** The marker in front of the line: present only when pictures are in play. */
function imageMarker(image: TranscriptItem['image']): string | null {
  if (image === 'hidden') return '[фото, скрыто]'
  // Downloaded or not, it was a picture and the model must know that.
  if (image === 'lost') return '[фото]'
  if (typeof image === 'number') return `[фото ${image}]`
  return null
}

export interface PromptImage {
  /** 1..N in the order the pictures appear in the transcript. */
  n: number
  /** An OpenAI-compatible `image_url`: a `data:` URL, never a link to Telegram. */
  url: string
}

/**
 * The user turn as blocks: the transcript text, then one labelled picture per
 * image block. `low` is a 512×512 resize — a whole photo costs at most 1024
 * tokens, and the task is "what is on it", not "read the fine print".
 */
export function withImages(text: string, images: readonly PromptImage[]): ContentPart[] {
  const parts: ContentPart[] = [{ type: 'text', text }]
  for (const image of images) {
    parts.push({ type: 'text', text: `Фото ${image.n}:` })
    parts.push({ type: 'image_url', image_url: { url: image.url, detail: 'low' } })
  }
  return parts
}

export function promptMessages(
  lang: PromptLang,
  tone: Tone,
  long: boolean,
  transcript: readonly TranscriptItem[],
  now: string | null = null,
  images: readonly PromptImage[] = [],
  picture = false,
): ChatMessage[] {
  const text = buildUser(transcript)
  return [
    { role: 'system', content: buildSystem(lang, tone, long, now, picture) },
    // Without pictures the content stays a plain string, byte for byte: the
    // provider caches on the prefix, and an array wrapper would break the hit.
    { role: 'user', content: images.length > 0 ? withImages(text, images) : text },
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
  const DAY_MS = 24 * 60 * 60_000
  const now = new Date(nowMs + MSK_OFFSET_MS)
  const tomorrow = new Date(nowMs + MSK_OFFSET_MS + DAY_MS)
  // "Завтра" is spelled out for the same reason the date is: the model reads
  // both instead of counting, and on a Sunday it read «следующий понедельник»
  // as a week ahead (measured 29.11: it answered 07.12 for a message asking
  // for the next Monday).
  return `Сейчас ${WEEKDAYS[now.getUTCDay()]} ${dateOf(nowMs)}.${now.getUTCFullYear()} ${timeOf(nowMs)} MSK. Завтра ${WEEKDAYS[tomorrow.getUTCDay()]} ${dateOf(nowMs + DAY_MS)}.`
}

/** Nobody plans a meeting shorter than this: a 14-minute gap is not free time. */
export const FREE_MIN_MS = 15 * 60_000

/**
 * The first moment at or after `afterMs` from which the merged busy week leaves
 * at least `FREE_MIN_MS` untouched, or `null` when the week has no such gap.
 * The window may start inside a busy block: then the answer is that block's end.
 */
export function freeFrom(busy: BusyView, afterMs: number, untilMs: number): number | null {
  let candidate = afterMs
  if (candidate >= untilMs) return null
  const intervals = [...busy.intervals].sort((a, b) => a.from - b.from)
  for (const interval of intervals) {
    if (interval.to <= candidate) continue
    // A gap before this interval is a candidate only if it is long enough; the
    // week end cuts it, so a gap that runs past the week is measured up to it.
    const gapEnd = Math.min(interval.from, untilMs)
    if (gapEnd - candidate >= FREE_MIN_MS) return candidate
    if (interval.from >= untilMs) return null
    candidate = Math.max(candidate, interval.to)
    if (candidate >= untilMs) return null
  }
  return untilMs - candidate >= FREE_MIN_MS ? candidate : null
}

/**
 * The second user turn: what fills the window the model asked about, where the
 * nearest free time starts, then the request for one option that the first set
 * does not have. The first options stay on screen — only the new one is added,
 * on top — so a yes or a no never vanishes under the finger. `[]` means the
 * busy data adds nothing: «свободно» around the window is no news.
 *
 * `busyKnown` is `false` when the window lies outside the cached week and its
 * own day query failed (§7): the week says nothing about that window then, and
 * «Занято: нет; всё время свободно» would be a claim with no data behind it.
 */
export function calendarUserMessage(
  busy: BusyView,
  events: readonly EventView[],
  fromMs: number,
  toMs: number,
  freeFromMs: number | null,
  busyKnown = true,
): string {
  const tail = busyKnown ? ` ${freeLine(fromMs, freeFromMs)}` : ''
  const budget = Math.max(1, CALENDAR_DATA_CHARS - tail.length)
  const line =
    events.length > 0
      ? eventsLine(busy, events, budget, busyKnown)
      : busyLine(busy, fromMs, toMs, busyKnown)
  const request = busyKnown
    ? 'Дай один новый вариант с учётом занятости, которого нет в первом наборе. Если занятость ничего не меняет — верни {"replies": []}.'
    : 'Дай вариант без утверждений о времени, а если такого нет — верни {"replies": []}.'
  return `${line}${tail} ${request}`
}

/** «Свободно с 14:10.» — with the date when the week's next gap is another day. */
function freeLine(fromMs: number, freeFromMs: number | null): string {
  if (freeFromMs === null) return 'Свободного времени на неделе нет.'
  const time = timeOf(freeFromMs)
  return dateOf(fromMs) === dateOf(freeFromMs)
    ? `Свободно с ${time}.`
    : `Свободно с ${dateOf(freeFromMs)} ${time}.`
}

function busyLine(busy: BusyView, fromMs: number, toMs: number, busyKnown = true): string {
  // No data about the window at all: saying "not busy" there would be a guess
  // dressed as a fact (§7).
  if (!busyKnown) return 'Данных о занятости в это время нет.'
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
function eventsLine(
  busy: BusyView,
  events: readonly EventView[],
  max: number,
  busyKnown = true,
): string {
  let rest = ' Остальное свободно.'
  if (busy.almostFull) rest = ''
  // No day data: the time around the window is unknown, not free.
  else if (!busyKnown) rest = ' Данных о занятости вокруг этого времени нет.'
  const shown: string[] = []
  for (const event of events) {
    const part = formatEvent(event)
    const candidate = `В это время: ${[...shown, part].join('; ')}.${rest}`
    if (candidate.length > max) {
      if (shown.length === 0) shown.push(cutWords(part, Math.max(1, max - 'В это время: .'.length - rest.length)))
      break
    }
    shown.push(part)
  }
  // "Остальное свободно" is only true when freeBusy did not call the week
  // almost full and the window is covered by that week's data: otherwise the
  // rest of the window is unknown, not free.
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
