/**
 * Contract with the backend. The backend is a separate service (MTProto through
 * GramJS, HTTP API over HTTPS, SQLite). The WebView never talks to Telegram
 * itself and never holds api_id/api_hash, the Telegram session or LLM keys.
 *
 * Endpoints and payloads are listed in README.md § API; both implementations
 * (`client.ts` for the real backend, `demo.ts` for the in-app demo) follow this
 * file. Changing a shape here means the backend has to change with it.
 */

import type { PrefetchMode } from '../state/types'

/** The mode is the app's own value; the contract only carries it. */
export type { PrefetchMode }

/** Where a step lives. `connected` is the only state that unlocks the tabs. */
export type AuthState =
  | { step: 'idle' }
  | { step: 'code'; phone: string; resendAt: number }
  | { step: 'password'; phone: string }
  | { step: 'link'; url: string; expiresAt: number }
  | { step: 'connected' }

export type AuthErrorCode =
  | 'wrongCode'
  | 'expiredCode'
  | 'tooMany'
  | 'wrongPassword'
  /** Telegram refused the number itself: a phone mistake, not a network one. */
  | 'badPhone'
  /** The half-finished login is gone on Telegram's side: start over. */
  | 'authRestart'
  /** The backend's api_id/api_hash are wrong: nothing the phone can fix. */
  | 'badApiId'
  | 'network'
  | 'linkExpired'
  | 'llm'
  | 'send'
  | 'stt'
  | 'unknown'

/** An error the WebView can name on the screen, not a stack trace. */
export class AuthError extends Error {
  readonly code: AuthErrorCode
  /** HTTP status when the backend answered; absent for network and demo. */
  readonly status?: number

  constructor(code: AuthErrorCode, message?: string, status?: number) {
    super(message ?? code)
    this.name = 'AuthError'
    this.code = code
    this.status = status
  }
}

export type StatusLevel = 'ok' | 'off' | 'error' | 'demo'

export interface Health {
  backend: StatusLevel
  llm: StatusLevel
  /** ISO timestamp of the check. Telegram is derived from the settings, not here. */
  checkedAt: string
}

export interface ChatSummary {
  id: string
  /** `Ivan · Project` / `Mom` — already the label, no UI formatting on the phone. */
  title: string
  /** Last message, one line, as it arrives from Telegram (data, not a string). */
  preview: string
  /** Unread messages, when the backend knows them (real Telegram, not the demo). */
  unread?: number
}

/** One message of a dialog, ready for the glasses page. */
export interface MessageSummary {
  id: string
  /** ISO datetime; the page formats it per language (`view/stamp.ts`). */
  at: string
  /** The text itself (author line breaks kept) or a media word (`Photo`). */
  text: string
  /** Sent by this account; the glasses only present incoming messages. */
  out: boolean
  /** `text` is a media word, not the author's letters (the LLM language rule). */
  media?: boolean
  /** The media is a voice note: the page asks for a transcript (v0.7). */
  voice?: boolean
  /** The message carries a photograph: the page can show the picture (v0.9.2). */
  photo?: boolean
  /** A static sticker: also a picture, also shown on the glasses (v0.9.2). */
  sticker?: boolean
}

/** What `/stt` accepts: raw glasses PCM or a WAV with a header. */
export type AudioFormat = 'wav' | 'pcm'

export interface Transcript {
  text: string
  durationMs: number
}

/** What the LLM returns for one message. */
export interface CalendarWindow {
  from: string
  to: string
}

export interface LlmReply {
  /** ≤ 90 characters; empty for a message that fits the CHAT body. */
  summary: string
  /** One or two options, each ≤ 120 characters (v0.8: the calendar wave may add one). */
  replies: string[]
  /** Set only when the conversation asks about time or a meeting. */
  calendar: CalendarWindow | null
}

/** One busy interval from `/google/freebusy`. */
export interface BusyInterval {
  from: string
  to: string
}

/** T3's Google block: a status, never a token. */
export interface GoogleStatus {
  connected: boolean
  expiresAt: string | null
  scopes: string[]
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
  /** The model accepts images (Vision); the settings switch depends on it. */
  vision: boolean
}

export interface LlmModels {
  models: LlmModelInfo[]
  /** The model the backend would use now (the phone's choice if it is known). */
  current: string
}

/** What `GET /auth/link` answers while the screen waits for the confirmation. */
export interface LinkStatus {
  status: 'pending' | 'connected' | 'expired'
  /**
   * The current one-time link. The backend reissues a token on every poll (they
   * live ~30 s), so the screen must show this one, not the first it saw.
   */
  url?: string
  /** ISO of when `url` stops working; absent together with `url`. */
  expiresAt?: string
}

