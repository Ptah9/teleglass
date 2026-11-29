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
import { parseMsk } from '../time.js'
import { langOf, type PromptLang } from './lang.js'
import { createModelsClient, type ModelsApi } from './models.js'
import {
  promptMessages,
  toneOf,
  langOfSettings,
  contextWindow,
  nowLine,
  calendarUserMessage,
  freeFrom,
  type BusyView,
  type PromptImage,
  type Tone,
  type TranscriptItem,
} from './prompt.js'
import {
  createOpenAiClient,
  dialectOf,
  LlmError,
  type ChatMessage,
  type LlmClient,
  type LlmCompletion,
} from './provider.js'
import { modelSeesImages } from './vision.js'

/** The first provider call: the phone used to give up at 10 s. */
export const LLM_BUDGET_MS = 8_000
/**
 * The transcript read keeps the budget it had before pictures existed (8 s):
 * three RPCs used to be allowed that long, and cutting it to 5 s would cost a
 * slow-but-good answer. The pictures then get whatever is left, at most 4 s —
 * they ride along, they do not push the transcript out.
 */
export const MESSAGES_BUDGET_MS = 8_000
export const MEDIA_BUDGET_MS = 4_000
/** The calendar-aware second call: shorter, its loss is not fatal. */
export const CALENDAR_BUDGET_MS = 6_000
/** The voice window call: one short answer, same budget as the calendar wave. */
const WINDOW_BUDGET_MS = 6_000
/** The model sees the answer once; a transcript is short anyway. */
const WINDOW_TEXT_CHARS = 600
/** A meeting the assistant may schedule from a voice reply. */
const MAX_WINDOW_MS = 4 * 60 * 60_000
const MAX_WINDOW_AHEAD_MS = 60 * 24 * 60 * 60_000
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000
/** A slow Google must not hold the first options hostage. */
const BUSY_WAIT_MS = 4_000
/** A window further than this is outside both the week and the day query. */
const OUT_OF_WEEK_MAX_MS = 60 * 24 * 60 * 60_000
const DAY_MS = 24 * 60 * 60_000
const CONTEXT_FETCH = 30
/** Pictures per request: the last few, not the whole window (task v0.9 §Границы). */
const MAX_MEDIA_IMAGES = 4
const SUMMARY_CHARS = 90
/** A picture description needs room: two lines on CHAT, not a telegram. */
const PICTURE_SUMMARY_CHARS = 150
const REPLY_CHARS = 120
/**
 * `/llm/replies` budget: one minute and at most this many admissions.
 * DeepSeek allows 2500 concurrent, the 60/min is our own guard against a
 * runaway loop, not a provider limit.
 */
const WINDOW_MS = 60_000
const LIMIT_PER_WINDOW = 60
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

/** A meeting window the model read from the wearer's own words (v0.8.3). */
export interface MeetingWindow {
  from: string
  to: string
}

