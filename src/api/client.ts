import {
  AuthError,
  type Api,
  type AudioFormat,
  type AuthErrorCode,
  type AuthState,
  type CalendarWindow,
  type ChatSummary,
  type CreatedEvent,
  type GoogleStatus,
  type Health,
  type LinkStatus,
  type LlmModels,
  type LlmReply,
  type MessageSummary,
  type PrefetchMode,
  type Transcript,
} from './types'

/**
 * Real backend client. The backend owns Telegram (MTProto through GramJS),
 * the LLM keys and the session; the WebView only sees this API.
 *
 * Endpoints (README.md § API):
 *   GET    /health                 → { backend, llm, checkedAt }
 *   GET    /auth                   → AuthState
 *   POST   /auth/phone   {phone}
 *   POST   /auth/code    {phone, code}
 *   POST   /auth/password{password}
 *   POST   /auth/link              → { step:'link', url, expiresAt }
 *   GET    /auth/link              → { status, url?, expiresAt? } (the link comes while `pending`)
 *   POST   /auth/logout
 *   DELETE /data
 *   GET    /chats                  → ChatSummary[]
 *   GET    /chats/wait?version=<n> → { changed, version } (held until a change)
 *   GET    /chats/:id/messages     → MessageSummary[] (oldest first)
 *   GET    /chats/:id/photo/:messageId → the picture bytes (v0.9.2)
 *   POST   /chats/:id/send         {messageId, text} → { id, at }
 *   POST   /chats/:id/read         {messageId} or {} → 204
 *   POST   /chats/:id/voice        {messageId, audio} → { id, at }
 *   POST   /chats/:id/messages/:messageId/transcribe → { text }
 *   POST   /stt          {audio, format} → { text, durationMs }
 *   PUT    /settings               { lang, quickReply, tone, selectedChats, llmModel }
 *   POST   /llm/key      {apiKey}  → the backend validates and stores the key
 *   POST   /llm/replies  {chatId, messageId} → { summary, replies }
 *   POST   /llm/replies/calendar {chatId, messageId} → { replies }
 *   GET    /llm/models             → { models, current }
 *   GET    /google/status          → { connected, expiresAt, scopes, needsAuth? }
 *   GET    /google/start           → { url } (asked as JSON, opened by the phone)
 *   DELETE /google                 → revoke at Google and forget the token
 *
 * The LLM key travels one way: into the backend. It is never written to
 * localStorage and never comes back through this client.
 *
 * The session token is issued by the backend after a successful login and kept
 * in localStorage. It is a token for our backend only — never a Telegram
 * session, never api_hash.
 */

const TOKEN_KEY = 'teleglass.token'
const TIMEOUT_MS = 10_000
/**
 * A reply must not keep the glasses on SENDING longer than the 8 s the task
 * allows (task-v0.6 §3). The backend answers inside 7.5 s (`SEND_BUDGET_MS`), so
 * OFFLINE is our verdict, not an aborted fetch; a retry reuses `random_id`, so
 * an aborted-but-delivered send does not become a second message.
 */
const SEND_TIMEOUT_MS = 8_000
/**
 * Recognition normally takes 2–3 s; the provider budget now scales with the
 * recording up to 25 s, so the phone waits a little longer than the backend and
 * gets our `502 stt` rather than an aborted fetch.
 */
const STT_TIMEOUT_MS = 27_000
/**
 * A transcript of an incoming voice note includes the Telegram download (8 s),
 * the ffmpeg pass (8 s) and up to 25 s of recognition. The phone waits for the
 * whole chain, so it gets our error instead of an aborted fetch.
 */
const TRANSCRIBE_TIMEOUT_MS = 43_000
/**
 * A voice note spends up to 8 s in ffmpeg and up to 12 s in Telegram
 * (`VOICE_BUDGET_MS`): the phone must outwait both, or it reports a network
 * error for a message that is still on its way.
 */
const VOICE_TIMEOUT_MS = 21_000
/**
 * The feed watch is a hold, not a fetch: the backend keeps the request for up to
 * 25 s (`CHANGE_HOLD_MS`) and the usual 10 s would cut every quiet wait into a
 * network error. Above the hold with room for a slow reply.
 */
