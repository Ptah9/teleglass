/**
 * The LLM part of the product: language of the answered message, tone from the
 * phone, a bounded transcript, calendar context, a validated JSON answer and a
 * 24-hour cache.
 *
 * v0.8 splits the answer in two provider calls:
 * - the first returns one or two options that do not depend on the calendar,
 *   plus a window the conversation asks about (or `null`);
 * - if Google is connected and the window is ours to answer, a second call
 *   replays the same system+user bytes, the first answer as `assistant`, and a
 *   user turn with the busy part of that window. It returns zero or one more
 *   option. The second call failing never costs the first options.
 *
 * It knows Telegram only through `AuthService.messages`: the context is the
 * same window the glasses show, so nothing about the account (name, phone,
 * user id, chat title) can leak into the prompt.
 */

import { createHash } from 'node:crypto'
import { measureTextWrap } from '@evenrealities/pretext'
import type { Config } from '../config.js'
import {
  ContractError,
  type CalendarReplies,
  type Health,
  type LlmModels,
  type LlmReply,
  type MessageSummary,
} from '../contract.js'
import type { Db } from '../db.js'
import { decrypt } from '../crypto.js'
import type { Logger } from '../log.js'
import type { AuthService } from '../service.js'
import type { GoogleApi } from '../google/service.js'
import { hashToken } from '../tokens.js'
import { raceTimeout } from '../timeout.js'
import { langOf, type PromptLang } from './lang.js'
import {
  promptMessages,
  toneOf,
  langOfSettings,
  contextWindow,
  nowLine,
  calendarUserMessage,
  type BusyView,
  type Tone,
} from './prompt.js'
import {
  createOpenAiClient,
  LlmError,
  type ChatMessage,
  type LlmClient,
  type LlmCompletion,
} from './provider.js'

/** The first provider call: the phone used to give up at 10 s. */
export const LLM_BUDGET_MS = 8_000
/** The calendar-aware second call: shorter, its loss is not fatal. */
export const CALENDAR_BUDGET_MS = 6_000
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** A slow Google must not hold the first options hostage. */
const BUSY_WAIT_MS = 4_000
const CONTEXT_FETCH = 30
const SUMMARY_CHARS = 90
const REPLY_CHARS = 120
/** `/llm/replies` budget: one minute and at most this many admissions. */
const WINDOW_MS = 60_000
const LIMIT_PER_WINDOW = 20
/** Above this many session keys, fully expired windows are dropped. */
const PRUNE_AT = 256
/** Text width of the CHAT body; "long" is the same 5-line rule as on the glasses. */
const TEXT_PX = 536
const BODY_LINES = 5
const MSK_OFFSET_MS = 3 * 60 * 60_000

const MODEL_LABELS: Record<string, string> = {
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-flash': 'DeepSeek V4 Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek-chat': 'DeepSeek Chat',
  'gpt-4o-mini': 'GPT-4o mini',
  'gpt-4.1-mini': 'GPT-4.1 mini',
}

export interface LlmApi {
  /** Real `/health.llm`: `off` without a key, `error` after a refusal. */
  status(): Health['llm']
  models(token: string | null): LlmModels
  replies(token: string | null, chatId: string, messageId: string): Promise<LlmReply>
  /** The calendar-aware wave: zero or one option, never an error on screen. */
  calendarReplies(token: string | null, chatId: string, messageId: string): Promise<CalendarReplies>
}

export interface LlmServiceDeps {
  config: Config
  db: Db
  log: Logger
  /** Only `messages` and `unreadCount` are used: the LLM cannot reach Telegram. */
  auth: Pick<AuthService, 'messages' | 'unreadCount'>
  /** Busy intervals for the prompt; absent in tests that do not need them. */
  google?: Pick<GoogleApi, 'connected' | 'busyWeek' | 'eventsWithin'>
  /** Tests inject a fake provider; production builds one from `.env`. */
  client?: LlmClient
}

/** The first-call prompt plus everything the second call must rebuild exactly. */
interface Prepared {
  prompt: ChatMessage[]
  cacheKey: string
  model: string
  long: boolean
  promptChars: number
}

export class LlmService implements LlmApi {
  private readonly config: Config
  private readonly db: Db
  private readonly log: Logger
  private readonly auth: Pick<AuthService, 'messages' | 'unreadCount'>
  private readonly google: Pick<GoogleApi, 'connected' | 'busyWeek' | 'eventsWithin'> | null
  private readonly injected: LlmClient | null
  /** Last provider verdict; `null` = no refusal since the process started. */
  private lastFailure: string | null = null
  /** Requests in flight, keyed by session and chat (`admit`). */
  private readonly inFlight = new Set<string>()
  /** Start times of admitted requests, per session, for the one-minute window. */
  private readonly recent = new Map<string, number[]>()