export interface LlmApi {
  /** Real `/health.llm`: `off` without a key, `error` after a refusal. */
  status(): Health['llm']
  /**
   * The picker's list. Async since v0.9.1: an empty `LLM_MODELS` is answered
   * from the provider's `/models`, not from `.env`.
   */
  models(token: string | null): Promise<LlmModels>
  replies(token: string | null, chatId: string, messageId: string): Promise<LlmReply>
  /** The calendar-aware wave: zero or one option, never an error on screen. */
  calendarReplies(token: string | null, chatId: string, messageId: string): Promise<CalendarReplies>
  /**
   * The time a voice reply named, or `null`. Best effort by design: a provider
   * failure is `null`, never an error on the glasses.
   */
  window(
    token: string | null,
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<MeetingWindow | null>
}

export interface LlmServiceDeps {
  config: Config
  db: Db
  log: Logger
  /**
   * Only `messages`, `unreadCount` and `mediaOf` are used: the LLM cannot reach
   * Telegram beyond "the window and the pictures of that window".
   */
  auth: Pick<AuthService, 'messages' | 'unreadCount' | 'mediaOf'>
  /** Busy intervals for the prompt; absent in tests that do not need them. */
  google?: Pick<GoogleApi, 'connected' | 'busyWeek' | 'busyRange' | 'eventsWithin'>
  /** Tests inject a fake provider; production builds one from `.env`. */
  client?: LlmClient
}

/** Whether this call may carry pictures; the calendar wave says no. */
interface PrepareOptions {
  images: boolean
}

/** The first-call prompt plus everything the second call must rebuild exactly. */
interface Prepared {
  prompt: ChatMessage[]
  cacheKey: string
  model: string
  long: boolean
  promptChars: number
  /** Pictures that actually went into this request (for `llm.ok`). */
  images: number
  /** Pictures skipped because they were under a spoiler (diagnostics only). */
  hidden: number
  /** Pictures the request promised to carry; `images < expected` means a hole. */
  expected: number
  /** The answered message is a picture: its summary is a description. */
  picture: boolean
}

/** A picture the model must never receive: hidden by the sender, or view-once. */
function isHidden(message: MessageSummary): boolean {
  return message.spoiler === true || message.once === true
}

export class LlmService implements LlmApi {
  private readonly config: Config
  private readonly db: Db
  private readonly log: Logger
  private readonly auth: Pick<AuthService, 'messages' | 'unreadCount' | 'mediaOf'>
  private readonly google: Pick<
    GoogleApi,
    'connected' | 'busyWeek' | 'busyRange' | 'eventsWithin'
  > | null
  private readonly injected: LlmClient | null
  /** Lazily built `GET /models` client, per base URL and key (its own cache). */
  private modelsClient: { key: string; api: ModelsApi } | null = null
  /** The last `GET /models` answer: only for `status()`, which cannot wait. */
  private discovered: string[] = []
  /** What the provider said about vision, per model id (v0.9.1). */
  private visionById = new Map<string, boolean>()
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
    // A model that can answer: the configured one, a hand-written list, what
    // `/models` brought, or the one the phone already chose (which survives a
    // restart in SQLite). Without any of those a request would be refused, so
    // `off` is the honest word — but not merely because discovery has not run
    // yet, which used to hide the reply button from the glasses after restart.
    if (
      this.config.llmModel === null &&
      this.config.llmModels.length === 0 &&
      this.discovered.length === 0 &&
      this.db.storedModel() === ''
    ) {
      return 'off'
    }
    return this.lastFailure === null ? 'ok' : 'error'
  }

  async models(token: string | null): Promise<LlmModels> {
    const ids = await this.modelIds()
    const list = ids.map((id) => ({
      id,
      label: MODEL_LABELS[id] ?? id,
      vision: this.seesImages(id),
    }))
    const sessionId = this.sessionIdOf(token)
    const stored = sessionId ? this.db.getSettings(sessionId)?.llm_model ?? '' : ''
    const current = list.some((model) => model.id === stored)
      ? stored
      : this.config.llmModel ?? list[0]?.id ?? ''
    if (list.length === 0 && current !== '') {
      list.push({
        id: current,
        label: MODEL_LABELS[current] ?? current,
        vision: this.seesImages(current),
      })
    }
    return { models: list, current }
  }

  /**
   * Whether a model sees pictures, best fact first: an explicit
   * `LLM_VISION_MODELS` (the operator's word, replaces everything), then what
   * the provider said in `GET /models` (`input_modalities`), then the built-in
   * table. The provider is newer than the table by definition — it is the one
   * shipping the model.
   */
  private seesImages(id: string): boolean {
    const override = this.config.llmVisionModels
    if (override.length > 0) return override.includes(id)
    const fromProvider = this.visionById.get(id)
    if (fromProvider !== undefined) return fromProvider
    return modelSeesImages(id, [])
  }

