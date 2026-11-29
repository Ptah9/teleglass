/**
 * HTTP layer. It knows nothing about Telegram: every route calls `AuthService`.
 *
 * In: method, path, headers, raw body. Out: status, headers, body.
 * The shape of a failure is always `{ "error": "<one of the seven codes>" }`.
 *
 * `/api` is accepted as an optional prefix because the WebView's default base is
 * `/api` (same origin); the routes themselves are the ones from the contract.
 */

import {
  ContractError,
  asPrefetchMode,
  type AuthErrorCode,
  type SettingsPayload,
} from '../contract.js'
import type { Logger } from '../log.js'
import { errorTag } from '../log.js'
import type { GoogleApi } from '../google/service.js'
import type { LlmApi } from '../llm/service.js'
import type { AuthService } from '../service.js'
import type { SttApi } from '../stt/service.js'
import type { VoiceApi } from '../voice/service.js'

export interface HandlerDeps {
  auth: AuthService
  llm: LlmApi
  stt: SttApi
  voice: VoiceApi
  google: GoogleApi
  log: Logger
  corsOrigins: string[]
}

export interface IncomingRequest {
  method: string
  path: string
  headers: Record<string, string | string[] | undefined>
  body: string
  /**
   * Gone when the client hangs up. Only the held routes use it today: a wait
   * released by the socket is what keeps a departed WebView from owning the
   * session's single waiting slot until its timer fires.
   */
  signal?: AbortSignal
}

export interface OutgoingResponse {
  status: number
  headers: Record<string, string>
  /** A picture is bytes, everything else is text (v0.9.2). */
  body: string | Buffer
}

const ALLOW_METHODS = 'GET, POST, PUT, DELETE, OPTIONS'
const ALLOW_HEADERS = 'Authorization, Content-Type, Accept'

export async function handle(
  deps: HandlerDeps,
  request: IncomingRequest,
): Promise<OutgoingResponse> {
  const started = Date.now()
  const method = request.method.toUpperCase()
  const path = routePath(request.path)
  const cors = corsHeaders(deps.corsOrigins, header(request, 'origin'))

  if (method === 'OPTIONS') {
    return {
      status: 204,
      headers: {
        ...cors,
        'Access-Control-Allow-Methods': ALLOW_METHODS,
        'Access-Control-Allow-Headers': ALLOW_HEADERS,
        'Access-Control-Max-Age': '600',
      },
      body: '',
    }
  }

  let response: OutgoingResponse
  try {
    response = await dispatch(deps, request, method, path)
  } catch (err) {
    response = failure(deps, err)
  }

  deps.log.info('http', { method, path, status: response.status, ms: Date.now() - started })
  return { ...response, headers: { ...cors, ...response.headers } }
}