  constructor(deps: LlmServiceDeps) {
    this.config = deps.config
    this.db = deps.db
    this.log = deps.log
    this.auth = deps.auth
    this.google = deps.google ?? null
    this.injected = deps.client ?? null
  }

  status(): Health['llm'] {
    if (!this.ready() || this.resolveKey(false) === null) return 'off'
    return this.lastFailure === null ? 'ok' : 'error'
  }

  models(token: string | null): LlmModels {
    const list = this.config.llmModels.map((id) => ({ id, label: MODEL_LABELS[id] ?? id }))
    const sessionId = this.sessionIdOf(token)
    const stored = sessionId ? this.db.getSettings(sessionId)?.llm_model ?? '' : ''
    const current = list.some((model) => model.id === stored)
      ? stored
      : this.config.llmModel ?? list[0]?.id ?? ''
    if (list.length === 0 && current !== '') list.push({ id: current, label: MODEL_LABELS[current] ?? current })
    return { models: list, current }
  }

  async replies(token: string | null, chatId: string, messageId: string): Promise<LlmReply> {
    const started = Date.now()
    const sessionId = this.sessionIdOf(token)
    if (!sessionId) throw new ContractError('unknown', 401)

    const release = this.admit(sessionId, chatId, started)
    try {
      return await this.firstWave(token, sessionId, chatId, messageId, started)
    } finally {
      release()
    }
  }

  async calendarReplies(
    token: string | null,
    chatId: string,
    messageId: string,
  ): Promise<CalendarReplies> {
    const started = Date.now()
    const sessionId = this.sessionIdOf(token)
    if (!sessionId) throw new ContractError('unknown', 401)
    const release = this.admit(sessionId, chatId, started)
    try {
      return await this.calendarWave(token, sessionId, chatId, messageId, started)
    } finally {
      release()
    }
  }

  // ---- first wave ---------------------------------------------------------

  private async firstWave(
    token: string | null,
    sessionId: string,
    chatId: string,
    messageId: string,
    started: number,
  ): Promise<LlmReply> {
    if (!this.configured()) throw new ContractError('llm', 502)
    const apiKey = this.resolveKey()
    if (apiKey === null) throw new ContractError('llm', 502)

    const prepared = await this.prepare(token, sessionId, chatId, messageId, started)
    const cached = this.db.getLlmCache(prepared.cacheKey, started - CACHE_TTL_MS)
    if (cached) {
      const claim = this.claimOf(prepared.cacheKey, started)
      this.log.info('llm.ok', {
        model: prepared.model,
        promptChars: prepared.promptChars,
        ms: Date.now() - started,
        cache: true,
        cacheHit: 0,
      })
      return { ...cached, calendar: claim?.calendar ?? null }
    }

    const client = this.injected ?? createOpenAiClient(this.baseUrl(), apiKey)
    let completion: LlmCompletion | null = null
    let answer: LlmReply | null = null
    for (let attempt = 0; attempt < 2 && answer === null; attempt++) {
      try {
        completion = await client.complete(prepared.prompt, {
          model: prepared.model,
          timeoutMs: LLM_BUDGET_MS,
        })
      } catch (err) {
        const reason = err instanceof LlmError ? err.reason : 'network'
        // `content: null` is an empty answer, not a transport failure: it gets
        // the same single retry as whitespace, then `llm.badjson`.
        if (reason === 'empty') {
          this.log.warn('llm.empty', { model: prepared.model, ms: Date.now() - started })
          continue
        }
        this.fail(reason, prepared.model, started)
        throw new ContractError('llm', 502)
      }
      answer = parseAnswer(completion.content, prepared.long)
    }

    if (answer === null || completion === null) {
      this.lastFailure = 'badjson'
      this.log.warn('llm.badjson', { model: prepared.model, ms: Date.now() - started })
      throw new ContractError('llm', 502)
    }

    const now = Date.now()
    this.db.putLlmCache(prepared.cacheKey, answer.summary, answer.replies, now)
    this.db.putLlmClaim(prepared.cacheKey, completion.content, JSON.stringify(prepared.prompt), now)
    this.db.deleteExpiredLlmCache(now - CACHE_TTL_MS)
    this.db.deleteExpiredLlmClaim(now - CACHE_TTL_MS)
    this.lastFailure = null
    this.log.info('llm.ok', {
      model: prepared.model,
      promptChars: prepared.promptChars,
      ms: now - started,
      cache: false,
      cacheHit: completion.cacheHitTokens,
    })
    return answer
  }