  /**
   * The ids the picker gets: `.env` when it names any, the provider's `/models`
   * otherwise. `LLM_MODEL` is always first — it is the one the deployment was
   * configured to answer with, and a discovered list must not bury it.
   */
  private async modelIds(): Promise<string[]> {
    const preferred = this.config.llmModel
    const ordered = (ids: readonly string[]): string[] => {
      if (preferred === null) return [...ids]
      return [preferred, ...ids.filter((id) => id !== preferred)]
    }

    if (this.config.llmModels.length > 0) return ordered(this.config.llmModels)

    const baseUrl = this.baseUrl()
    // No key means the provider would answer 401: ask nobody, keep the default.
    const apiKey = this.resolveKey(false)
    if (baseUrl.length === 0 || apiKey === null) return preferred === null ? [] : [preferred]

    const fetched = await this.modelsApi(baseUrl, apiKey).list()
    // A failed refresh keeps what we already knew: a provider that hiccuped must
    // not blind a model that was reported to see pictures, nor turn health off.
    if (fetched !== null) {
      this.discovered = fetched.map((model) => model.id)
      this.visionById = new Map(
        fetched
          .filter((model) => model.vision !== null)
          .map((model) => [model.id, model.vision === true] as const),
      )
    }
    return ordered(this.discovered)
  }

  /**
   * Warms the model list at boot. `/health` and "does this model see pictures"
   * must not wait for someone to open the phone's settings screen: after a
   * restart the first reply would otherwise skip its pictures and the glasses
   * would see `llm: off` until the picker was opened.
   */
  async warm(): Promise<void> {
    try {
      await this.modelIds()
    } catch {
      // `modelIds` does not throw; this is belt and braces for an injected client.
    }
  }

