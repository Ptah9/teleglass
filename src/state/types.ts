/**
 * App state and events. Nothing here is about the SDK:
 * the logic does not know where events come from or where the picture goes.
 *
 * Screens mirror the ux-flow.md map one to one; every state is reachable
 * on mock data, including service ones (NO REPLIES, HEARD "did not catch it", etc.).
 */

export type Lang = 'en' | 'ru'

/**
 * How eagerly the glasses warm reply options (v0.8.5, phone setting):
 * `off` — only when a message is opened, `normal` — the newest unread message
 * of every chat, `full` — every unread message at once.
 */
export type PrefetchMode = 'off' | 'normal' | 'full'

/**
 * Gestures as the logic sees them.
 * On the glasses an up/down swipe arrives as SCROLL_TOP_EVENT / SCROLL_BOTTOM_EVENT —
 * the only "swipe" events the firmware provides.
 */
export type Gesture =
  | 'click'
  | 'doubleClick'
  | 'swipeUp'
  | 'swipeDown'
  | 'longPress'
  | 'longPressRelease'

export type AppEvent =
  | { type: 'gesture'; gesture: Gesture }
  /** The firmware moved the list highlight (or we emulate it in the browser). */
  | { type: 'listSelect'; index: number }
  /** Tap on a list item; index = -1 when the index did not arrive (simulator quirk). */
  | { type: 'listClick'; index: number }
  /** Context menu item (v0.1 demo levers: language, backend, microphone, Telegram). */
  | { type: 'menu'; item: number }
  /** Microphone level 0…1 from one SDK audio chunk, while LISTENING is open. */
  | { type: 'audio'; level: number }
  /** The page came back to the foreground (docs: background-lifecycle.md).
   * Audio capture stops while the WebView is suspended, so it is re-armed here.
   */
  | { type: 'foreground' }
  /**
   * Real chats from the backend (the WebView fetched them, the page cannot).
   * `demo` is the mock set; `loading`/`error` clear the list instead of faking it.
   * `merge` keeps chats that this (incomplete) snapshot did not carry.
   * `reorder` lets a deliberate refresh (first load, foreground) rebuild the
   * order; a background update must not, or the row the firmware drew a moment
   * ago moves and its tap index lands on a neighbour (T9).
   */
  | {
      type: 'feed'
      status: FeedStatus
      chats: MockChat[] | null
      merge?: boolean
      reorder?: boolean
    }
  /**
   * The WebView fetched reply options for one message. `null`-ish (`ok: false`)
   * is an honest failure: the message keeps an empty list and the actions stay.
   * `retry` marks a failure that is not an answer (429, lost network): the
   * question stays open, so the next REPLIES asks again instead of giving up.
   */
  | {
      type: 'llmReplies'
      chatId: string
      messageId: string
      ok: boolean
      summary: string
      replies: string[]
      /** The window the model asked about; null when the reply needs no calendar. */
      calendar: { from: string; to: string } | null
      retry?: boolean
    }
  /**
   * The calendar-aware wave: zero or one more option, appended after the first
   * ones. It never changes what is already on screen.
   */
  | {
      type: 'llmCalendarReplies'
      chatId: string
      messageId: string
      replies: string[]
    }
  /**
   * The WebView finished a real send. The page cannot fetch, so the answer — or
   * the failure — arrives as an event and resolves the SENDING screen. The
   * attempt is named by `chatId#messageId`: a late answer for an older attempt
   * must never put its receipt on a newer one. `at` is Telegram's time for SENT;
   * `ok: false` becomes OFFLINE, never a fake SENT.
   */
  | {
      type: 'sendResult'
      chatId: string
      messageId: string
      ok: boolean
      at?: string
      /** The message is gone (`404`/`400`): retrying cannot help, so not OFFLINE. */
      gone?: boolean
    }
  /**
   * The voice recording turned out to be empty (the microphone answered but no
   * PCM arrived). Nothing was uploaded: SENDING goes back to the options.
   */
  | { type: 'voiceEmpty' }
  /**
   * A read mark did not reach Telegram (network, 502): the message is still
   * unread there, so the glasses must stop hiding it. With `messageId`, only
   * what that mark would have covered is brought back.
   */
  | { type: 'unread'; chatId: string; messageId?: string }
  /**
   * The recognizer answered (or refused) the recording made for HEARD. `attempt`
   * is the recording's start time: a late answer for an older attempt must not
   * replace the text of a newer one.
   */
  | {
      type: 'heardResult'
      chatId: string
      attempt: number
      ok: boolean
      text: string
    }
  /**
   * The WebView created (or refused to create) the meeting. The attempt is
   * named by `chatId#messageId`, so a late answer cannot land on another one.
   */
  | { type: 'eventResult'; chatId: string; messageId: string; ok: boolean }
  /**
   * The voice reply named a time (or did not): SENT gains the offer in place.
   * Named like the send, so a late answer cannot land on another receipt.
   */
  | {
      type: 'eventWindow'
      chatId: string
      messageId: string
      window: { from: string; to: string } | null
    }
  /** A transcript arrived for an incoming voice message of the feed. */
  | { type: 'incomingTranscript'; chatId: string; messageId: string; ok: boolean; text: string }
  /**
   * The picture could not be drawn (network, a refused media, the host said no
   * twice): PHOTO keeps its media word instead of a blank screen (v0.9.2).
   */
  | { type: 'photoFailed'; chatId: string; msgIndex: number }
  | { type: 'tick'; now: number }

