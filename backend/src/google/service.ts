/**
 * Google Calendar as *the user's* calendar: OAuth in a normal browser, a
 * refresh token encrypted at rest, and a 5-minute week-busy cache.
 *
 * Nothing secret is logged and nothing is returned to the phone beyond a
 * status: the refresh token never leaves the database, the access token lives
 * only in this process. `busy: null` means "Google did not answer", never
 * "free".
 */

import { createHash, randomBytes } from 'node:crypto'
import type { Config } from '../config.js'
import {
  ContractError,
  type BusyInterval,
  type CreatedEvent,
  type GoogleStatus,
} from '../contract.js'
import { decrypt, encrypt } from '../crypto.js'
import type { Db } from '../db.js'
import type { Logger } from '../log.js'
import type { AuthService } from '../service.js'
import { parseMsk } from '../time.js'

/** Exactly the scopes a week of free/busy, the calendar list and an event insert need. */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  // `calendarList.list` refuses freebusy+events with 403 (measured 28.11.2026),
  // and without the list we would only see the primary calendar — a lecture in a
  // second calendar would read as "free", which the product forbids.
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events',
] as const

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const CALENDAR_LIST_URL = 'https://www.googleapis.com/calendar/v3/users/me/calendarList'
const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy'
const CALENDARS_URL = 'https://www.googleapis.com/calendar/v3/calendars'
/** `primary` is the only calendar we write to (task v0.8 §5). */
const EVENTS_URL = `${CALENDARS_URL}/primary/events`

/**
 * A person has to go to the account chooser, maybe sign in and read the
 * permissions; 10 minutes was tight (measured 28.11: 26 minutes between the
 * link and the click, and the state was gone). The state is still one-time and
 * session-bound, so a longer life is not a credential sitting around.
 */
const STATE_TTL_MS = 30 * 60_000
const CACHE_TTL_MS = 5 * 60_000
const ACCESS_SKEW_MS = 60_000
/** Testing apps get a refresh token for 7 days; T3 says so. */
const REFRESH_TTL_MS = 7 * 24 * 60 * 60_000
/** Shorter than this is not worth a line in the prompt. */
const MIN_INTERVAL_MS = 15 * 60_000
/** The prompt never carries more than this many intervals. */
export const MAX_BUSY_INTERVALS = 24
/** What the model may learn about a meeting: its title, cut, and no more than 8 of them. */
export const MAX_EVENT_TITLES = 8
export const EVENT_TITLE_CHARS = 40
const MSK_OFFSET_MS = 3 * 60 * 60_000
const FETCH_TIMEOUT_MS = 8_000

export interface Interval {
  /** Epoch milliseconds. */
  from: number
  to: number
}

export interface WeekBusy {
  intervals: Interval[]
  /** More than `MAX_BUSY_INTERVALS`: the prompt says "almost all week". */
  almostFull: boolean
}

/** One event inside the window the first answer asked about (v0.8.2). */
export interface CalendarEvent {
  /** Epoch milliseconds. */
  from: number
  to: number
  /** The meeting's own name, cut to `EVENT_TITLE_CHARS`; '' for a private event. */
  title: string
  /** The calendar's name for a secondary calendar; '' for `primary`. */
  calendar: string
}

/** A calendar freeBusy and the event list both cover. */
interface CalendarRef {
  id: string
  name: string
}

export interface GoogleCallbackResult {
  status: number
  html: string
}

/** `POST /google/event`: the window is the model's, the title is ours. */
export interface EventInput {
  chatId: string
  messageId: string
  title: string
  from: string
  to: string
}