  // ---- calendar wave ------------------------------------------------------

  private async calendarWave(
    token: string | null,
    sessionId: string,
    chatId: string,
    messageId: string,
    started: number,
  ): Promise<CalendarReplies> {
    const empty: CalendarReplies = { replies: [] }
    if (!this.configured() || this.google === null || !this.google.connected(sessionId)) {
      return empty
    }
    const apiKey = this.resolveKey()
    if (apiKey === null) return empty

    // The first answer, its window and the exact prompt bytes are the state
    // shared between the two routes: replaying a freshly rebuilt prompt would
    // break the provider's prefix cache (the clock moved) and, worse, would no
    // longer be the same session the assistant turn belongs to.
    const prepared = await this.prepare(token, sessionId, chatId, messageId, started)
    const claim = this.claimOf(prepared.cacheKey, started)
    if (claim === null || claim.calendar === null) return empty
    const from = Date.parse(claim.calendar.from)
    const to = Date.parse(claim.calendar.to)
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return empty
    // Outside the week the freeBusy window covers there is no data, and "no
    // data" is not "free": the first options stay, no guess is added.
    if (!insideWeek(started, from, to)) return empty

    // The week (cached) and the titles of that one window travel together.
    // Both are best effort: without the week there is no data at all, without
    // the titles the block is the old busy/free line.
    const [week, events] = await Promise.all([
      this.busyWithin(sessionId),
      this.windowEvents(sessionId, from, to),
    ])
    if (week === null) return empty

    const busy: BusyView = week
    const messages: ChatMessage[] = [
      ...claim.prompt,
      { role: 'assistant', content: claim.raw },
      { role: 'user', content: calendarUserMessage(busy, events ?? [], from, to) },
    ]

    const client = this.injected ?? createOpenAiClient(this.baseUrl(), apiKey)
    let completion: LlmCompletion
    try {
      completion = await client.complete(messages, {
        model: prepared.model,
        timeoutMs: CALENDAR_BUDGET_MS,
      })
    } catch (err) {
      // A failed second call is not an error on the glasses: the first
      // options are already on screen and they stay.
      const reason = err instanceof LlmError ? err.reason : 'network'
      this.log.warn('llm.failed', { model: prepared.model, reason, phase: 'calendar' })
      return empty
    }

    const extra = parseCalendarAnswer(completion.content)
    if (extra === null) {
      this.log.warn('llm.badjson', { model: prepared.model, phase: 'calendar' })
      return empty
    }
    const shown = this.db.getLlmCache(prepared.cacheKey, started - CACHE_TTL_MS)?.replies ?? []
    const fresh = extra.filter(
      (reply) => !shown.some((existing) => normalizeReply(existing) === normalizeReply(reply)),
    )
    this.lastFailure = null
    this.log.info('llm.ok', {
      model: prepared.model,
      promptChars: messages.reduce((sum, message) => sum + message.content.length, 0),
      ms: Date.now() - started,
      cache: false,
      cacheHit: completion.cacheHitTokens,
      calendar: true,
    })
    return { replies: fresh.slice(0, 1) }
  }

  // ---- prompt and context -------------------------------------------------