/** Message from Telegram. A mock in v0.1; the summary field appears when the text is long. */
export interface MockMessage {
  id: string
  at: string
  text: string
  /** The text is the media word (`Photo`), not the author's caption. */
  media?: boolean
  /** If the text does not fit into the CHAT body, CHAT shows the summary. */
  summary?: string
  /** Empty array = NO REPLIES screen. */
  replies: string[]
  /**
   * The window the first LLM answer asked about (v0.8). It belongs to the
   * question: it feeds the calendar-aware second wave and is never copied onto
   * the receipt, because the sent words may name another time (v0.8.4).
   */
  calendar?: { from: string; to: string }
  /** Telegram's own id inside the chat; absent for demo messages. */
  remoteId?: string
  /**
   * The LLM already answered (possibly with nothing). `true` = no retry loop.
   * A request that failed for a reason that may pass (429, network) leaves it
   * false on purpose: the next REPLIES asks again.
   */
  repliesReady?: boolean
  /** The first wave is requested and has not arrived yet: the "thinking" row. */
  repliesPending?: boolean
  /** A voice note: the page asks the backend for its transcript once. */
  voice?: boolean
  /** One transcript attempt is over (success or failure); do not ask again. */
  transcript?: 'done' | 'failed'
  /** The message carries a photograph: the hold opens it (v0.9.2). */
  photo?: boolean
  /** A static sticker: a picture too, opened the same way (v0.9.2). */
  sticker?: boolean
}

export interface MockChat {
  id: string
  person: string
  project?: string
  messages: MockMessage[]
}

/**
 * Where the chat list came from. `demo` is the labelled demo set, `loading` and
 * `error` are the honest "not in Telegram yet" states — a connected account must
 * never show mock chats while the real list is missing.
 */
export type FeedStatus = 'demo' | 'loading' | 'ready' | 'error'

/**
 * HEARD variants: recognized text and "did not catch it". The moment between
 * the recording and the text lives on LISTENING (`phase: 'recognizing'`), so
 * the screen never goes blank. The phone microphone is never used
 * (Антон, 27.11): there is no `phoneMic` state any more.
 */
export type HeardVariant = 'ok' | 'error'

/**
 * What SENT shows. A meeting screen keeps it: the chat name it needs may have
 * already left the feed (answering is what removed it), and a window that has
 * gone stale by the tap must step back to the same receipt.
 */
export interface SentReceipt {
  reply: string
  at: string
  person?: string
  /** The receipt is for a voice note: the body is a word, not the text. */
  voice?: boolean
}