export interface GoogleApi {
  /** `302` target. The state lives 10 minutes, is one-time and session-bound. */
  start(token: string | null): { url: string }
  /** Browser route: no bearer, the state is the only credential. */
  callback(query: URLSearchParams): Promise<GoogleCallbackResult>
  status(token: string | null): GoogleStatus
  disconnect(token: string | null): Promise<void>
  /** `/google/freebusy`: the given window, or the whole cached week. */
  freeBusy(
    token: string | null,
    from: string | null,
    to: string | null,
  ): Promise<{ busy: BusyInterval[] | null }>
  /** For the LLM: the week's busy intervals, cached for five minutes. */
  busyWeek(sessionId: string): Promise<WeekBusy | null>
  /**
   * A one-off freeBusy for any range, for a window the week does not cover.
   * Not cached: the caller asks once per message.
   */
  busyRange(sessionId: string, fromMs: number, toMs: number): Promise<WeekBusy | null>
  /**
   * The events of the same calendars freeBusy covers, inside one window, with
   * their titles. Best effort: `null` means Google did not answer, and the
   * second call then knows only that the time is busy.
   */
  eventsWithin(sessionId: string, fromMs: number, toMs: number): Promise<CalendarEvent[] | null>
  /**
   * `events.insert` in `primary`. The same chat+message+window is one event:
   * `iCalUID` makes a repeated tap a 409, and 409 is answered with the event
   * that already exists.
   */
  createEvent(token: string | null, input: EventInput): Promise<CreatedEvent>
  connected(sessionId: string): boolean
}

export interface GoogleServiceDeps {
  config: Config
  db: Db
  log: Logger
  /** Bearer → our session. The Google routes use nothing else from Telegram. */
  auth: Pick<AuthService, 'sessionId'>
  /** Tests replace the network; production uses the global fetch. */
  fetch?: typeof fetch
}

interface StateEntry {
  sessionId: string
  expiresAt: number
}

interface AccessEntry {
  token: string
  expiresAt: number
}

interface TokenBody {
  access_token?: unknown
  refresh_token?: unknown
  expires_in?: unknown
  scope?: unknown
  error?: unknown
}

export class GoogleService implements GoogleApi {
  private readonly config: Config
  private readonly db: Db
  private readonly log: Logger
  private readonly auth: Pick<AuthService, 'sessionId'>
  private readonly fetch: typeof fetch
  private readonly states = new Map<string, StateEntry>()
  private readonly access = new Map<string, AccessEntry>()
  private readonly week = new Map<string, { expiresAt: number; busy: WeekBusy }>()
  /** In-flight refreshes: the week and the events of wave two ask together. */
  private readonly refreshing = new Map<string, Promise<string | null>>()
  /** Set after `invalid_grant`: the row is gone, but T3 must ask to reconnect. */
  private readonly needsAuth = new Set<string>()

  constructor(deps: GoogleServiceDeps) {
    this.config = deps.config
    this.db = deps.db
    this.log = deps.log
    this.auth = deps.auth
    this.fetch = deps.fetch ?? fetch
  }

  start(token: string | null): { url: string } {
    const sessionId = this.requireSession(token)
    this.requireConfigured()
    this.pruneStates()
    const state = randomBytes(32).toString('base64url')
    this.states.set(state, { sessionId, expiresAt: Date.now() + STATE_TTL_MS })
    const params = new URLSearchParams({
      client_id: this.config.googleClientId as string,
      redirect_uri: this.config.googleRedirectUri as string,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    })
    return { url: `${AUTH_URL}?${params.toString()}` }
  }