  private async prepare(
    token: string | null,
    sessionId: string,
    chatId: string,
    messageId: string,
    started: number,
  ): Promise<Prepared> {
    const settings = this.db.getSettings(sessionId)
    const tone = toneOf(settings?.tone)
    const fallbackLang = langOfSettings(settings?.lang)
    const model = this.modelOf(settings?.llm_model)

    let messages: MessageSummary[]
    try {
      const raced = await raceTimeout(
        this.auth.messages(token, chatId, CONTEXT_FETCH, true),
        Math.max(1, started + LLM_BUDGET_MS - Date.now()),
      )
      if (raced.timedOut) {
        this.fail('timeout', model, started)
        throw new ContractError('llm', 502)
      }
      messages = raced.value
    } catch (err) {
      if (err instanceof ContractError) throw err
      this.fail('network', model, started)
      throw new ContractError('llm', 502)
    }

    const index = messages.findIndex((message) => message.id === messageId)
    if (index < 0) throw new ContractError('unknown', 404)
    // A voice note reaches us as the media word "Voice message". Its transcript
    // is cached by the STT service (task v0.7 §10); the options answer the
    // spoken words instead of guessing from the neighbours.
    const known = messages.map((message) => {
      if (!message.voice) return message
      const cachedText = this.db.getSttCache(chatId, message.id)?.text
      return cachedText ? { ...message, text: cachedText, media: false } : message
    })
    const target = known[index] as MessageSummary
    const transcribed = target.text !== messages[index]?.text

    const lang = langOf(known, index, fallbackLang)
    const unread = (await this.auth.unreadCount?.(token, chatId)) ?? 0
    const transcript = known.slice(
      Math.max(0, index + 1 - contextWindow(unread)),
      index + 1,
    )
    const long = isLong(target.text)

    // The busy part of the week is NOT in the first prompt: the options that do
    // not depend on the calendar must not wait for Google (up to 4 s on a cold
    // cache) and must not name times. `Сейчас` is always there, because the model
    // resolves «завтра» and «в среду» from it.
    const now = nowLine(started)
    const prompt = promptMessages(lang, tone, long, transcript, now)
    const cacheKey =
      cacheKeyOf(chatId, messageId, tone, model, lang) + (transcribed ? ':transcript' : '')
    return {
      prompt,
      cacheKey,
      model,
      long,
      promptChars: prompt.reduce((sum, message) => sum + message.content.length, 0),
    }
  }

  /** The busy week if Google is connected and answers within the UX budget. */
  private async busyWithin(sessionId: string): Promise<BusyView | null> {
    if (this.google === null || !this.google.connected(sessionId)) return null
    const raced = await raceTimeout(this.google.busyWeek(sessionId), BUSY_WAIT_MS)
    return raced.timedOut ? null : raced.value
  }

  /**
   * The titles of the window. Same rule as the busy week: a slow or silent
   * Google costs the titles, never the second call (`null`).
   */
  private async windowEvents(sessionId: string, from: number, to: number) {
    if (this.google === null || !this.google.connected(sessionId)) return null
    try {
      const raced = await raceTimeout(this.google.eventsWithin(sessionId, from, to), BUSY_WAIT_MS)
      return raced.timedOut ? null : raced.value
    } catch {
      // Titles are a bonus: whatever Google did, the second call still runs on
      // busy/free alone.
      return null
    }
  }

  private claimOf(
    cacheKey: string,
    started: number,
  ): { raw: string; prompt: ChatMessage[]; calendar: LlmReply['calendar'] } | null {
    const claim = this.db.getLlmClaim(cacheKey, started - CACHE_TTL_MS)
    if (claim === null) return null
    // `false`: the claim may belong to a short message without a summary; the
    // calendar and the replies are what the second call needs.
    const parsed = parseAnswer(claim.answer, false)
    const prompt = parsePrompt(claim.prompt)
    if (prompt === null) return null
    return { raw: claim.answer, prompt, calendar: parsed?.calendar ?? null }
  }

  // ---- internals ----------------------------------------------------------

  private configured(): boolean {
    return this.baseUrl().length > 0 && this.config.llmModel !== null
  }

  private ready(): boolean {
    return this.configured()
  }

  private baseUrl(): string {
    return this.config.llmBaseUrl ?? ''
  }

  /** T3 key first (AES-GCM, AAD `llm`), `.env` second. */
  private resolveKey(logUnreadable = true): string | null {
    const blob = this.db.getLlmKey()
    if (blob !== null) {
      try {
        const key = decrypt(blob, this.config.encKey, 'llm').trim()
        if (key.length > 0) return key
      } catch {
        // A key saved under another SESSION_ENC_KEY is unusable; the env key
        // still is, and saying so is better than refusing every request.
        if (logUnreadable) this.log.warn('llm.key.unreadable', {})
      }
    }
    return this.config.llmApiKey
  }

  private modelOf(stored: string | null | undefined): string {
    if (stored && this.config.llmModels.includes(stored)) return stored
    return this.config.llmModel ?? this.config.llmModels[0] ?? ''
  }

  private sessionIdOf(token: string | null): string | null {
    if (!token) return null
    return this.db.sessionIdByTokenHash(hashToken(token))
  }

  private fail(reason: string, model: string, started: number): void {
    this.lastFailure = reason
    this.log.warn('llm.failed', { model, reason, ms: Date.now() - started })
  }