async function dispatch(
  deps: HandlerDeps,
  request: IncomingRequest,
  method: string,
  path: string,
): Promise<OutgoingResponse> {
  const token = bearer(request)
  const route = `${method} ${path}`

  if (method === 'GET') {
    // The Google grant. `callback` is a browser route: the one-time `state` is
    // its only credential. `start` needs the session to create that state, and
    // a browser tab cannot carry our bearer header — so the WebView asks for the
    // URL as JSON (it sets Accept: application/json) and opens it itself; a
    // direct navigation still gets the 302 the contract promises.
    if (path === '/google/start') {
      const url = deps.google.start(token).url
      return wantsJson(request) ? json(200, { url }) : redirect(url)
    }
    if (path === '/google/callback') {
      const result = await deps.google.callback(queryOf(request.path))
      return html(result.status, result.html)
    }
    if (path === '/google/status') return json(200, deps.google.status(token))
    if (path === '/google/freebusy') {
      const query = queryOf(request.path)
      return json(
        200,
        await deps.google.freeBusy(token, query.get('from'), query.get('to')),
      )
    }

    // The picture of one message, bytes as they came from Telegram (v0.9.2).
    // `mediaOf` is the only judge: it refuses a spoiler, a view-once photo and
    // anything that is not a picture, before a byte is downloaded.
    const photo = photoPath(path)
    if (photo !== null) {
      if (!token) throw new ContractError('unknown', 401)
      const image = await deps.auth.mediaOf(token, photo.chatId, photo.messageId)
      return binary(image.mime, image.bytes)
    }

    const chatId = messagesPath(path)
    if (chatId !== null) return json(200, await deps.auth.messages(token, chatId))

    // The feed waits here instead of asking on a timer. The hold is inside the
    // service (25 s), so this route returns a body, not an event stream. The
    // signal is the socket: a closed tab releases the hold at once (T8.1).
    if (path === '/chats/wait') {
      if (!token) throw new ContractError('unknown', 401)
      return json(
        200,
        await deps.auth.waitForChange(token, versionOf(request.path), request.signal),
      )
    }
  }

  if (method === 'DELETE' && path === '/google') {
    await deps.google.disconnect(token)
    return json(200, { ok: true })
  }
  if (method === 'POST') {
    const action = chatActionPath(path)
    if (action !== null) {
      // The contract says "no session — 401": without credentials the body is
      // not the first thing to judge.
      if (!token) throw new ContractError('unknown', 401)
      if (action.action === 'send') {
        const body = parseJson(request.body)
        const messageId = requireString(body, 'messageId')
        // A number that long cannot exist in any dialog: the same answer as a
        // foreign id, not a shape error.
        if (messageId.length > 32) throw new ContractError('unknown', 404)
        const text = requireText(body, 'text')
        return json(200, await deps.auth.sendReply(token, action.chatId, messageId, text))
      }
      if (action.action === 'voice') {
        const body = parseJson(request.body)
        const messageId = requireString(body, 'messageId')
        if (messageId.length > 32) throw new ContractError('unknown', 404)
        const audio = requireLongString(body, 'audio')
        return json(200, await deps.voice.send(token, action.chatId, messageId, audio))
      }
      const body = parseJson(request.body)
      if ('messageId' in body) {
        // A present but non-string id is a client bug, not "the whole chat".
        await deps.auth.markRead(token, action.chatId, requireString(body, 'messageId'))
      } else {
        await deps.auth.markChatRead(token, action.chatId)
      }
      return noContent()
    }

    const transcript = transcribePath(path)
    if (transcript !== null) {
      if (!token) throw new ContractError('unknown', 401)
      return json(
        200,
        await deps.stt.transcribeMessage(token, transcript.chatId, transcript.messageId),
      )
    }
  }

  switch (route) {
    case 'GET /health': {
      const health = await deps.auth.health()
      // The LLM status is the LLM's own: a key in the database is not proof
      // that the provider answers (and `.env` may hold the key instead).
      return json(200, { ...health, llm: deps.llm.status() })
    }

    case 'GET /auth':
      return json(200, await deps.auth.state(token))

    case 'POST /auth/phone': {
      const body = parseJson(request.body)
      const phone = requireString(body, 'phone')
      return json(200, await deps.auth.sendCode(phone))
    }

    case 'POST /auth/code': {
      const body = parseJson(request.body)
      const phone = requireString(body, 'phone')
      const code = requireString(body, 'code')
      return json(200, await deps.auth.verifyCode(phone, code))
    }

    case 'POST /auth/password': {
      const body = parseJson(request.body)
      const password = requireString(body, 'password')
      return json(200, await deps.auth.verifyPassword(password))
    }

    case 'POST /auth/link':
      return json(200, await deps.auth.startLink())

    case 'GET /auth/link':
      return json(200, await deps.auth.linkState(token))

    case 'POST /auth/logout':
      await deps.auth.logout(token)
      return json(200, { ok: true })

    case 'DELETE /data':
      await deps.auth.deleteAll(token)
      return json(200, { ok: true })

    case 'GET /chats':
      return json(200, await deps.auth.chats(token))

    case 'PUT /settings': {
      const body = parseJson(request.body)
      const payload = readSettings(body)
      await deps.auth.putSettings(token, payload)
      // The answer echoes the mode the backend will actually use: an unknown
      // value (an older phone that does not send the field at all) lands as
      // `normal`, and the phone can tell that it was normalised.
      return json(200, { ok: true, prefetch: payload.prefetch, media: payload.media })
    }

    case 'POST /llm/key': {
      const body = parseJson(request.body)
      const apiKey = requireString(body, 'apiKey')
      await deps.auth.setLlmKey(token, apiKey)
      return json(200, { ok: true })
    }

    case 'POST /stt': {
      if (!token) throw new ContractError('unknown', 401)
      const body = parseJson(request.body)
      const audio = requireLongString(body, 'audio')
      const format = requireString(body, 'format')
      return json(200, await deps.stt.transcribe(token, audio, format))
    }

    case 'GET /llm/models': {
      // The list is not free any more: an empty `LLM_MODELS` makes the backend
      // call the provider with our key, so an unauthenticated request must not
      // be able to spend that call (v0.9.1).
      if (!token) throw new ContractError('unknown', 401)
      return json(200, await deps.llm.models(token))
    }

    case 'POST /llm/replies': {
      const body = parseJson(request.body)
      const chatId = requireString(body, 'chatId')
      const messageId = requireString(body, 'messageId')
      if (chatId.length > 96 || messageId.length > 32) throw new ContractError('unknown')
      return json(200, await deps.llm.replies(token, chatId, messageId))
    }

    case 'POST /llm/replies/calendar': {
      const body = parseJson(request.body)
      const chatId = requireString(body, 'chatId')
      const messageId = requireString(body, 'messageId')
      if (chatId.length > 96 || messageId.length > 32) throw new ContractError('unknown')
      return json(200, await deps.llm.calendarReplies(token, chatId, messageId))
    }

    case 'POST /llm/window': {
      // The wearer's own words, recognized by whisper: the route answers the
      // window or `null`, never an error the glasses would have to show.
      if (!token) throw new ContractError('unknown', 401)
      const body = parseJson(request.body)
      const chatId = requireString(body, 'chatId')
      const messageId = requireString(body, 'messageId')
      if (chatId.length > 96 || messageId.length > 32) throw new ContractError('unknown')
      const text = requireText(body, 'text')
      return json(200, await deps.llm.window(token, chatId, messageId, text))
    }

    case 'POST /google/event': {
      // The window comes from the first LLM answer, not from the option text:
      // a missing or unparseable `from`/`to` is a client bug (400), never a
      // "today at some time" guess.
      const body = parseJson(request.body)
      const chatId = requireString(body, 'chatId')
      const messageId = requireString(body, 'messageId')
      if (chatId.length > 96 || messageId.length > 32) throw new ContractError('unknown')
      return json(
        200,
        await deps.google.createEvent(token, {
          chatId,
          messageId,
          title: requireString(body, 'title'),
          from: requireString(body, 'from'),
          to: requireString(body, 'to'),
        }),
      )
    }

    default:
      return json(404, { error: 'unknown' satisfies AuthErrorCode })
  }
}