  async callback(query: URLSearchParams): Promise<GoogleCallbackResult> {
    const error = query.get('error')
    if (error) return htmlError('Доступ не выдан. Вернитесь в приложение.')
    const state = query.get('state')
    const code = query.get('code')
    if (!state || !code) return htmlError('Google вернул неполный ответ.')

    const entry = this.states.get(state)
    // One-time: even an expired or forged state is dropped here.
    this.states.delete(state)
    if (!entry || entry.expiresAt < Date.now()) {
      return htmlError('Ссылка устарела. Начните подключение заново в приложении.')
    }
    if (!this.configured()) return htmlError('Google не настроен на сервере.')

    let body: TokenBody
    try {
      body = await this.postToken(
        new URLSearchParams({
          code,
          client_id: this.config.googleClientId as string,
          client_secret: this.config.googleClientSecret as string,
          redirect_uri: this.config.googleRedirectUri as string,
          grant_type: 'authorization_code',
        }),
      )
    } catch {
      this.log.warn('google.failed', { reason: 'token' })
      return htmlError('Google не ответил. Попробуйте ещё раз.')
    }

    const accessToken = typeof body.access_token === 'string' ? body.access_token : ''
    if (accessToken.length === 0) {
      this.log.warn('google.failed', { reason: 'no_access' })
      return htmlError('Google не выдал доступ. Попробуйте ещё раз.')
    }
    const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : ''
    const existing = this.db.getGoogleAuth(entry.sessionId)
    if (refresh.length === 0 && existing === null) {
      // With `prompt=consent` this should not happen; without a refresh token
      // the grant dies in an hour, so storing it would be a false "connected".
      this.log.warn('google.failed', { reason: 'no_refresh' })
      return htmlError('Google не выдал долгий доступ. Попробуйте ещё раз.')
    }

    const scopes =
      typeof body.scope === 'string' && body.scope.length > 0
        ? body.scope
        : existing?.scopes ?? GOOGLE_SCOPES.join(' ')
    if (refresh.length > 0) {
      this.db.putGoogleAuth({
        session_id: entry.sessionId,
        refresh_enc: encrypt(refresh, this.config.encKey, `google:${entry.sessionId}`),
        scopes,
        connected_at: Date.now(),
      })
    }
    this.rememberAccess(entry.sessionId, accessToken, body.expires_in)
    this.needsAuth.delete(entry.sessionId)
    this.week.delete(entry.sessionId)
    return { status: 200, html: doneHtml() }
  }

  status(token: string | null): GoogleStatus {
    const sessionId = this.requireSession(token)
    const empty: GoogleStatus = { connected: false, expiresAt: null, scopes: [] }
    if (this.needsAuth.has(sessionId)) return { ...empty, needsAuth: true }
    const row = this.db.getGoogleAuth(sessionId)
    if (row === null) return empty
    const expiresAt = row.connected_at + REFRESH_TTL_MS
    // `expiresAt` is when a Testing app's refresh token dies; a published app
    // renews it. So it is shown, not enforced: the grant is dead when Google
    // says `invalid_grant` (then `needsAuth` is set), not when a week passed —
    // otherwise T3 asks to reconnect while the calendar still works.
    return {
      connected: true,
      expiresAt: new Date(expiresAt).toISOString(),
      scopes: splitScopes(row.scopes),
    }
  }

