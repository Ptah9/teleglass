/**
 * The wire contract. It mirrors `app/src/api/types.ts` (owned by the WebView)
 * field for field; the backend never adds a field the phone would have to know
 * about, and never invents a new error code.
 *
 * Keep this file types-only apart from `ContractError`: it is the one place the
 * HTTP layer and the Telegram layer agree on shapes.
 */

export type AuthStep = 'idle' | 'code' | 'password' | 'link' | 'connected'

export type AuthErrorCode =
  | 'wrongCode'
  | 'expiredCode'
  | 'tooMany'
  | 'wrongPassword'
  /** Telegram refused the number itself, not the code: say so, do not blame the network. */
  | 'badPhone'
  /** The half-finished login is gone on Telegram's side; the human starts over. */
  | 'authRestart'
  /** `api_id`/`api_hash` in the backend config are wrong: a deployment problem. */
  | 'badApiId'
  | 'network'
  | 'linkExpired'
  | 'llm'
  | 'send'
  | 'stt'
  | 'unknown'

/** `types.ts` `AuthState`. `token` travels only when a login just completed. */
export type AuthState =
  | { step: 'idle' }
  | { step: 'code'; phone: string; resendAt: number }
  | { step: 'password'; phone: string }
  | { step: 'link'; url: string; expiresAt: number }
  | { step: 'connected'; token?: string }

export interface Health {
  backend: 'ok' | 'off' | 'error' | 'demo'
  llm: 'ok' | 'off' | 'error' | 'demo'
  /** ISO timestamp of the check. */
  checkedAt: string
}

export interface ChatSummary {
  id: string
  title: string
  preview: string
  /** Unread messages in the dialog. Additive: older clients ignore it. */
  unread: number
}

/**
 * One message for the glasses. `text` keeps the author's line breaks (the FULL
 * TEXT screen scrolls it) and media becomes a word (`Photo`, `Voice message`) —
 * the row preview, not this field, is flattened to one line.
 */
export interface MessageSummary {
  id: string
  /** ISO datetime; the page formats it per language in `view/stamp.ts`. */
  at: string
  text: string
  /** Sent by this account. The glasses only show incoming unread messages. */
  out: boolean
  /**
   * `text` is a media word (`Photo`, `Voice message`), not the author's text.
   * The LLM language rule needs it: a media word is not a language.
   */
  media?: boolean
  /**
   * A Telegram voice note (an audio file marked `voice`, not any audio). The
   * page asks for its transcript when the message is opened (v0.7 §5).
   */
  voice?: boolean
  /** The message carries a photograph (v0.9: the model may see it). */
  photo?: boolean
  /** The message is a static sticker — a picture, not an animation (v0.9). */
  sticker?: boolean
  /** The picture is behind a spoiler: the model is never shown it (v0.9). */
  spoiler?: boolean
  /** A view-once picture (`ttl_seconds`): also never shown to the model (v0.9). */
  once?: boolean
}

/** The window the model asks about when a reply depends on the calendar. */
export interface CalendarWindow {
  from: string
  to: string
}

/** What the LLM returns for one message (v0.5, calendar-aware in v0.8). */
export interface LlmReply {
  /** ≤ 90 chars, word boundary; empty for a message that fits the CHAT body. */
  summary: string
  /** One or two options, each ≤ 120 chars, no numbering. */
  replies: string[]
  /** Non-empty only when the conversation asks about time or a meeting. */
  calendar: CalendarWindow | null
}

/** The calendar-aware wave: zero or one more option on top of the first two. */
export interface CalendarReplies {
  replies: string[]
}

/** One busy interval from `freeBusy`, ISO with an offset. */
export interface BusyInterval {
  from: string
  to: string
}

/** T3's Google block. Never carries a token. */
export interface GoogleStatus {
  connected: boolean
  /** ISO of the refresh-token expiry (7 days while the app is in Testing). */
  expiresAt: string | null
  scopes: string[]
  /** The grant was revoked by Google: the phone must connect again. */
  needsAuth?: boolean
}

/** What `/google/event` answers: the glasses show only the day and time. */
export interface CreatedEvent {
  id: string
  htmlLink: string
}

export interface LlmModelInfo {
  id: string
  label: string
  /** The model accepts images (Vision). Additive: an old screen ignores it. */
  vision: boolean
}

export interface LlmModels {
  models: LlmModelInfo[]
  current: string
}

export interface SettingsPayload {
  lang: string
  quickReply: string
  tone: string
  selectedChats: string[] | null
  llmModel: string
  /** How eagerly the glasses warm reply options (v0.8.5). */
  prefetch: PrefetchMode
  /** Photos and stickers go into the model's context (v0.9). Default `false`. */
  media: boolean
}

/**
 * `off` — options are generated only when a message is opened; `normal` — the
 * newest unread message of every chat; `full` — every unread message at once.
 */
export type PrefetchMode = 'off' | 'normal' | 'full'

/**
 * Any value that is not a mode is `normal`: an older phone does not send the
 * field at all, and a hand-written request must not leave the setting in a state
 * no screen can show.
 */
export function asPrefetchMode(value: unknown): PrefetchMode {
  return value === 'off' || value === 'full' ? value : 'normal'
}

export interface LinkState {
  status: 'pending' | 'connected' | 'expired'
  /** Issued once when the confirmation lands, so the WebView can keep it. */
  token?: string
  /**
   * The current `tg://login` link, sent on every `pending` poll: the backend
   * reissues a token (they live ~30 s), and a phone that keeps the first one
   * would wait on a dead link forever (T4).
   */
  url?: string
  /** ISO of when `url` stops working. Only ever sent together with `url`. */
  expiresAt?: string
}

/** What the WebView sends to `/stt`: raw glasses PCM or a ready WAV. */
export type AudioFormat = 'wav' | 'pcm'

export interface Transcript {
  text: string
  /** Audio length the provider actually saw; logged, used for the 120 s cap. */
  durationMs: number
}

/**
 * A failure the phone can name. `status` is picked here, not by `Error`
 * guessing: the WebView only looks at `error` in the body.
 */
export class ContractError extends Error {
  readonly code: AuthErrorCode
  readonly status: number

  constructor(code: AuthErrorCode, status = 400) {
    super(code)
    this.name = 'ContractError'
    this.code = code
    this.status = status
  }
}

export function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return (
    value === 'wrongCode' ||
    value === 'expiredCode' ||
    value === 'tooMany' ||
    value === 'wrongPassword' ||
    value === 'badPhone' ||
    value === 'authRestart' ||
    value === 'badApiId' ||
    value === 'network' ||
    value === 'linkExpired' ||
    value === 'llm' ||
    value === 'send' ||
    value === 'stt' ||
    value === 'unknown'
  )
}