export interface Api {
  /** Where the settings screen takes Backend and LLM from. */
  health(): Promise<Health>
  /** Restores the step after the WebView was unloaded (link login, code step). */
  auth(): Promise<AuthState>
  /** `network` fails with AuthError('network'). */
  sendCode(phone: string): Promise<AuthState>
  verifyCode(phone: string, code: string): Promise<AuthState>
  verifyPassword(password: string): Promise<AuthState>
  /** A fresh one-time link; it lives ~30 s and is single-use. */
  startLink(): Promise<Extract<AuthState, { step: 'link' }>>
  /** The screen polls this while waiting for the confirmation in Telegram. */
  linkState(): Promise<LinkStatus>
  logout(): Promise<void>
  /** Removes the saved Telegram session and every stored setting on the server. */
  deleteAll(): Promise<void>
  /** Chats offered for selection in T1. */
  chats(): Promise<ChatSummary[]>
  /**
   * The feed's long-poll (v0.8.6). The backend holds the request until Telegram
   * reports a change after `version`, or answers `{ changed: false }` when its own
   * hold expires; the caller then asks `chats()` for the list. Only the fact and
   * the counter travel through here — never a chat, never a message.
   *
   * `version` is a counter, not a clock: a browser and a backend disagree on time,
   * and a stamp from the wrong clock loses events silently (T8.1). The caller
   * keeps the last `version` it received and adopts it on every answer, so a
   * restarted backend (count back at 0) does not leave the two out of step.
   * `signal` cancels the held request when the page unmounts or hides.
   */
  waitForChange(
    version: number,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean; version: number }>
  /**
   * The newest messages of the dialog's unread window, oldest first. The glasses
   * show the last `unread` incoming ones, so the WebView trims here instead of
   * asking the backend for a per-device count.
   */
  messages(chatId: string): Promise<MessageSummary[]>
  /** Mirrors the phone settings to the backend so the glasses can read them. */
  putSettings(payload: {
    lang: string
    quickReply: string
    tone: string
    selectedChats: string[] | null
    llmModel: string
    /** How eagerly the glasses warm reply options (v0.8.5). */
    prefetch: PrefetchMode
    /** Photos and stickers go to the model (v0.9). */
    media: boolean
  }): Promise<{ prefetch: PrefetchMode; media: boolean }>
  /**
   * Sends the LLM API key to the backend, which is the only place it is kept.
   * The WebView never stores it: the field is cleared after this call.
   */
  setLlmKey(apiKey: string): Promise<void>
  /**
   * Three reply options and a summary for one message. A failure is an honest
   * `llm` error: the glasses show NO REPLIES instead of invented text.
   */
  replies(chatId: string, messageId: string): Promise<LlmReply>
  /**
   * The calendar-aware wave: at most one more variant. Called after the first
   * options are on screen; a failure is an empty list, never an error screen.
   */
  calendarReplies(chatId: string, messageId: string): Promise<{ replies: string[] }>
  /**
   * The meeting time a voice reply named, read from the transcript. `null` is
   * the honest answer for "no date and time" and for any model failure.
   */
  window(
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<{ from: string; to: string } | null>
  /** Models advertised by the backend; `current` is what it would use now. */
  llmModels(): Promise<LlmModels>
  /**
   * The Google Calendar grant as T3 shows it. A status, never a token:
   * `connected`, the refresh-token expiry and whether Google revoked the grant.
   */
  googleStatus(): Promise<GoogleStatus>
  /**
   * The consent URL for this session. The phone shows it as text and opens it
   * in a real browser on the laptop: Google's sign-in does not work inside the
   * Even WebView, and `localhost:8787` there would be the phone, not the server.
   */
  googleStart(): Promise<{ url: string }>
  /** Revokes the grant at Google and forgets the stored refresh token. */
  googleDisconnect(): Promise<void>
  /**
   * Inserts the meeting of the message's calendar window into the primary
   * calendar. The window is the model's (`calendar: {from,to}`), never parsed
   * from the option text. The same chat, message and window is one meeting:
   * a retry answers with the event that already exists.
   */
  createEvent(input: {
    chatId: string
    messageId: string
    title: string
    from: string
    to: string
  }): Promise<CreatedEvent>
  /**
   * Sends `text` into the dialog as this account. `messageId` is the message
   * being answered and anchors Telegram's `random_id`, so a retry after a
   * timeout does not produce a second message. Any failure is an honest `send`
   * error (or `network`/`unknown` for auth); the glasses show OFFLINE.
   */
  sendReply(chatId: string, messageId: string, text: string): Promise<{ id: string; at: string }>
  /**
   * Recognition of one recording (`audio` is base64 without a data URL, `format`
   * is `pcm` for the glasses' raw stream or `wav`). An empty result, a timeout or
   * a dead provider is an honest `stt` error: HEARD says "did not catch it".
   */
  transcribe(audio: string, format: AudioFormat): Promise<Transcript>
  /**
   * Sends the recording as a Telegram voice note. `random_id` is anchored to the
   * same `chatId + messageId` pair as text, in its own namespace: a retry cannot
   * duplicate it, and the text sent from the same pair cannot swallow it (the
   * backend found that live on 27.11). A refusal is a `send` error and the
   * glasses show OFFLINE.
   */
  sendVoice(chatId: string, messageId: string, audio: string): Promise<{ id: string; at: string }>
  /**
   * Transcript of an incoming voice message, cached on the backend by
   * `chatId + messageId`: opening it again does not recognize it twice.
   */
  transcribeMessage(chatId: string, messageId: string): Promise<{ text: string }>
  /**
   * The picture of a message (v0.9.2): a photo or a static sticker, as the
   * backend downloaded it. A spoiler, a view-once photo or a message that is
   * not a picture is an error; the glasses then keep the media word.
   */
  photo(chatId: string, messageId: string): Promise<Blob>
  /** Marks one message (and everything older) read on the server side. */
  markRead(chatId: string, messageId: string): Promise<void>
  /** Marks the whole dialog read — the QUICK REPLY draft answers every unread. */
  markChatRead(chatId: string): Promise<void>
  /** true — the demo implementation is in use (no backend answered). */
  readonly demo: boolean
}