  async disconnect(token: string | null): Promise<void> {
    const sessionId = this.requireSession(token)
    const row = this.db.getGoogleAuth(sessionId)
    this.access.delete(sessionId)
    this.week.delete(sessionId)
    this.needsAuth.delete(sessionId)
    if (row === null) return

    try {
      const refresh = decrypt(row.refresh_enc, this.config.encKey, `google:${sessionId}`)
      const response = await this.fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: refresh }),
        signal: timeoutSignal(),
      })
      if (!response.ok) this.log.warn('google.failed', { reason: 'revoke' })
    } catch {
      // The local row goes anyway: the user asked to disconnect this app, and a
      // Google hiccup must not keep the token in our database.
      this.log.warn('google.failed', { reason: 'revoke' })
    } finally {
      this.db.deleteGoogleAuth(sessionId)
    }
  }

  async freeBusy(
    token: string | null,
    from: string | null,
    to: string | null,
  ): Promise<{ busy: BusyInterval[] | null }> {
    const sessionId = this.requireSession(token)
    const week = await this.busyWeek(sessionId)
    if (week === null) return { busy: null }

    const bounds = this.weekBounds(Date.now())
    let min = bounds.from
    let max = bounds.to
    if (from !== null || to !== null) {
      const parsedFrom = parseMsk(from)
      const parsedTo = parseMsk(to)
      if (parsedFrom === null || parsedTo === null || parsedTo <= parsedFrom) {
        throw new ContractError('unknown', 400)
      }
      // Outside the cached week there is no data, and "no data" is not "free".
      if (parsedFrom < bounds.from || parsedTo > bounds.to) return { busy: null }
      min = parsedFrom
      max = parsedTo
    }
    const busy = week.intervals
      .filter((interval) => interval.to > min && interval.from < max)
      .map((interval) => ({
        from: new Date(Math.max(interval.from, min)).toISOString(),
        to: new Date(Math.min(interval.to, max)).toISOString(),
      }))
    return { busy }
  }

  async busyWeek(sessionId: string): Promise<WeekBusy | null> {
    const cached = this.week.get(sessionId)
    if (cached && cached.expiresAt > Date.now()) {
      this.log.info('google.ok', { ms: 0, cached: true })
      return cached.busy
    }

    const started = Date.now()
    const bounds = this.weekBounds(started)
    const busy = await this.fetchBusy(sessionId, bounds.from, bounds.to)
    if (busy === null) return null
    this.week.set(sessionId, { expiresAt: Date.now() + CACHE_TTL_MS, busy })
    this.log.info('google.ok', { ms: Date.now() - started, cached: false })
    return busy
  }

  /**
   * A freeBusy for one arbitrary range (a window past the cached week). Same
   * request and the same parsing as the week; deliberately not cached: one
   * message asks once, and the next window is a different range.
   */
  async busyRange(sessionId: string, fromMs: number, toMs: number): Promise<WeekBusy | null> {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null
    return this.fetchBusy(sessionId, fromMs, toMs)
  }

  /** The one place that talks to `freeBusy`; `null` is "Google did not answer". */
  private async fetchBusy(
    sessionId: string,
    fromMs: number,
    toMs: number,
  ): Promise<WeekBusy | null> {
    const accessToken = await this.accessToken(sessionId)
    if (accessToken === null) return null

    try {
      const calendars = await this.calendars(accessToken)
      const body = await this.postJson(
        FREEBUSY_URL,
        accessToken,
        {
          timeMin: new Date(fromMs).toISOString(),
          timeMax: new Date(toMs).toISOString(),
          timeZone: 'Europe/Moscow',
          items: calendars.map((calendar) => ({ id: calendar.id })),
        },
        'freebusy',
      )
      const merged = mergeBusy(body)
      return { intervals: merged, almostFull: merged.length > MAX_BUSY_INTERVALS }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unknown'
      this.log.warn('google.failed', { reason })
      return null
    }
  }

  connected(sessionId: string): boolean {
    return this.db.getGoogleAuth(sessionId) !== null
  }

  // ---- events inside one window -------------------------------------------

  /**
   * The events of the window the first answer asked about, with their names.
   * Best effort and narrow: the same calendars as freeBusy, at most eight
   * titles cut to 40 characters, no cache (one message asks once), and nothing
   * from here ever reaches the log.
   */
  async eventsWithin(
    sessionId: string,
    fromMs: number,
    toMs: number,
  ): Promise<CalendarEvent[] | null> {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null
    const accessToken = await this.accessToken(sessionId)
    if (accessToken === null) return null

    let calendars: CalendarRef[]
    try {
      calendars = await this.calendars(accessToken)
    } catch {
      // The same list freeBusy needs: without it we cannot tell which calendars
      // the busy data covered, and a title from the wrong calendar is worse
      // than no title at all.
      return null
    }

    const found: CalendarEvent[] = []
    let answered = 0
    for (const calendar of calendars) {
      if (found.length >= MAX_EVENT_TITLES) break
      const items = await this.listEvents(accessToken, calendar, fromMs, toMs)
      if (items === null) continue
      answered += 1
      found.push(...items)
    }
    // Nobody answered: "no titles" is not "nothing is planned".
    if (answered === 0) return null
    return found.sort((a, b) => a.from - b.from || a.to - b.to).slice(0, MAX_EVENT_TITLES)
  }

  /** `null`: this calendar did not answer. 403/404 are skipped silently. */
  private async listEvents(
    accessToken: string,
    calendar: CalendarRef,
    fromMs: number,
    toMs: number,
  ): Promise<CalendarEvent[] | null> {
    const params = new URLSearchParams({
      timeMin: new Date(fromMs).toISOString(),
      timeMax: new Date(toMs).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '50',
      // Only what the prompt uses: no description, no attendees, no links.
      fields: 'items(summary,start,end,transparency,status,visibility)',
    })
    const url = `${CALENDARS_URL}/${encodeURIComponent(calendar.id)}/events?${params.toString()}`
    let response: Response
    try {
      response = await this.fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: timeoutSignal(),
      })
    } catch {
      return null
    }
    if (response.status === 403 || response.status === 404) return null
    if (!response.ok) {
      this.log.warn('google.failed', { reason: `events:${response.status}` })
      return null
    }
    const body = await readJson(response)
    const items = (body as { items?: unknown } | null)?.items
    if (!Array.isArray(items)) return null
    const events: CalendarEvent[] = []
    for (const item of items) {
      const event = parseEvent(item, calendar)
      if (event !== null) events.push(event)
    }
    return events
  }

  // ---- event insert --------------------------------------------------------

  async createEvent(token: string | null, input: EventInput): Promise<CreatedEvent> {
    const sessionId = this.requireSession(token)
    const from = parseMsk(input.from)
    const to = parseMsk(input.to)
    if (from === null || to === null || to <= from) throw new ContractError('unknown', 400)

    const accessToken = await this.accessToken(sessionId)
    if (accessToken === null) {
      // Not connected, or the refresh was refused: the glasses say "not created".
      this.log.warn('google.failed', { reason: 'no_access' })
      throw new ContractError('unknown', 502)
    }

    // The window is part of the id on purpose: the same message and the same
    // requested hour is one meeting, whatever else the user does. It travels as
    // epoch milliseconds so the same hour written as `+03:00` or `Z` matches.
    const uid = eventUid(input.chatId, input.messageId, from)
    const summary = eventTitle(input.title)
    const event = await this.insertEvent(accessToken, uid, summary, from, to)
    // The week cache was filled before this meeting existed; keeping it would
    // keep telling the user "free" about a slot that is now taken.
    this.week.delete(sessionId)
    if (event !== null) return event

    // 409 means the first tap already created it. Google does not return the
    // event in the refusal, so ask for it by the id we own.
    const existing = await this.findEvent(accessToken, uid)
    if (existing !== null) {
      this.log.info('google.ok', { ms: 0, cached: false, duplicate: true })
      return existing
    }
    this.log.warn('google.failed', { reason: 'duplicate' })
    throw new ContractError('unknown', 502)
  }

  /** `null` on 409 (already exists); throws 502 for any other refusal. */
  private async insertEvent(
    accessToken: string,
    uid: string,
    summary: string,
    from: number,
    to: number,
  ): Promise<CreatedEvent | null> {
    const started = Date.now()
    let response: Response
    try {
      response = await this.fetch(`${EVENTS_URL}?sendUpdates=none`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          summary,
          start: { dateTime: mskIso(from), timeZone: 'Europe/Moscow' },
          end: { dateTime: mskIso(to), timeZone: 'Europe/Moscow' },
          iCalUID: uid,
        }),
        signal: timeoutSignal(),
      })
    } catch {
      this.log.warn('google.failed', { reason: 'event:network' })
      throw new ContractError('unknown', 502)
    }

    if (response.status === 409) return null
    if (!response.ok) {
      // The status only: a title or an attendee list must never reach the log.
      this.log.warn('google.failed', { reason: `event:${response.status}` })
      throw new ContractError('unknown', 502)
    }
    const event = parseCreated(await readJson(response))
    if (event === null) {
      this.log.warn('google.failed', { reason: 'event:shape' })
      throw new ContractError('unknown', 502)
    }
    this.log.info('google.ok', { ms: Date.now() - started, cached: false })
    return event
  }

  private async findEvent(accessToken: string, uid: string): Promise<CreatedEvent | null> {
    const url = `${EVENTS_URL}?iCalUID=${encodeURIComponent(uid)}&maxResults=1&singleEvents=false`
    let body: unknown
    try {
      body = await this.getJson(url, accessToken, 'event')
    } catch {
      return null
    }
    const items = (body as { items?: unknown }).items
    if (!Array.isArray(items)) return null
    const first = items[0]
    return first && typeof first === 'object' ? parseCreated(first) : null
  }

  // ---- internals ----------------------------------------------------------

  private configured(): boolean {
    return (
      this.config.googleClientId !== null &&
      this.config.googleClientSecret !== null &&
      this.config.googleRedirectUri !== null
    )
  }

  private requireConfigured(): void {
    if (!this.configured()) throw new ContractError('unknown', 503)
  }

  private requireSession(token: string | null): string {
    const sessionId = this.auth.sessionId(token)
    if (sessionId === null) throw new ContractError('unknown', 401)
    return sessionId
  }

  private rememberAccess(sessionId: string, token: string, expiresIn: unknown): void {
    const seconds = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : 3_600
    this.access.set(sessionId, {
      token,
      expiresAt: Date.now() + seconds * 1000,
    })
  }

  /**
   * A fresh access token from the encrypted refresh token, or null. Concurrent
   * callers share one refresh: Google rotates the refresh token, so two parallel
   * exchanges would hand the loser `invalid_grant` and a false "reconnect".
   */
  private async accessToken(sessionId: string): Promise<string | null> {
    const cached = this.access.get(sessionId)
    if (cached && cached.expiresAt - ACCESS_SKEW_MS > Date.now()) return cached.token

    const pending = this.refreshing.get(sessionId)
    if (pending) return pending

    const refresh = this.refreshAccess(sessionId)
    this.refreshing.set(sessionId, refresh)
    try {
      return await refresh
    } finally {
      // A settled promise must not answer the next hour from the map: a failed
      // refresh would otherwise keep failing without asking Google again.
      this.refreshing.delete(sessionId)
    }
  }

  private async refreshAccess(sessionId: string): Promise<string | null> {
    const row = this.db.getGoogleAuth(sessionId)
    if (row === null) return null
    let refresh: string
    try {
      refresh = decrypt(row.refresh_enc, this.config.encKey, `google:${sessionId}`)
    } catch {
      this.log.warn('google.failed', { reason: 'key' })
      return null
    }

    let body: TokenBody
    try {
      body = await this.postToken(
        new URLSearchParams({
          client_id: this.config.googleClientId ?? '',
          client_secret: this.config.googleClientSecret ?? '',
          refresh_token: refresh,
          grant_type: 'refresh_token',
        }),
      )
    } catch {
      this.log.warn('google.failed', { reason: 'refresh' })
      return null
    }

    if (body.error === 'invalid_grant') {
      // Google revoked the grant: the token is dead, and saying "connected"
      // would only postpone the failure to the first meeting request.
      this.db.deleteGoogleAuth(sessionId)
      this.access.delete(sessionId)
      this.week.delete(sessionId)
      this.needsAuth.add(sessionId)
      this.log.warn('google.failed', { reason: 'invalid_grant' })
      return null
    }
    const accessToken = typeof body.access_token === 'string' ? body.access_token : ''
    if (accessToken.length === 0) {
      this.log.warn('google.failed', { reason: 'refresh' })
      return null
    }
    this.rememberAccess(sessionId, accessToken, body.expires_in)
    // Google may rotate the refresh token; keep the newest ciphertext.
    if (typeof body.refresh_token === 'string' && body.refresh_token.length > 0) {
      this.db.putGoogleAuth({
        session_id: sessionId,
        refresh_enc: encrypt(body.refresh_token, this.config.encKey, `google:${sessionId}`),
        scopes: row.scopes,
        connected_at: row.connected_at,
      })
    }
    return accessToken
  }

  /**
   * The calendars freeBusy and the event list both ask. `primary` is always
   * first and carries no name: the prompt must never learn the account name.
   */
  private async calendars(accessToken: string): Promise<CalendarRef[]> {
    const url = `${CALENDAR_LIST_URL}?maxResults=250&minAccessRole=freeBusyReader`
    const body = await this.getJson(url, accessToken, 'list')
    const items = Array.isArray((body as { items?: unknown }).items)
      ? ((body as { items: Array<{ id?: unknown; summary?: unknown; primary?: unknown }> }).items)
      : []
    const calendars: CalendarRef[] = [{ id: 'primary', name: '' }]
    for (const item of items) {
      // `calendarList` returns primary a second time with the account's own
      // address as `id` and the owner's name as `summary`: polling both would
      // ask the same calendar twice (duplicate intervals, half the slots) and
      // hand the account name to the prompt. The first entry already is it.
      if (item.primary === true) continue
      if (typeof item.id !== 'string' || item.id.length === 0) continue
      if (calendars.some((calendar) => calendar.id === item.id)) continue
      calendars.push({
        id: item.id,
        name: typeof item.summary === 'string' ? item.summary.trim() : '',
      })
    }
    return calendars
  }

  private async postToken(params: URLSearchParams): Promise<TokenBody> {
    let response: Response
    try {
      response = await this.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params,
        signal: timeoutSignal(),
      })
    } catch {
      throw new Error('network')
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new Error('shape')
    }
    const parsed = (body && typeof body === 'object' ? body : {}) as TokenBody
    // The token endpoint uses 400 for invalid_grant too, so the body decides.
    if (response.status >= 500) throw new Error('http')
    return parsed
  }

  private async getJson(url: string, accessToken: string, phase = 'get'): Promise<unknown> {
    const response = await this.fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: timeoutSignal(),
    })
    if (!response.ok) throw new Error(`${phase}:http:${response.status}`)
    try {
      return await response.json()
    } catch {
      throw new Error(`${phase}:shape`)
    }
  }

  private async postJson(
    url: string,
    accessToken: string,
    value: unknown,
    phase = 'post',
  ): Promise<unknown> {
    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(value),
      signal: timeoutSignal(),
    })
    if (!response.ok) throw new Error(`${phase}:http:${response.status}`)
    try {
      return await response.json()
    } catch {
      throw new Error(`${phase}:shape`)
    }
  }

  /** Today 00:00 MSK … +7 days. Moscow is UTC+3 all year. */
  private weekBounds(nowMs: number): { from: number; to: number } {
    const mskDate = new Date(nowMs + MSK_OFFSET_MS).toISOString().slice(0, 10)
    const from = new Date(`${mskDate}T00:00:00+03:00`).getTime()
    return { from, to: from + 7 * 24 * 60 * 60_000 }
  }

  private pruneStates(): void {
    const now = Date.now()
    for (const [state, entry] of this.states) {
      if (entry.expiresAt <= now) this.states.delete(state)
    }
  }
}