  /** One client per base URL and key: the 10-minute cache lives inside it. */
  private modelsApi(baseUrl: string, apiKey: string): ModelsApi {
    const key = `${baseUrl}\u0000${apiKey}`
    if (this.modelsClient?.key !== key) {
      this.modelsClient = {
        key,
        api: createModelsClient(baseUrl, apiKey, { log: this.log }),
      }
    }
    return this.modelsClient.api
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

  /**
   * A voice note has no window from the first wave: the wearer's own words are
   * the only place it can come from. One short call, one window or none; any
   * failure is `null`, and the screen keeps its plain receipt.
   */
  async window(
    token: string | null,
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<MeetingWindow | null> {
    const started = Date.now()
    const sessionId = this.sessionIdOf(token)
    if (!sessionId) throw new ContractError('unknown', 401)
    const release = this.admit(sessionId, chatId, started)
    try {
      return await this.windowFromText(sessionId, text, started)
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
    // In auto mode the model is whatever the phone picked; an empty one means
    // nobody has picked yet, and a request without a model is a 400 at best.
    if (prepared.model.length === 0) {
      this.log.warn('llm.nomodel', {})
      throw new ContractError('llm', 502)
    }
    const cached = this.db.getLlmCache(prepared.cacheKey, started - CACHE_TTL_MS)
    if (cached) {
      // A hit is a real answer: the provider may have failed a minute ago, but
      // the LLM is serving again and `/health.llm` must stop saying `error`.
      this.lastFailure = null
      const claim = this.claimOf(prepared.cacheKey, started)
      this.log.info('llm.ok', {
        model: prepared.model,
        promptChars: prepared.promptChars,
        ms: Date.now() - started,
        cache: true,
        cacheHit: 0,
        images: prepared.images,
        hidden: prepared.hidden,
      })
      return { ...cached, calendar: claim?.calendar ?? null }
    }

    const client =
      this.injected ?? createOpenAiClient(this.baseUrl(), apiKey, dialectOf(this.config))
    let completion: LlmCompletion | null = null
    let answer: LlmReply | null = null
    // A prompt that lost its pictures (the provider refused the blocks): the
    // answer is still the person's, but it did not see the photos, so it must
    // not be cached for a day under the key that promised them.
    let seenText = prepared.prompt
    let picturesLost = prepared.images < prepared.expected
    for (let attempt = 0; attempt < 2 && answer === null; attempt++) {
      try {
        completion = await client.complete(seenText, {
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
        // A provider that rejects `image_url` blocks (a wrong id in
        // LLM_VISION_MODELS, a changed format) costs the pictures, not the whole
        // answer: retry once with the text the same prompt already carries.
        if (reason === 'http' && prepared.images > 0 && !picturesLost) {
          picturesLost = true
          seenText = textOnlyPrompt(prepared.prompt)
          this.log.warn('llm.images.refused', { model: prepared.model })
          continue
        }
        this.fail(reason, prepared.model, started)
        throw new ContractError('llm', 502)
      }
      answer = parseAnswer(completion.content, prepared.long, prepared.picture)
    }

    if (answer === null || completion === null) {
      this.lastFailure = 'badjson'
      this.log.warn('llm.badjson', { model: prepared.model, ms: Date.now() - started })
      throw new ContractError('llm', 502)
    }

    const now = Date.now()
    // Rows from yesterday go before the new one is written: the claim holds the
    // prompt and the answer in clear text, and it must not outlive 24 hours even
    // when the next successful call is what triggers the cleanup.
    this.db.deleteExpiredLlmCache(now - CACHE_TTL_MS)
    this.db.deleteExpiredLlmClaim(now - CACHE_TTL_MS)
    // Pictures that never arrived (or were refused) are not cached: the person
    // asked something about a photo, and a 24-hour answer that never saw it is
    // worse than asking again. The next tap retries the download.
    if (!picturesLost) this.db.putLlmCache(prepared.cacheKey, answer.summary, answer.replies, now)
    this.db.putLlmClaim(
      prepared.cacheKey,
      completion.content,
      JSON.stringify(claimPromptOf(prepared.prompt)),
      now,
    )
    this.lastFailure = null
    this.log.info('llm.ok', {
      model: prepared.model,
      promptChars: prepared.promptChars,
      ms: now - started,
      cache: false,
      cacheHit: completion.cacheHitTokens,
      images: prepared.images,
      hidden: prepared.hidden,
      ...(picturesLost ? { partial: true } : {}),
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
    const prepared = await this.prepare(token, sessionId, chatId, messageId, started, {
      // The second call is about time. Its prompt is replayed from SQLite, where
      // base64 would be megabytes per row — so no pictures here, ever.
      images: false,
    })
    const claim = this.claimOf(prepared.cacheKey, started)
    if (claim === null || claim.calendar === null) return empty
    const from = parseMsk(claim.calendar.from)
    const to = parseMsk(claim.calendar.to)
    if (from === null || to === null || to <= from) return empty
    // Outside the week the freeBusy cache covers there used to be no data at
    // all, and the second call died with the options the first one gave. A
    // near enough window is asked for by day instead; the weekly cache stays
    // the default path.
    const inWeek = insideWeek(started, from, to)
    if (!inWeek && (from <= started || from - started > OUT_OF_WEEK_MAX_MS)) {
      // A past window or one further than the horizon: "no data" is not "free".
      return empty
    }
    const range = inWeek ? weekBoundsOf(started) : dayBoundsOf(from)

    // The busy data and the titles of that one window travel together. Both are
    // best effort: without busy there is nothing to say, without the titles the
    // block is the old busy/free line. The week is asked in parallel even for a
    // day window, so a failed day query falls back without a second round trip.
    const [week, day, events] = await Promise.all([
      this.busyWithin(sessionId),
      inWeek ? null : this.busyForDay(sessionId, range.start, range.end),
      this.windowEvents(sessionId, from, to),
    ])
    const busy: BusyView | null = inWeek ? week : (day ?? week)
    if (busy === null) return empty

    // A failed day query leaves the weekly busy, which says nothing about that
    // day: then the window has no data at all — neither a free moment to offer
    // nor a right to call it free. The same holds when the window ends after the
    // day the query covered (23:30 → 00:30): the last half hour is unseen.
    const busyKnown = inWeek || (day !== null && to <= range.end)
    const freeFromMs = busyKnown ? freeFrom(busy, to, range.end) : null
    const messages: ChatMessage[] = [
      ...claim.prompt,
      { role: 'assistant', content: claim.raw },
      {
        role: 'user',
        content: calendarUserMessage(busy, events ?? [], from, to, freeFromMs, busyKnown),
      },
    ]

    const client =
      this.injected ?? createOpenAiClient(this.baseUrl(), apiKey, dialectOf(this.config))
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
      promptChars: messages.reduce((sum, message) => sum + contentChars(message.content), 0),
      ms: Date.now() - started,
      cache: false,
      cacheHit: completion.cacheHitTokens,
      calendar: true,
    })
    return { replies: fresh.slice(0, 1) }
  }

  // ---- window from the wearer's words -------------------------------------

  /**
   * One short call for a voice reply: the text the person actually said is the
   * only source of a window there. Any failure is `null` — the receipt on the
   * glasses simply has no suggestion.
   */
  private async windowFromText(
    sessionId: string,
    text: string,
    started: number,
  ): Promise<MeetingWindow | null> {
    if (!this.configured()) return null
    const apiKey = this.resolveKey()
    if (apiKey === null) return null
    const said = oneLine(text).slice(0, WINDOW_TEXT_CHARS)
    if (said.length === 0) return null

    const model = this.modelOf(this.db.getSettings(sessionId)?.llm_model)
    // Auto mode before anything was picked: a request with an empty model is a
    // guaranteed 400 and a wasted round trip on every sent reply (v0.9.1).
    if (model.length === 0) return null
    const messages: ChatMessage[] = [
      { role: 'system', content: windowSystem(nowLine(started)) },
      {
        role: 'user',
        content: `В ответе пользователя: "${said}". Есть ли в нём дата и время встречи? Верни {"from": "ISO", "to": "ISO"} или {"window": null}.`,
      },
    ]

    const client =
      this.injected ?? createOpenAiClient(this.baseUrl(), apiKey, dialectOf(this.config))
    let completion: LlmCompletion
    try {
      completion = await client.complete(messages, {
        model,
        timeoutMs: WINDOW_BUDGET_MS,
      })
    } catch (err) {
      const reason = err instanceof LlmError ? err.reason : 'network'
      this.log.warn('llm.failed', { model, reason, phase: 'window', ms: Date.now() - started })
      return null
    }

    const parsed = parseWindowAnswer(completion.content, started)
    if (parsed === undefined) {
      this.log.warn('llm.badjson', { model, phase: 'window', ms: Date.now() - started })
      return null
    }
    this.lastFailure = null
    this.log.info('llm.ok', {
      model,
      phase: 'window',
      ms: Date.now() - started,
      window: parsed !== null,
    })
    return parsed
  }

  // ---- prompt and context -------------------------------------------------

  private async prepare(
    token: string | null,
    sessionId: string,
    chatId: string,
    messageId: string,
    started: number,
    opts: PrepareOptions = { images: true },
  ): Promise<Prepared> {
    const settings = this.db.getSettings(sessionId)
    const tone = toneOf(settings?.tone)
    const fallbackLang = langOfSettings(settings?.lang)
    const model = this.modelOf(settings?.llm_model)

    let messages: MessageSummary[]
    try {
      // The transcript keeps its own budget (v0.9 changed nothing here): a slow
      // Telegram costs the answer only past the same 8 s it always had.
      const raced = await raceTimeout(
        this.auth.messages(token, chatId, CONTEXT_FETCH, true),
        Math.max(1, started + MESSAGES_BUDGET_MS - Date.now()),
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

    const unread = (await this.auth.unreadCount?.(token, chatId)) ?? 0
    const transcript = known.slice(
      Math.max(0, index + 1 - contextWindow(unread)),
      index + 1,
    )
    const long = isLong(target.text)
    // A photo says "Photo"; its summary is what the person reads on CHAT.
    const picture = target.photo === true || target.sticker === true
    // A picture without a caption has no language of its own: the neighbours'
    // Russian used to decide it, and the description came out in Russian on an
    // English screen (measured 29.11). A wordless picture follows the interface.
    const lang = target.media === true && picture ? fallbackLang : langOf(known, index, fallbackLang)

    // Pictures: only the last MAX_MEDIA_IMAGES of the window, and only when the
    // person asked for them *and* the chosen model can see.
    const sees = settings?.media === true && this.seesImages(model)
    const pictures = sees
      ? transcript.filter((message) => message.photo === true || message.sticker === true)
      : []
    // Counted, not downloaded: a spoiler and a view-once photo are the two
    // things the model must never receive, and the log has to show they were
    // skipped rather than absent.
    const hidden = pictures.filter((message) => isHidden(message)).length
    const wanted = pictures.filter((message) => !isHidden(message)).slice(-MAX_MEDIA_IMAGES)
    // 1..N in the order the pictures are spoken about, nearest to the answered
    // message last — the same numbers the markers in the text carry.
    const numbers = new Map(wanted.map((message, at) => [message.id, at + 1]))
    // The key is built before the pictures are fetched: it depends on their ids,
    // not on their bytes. A warmed answer then costs no download at all — the
    // common path is a prefetched reply, where four thumbs per tap would be
    // latency and Telegram traffic bought for nothing.
    const mediaKey =
      sees && wanted.length > 0
        ? `:media:${createHash('sha256')
            .update(wanted.map((message) => message.id).join(','), 'utf8')
            .digest('hex')}`
        : ''
    const cacheKey =
      cacheKeyOf(chatId, messageId, tone, model, lang) +
      (transcribed ? ':transcript' : '') +
      // A picture answer now carries its description in `summary`; an answer
      // cached before that (summary "") must not be served in its place. The
      // version suffix does the same for a changed wording of that description.
      (picture ? ':picture2' : '') +
      mediaKey
    // A cached answer is answered from the cache; the prompt built below is then
    // never sent, so the pictures are not worth fetching.
    const cached = this.db.getLlmCache(cacheKey, started - CACHE_TTL_MS) !== null
    const lost = new Set<string>()
    const images: PromptImage[] = []
    if (opts.images && wanted.length > 0 && !cached) {
      // Whatever is left of the transcript budget, but never more than 4 s:
      // pictures ride along, they do not push the answer out.
      const deadline = Math.min(started + MESSAGES_BUDGET_MS, Date.now() + MEDIA_BUDGET_MS)
      // Parallel on purpose: four thumbs in a row would spend the budget of the
      // first one on the second. A failed or late picture is simply absent.
      const settled = await Promise.allSettled(
        wanted.map(async (message) => {
          const raced = await raceTimeout(
            this.auth.mediaOf(token, chatId, message.id),
            Math.max(1, deadline - Date.now()),
          )
          return raced.timedOut ? null : raced.value
        }),
      )
      settled.forEach((result, at) => {
        const picture = result.status === 'fulfilled' ? result.value : null
        const message = wanted[at] as MessageSummary
        if (picture === null || picture.bytes.length === 0) {
          // The marker in the transcript stays, the number goes: the model must
          // not talk about a picture that never arrived.
          lost.add(message.id)
          this.log.warn('media.failed', {
            chatId,
            messageId: message.id,
            reason: result.status === 'rejected' ? 'download' : 'timeout',
          })
          return
        }
        images.push({
          n: at + 1,
          url: `data:${picture.mime};base64,${picture.bytes.toString('base64')}`,
        })
      })
    }

    const userItems: TranscriptItem[] = transcript.map((message) => {
      const n = numbers.get(message.id)
      if (n === undefined) {
        const skipped = sees && isHidden(message) && (message.photo === true || message.sticker === true)
        return skipped
          ? { text: message.text, out: message.out, image: 'hidden' }
          : { text: message.text, out: message.out }
      }
      return { text: message.text, out: message.out, image: lost.has(message.id) ? 'lost' : n }
    })

    // The busy part of the week is NOT in the first prompt: the options that do
    // not depend on the calendar must not wait for Google (up to 4 s on a cold
    // cache) and must not name times. `Сейчас` is always there, because the model
    // resolves «завтра» and «в среду» from it.
    const now = nowLine(started)
    const prompt = promptMessages(lang, tone, long, userItems, now, images, picture)
    return {
      prompt,
      cacheKey,
      model,
      long,
      picture,
      promptChars: prompt.reduce((sum, message) => sum + contentChars(message.content), 0),
      images: images.length,
      hidden,
      expected: opts.images ? wanted.length : 0,
    }
  }

  /** The busy week if Google is connected and answers within the UX budget. */
  private async busyWithin(sessionId: string): Promise<BusyView | null> {
    if (this.google === null || !this.google.connected(sessionId)) return null
    const raced = await raceTimeout(this.google.busyWeek(sessionId), BUSY_WAIT_MS)
    return raced.timedOut ? null : raced.value
  }

  /**
   * One day of busy time for a window past the cached week. The 4 s limit is
   * the same as the week's: a slow Google costs the data, not the second call.
   */
  private async busyForDay(
    sessionId: string,
    fromMs: number,
    toMs: number,
  ): Promise<BusyView | null> {
    if (this.google === null || !this.google.connected(sessionId)) return null
    try {
      const raced = await raceTimeout(
        this.google.busyRange(sessionId, fromMs, toMs),
        BUSY_WAIT_MS,
      )
      return raced.timedOut ? null : raced.value
    } catch {
      return null
    }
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
    // `LLM_MODEL` may be empty on purpose: with an empty `LLM_MODELS` the list
    // comes from the provider and the phone picks one (v0.9.1). The model is
    // checked per request instead — see `firstWave`.
    return this.baseUrl().length > 0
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
    // Auto mode (empty `LLM_MODELS`): the phone's choice is honoured, but only
    // if the provider knows it (or before anything is known). A stale default
    // like `deepseek-flash` on a non-DeepSeek endpoint used to be sent as is —
    // and every reply was a 400 until someone opened the settings screen.
    if (stored && this.config.llmModels.length === 0 && stored.length <= 64) {
      if (this.discovered.length === 0 || this.discovered.includes(stored)) return stored
    }
    return this.config.llmModel ?? this.discovered[0] ?? this.config.llmModels[0] ?? ''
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
 * Rendered length of a turn — the text the model reads. An image block counts
 * as zero: its `data:` URL is 100 KB of base64, and adding that made the metric
 * useless (157 759 "chars" for one photo) and incomparable between a cached
 * answer without pictures and a fresh one with them.
 */
function contentChars(content: ChatMessage['content']): number {
  if (typeof content === 'string') return content.length
  return content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0)
}

/**
 * The same prompt without its pictures. `withImages` puts the whole transcript
 * into the first text block and then a label per image; a label without its
 * image would only invite the model to describe a photo it cannot see, so the
 * text-only fallback keeps the transcript block alone.
 */
function textOnlyPrompt(prompt: readonly ChatMessage[]): ChatMessage[] {
  return prompt.map((message) => {
    if (typeof message.content === 'string') return message
    const first = message.content[0]
    return { role: message.role, content: first?.type === 'text' ? first.text : '' }
  })
}

/**
 * The prompt as it may be stored: the claim is replayed by the calendar wave,
 * and a base64 picture would be megabytes per row in SQLite. The user turn is
 * flattened back to one string — text stays text, an image becomes a one-line
 * note — because `parsePrompt` only knows strings, and the replayed prompt must
 * parse (task v0.9 §5.7).
 */
function claimPromptOf(prompt: readonly ChatMessage[]): ChatMessage[] {
  return prompt.map((message) => {
    if (typeof message.content === 'string') return message
    // The image block is always preceded by its own label (`Фото N:`). Taking N
    // from that label, not from a fresh counter, keeps the note honest when a
    // picture in the middle failed: labels 1 and 3 with a hole at 2 used to be
    // renumbered 1 and 2, so the calendar replay read «фото 2» under «Фото 3».
    let label = ''
    const lines = message.content.map((part) => {
      if (part.type === 'text') {
        const found = /^Фото (\d+):$/.exec(part.text)
        if (found) label = found[1] ?? ''
        return part.text
      }
      return label.length > 0 ? `[фото ${label} — не сохраняется]` : '[фото — не сохраняется]'
    })
    return { role: message.role, content: lines.join('\n') }
  })
}

/**
 * Strict schema, then cleanup: the model may still number the options or wrap
 * them in quotes despite the prompt. One to three usable options, the first two
 * are kept: the prompt names four intents, so three is verbose, not broken.
 * Anything else is `null` — one retry, then an honest failure.
 */
export function parseAnswer(content: string, long: boolean, picture = false): LlmReply | null {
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
  // The prompt lists four intents; a model that answers three or four is
  // verbose, not broken. The first two are shown and the answer survives — a
  // 502 over extra options costs the person their reply.
  const accepted = cleanReplies(body.replies, 1, 4)
  const replies = accepted === null ? null : accepted.slice(0, 2)
  if (replies === null) return null

  const summary = long || picture
    ? cutWords(
        oneLine(stripQuotes(typeof body.summary === 'string' ? body.summary : '')),
        picture ? PICTURE_SUMMARY_CHARS : SUMMARY_CHARS,
      )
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
  return cleanReplies((parsed as { replies?: unknown }).replies, 0, 2)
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
  const fromMs = parseMsk(from)
  const toMs = parseMsk(to)
  if (fromMs === null || toMs === null || toMs <= fromMs) return null
  return { from, to }
}

function stripFence(content: string): string {
  return content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim()
}

/**
 * The voice window answer. `undefined` means the provider did not answer json
 * at all; `null` is the honest "no date and time in those words".
 */
function parseWindowAnswer(
  content: string,
  nowMs: number,
): MeetingWindow | null | undefined {
  const raw = stripFence(content)
  if (raw.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const body = parsed as { from?: unknown; to?: unknown; window?: unknown }
  if (body.window === null) return null
  if (typeof body.from !== 'string' || typeof body.to !== 'string') return null
  const from = parseMsk(body.from)
  const to = parseMsk(body.to)
  if (from === null || to === null || to <= from) return null
  if (from <= nowMs) return null
  if (to - from > MAX_WINDOW_MS) return null
  if (from - nowMs > MAX_WINDOW_AHEAD_MS) return null
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/** The short system prompt of the voice window call: one fact, one json. */
function windowSystem(now: string | null): string {
  const lines = [
    'Ты извлекаешь время встречи из ответа человека. Верни только json по схеме.',
    'Схема: {"from": "ISO", "to": "ISO"} | {"window": null}',
    'Нужны и дата, и время: только день или только час — {"window": null}.',
    'Окно — с часовым поясом +03:00, не длиннее 4 часов, например {"from": "2026-11-30T12:00:00+03:00", "to": "2026-11-30T13:00:00+03:00"}.',
  ]
  if (now !== null) lines.push(now)
  return lines.join('\n')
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
function weekBoundsOf(nowMs: number): { start: number; end: number } {
  const start = mskDayStart(nowMs)
  return { start, end: start + 7 * DAY_MS }
}

/** 00:00 MSK of the window's own day … the next midnight. */
function dayBoundsOf(ms: number): { start: number; end: number } {
  const start = mskDayStart(ms)
  return { start, end: start + DAY_MS }
}

/** Moscow is UTC+3 all year, so the day boundary is a fixed offset. */
function mskDayStart(ms: number): number {
  const mskDate = new Date(ms + MSK_OFFSET_MS).toISOString().slice(0, 10)
  return new Date(`${mskDate}T00:00:00+03:00`).getTime()
}

function insideWeek(nowMs: number, fromMs: number, toMs: number): boolean {
  const { start, end } = weekBoundsOf(nowMs)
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