  /** Reserves a slot or throws `429 llm` when the caller is over the limit. */
  private admit(sessionId: string, chatId: string, now: number): () => void {
    const key = `${sessionId}\u0000${chatId}`
    if (this.inFlight.has(key)) throw new ContractError('llm', 429)

    // A key per session would live forever; once the map is worth cleaning,
    // drop the sessions whose whole window has expired.
    if (this.recent.size >= PRUNE_AT) {
      for (const [id, times] of this.recent) {
        if (times.every((at) => now - at >= WINDOW_MS)) this.recent.delete(id)
      }
    }

    const recent = (this.recent.get(sessionId) ?? []).filter((at) => now - at < WINDOW_MS)
    if (recent.length >= LIMIT_PER_WINDOW) {
      this.recent.set(sessionId, recent)
      this.log.warn('llm.rateLimited', { requests: recent.length })
      throw new ContractError('llm', 429)
    }
    recent.push(now)
    this.recent.set(sessionId, recent)
    this.inFlight.add(key)
    return () => this.inFlight.delete(key)
  }
}

/** The same rule the CHAT screen uses: more than five body lines is "long". */
function isLong(text: string): boolean {
  return measureTextWrap(text, TEXT_PX).lineCount > BODY_LINES
}

function cacheKeyOf(
  chatId: string,
  messageId: string,
  tone: Tone,
  model: string,
  lang: PromptLang,
): string {
  return createHash('sha256')
    .update([chatId, messageId, tone, model, lang].join('\u0000'), 'utf8')
    .digest('hex')
}

/**
 * Strict schema, then cleanup: the model may still number the options or wrap
 * them in quotes despite the prompt. One or two usable options; anything else
 * is `null` — one retry, then an honest failure.
 */
export function parseAnswer(content: string, long: boolean): LlmReply | null {
  const raw = stripFence(content)
  if (raw.length === 0) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const body = parsed as { summary?: unknown; replies?: unknown; calendar?: unknown }
  // A short message has no summary by design: a model that omits the key must
  // not cost the user good options.
  if (long && typeof body.summary !== 'string') return null
  const replies = cleanReplies(body.replies, 1, 2)
  if (replies === null) return null

  const summary = long
    ? cutWords(oneLine(stripQuotes(typeof body.summary === 'string' ? body.summary : '')), SUMMARY_CHARS)
    : ''
  return { summary, replies, calendar: parseCalendar(body.calendar) }
}

/** The stored first-wave prompt; a damaged row must not crash the second call. */
function parsePrompt(raw: string): ChatMessage[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  const messages: ChatMessage[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return null
    const role = (item as { role?: unknown }).role
    const content = (item as { content?: unknown }).content
    if (role !== 'system' && role !== 'user' && role !== 'assistant') return null
    if (typeof content !== 'string') return null
    messages.push({ role, content })
  }
  return messages
}

/** The second answer: zero or one option, no summary. */
export function parseCalendarAnswer(content: string): string[] | null {
  const raw = stripFence(content)
  if (raw.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return cleanReplies((parsed as { replies?: unknown }).replies, 0, 1)
}

function cleanReplies(value: unknown, min: number, max: number): string[] | null {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null
  const replies: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const reply = cutWords(oneLine(stripQuotes(stripNumbering(item))), REPLY_CHARS)
    if (reply.length === 0) return null
    replies.push(reply)
  }
  return replies
}

function parseCalendar(value: unknown): LlmReply['calendar'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const from = (value as { from?: unknown }).from
  const to = (value as { to?: unknown }).to
  if (typeof from !== 'string' || typeof to !== 'string') return null
  const fromMs = Date.parse(from)
  const toMs = Date.parse(to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null
  return { from, to }
}

function stripFence(content: string): string {
  return content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim()
}

/** Dedupe across the two waves: case, spacing and trailing punctuation. */
export function normalizeReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?…,;:]+$/, '')
}

/** Today 00:00 MSK … +7 days, the same window `freeBusy` is cached for. */
function insideWeek(nowMs: number, fromMs: number, toMs: number): boolean {
  const mskDate = new Date(nowMs + MSK_OFFSET_MS).toISOString().slice(0, 10)
  const start = new Date(`${mskDate}T00:00:00+03:00`).getTime()
  const end = start + 7 * 24 * 60 * 60_000
  return fromMs >= start && toMs <= end
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** `1. `, `1) `, `- `, `• ` — numbering is ours to add, not the model's. */
function stripNumbering(text: string): string {
  return text.trim().replace(/^(?:\d{1,2}[.)]|[-•*])\s+/, '')
}

/** Straight and typographic quotes around a whole option. */
function stripQuotes(text: string): string {
  return text.trim().replace(/^["'«“]+/, '').replace(/["'»”]+$/, '')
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