/** `freeBusy` response → merged intervals, short ones dropped. */
function mergeBusy(body: unknown): Interval[] {
  const calendars = (body as { calendars?: unknown }).calendars
  // A 200 without `calendars` is not an empty week: it is a shape we do not
  // understand, and reporting it as "free" is exactly the lie the product
  // forbids. Throwing makes `busyWeek` answer `null` instead.
  if (!calendars || typeof calendars !== 'object') throw new Error('shape')
  const answers = Object.values(calendars as Record<string, unknown>)
  // Every request carries at least `primary`, so an empty map is a shape we do
  // not understand, not a free week.
  if (answers.length === 0) throw new Error('shape')
  const spans: Interval[] = []
  for (const value of answers) {
    const { busy, errors } = value as { busy?: unknown; errors?: unknown }
    // A calendar we may not read comes back as `errors` and no `busy`. Skipping
    // it would turn "no rights" into "free", which is the one lie the product
    // forbids; throwing makes the whole week `null` instead.
    if (errors !== undefined && errors !== null) {
      if (!Array.isArray(errors) || errors.length > 0) throw new Error('errors')
    }
    if (!Array.isArray(busy)) continue
    for (const entry of busy) {
      const start = parseMsk((entry as { start?: unknown }).start)
      const end = parseMsk((entry as { end?: unknown }).end)
      if (start === null || end === null) continue
      // A 10-minute gap is noise in a week view.
      if (end - start < MIN_INTERVAL_MS) continue
      spans.push({ from: start, to: end })
    }
  }
  spans.sort((a, b) => a.from - b.from || a.to - b.to)

  const merged: Interval[] = []
  for (const span of spans) {
    const last = merged[merged.length - 1]
    if (last && span.from <= last.to) {
      last.to = Math.max(last.to, span.to)
    } else {
      merged.push({ ...span })
    }
  }
  return merged
}

