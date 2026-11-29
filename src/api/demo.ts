import { chatLabel } from '../state/reducer'
import { MOCK_CHATS } from '../state/data'
import { DEFAULT_LLM_MODEL, LLM_MODELS } from '../store/llm'
import { hasDemoFlag } from './demo-flags'
import {
  AuthError,
  type Api,
  type AuthState,
  type ChatSummary,
  type Health,
  type LinkStatus,
  type LlmModels,
  type MessageSummary,
  type PrefetchMode,
} from './types'

/**
 * In-app demo. Used when no backend answers `/api/health` (or when a build
 * explicitly points here). It is labelled `Demo` on the settings screen and in
 * the auth header — it must never look like a working Telegram connection.
 *
 * What is real here: the screens, the state machine, persistence across a
 * WebView restart. What is not: Telegram, the code, the password and the link.
 * The code `123456` is printed on the code screen for exactly this reason.
 */

const AUTH_KEY = 'teleglass.demo.auth.v1'
const CODE_OK = '123456'
/** A second reserved code, so the expired-code screen is reachable. */
const CODE_EXPIRED = '000000'
const MAX_ATTEMPTS = 3
const LINK_MS = 30_000

/**
 * What the demo sends and marks, for the life of the WebView. Not persisted:
 * the mock chats are regenerated on load, so a stored id would point at
 * nothing. The point is that `sendReply`/`markRead` mean the same thing here as
 * on the backend, so the glasses take the same road in both modes.
 */
interface DemoSent {
  chatId: string
  id: string
  at: string
  text: string
}
const demoSent: DemoSent[] = []
const demoRead: Record<string, true> = {}
let demoSentSeq = 0
let demoEventSeq = 0

export interface DemoApiOptions {
  /**
   * The demo was picked because the backend did not answer (not by a flag).
   * Then the LLM is unreachable, not "not configured": `off` would claim a
   * verdict on a key nobody has read.
   */
  backendDown?: boolean
}

interface StoredAuth {
  step: 'idle' | 'code' | 'password' | 'link' | 'connected'
  phone?: string
  resendAt?: number
  expiresAt?: number
  attempts?: number
  linkToken?: string
}

function read(): StoredAuth {
  try {
    const raw = window.localStorage.getItem(AUTH_KEY)
    if (!raw) return { step: 'idle' }
    const parsed = JSON.parse(raw) as StoredAuth
    const steps = ['idle', 'code', 'password', 'link', 'connected'] as const
    return steps.includes(parsed.step) ? parsed : { step: 'idle' }
  } catch {
    return { step: 'idle' }
  }
}