const WAIT_TIMEOUT_MS = 30_000
/**
 * v0.8: the first wave waits for the Telegram context, the week's busy cache
 * (first time only) and the 8 s provider budget. v0.9 adds the picture thumbs:
 * they get at most 4 s after the transcript read, so the worst case is
 * 8 + 4 + 8 = 20 s, plus a retry only when the provider answered quickly with
 * an empty body. 22 s leaves that margin without holding the screen on a dead
 * network. The actions are already on screen: a slow request costs only the
 * variants.
 */
const REPLIES_TIMEOUT_MS = 22_000
/**
 * The calendar wave rebuilds the prompt (up to 8 s), reads the week cache (4 s)
 * and gets 6 s from the provider: 18 s, not the 13 this used to be.
 */
const CALENDAR_REPLIES_TIMEOUT_MS = 20_000
/** Google's insert is one request; the glasses must not hang on a dead network. */
const EVENT_TIMEOUT_MS = 10_000
/**
 * The voice window call: the backend allows the model 6 s, so the phone waits a
 * little longer and gets our `null` rather than an aborted fetch.
 */
const WINDOW_TIMEOUT_MS = 10_000
/** A picture: Telegram's download budget is 8 s on the backend (v0.9.2). */
const PHOTO_TIMEOUT_MS = 15_000
/**
 * A request came back 401: the token is dead or the Telegram session is gone.
 * The app listens for this and drops the "connected" flag; the client cannot
 * touch React state.
 */
export const UNAUTHORIZED_EVENT = 'teleglass:unauthorized'
/**
 * `/health` may have changed (a key was just saved in T3). The glasses page
 * needs the new LLM status to choose between a request and "not configured".
 */
export const HEALTH_EVENT = 'teleglass:health'
const ERROR_CODES: readonly AuthErrorCode[] = [
  'wrongCode',
  'expiredCode',
  'tooMany',
  'wrongPassword',
  'badPhone',
  'authRestart',
  'badApiId',
  'network',
  'linkExpired',
  'llm',
  'send',
  'stt',
  'unknown',
]

function token(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function setToken(value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) return
  try {
    window.localStorage.setItem(TOKEN_KEY, value)
  } catch {
    /* the session still works until the WebView is unloaded */
  }
}

function clearToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* nothing to clear */
  }
}