/**
 * The id that makes a repeated tap harmless: Google refuses a second event with
 * the same `iCalUID` with 409. The window is canonicalised to epoch
 * milliseconds, so `+03:00` and `Z` for the same hour are the same meeting.
 */
function eventUid(chatId: string, messageId: string, fromMs: number): string {
  return createHash('sha256')
    .update(`${chatId}\u0000${messageId}\u0000${String(fromMs)}`, 'utf8')
    .digest('base64url')
}

/** «Встреча · Иван» cut to 100 characters, an ellipsis included in the budget. */
function eventTitle(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  const chars = [...text]
  if (chars.length <= 100) return text
  return `${chars.slice(0, 99).join('').trimEnd()}…`
}

/** The window as Google wants it: Moscow wall time with `+03:00`, all year. */
function mskIso(ms: number): string {
  return `${new Date(ms + MSK_OFFSET_MS).toISOString().slice(0, 19)}+03:00`
}

function parseCreated(value: unknown): CreatedEvent | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { id?: unknown; htmlLink?: unknown }
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  return { id: raw.id, htmlLink: typeof raw.htmlLink === 'string' ? raw.htmlLink : '' }
}

/**
 * One event of a window. All-day events (`start.date`) are skipped: they cover
 * the whole day, and a guessed midnight start would be a fact we do not have.
 * A private event travels as its time only — its title is never sent anywhere.
 */