function write(next: StoredAuth): void {
  try {
    window.localStorage.setItem(AUTH_KEY, JSON.stringify(next))
  } catch {
    /* the demo still works for this session */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function publicState(s: StoredAuth): AuthState {
  switch (s.step) {
    case 'code':
      return { step: 'code', phone: s.phone ?? '', resendAt: s.resendAt ?? 0 }
    case 'password':
      return { step: 'password', phone: s.phone ?? '' }
    case 'link':
      return {
        step: 'link',
        url: `tg://login?token=${s.linkToken ?? ''}`,
        expiresAt: s.expiresAt ?? 0,
      }
    case 'connected':
      return { step: 'connected' }
    default:
      return { step: 'idle' }
  }
}

function network(): never {
  throw new AuthError('network', 'demo: no backend')
}

export function createDemoApi(options: DemoApiOptions = {}): Api {
  return {
    demo: true,

    async health(): Promise<Health> {
      await sleep(320)
      if (hasDemoFlag('status-error')) {
        return { backend: 'error', llm: 'error', checkedAt: new Date().toISOString() }
      }
      // No server, no LLM: `error` when the backend is the missing part, `off`
      // for a demo that never had one.
      const llm = options.backendDown ? 'error' : 'off'
      return { backend: 'demo', llm, checkedAt: new Date().toISOString() }
    },

    async auth(): Promise<AuthState> {
      await sleep(180)
      return publicState(read())
    },

    async sendCode(phone: string): Promise<AuthState> {
      await sleep(700)
      if (hasDemoFlag('network')) network()
      const next: StoredAuth = {
        step: 'code',
        phone,
        resendAt: Date.now() + LINK_MS,
        attempts: 0,
      }
      write(next)
      return publicState(next)
    },

    async verifyCode(phone: string, code: string): Promise<AuthState> {
      await sleep(700)
      if (hasDemoFlag('network')) network()
      const current = read()
      if (code === CODE_EXPIRED) throw new AuthError('expiredCode')

      if (code !== CODE_OK) {
        const attempts = (current.attempts ?? 0) + 1
        write({ ...current, step: 'code', phone, attempts })
        throw new AuthError(attempts >= MAX_ATTEMPTS ? 'tooMany' : 'wrongCode')
      }

      const next: StoredAuth = { step: 'password', phone, attempts: 0 }
      write(next)
      return publicState(next)
    },

    async verifyPassword(password: string): Promise<AuthState> {
      await sleep(700)
      if (hasDemoFlag('network')) network()
      if (password.trim().length === 0) throw new AuthError('wrongPassword')
      const next: StoredAuth = { step: 'connected', phone: read().phone }
      write(next)
      return publicState(next)
    },

    async startLink() {
      await sleep(450)
      if (hasDemoFlag('network')) network()
      const linkToken = Math.random().toString(36).slice(2, 12)
      const expiresAt = Date.now() + LINK_MS
      write({ step: 'link', linkToken, expiresAt })
      return {
        step: 'link' as const,
        url: `tg://login?token=${linkToken}`,
        expiresAt,
      }
    },

    async linkState(): Promise<LinkStatus> {
      const s = read()
      if (s.step === 'connected') return { status: 'connected' }
      if (s.step !== 'link') return { status: 'expired' }
      // `?demo=link-connected` simulates the confirmation in Telegram two
      // seconds after the link was issued; without the flag the link only
      // expires — no fake success.
      const issuedAt = (s.expiresAt ?? 0) - LINK_MS
      if (hasDemoFlag('link-connected') && Date.now() - issuedAt >= 2_000) {
        write({ step: 'connected' })
        return { status: 'connected' }
      }
      if ((s.expiresAt ?? 0) <= Date.now()) return { status: 'expired' }
      // The demo keeps one link for its 30 s (the confirmation flag is tied to
      // the issue time), but answers in the same shape as the backend.
      return {
        status: 'pending',
        url: `tg://login?token=${s.linkToken ?? ''}`,
        expiresAt: new Date(s.expiresAt ?? Date.now()).toISOString(),
      }
    },

    async logout(): Promise<void> {
      await sleep(300)
      write({ step: 'idle' })
    },

    async deleteAll(): Promise<void> {
      await sleep(500)
      write({ step: 'idle' })
    },

    async chats(): Promise<ChatSummary[]> {
      await sleep(hasDemoFlag('chats-loading') ? 60_000 : 550)
      if (hasDemoFlag('chats-error')) throw new AuthError('network')
      if (hasDemoFlag('chats-empty')) return []
      return MOCK_CHATS.map((chat) => ({
        id: chat.id,
        title: chatLabel(chat),
        preview: chat.messages[chat.messages.length - 1]?.text ?? '',
      }))
    },

    /**
     * The demo has no Telegram and no backend to hold a request: it answers
     * "nothing changed" at once, with the caller's own counter. `App` does not
     * start the watch in demo mode, so this only keeps one `Api` shape.
     */
    async waitForChange(version: number): Promise<{ changed: boolean; version: number }> {
      return { changed: false, version }
    },

    async messages(chatId: string): Promise<MessageSummary[]> {
      await sleep(120)
      const chat = MOCK_CHATS.find((item) => item.id === chatId)
      if (!chat) return []
      return [
        ...chat.messages
          .filter((message) => !demoRead[message.id])
          .map((message) => ({
            id: message.id,
            at: message.at,
            text: message.text,
            out: false,
          })),
        ...demoSent
          .filter((message) => message.chatId === chatId)
          .map((message) => ({ id: message.id, at: message.at, text: message.text, out: true })),
      ]
    },

    async sendReply(chatId: string, messageId: string, text: string) {
      // `?demo=send-error` reaches OFFLINE without a backend, like the demo
      // lever for the feed. No text is echoed: the demo has no logs to leak.
      await sleep(hasDemoFlag('send-error') ? 900 : 450)
      if (hasDemoFlag('send-error')) throw new AuthError('send')

      const chat = MOCK_CHATS.find((item) => item.id === chatId)
      if (!chat) throw new AuthError('unknown', undefined, 404)
      const clean = text.trim()
      if (clean.length === 0 || clean.length > 4096) throw new AuthError('unknown', undefined, 400)
      // Same rule as the backend: the answered message has to belong to this
      // dialog. A foreign id is a 404, not a send.
      if (!chat.messages.some((message) => message.id === messageId)) {
        throw new AuthError('unknown', undefined, 404)
      }

      demoSentSeq += 1
      const record = {
        chatId,
        id: `demo-sent-${demoSentSeq}`,
        at: new Date().toISOString(),
        text: clean,
      }
      demoSent.push(record)
      return { id: record.id, at: record.at }
    },

    async transcribe(): Promise<never> {
      // There is no recognizer behind the demo. The browser has no glasses
      // microphone either, so HEARD keeps its labelled mock text; a real call
      // here must fail honestly instead of inventing words.
      await sleep(120)
      throw new AuthError('stt')
    },

    async sendVoice(chatId: string, messageId: string): Promise<{ id: string; at: string }> {
      await sleep(hasDemoFlag('send-error') ? 900 : 450)
      if (hasDemoFlag('send-error')) throw new AuthError('send')
      const chat = MOCK_CHATS.find((item) => item.id === chatId)
      if (!chat) throw new AuthError('unknown', undefined, 404)
      if (!chat.messages.some((message) => message.id === messageId)) {
        throw new AuthError('unknown', undefined, 404)
      }
      demoSentSeq += 1
      const record = {
        chatId,
        id: `demo-sent-${demoSentSeq}`,
        at: new Date().toISOString(),
        text: 'Voice message',
      }
      demoSent.push(record)
      return { id: record.id, at: record.at }
    },

    async transcribeMessage(): Promise<never> {
      await sleep(120)
      throw new AuthError('stt')
    },

    /**
     * No Telegram behind the demo, but the PHOTO screen must not fall into its
     * "no picture" word either: an 8×8 grey square is enough for the layout.
     */
    async photo(): Promise<Blob> {
      await sleep(120)
      const canvas = document.createElement('canvas')
      canvas.width = 8
      canvas.height = 8
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new AuthError('unknown')
      ctx.fillStyle = '#8a8a8a'
      ctx.fillRect(0, 0, 8, 8)
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new AuthError('unknown'))),
          'image/png',
        )
      })
    },

    async markRead(chatId: string, messageId: string): Promise<void> {
      await sleep(80)
      const chat = MOCK_CHATS.find((item) => item.id === chatId)
      if (!chat || !chat.messages.some((message) => message.id === messageId)) {
        throw new AuthError('unknown')
      }
      demoRead[messageId] = true
    },

    async markChatRead(chatId: string): Promise<void> {
      await sleep(80)
      const chat = MOCK_CHATS.find((item) => item.id === chatId)
      if (!chat) throw new AuthError('unknown')
      for (const message of chat.messages) demoRead[message.id] = true
    },

    async putSettings(): Promise<{ prefetch: PrefetchMode; media: boolean }> {
      // Nothing to mirror: the glasses read the same WebView state directly.
      // The demo has no store, so its honest answer is the default mode.
      await sleep(80)
      return { prefetch: 'normal', media: false }
    },

    async setLlmKey(): Promise<void> {
      // No backend: the key is deliberately not stored anywhere. The screen
      // says so instead of pretending the key was saved.
      await sleep(400)
    },

    async replies(): Promise<never> {
      // There is no LLM behind the demo: the glasses must say NO REPLIES, not
      // show made-up options. Mock chats keep their own scripted replies.
      await sleep(200)
      throw new AuthError('llm')
    },

    async calendarReplies() {
      return { replies: [] }
    },

    async window() {
      // There is no model behind the demo: no window is the honest answer.
      await sleep(200)
      return null
    },

    async llmModels(): Promise<LlmModels> {
      await sleep(120)
      return {
        // `deepseek-flash` sees pictures, `deepseek-v4-pro` does not: the demo
        // shows the same greyed switch the real backend produces.
        models: LLM_MODELS.map((model) => ({
          id: model.id,
          label: model.label,
          vision: model.vision,
        })),
        current: DEFAULT_LLM_MODEL,
      }
    },

    // The demo has no Google: the block says "not connected" and pressing
    // Connect fails honestly instead of showing a fake consent link.
    async googleStatus() {
      await sleep(120)
      return { connected: false, expiresAt: null, scopes: [] }
    },

    async googleStart(): Promise<{ url: string }> {
      await sleep(200)
      network()
    },

    async googleDisconnect(): Promise<void> {
      await sleep(120)
    },

    async createEvent(input) {
      // `?demo=event-error` reaches NOT CREATED without a backend, the same way
      // `send-error` reaches OFFLINE. The window itself is never echoed.
      await sleep(hasDemoFlag('event-error') ? 900 : 450)
      if (hasDemoFlag('event-error')) throw new AuthError('send')
      const chat = MOCK_CHATS.find((item) => item.id === input.chatId)
      if (!chat || !chat.messages.some((message) => message.id === input.messageId)) {
        throw new AuthError('unknown', undefined, 404)
      }
      demoEventSeq += 1
      // The demo has no calendar: the answer carries an id and nothing to open.
      return { id: `demo-event-${demoEventSeq}`, htmlLink: '' }
    },
  }
}