async function request<T>(
  base: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  // A caller's own signal (the held feed watch) has to cancel this request too:
  // the timeout is a separate deadline, not a replacement for it.
  const outer = init.signal
  const onOuterAbort = (): void => controller.abort()
  if (outer) {
    if (outer.aborted) controller.abort()
    else outer.addEventListener('abort', onOuterAbort, { once: true })
  }
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  const auth = token()
  if (auth) headers.set('Authorization', `Bearer ${auth}`)

  let status = 0
  let ok = false
  let body: unknown = null
  try {
    let response: Response
    try {
      response = await fetch(`${base}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
        credentials: 'omit',
      })
    } catch {
      throw new AuthError('network')
    }

    status = response.status
    ok = response.ok
    if (status === 401) {
      clearToken()
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    }

    // The body is part of the answer: a server that sends headers and then
    // stalls must hit the same deadline, otherwise SENDING and HEARD hang
    // forever and both background-transcript slots stay taken.
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (body === null && controller.signal.aborted) throw new AuthError('network')
  } finally {
    window.clearTimeout(timer)
    outer?.removeEventListener('abort', onOuterAbort)
  }

  if (!ok) {
    const raw =
      body && typeof body === 'object' && 'error' in body
        ? (body as { error?: unknown }).error
        : undefined
    const code = ERROR_CODES.find((c) => c === raw) ?? 'unknown'
    throw new AuthError(code, undefined, status)
  }

  return body as T
}

function isStep(value: unknown): value is AuthState['step'] {
  return (
    value === 'idle' ||
    value === 'code' ||
    value === 'password' ||
    value === 'link' ||
    value === 'connected'
  )
}

/** The backend answers `{ step, ... }`; anything else is an idle session. */
function asAuthState(body: unknown): AuthState {
  if (!body || typeof body !== 'object') return { step: 'idle' }
  const raw = body as Record<string, unknown>
  setToken(raw.token)
  const step = raw.step
  if (!isStep(step)) return { step: 'idle' }
  if (step === 'code') {
    return {
      step,
      phone: typeof raw.phone === 'string' ? raw.phone : '',
      resendAt: typeof raw.resendAt === 'number' ? raw.resendAt : 0,
    }
  }
  if (step === 'password') {
    return { step, phone: typeof raw.phone === 'string' ? raw.phone : '' }
  }
  if (step === 'link') {
    return {
      step,
      url: typeof raw.url === 'string' ? raw.url : '',
      expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : 0,
    }
  }
  return { step }
}

function asLevel(value: unknown): Health['backend'] {
  return value === 'ok' || value === 'off' || value === 'error' ? value : 'error'
}

/** Any value the backend did not store as a mode is `normal` (contract). */
function asPrefetchMode(value: unknown): PrefetchMode {
  return value === 'off' || value === 'full' ? value : 'normal'
}

export function createRealApi(base: string): Api {
  return {
    demo: false,

    async health(): Promise<Health> {
      const h = await request<Record<string, unknown>>(base, '/health')
      return {
        backend: asLevel(h.backend),
        llm: asLevel(h.llm),
        checkedAt: typeof h.checkedAt === 'string' ? h.checkedAt : new Date().toISOString(),
      }
    },

    async auth(): Promise<AuthState> {
      // No swallow-on-error: `{step:'idle'}` is a definite answer only when the
      // backend really said so. A network error, a 500 or a wrong route is
      // reported as a failure, and the caller keeps the saved link.
      return asAuthState(await request(base, '/auth'))
    },

    async sendCode(phone) {
      return asAuthState(
        await request(base, '/auth/phone', { method: 'POST', body: JSON.stringify({ phone }) }),
      )
    },

    async verifyCode(phone, code) {
      return asAuthState(
        await request(base, '/auth/code', {
          method: 'POST',
          body: JSON.stringify({ phone, code }),
        }),
      )
    },

    async verifyPassword(password) {
      return asAuthState(
        await request(base, '/auth/password', {
          method: 'POST',
          body: JSON.stringify({ password }),
        }),
      )
    },

    async startLink() {
      const state = asAuthState(await request(base, '/auth/link', { method: 'POST' }))
      if (state.step !== 'link') throw new AuthError('unknown')
      return state
    },

    async linkState(): Promise<LinkStatus> {
      const body = await request<Record<string, unknown>>(base, '/auth/link')
      // Confirming the link happens outside our WebView, so the backend hands
      // the bearer token back on the poll that sees the confirmation. It is a
      // token for our backend only, never a Telegram session.
      setToken(body.token)
      if (body.status === 'connected') return { status: 'connected' }
      if (body.status === 'expired') return { status: 'expired' }
      // While pending the backend also sends the link it just issued: the first
      // one from `startLink` is dead after ~30 s, so the screen has to take this.
      if (typeof body.url === 'string' && typeof body.expiresAt === 'string') {
        return { status: 'pending', url: body.url, expiresAt: body.expiresAt }
      }
      return { status: 'pending' }
    },

    async logout() {
      await request(base, '/auth/logout', { method: 'POST' })
      clearToken()
    },

    async deleteAll() {
      await request(base, '/data', { method: 'DELETE' })
      clearToken()
    },

    async chats(): Promise<ChatSummary[]> {
      const rows = await request<unknown>(base, '/chats')
      if (!Array.isArray(rows)) return []
      return rows.flatMap((row) => {
        if (!row || typeof row !== 'object') return []
        const r = row as Record<string, unknown>
        if (typeof r.id !== 'string' || typeof r.title !== 'string') return []
        return [
          {
            id: r.id,
            title: r.title,
            preview: typeof r.preview === 'string' ? r.preview : '',
            ...(typeof r.unread === 'number' ? { unread: Math.max(0, r.unread) } : {}),
          },
        ]
      })
    },

    /**
     * The feed watch: held by the backend until Telegram reports a change, so a
     * message reaches the glasses without a foreground or a timer. The body is
     * two fields; the list itself is still `chats()`.
     */
    async waitForChange(
      version: number,
      signal?: AbortSignal,
    ): Promise<{ changed: boolean; version: number }> {
      const body = await request<unknown>(
        base,
        `/chats/wait?version=${String(Math.floor(version))}`,
        signal ? { signal } : {},
        WAIT_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      // The counter is the loop's cursor: a body without it would leave the
      // caller sending a stale value forever, so fall back to its own.
      const next =
        typeof raw.version === 'number' && raw.version >= 0 ? Math.floor(raw.version) : version
      return { changed: raw.changed === true, version: next }
    },

    async messages(chatId: string): Promise<MessageSummary[]> {
      const rows = await request<unknown>(
        base,
        `/chats/${encodeURIComponent(chatId)}/messages`,
      )
      if (!Array.isArray(rows)) return []
      return rows.flatMap((row) => {
        if (!row || typeof row !== 'object') return []
        const r = row as Record<string, unknown>
        if (typeof r.id !== 'string' || typeof r.at !== 'string') return []
        return [
          {
            id: r.id,
            at: r.at,
            text: typeof r.text === 'string' ? r.text : '',
            out: r.out === true,
            ...(r.media === true ? { media: true } : {}),
            // Without this flag the page never asks for the transcript and the
            // voice note stays the word "Voice message" (v0.7 §8).
            ...(r.voice === true ? { voice: true } : {}),
            // A picture is openable: the hold asks for the bytes (v0.9.2).
            ...(r.photo === true ? { photo: true } : {}),
            ...(r.sticker === true ? { sticker: true } : {}),
          },
        ]
      })
    },

    async sendReply(chatId: string, messageId: string, text: string) {
      const body = await request<unknown>(
        base,
        `/chats/${encodeURIComponent(chatId)}/send`,
        { method: 'POST', body: JSON.stringify({ messageId, text }) },
        SEND_TIMEOUT_MS,
      )
      return asSent(body, 'send')
    },

    async transcribe(audio: string, format: AudioFormat): Promise<Transcript> {
      const body = await request<unknown>(
        base,
        '/stt',
        { method: 'POST', body: JSON.stringify({ audio, format }) },
        STT_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      if (typeof raw.text !== 'string') throw new AuthError('stt')
      return {
        text: raw.text,
        durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0,
      }
    },

    async sendVoice(chatId: string, messageId: string, audio: string) {
      const body = await request<unknown>(
        base,
        `/chats/${encodeURIComponent(chatId)}/voice`,
        { method: 'POST', body: JSON.stringify({ messageId, audio }) },
        VOICE_TIMEOUT_MS,
      )
      return asSent(body, 'send')
    },

    async transcribeMessage(chatId: string, messageId: string) {
      const body = await request<unknown>(
        base,
        `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/transcribe`,
        { method: 'POST' },
        TRANSCRIBE_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      if (typeof raw.text !== 'string' || raw.text.length === 0) throw new AuthError('stt')
      return { text: raw.text }
    },

    /**
     * The picture of a message as the backend got it from Telegram. Its own
     * `fetch`: the shared `request` parses JSON, and this body is bytes.
     */
    async photo(chatId: string, messageId: string): Promise<Blob> {
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), PHOTO_TIMEOUT_MS)
      const headers = new Headers({ Accept: 'image/*' })
      const auth = token()
      if (auth) headers.set('Authorization', `Bearer ${auth}`)
      try {
        let response: Response
        try {
          response = await fetch(
            `${base}/chats/${encodeURIComponent(chatId)}/photo/${encodeURIComponent(messageId)}`,
            { headers, signal: controller.signal, credentials: 'omit' },
          )
        } catch {
          throw new AuthError('network')
        }
        if (response.status === 401) {
          clearToken()
          window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
        }
        if (!response.ok) throw new AuthError('unknown', undefined, response.status)
        return await response.blob()
      } finally {
        window.clearTimeout(timer)
      }
    },

    async markRead(chatId: string, messageId: string) {
      await request(
        base,
        `/chats/${encodeURIComponent(chatId)}/read`,
        { method: 'POST', body: JSON.stringify({ messageId }) },
      )
    },

    async markChatRead(chatId: string) {
      await request(base, `/chats/${encodeURIComponent(chatId)}/read`, {
        method: 'POST',
        body: '{}',
      })
    },

    async putSettings(payload) {
      const body = await request<unknown>(base, '/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      })
      // The backend echoes what it stored (an unknown mode lands as `normal`).
      // The phone keeps its own value; the echo is the contract for a client
      // that wants to know whether it was normalised.
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      return { prefetch: asPrefetchMode(raw.prefetch), media: raw.media === true }
    },

    async setLlmKey(apiKey) {
      await request(base, '/llm/key', { method: 'POST', body: JSON.stringify({ apiKey }) })
    },

    async replies(chatId, messageId) {
      const body = await request<unknown>(
        base,
        '/llm/replies',
        { method: 'POST', body: JSON.stringify({ chatId, messageId }) },
        REPLIES_TIMEOUT_MS,
      )
      return asReply(body)
    },

    async calendarReplies(chatId, messageId) {
      const body = await request<unknown>(
        base,
        '/llm/replies/calendar',
        { method: 'POST', body: JSON.stringify({ chatId, messageId }) },
        CALENDAR_REPLIES_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const rows = Array.isArray(raw.replies) ? raw.replies : []
      const replies: string[] = []
      for (const item of rows) {
        if (typeof item === 'string' && item.trim().length > 0) replies.push(item)
      }
      return { replies: replies.slice(0, 1) }
    },

    async window(chatId, messageId, text) {
      const body = await request<unknown>(
        base,
        '/llm/window',
        { method: 'POST', body: JSON.stringify({ chatId, messageId, text }) },
        WINDOW_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
      if (!raw || typeof raw.from !== 'string' || typeof raw.to !== 'string') return null
      return { from: raw.from, to: raw.to }
    },

    async llmModels(): Promise<LlmModels> {
      const body = await request<unknown>(base, '/llm/models')
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const models = Array.isArray(raw.models)
        ? raw.models.flatMap((item) => {
            if (!item || typeof item !== 'object') return []
            const model = item as Record<string, unknown>
            if (typeof model.id !== 'string' || model.id.length === 0) return []
            return [
              {
                id: model.id,
                label: typeof model.label === 'string' ? model.label : model.id,
                // An older backend does not send the field: "does not see" is
                // the safe answer, the switch stays grey instead of promising
                // pictures the server would never attach.
                vision: model.vision === true,
              },
            ]
          })
        : []
      return { models, current: typeof raw.current === 'string' ? raw.current : '' }
    },

    // ---- Google Calendar (T3) -------------------------------------------

    async googleStatus(): Promise<GoogleStatus> {
      const body = await request<unknown>(base, '/google/status')
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const scopes = Array.isArray(raw.scopes)
        ? raw.scopes.filter((scope): scope is string => typeof scope === 'string')
        : []
      return {
        connected: raw.connected === true,
        expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
        scopes,
        ...(raw.needsAuth === true ? { needsAuth: true } : {}),
      }
    },

    async googleStart(): Promise<{ url: string }> {
      // `request` sends `Accept: application/json`, so the backend answers the
      // URL as JSON instead of redirecting a browser tab we cannot give a bearer.
      const body = await request<unknown>(base, '/google/start')
      const url =
        body && typeof body === 'object' ? (body as Record<string, unknown>).url : undefined
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new AuthError('unknown')
      return { url }
    },

    async googleDisconnect(): Promise<void> {
      await request(base, '/google', { method: 'DELETE' })
    },

    async createEvent(input): Promise<CreatedEvent> {
      const body = await request<unknown>(
        base,
        '/google/event',
        { method: 'POST', body: JSON.stringify(input) },
        EVENT_TIMEOUT_MS,
      )
      const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      if (typeof raw.id !== 'string' || raw.id.length === 0) throw new AuthError('unknown')
      return {
        id: raw.id,
        htmlLink: typeof raw.htmlLink === 'string' ? raw.htmlLink : '',
      }
    },
  }
}

/**
 * `{ id, at }` from a send (text or voice). A body without both fields is a
 * failed send: the glasses must not show a receipt that does not exist.
 */
function asSent(body: unknown, code: AuthErrorCode): { id: string; at: string } {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  if (typeof raw.id !== 'string' || typeof raw.at !== 'string') throw new AuthError(code)
  return { id: raw.id, at: raw.at }
}

/**
 * One or two non-empty options plus the calendar claim. A server-generated
 * contract error is an `llm` failure; the screen keeps its actions and shows
 * no variants.
 */
function asReply(body: unknown): LlmReply {
  if (!body || typeof body !== 'object') throw new AuthError('llm')
  const raw = body as Record<string, unknown>
  if (typeof raw.summary !== 'string') throw new AuthError('llm')
  if (!Array.isArray(raw.replies) || raw.replies.length < 1 || raw.replies.length > 2) {
    throw new AuthError('llm')
  }
  const replies: string[] = []
  for (const item of raw.replies) {
    if (typeof item !== 'string' || item.trim().length === 0) throw new AuthError('llm')
    replies.push(item)
  }
  return { summary: raw.summary, replies, calendar: asCalendar(raw.calendar) }
}

function asCalendar(value: unknown): CalendarWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const from = (value as Record<string, unknown>).from
  const to = (value as Record<string, unknown>).to
  if (typeof from !== 'string' || typeof to !== 'string') return null
  return { from, to }
}