function parseEvent(value: unknown, calendar: CalendarRef): CalendarEvent | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as {
    summary?: unknown
    start?: { dateTime?: unknown }
    end?: { dateTime?: unknown }
    transparency?: unknown
    status?: unknown
    visibility?: unknown
  }
  if (raw.status === 'cancelled') return null
  if (raw.transparency === 'transparent') return null
  const from = parseEventTime(raw.start)
  const to = parseEventTime(raw.end)
  if (from === null || to === null || to <= from) return null
  const title =
    raw.visibility === 'private' || typeof raw.summary !== 'string'
      ? ''
      : cutEventTitle(raw.summary)
  return { from, to, title, calendar: calendar.name }
}

function parseEventTime(value: { dateTime?: unknown } | undefined): number | null {
  if (!value || typeof value.dateTime !== 'string') return null
  const parsed = Date.parse(value.dateTime)
  return Number.isFinite(parsed) ? parsed : null
}

function cutEventTitle(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  const chars = [...text]
  if (chars.length <= EVENT_TITLE_CHARS) return text
  return `${chars.slice(0, EVENT_TITLE_CHARS - 1).join('').trimEnd()}…`
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function splitScopes(raw: string): string[] {
  return raw
    .split(' ')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0)
}

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(FETCH_TIMEOUT_MS)
}

function doneHtml(): string {
  return `<!doctype html>
<html lang="ru"><meta charset="utf-8">
<title>Teleglass</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>Готово</h1>
<p>Google подключён. Вернитесь в приложение Teleglass на телефоне.</p>
</body></html>`
}

function htmlError(message: string): GoogleCallbackResult {
  return {
    status: 400,
    html: `<!doctype html>
<html lang="ru"><meta charset="utf-8">
<title>Teleglass</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>Не подключено</h1>
<p>${message}</p>
</body></html>`,
  }
}