function failure(deps: HandlerDeps, err: unknown): OutgoingResponse {
  if (err instanceof ContractError) {
    return json(err.status, { error: err.code })
  }
  deps.log.error('http.failed', { rpc: errorTag(err) })
  return json(500, { error: 'unknown' satisfies AuthErrorCode })
}

function json(status: number, value: unknown): OutgoingResponse {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify(value),
  }
}

/**
 * `GET /chats/<id>/photo/<messageId>`: the picture itself. `private` because a
 * chat photo is the person's, and an hour is the length of one look at it.
 */
function binary(mime: string, bytes: Buffer): OutgoingResponse {
  return {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
    body: bytes,
  }
}

/** 204: the read mark has no body, and the client does not need one. */
function noContent(): OutgoingResponse {
  return {
    status: 204,
    headers: { 'Cache-Control': 'no-store' },
    body: '',
  }
}

/** `/google/start`: the browser leaves our origin, so no JSON body. */
function redirect(location: string): OutgoingResponse {
  return {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store' },
    body: '',
  }
}

/** `/google/callback`: a page for the person, not for the app. */
function html(status: number, body: string): OutgoingResponse {
  return {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body,
  }
}

/** The routes with a query: the Google OAuth pair and the feed's `version`. */
function queryOf(raw: string): URLSearchParams {
  const index = raw.indexOf('?')
  return new URLSearchParams(index < 0 ? '' : raw.slice(index + 1))
}

/**
 * `GET /chats/wait?version=<n>`: the counter the phone has seen. A missing or
 * unreadable value is the start of the count, which only makes the first answer
 * earlier — never a `400` that would stop the feed from watching.
 */