export type Screen =
  | { kind: 'chats' }
  | { kind: 'chat'; chatId: string; msgIndex: number }
  /** Entered a chat with nothing unread (ux-flow «Пустой чат и пустой список»). */
  | { kind: 'chatEmpty'; chatId: string }
  | { kind: 'fulltext'; chatId: string; msgIndex: number }
  /**
   * The picture of a message (v0.9.2): one full-screen text layer that captures
   * events, and the image container above it. `failed` means the bytes never
   * arrived and the layer holds the media word instead of a picture.
   */
  | { kind: 'photo'; chatId: string; msgIndex: number; failed?: boolean }
  /** Actions from the first frame; variants are appended as they arrive. */
  | { kind: 'replies'; chatId: string; msgIndex: number; sel: number }
  /** The meeting from the reply's window: tap creates, double tap goes back. */
  | {
      kind: 'eventConfirm'
      chatId: string
      messageId: string
      from: string
      to: string
      /** SENT is one double tap away (ux-flow § ВСТРЕЧА?): the receipt travels. */
      receipt: SentReceipt
    }
  /** `events.insert` is in flight; like SENDING, no gestures. */
  | {
      kind: 'eventSending'
      chatId: string
      messageId: string
      from: string
      to: string
      receipt: SentReceipt
    }
  /** EVENT CREATED / NOT CREATED; `ok: false` keeps the window for a retry. */
  | {
      kind: 'eventResult'
      chatId: string
      messageId: string
      from: string
      to: string
      receipt: SentReceipt
      ok: boolean
    }
  | {
      kind: 'confirm'
      chatId: string
      msgIndex: number
      reply: string
      /** "No" goes back where the reply came from: the options or the transcript. */
      from: 'replies' | 'heard'
    }
  | { kind: 'quickConfirm'; chatId: string }
  | {
      kind: 'skipConfirm'
      chatId: string
      msgIndex: number
      /** Where we came from: "no" returns there (ux-flow § Подтверждения). */
      from: 'chat' | 'fulltext'
    }
  | {
      kind: 'sending'
      chatId: string
      /** The answered message. Absent for the QUICK REPLY draft (whole chat). */
      msgIndex?: number
      /**
       * Telegram id of the anchor, taken once at the tap. Every retry of this
       * attempt sends the same pair, so `random_id` (and the dedupe) holds even
       * if the feed under the screen has changed.
       */
      messageId: string
      reply: string
      /** `voice` sends the recording from HEARD as a voice note, no text. */
      mode: 'reply' | 'quick' | 'voice'
      /**
       * The recognized words of a voice note that came from HEARD: the meeting
       * window may be read from them after the send, without asking whisper
       * again for the same recording.
       */
      voiceText?: string
      startAt: number
    }
  | ({
      kind: 'sent'
      chatId: string
      /**
       * The answered message: it anchors the receipt, and the meeting offer
       * belongs to it. Always set for a reply, empty only for a quick reply.
       */
      messageId?: string
      /**
       * A meeting the sent words name (v0.8.3). It comes from `POST /llm/window`
       * on the text that was actually sent — never from the first wave, whose
       * window belongs to the question and not to the answer. No answer yet, or
       * `null`: no window, no offer.
       */
      window?: { from: string; to: string }
    } & SentReceipt)
  | {
      kind: 'offline'
      chatId: string
      msgIndex?: number
      /** The same anchor the failed attempt used: the retry must not pick a new one. */
      messageId: string
      reply: string
      /** A failed voice note retries the same recording, not an empty text. */
      mode: 'reply' | 'voice'
      /** The recognized words travel with the attempt (see `sending`). */
      voiceText?: string
    }
  | {
      kind: 'listening'
      chatId: string
      msgIndex: number
      mode: 'hold' | 'tap'
      /**
       * What the recording is for: a dictated reply (`text`, recognized and sent
       * through SEND?) or a Telegram voice note (`voice`, sent as recorded, no
       * recognition). Two entries in REPLIES map to these outcomes.
       */
      outcome: 'text' | 'voice'
      startAt: number
      /** Recent microphone levels (0…1), one per SDK audio chunk (100 ms). */
      levels: number[]
      /**
       * Set when dictation stopped and whisper is working. The microphone is
       * closed, the footer says "recognizing…", and no gesture does anything
       * until the text (or its absence) arrives (task v0.7 §6).
       */
      phase?: 'recognizing'
    }
  | {
      kind: 'heard'
      chatId: string
      msgIndex: number
      variant: HeardVariant
      text: string
    }

export interface AppState {
  lang: Lang
  screen: Screen
  chats: MockChat[]
  /** Where `chats` came from; the CHATS screen keys its loading/error text off it. */
  feedStatus: FeedStatus
  /** ids of read messages. Unread = everything else. */
  read: Record<string, true>
  /**
   * Selected chat in CHATS. The firmware moves the list highlight silently —
   * no event arrives per step, so we keep our own copy and sync it from the
   * events that do arrive.
   */
  selChat: number
  quickReplyText: string
  /**
   * Chats the phone allowed the glasses to show (T1 `Save`). `null` = every chat.
   * The filter belongs to the model, not to the screen: the list, the quick
   * reply and the paging all read the same subset.
   */
  selectedChats: string[] | null
  /**
   * How eagerly reply options are generated ahead of the tap (T3 setting).
   * `normal` is the default: an older stored blob or a demo has no mode.
   */
  prefetch: PrefetchMode
  /** Demo lever: "backend not responding". Toggled from the context menu. */
  backendDown: boolean
  /**
   * Telegram account link state. The setup screen appears when it is false
   * (ux-flow.md inventory: «CHATS — Telegram не подключён»); in v0.1 it is a
   * demo lever, in the real app the backend reports it.
   */
  telegramConnected: boolean
  /**
   * Demo lever for the race ux-flow.md describes: the phone marked the selected
   * chat read while the glasses list still shows it. The next tap on that chat
   * lands on CHAT with nothing unread.
   */
  phoneRead: string | null
  /**
   * The backend has an LLM key (from T3 or `.env`). Without it REPLIES goes
   * straight to "LLM not configured" and no request is made.
   */
  llmConfigured: boolean
  lastChecked: string
  /**
   * Flashing CHATS footer line: `sent · X` for 2 seconds,
   * `not sent · hold to retry` for NOT_SENT_MS (both arrive as a deadline).
   * `messageId` is the anchor the failed quick reply used: the retry must keep
   * it, otherwise a feed refresh would change `random_id` and send a duplicate.
   */
  flash: {
    key: 'sent' | 'notSent'
    person: string
    chatId: string
    messageId?: string
    until: number
  } | null
  /** chatId whose CHATS row currently shows sending… */
  sendingRow: string | null
  /** Queue of "new" messages for the "check again" gesture on an empty CHATS. */
  inboxQueue: { chatId: string; message: MockMessage }[]
}