function versionOf(raw: string): number {
  const value = queryOf(raw).get('version')
  if (value === null) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function routePath(raw: string): string {
  let path = raw.split('?')[0] ?? '/'
  if (path === '/api' || path.startsWith('/api/')) path = path.slice(4)
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return path.length > 0 ? path : '/'
}

/**
 * `/chats/<id>/messages` — the only route with a parameter. The id travels
 * percent-encoded (`user%3A123`) because the client builds it with
 * `encodeURIComponent`, so it is decoded here.
 */
function messagesPath(path: string): string | null {
  const match = /^\/chats\/([^/]+)\/messages$/.exec(path)
  if (!match?.[1]) return null
  try {
    const chatId = decodeURIComponent(match[1])
    return chatId.length > 0 && chatId.length <= 96 ? chatId : null
  } catch {
    return null
  }
}

/**
 * `/chats/<id>/send`, `/read` and `/voice` — the POST routes that carry a chat
 * id. Percent-encoded for the same reason as `messagesPath`.
 */
function chatActionPath(
  path: string,
): { chatId: string; action: 'send' | 'read' | 'voice' } | null {
  const match = /^\/chats\/([^/]+)\/(send|read|voice)$/.exec(path)
  if (!match?.[1] || !match[2]) return null
  try {
    const chatId = decodeURIComponent(match[1])
    if (chatId.length === 0 || chatId.length > 96) return null
    const action = match[2] === 'send' ? 'send' : match[2] === 'voice' ? 'voice' : 'read'
    return { chatId, action }
  } catch {
    return null
  }
}

/**
 * `/chats/<id>/photo/<messageId>` — the picture route (v0.9.2). Percent-encoded
 * for the same reason as `messagesPath`.
 */
function photoPath(path: string): { chatId: string; messageId: string } | null {
  const match = /^\/chats\/([^/]+)\/photo\/([^/]+)$/.exec(path)
  if (!match?.[1] || !match[2]) return null
  try {
    const chatId = decodeURIComponent(match[1])
    const messageId = decodeURIComponent(match[2])
    if (chatId.length === 0 || chatId.length > 96) return null
    if (messageId.length === 0 || messageId.length > 32) return null
    return { chatId, messageId }
  } catch {
    return null
  }
}

/** `/chats/<id>/messages/<messageId>/transcribe`. */
function transcribePath(path: string): { chatId: string; messageId: string } | null {
  const match = /^\/chats\/([^/]+)\/messages\/([^/]+)\/transcribe$/.exec(path)
  if (!match?.[1] || !match[2]) return null
  try {
    const chatId = decodeURIComponent(match[1])
    const messageId = decodeURIComponent(match[2])
    if (chatId.length === 0 || chatId.length > 96) return null
    if (messageId.length === 0 || messageId.length > 32) return null
    return { chatId, messageId }
  } catch {
    return null
  }
}

function header(request: IncomingRequest, name: string): string | null {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()]
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function bearer(request: IncomingRequest): string | null {
  const raw = header(request, 'authorization')
  if (!raw) return null
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim())
  return match?.[1] ?? null
}

/** The WebView always sends `Accept: application/json`; a browser tab does not. */
function wantsJson(request: IncomingRequest): boolean {
  return (header(request, 'accept') ?? '').includes('application/json')
}

function corsHeaders(origins: string[], origin: string | null): Record<string, string> {
  if (!origin || !origins.includes(origin)) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
  }
}

function parseJson(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ContractError('unknown')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('unknown')
  }
  return value as Record<string, unknown>
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new ContractError('unknown')
  }
  return value
}

/**
 * An audio body is not a setting: the 120 s cap is ~3.8 MB of PCM, ~5.1 MB of
 * base64. The HTTP server caps the whole request above that.
 */
const MAX_AUDIO_FIELD = 5_300_000

function requireLongString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_AUDIO_FIELD) {
    throw new ContractError('unknown', 400)
  }
  return value
}

/**
 * A reply body: up to Telegram's 4096 characters, and a blank one is a client
 * bug (`400`), not a message to send.
 */
function requireText(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  // Limits apply to what would actually be sent: the text is trimmed by the
  // service, so 5000 characters of padding around a short line are legal.
  const clean = typeof value === 'string' ? value.trim() : ''
  if (clean.length === 0 || clean.length > 4096) throw new ContractError('unknown', 400)
  return clean
}

function readSettings(body: Record<string, unknown>): SettingsPayload {
  const lang = requireString(body, 'lang')
  const quickReply = requireString(body, 'quickReply')
  const tone = requireString(body, 'tone')
  const llmModel = requireString(body, 'llmModel')
  // Not a string value the screen offers: `normal` is the safe default, and a
  // missing field is exactly what an older phone sends (task v0.8.5 §4).
  const prefetch = asPrefetchMode(body.prefetch)
  // Only a literal `true` turns pictures on: a missing field is an old phone,
  // and a hand-written `"false"` string must not mean "on".
  const media = body.media === true

  if (lang.length > 8 || quickReply.length > 200 || tone.length > 40 || llmModel.length > 64) {
    throw new ContractError('unknown')
  }

  const selectedChats = body.selectedChats
  if (selectedChats === null) {
    return { lang, quickReply, tone, selectedChats: null, llmModel, prefetch, media }
  }
  if (!Array.isArray(selectedChats) || selectedChats.length > 200) {
    throw new ContractError('unknown')
  }
  const chats: string[] = []
  for (const id of selectedChats) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
      throw new ContractError('unknown')
    }
    chats.push(id)
  }
  return { lang, quickReply, tone, selectedChats: chats, llmModel, prefetch, media }
}
