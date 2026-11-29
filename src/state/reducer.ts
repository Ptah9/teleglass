import { MOCK_CHATS, MOCK_INBOX, MOCK_QUICK_REPLY } from './data'
import type {
  AppEvent,
  AppState,
  FeedStatus,
  Gesture,
  MockChat,
  MockMessage,
  Screen,
  SentReceipt,
} from './types'
import { lineCount } from './wrap'
import * as LINES from './limits'
/**
 * Reducer: all transition logic, verbatim from the ux-flow.md gesture table.
 *
 * The module cannot be fully pure: timers (sending, listening, the "sent · X"
 * flash) take time from Date.now() right here. For a mock app this is cheaper
 * than threading now through every event; once the backend is connected, its
 * responses will supply the time and this will go away.
 *
 * Invariant for the orchestrator: when a transition changes nothing, the SAME
 * object is returned — the page sees the reference and knows there is nothing
 * to draw.
 */

/** How many body lines fit on CHAT (shared with the view). */
const BODY_LINES = LINES.BODY_LINES
/** Native list page limit (shared with the view). */
const CHATS_MAX = LINES.CHATS_MAX
/** Indicator columns kept in state (shared with the view). */
const WAVE_LEN = LINES.WAVE_LEN
/** The demo lever "backend not responding" fails SENDING after this delay. */
const SEND_MS = 1500
/** A recording shorter than 0.8 s counts as failed (HEARD "did not catch it"). */
const MIN_RECORD_MS = 800

export function initialState(): AppState {
  return {
    lang: 'en',
    screen: { kind: 'chats' },
    chats: MOCK_CHATS,
    feedStatus: 'demo',
    read: {},
    selChat: 0,
    quickReplyText: MOCK_QUICK_REPLY,
    selectedChats: null,
    prefetch: 'normal',
    backendDown: false,
    telegramConnected: true,
    phoneRead: null,
    llmConfigured: false,
    // "now" is honest for the demo empty screen; a real feed replaces it on load.
    lastChecked: timeStr(),
    flash: null,
    sendingRow: null,
    inboxQueue: MOCK_INBOX.map((x) => ({ chatId: x.chatId, message: { ...x.message } })),
  }
}

// ---------------------------------------------------------------------------
// Model: read only through these functions, so the "read" semantics
// is written in one place (ux-flow.md «Что происходит с сообщением»).
// ---------------------------------------------------------------------------

export function chatById(s: AppState, id: string): MockChat | undefined {
  return s.chats.find((c) => c.id === id)
}

/**
 * Telegram id of a message. Demo messages have none, so the mock id stands in:
 * the demo API resolves it locally, and the key stays stable either way.
 */
export function anchorId(message: MockMessage | undefined): string {
  return message ? (message.remoteId ?? message.id) : ''
}

export function unreadMsgs(chat: MockChat, read: Record<string, true>): MockMessage[] {
  return chat.messages.filter((m) => !read[m.id])
}

export function visibleChats(s: AppState): MockChat[] {
  const offered = s.chats.filter((c) => unreadMsgs(c, s.read).length > 0)
  const selected = s.selectedChats === null ? null : new Set(s.selectedChats)
  const allowed = selected === null ? offered : offered.filter((c) => selected.has(c.id))
  // The native list holds 20 items; the phone still has the rest unread.
  return allowed.slice(0, CHATS_MAX)
}

/** 'Ivan · Project' / 'Mom' — as in the screen body (to Ivan · Project). */
export function chatLabel(chat: MockChat): string {
  return chat.project ? `${chat.person} · ${chat.project}` : chat.person
}

export function timeStr(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * The read map lives as long as the page. A few thousand message ids is a day
 * of heavy use; older entries are dropped so the map cannot grow without bound.
 * Since v0.6 the server is told about every mark (`readHistory`), so a dropped
 * id stays read on Telegram even when the page loses it from memory.
 */
const READ_CAP = 2_000

function capRead(read: Record<string, true>): Record<string, true> {
  const keys = Object.keys(read)
  if (keys.length <= READ_CAP) return read
  const capped: Record<string, true> = {}
  for (const key of keys.slice(keys.length - READ_CAP)) capped[key] = true
  return capped
}

function markAllRead(s: AppState, chatId: string): Record<string, true> {
  const chat = chatById(s, chatId)
  if (!chat) return s.read
  const read = { ...s.read }
  for (const m of chat.messages) read[m.id] = true
  return capRead(read)
}

/** Telegram marks the answered message read — the rest of the chat stays unread. */
function markMessageRead(s: AppState, chatId: string, msgIndex: number): Record<string, true> {
  const chat = chatById(s, chatId)
  if (!chat) return s.read
  // `readHistory(max_id)` reads everything up to the message, not one message
  // (task-v0.6 §3: "Telegram пометит всё до него включительно"). The local map
  // mirrors that, otherwise the counters on the glasses and in Telegram drift
  // apart until the next feed refresh.
  const read = { ...s.read }
  const unread = unreadMsgs(chat, s.read)
  for (let i = 0; i <= msgIndex; i++) {
    const msg = unread[i]
    if (msg) read[msg.id] = true
  }
  return capRead(read)
}

/**
 * Telegram's `readHistory(max_id)` covers the anchor and everything older. By
 * id, not by index: a feed refresh may shift the unread window under the
 * attempt, and the index would then point at another message. If the message is
 * no longer in the window, the server mark still stands and the next feed shows it.
 */
function markUpToMessage(s: AppState, chatId: string, messageId: string): Record<string, true> {
  const chat = chatById(s, chatId)
  if (!chat) return s.read
  const at = chat.messages.findIndex((m) => (m.remoteId ?? m.id) === messageId)
  if (at < 0) return s.read
  const read = { ...s.read }
  for (let i = 0; i <= at; i++) read[chat.messages[i].id] = true
  return capRead(read)
}

/**
 * The read mark did not reach Telegram. The message is unread there, so the
 * glasses must stop hiding it instead of showing a counter that is not true.
 * With a message id, only what `readHistory(max_id)` would have covered is
 * brought back — one failed mark must not resurrect the whole chat.
 */
function unmarkChat(s: AppState, chatId: string, messageId?: string): AppState {
  const chat = chatById(s, chatId)
  if (!chat) return s
  const limit =
    messageId !== undefined && /^\d+$/.test(messageId) ? Number(messageId) : null
  let changed = false
  const read = { ...s.read }
  for (const msg of chat.messages) {
    if (!read[msg.id]) continue
    const id = msg.remoteId ?? msg.id
    // No id: the whole chat failed to mark. A numeric id: readHistory(max_id)
    // covered it and everything older. A demo id has no order, so only the
    // message itself can be the one the mark was about.
    const covered =
      messageId === undefined
        ? true
        : limit !== null
          ? /^\d+$/.test(id) && Number(id) <= limit
          : id === messageId
    if (!covered) continue
    delete read[msg.id]
    changed = true
  }
  return changed ? { ...s, read } : s
}

function isLongMessage(msg: MockMessage): boolean {
  // Length only: a summary may be missing (LLM not ready, chat without summaries),
  // and the full text must stay reachable anyway.
  return lineCount(msg.text) > BODY_LINES
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

export function reduce(s: AppState, e: AppEvent): AppState {
  switch (e.type) {
    case 'gesture':
      return onGesture(s, e.gesture)
    case 'listSelect':
      return onListSelect(s, e.index)
    case 'listClick':
      return onListClick(s, e.index)
    case 'menu':
      return onMenu(s, e.item)
    case 'audio':
      return onAudio(s, e.level)
    case 'foreground':
      // Re-arming the microphone is a page duty (it owns the SDK calls); the
      // logic has nothing to change, the screen stays as it was.
      return s
    case 'feed':
      return onFeed(s, e.status, e.chats, e.merge === true, e.reorder === true)
    case 'llmReplies':
      return onLlmReplies(s, e)
    case 'llmCalendarReplies':
      return onLlmCalendarReplies(s, e)
    case 'sendResult':
      return onSendResult(s, e)
    case 'voiceEmpty':
      return onVoiceEmpty(s)
    case 'unread':
      return unmarkChat(s, e.chatId, e.messageId)
    case 'heardResult':
      return onHeardResult(s, e)
    case 'eventResult':
      return onEventResultEvent(s, e)
    case 'eventWindow':
      return onEventWindow(s, e)
    case 'incomingTranscript':
      return onIncomingTranscript(s, e)
    case 'photoFailed': {
      const scr = s.screen
      if (scr.kind !== 'photo' || scr.chatId !== e.chatId || scr.msgIndex !== e.msgIndex) return s
      return { ...s, screen: { ...scr, failed: true } }
    }
    case 'tick':
      return onTick(s, e.now)
  }
}

function onGesture(s: AppState, g: Gesture): AppState {
  switch (s.screen.kind) {
    case 'chats':
      return onChats(s, g)
    case 'chat':
      return onChat(s, g)
    case 'chatEmpty':
      // ux-flow: double tap back only.
      return g === 'doubleClick' ? chatsScreen(s) : s
    case 'fulltext':
      return onFulltext(s, g)
    case 'photo':
      return onPhoto(s, g)
    case 'replies':
      return onReplies(s, g)
    case 'confirm':
      return onConfirm(s, g)
    case 'quickConfirm':
      return onQuickConfirm(s, g)
    case 'skipConfirm':
      return onSkipConfirm(s, g)
    case 'sending':
      // Waiting for Telegram's answer, no gestures (ux-flow: footer without actions).
      return s
    case 'sent':
      return onSent(s, g)
    case 'offline':
      return onOffline(s, g)
    case 'listening':
      return onListening(s, g)
    case 'heard':
      return onHeard(s, g)
    case 'eventConfirm':
      return onEventConfirm(s, g)
    case 'eventSending':
      // Waiting for Google, no gestures, like SENDING.
      return s
    case 'eventResult':
      return onEventResultScreen(s, g)
  }
}

// ---------------------------------------------------------------------------
// CHATS.
// ---------------------------------------------------------------------------

function chatsScreen(s: AppState): AppState {
  return { ...s, screen: { kind: 'chats' } }
}

/**
 * The backend feed replaces the chat list wholesale. A background refresh must
 * not move the message under the user's eyes, so the open screen and the CHATS
 * selection are carried over by id, not by index. `loading`/`error` clear the
 * list: a connected account never falls back to the demo set.
 *
 * The same goes for the row order while CHATS is open (T9): the firmware reports
 * a tap as an index into the list it drew, and the feed can land between that
 * drawing and the tap (the click is debounced for the double tap). Rebuilding
 * the order then opens a neighbour. So a snapshot only sorts the list when the
 * user is not looking at it — a deliberate refresh (`reorder`) or any other
 * screen — and otherwise keeps the rows where they are.
 */
function onFeed(
  s: AppState,
  status: FeedStatus,
  chats: MockChat[] | null,
  merge: boolean,
  reorder: boolean,
): AppState {
  const fresh = chats ?? []
  // The feed re-reads Telegram messages; the reply options and the summary it
  // already paid for are ours and must survive a refresh (id → id).
  const carried = merge && s.feedStatus === 'ready'
  const keeping =
    status === 'ready' && !reorder && s.screen.kind === 'chats' && s.feedStatus === 'ready'
  const order = keeping
    ? withKeptOrder(s.chats, fresh, carried)
    : carried
      ? withKeptChats(s.chats, fresh)
      : fresh
  const incoming = status === 'ready' ? withLlmData(s.chats, order) : []
  const next =
    status === 'demo'
      ? MOCK_CHATS
      : status === 'ready'
        ? incoming
        : []
  if (status === s.feedStatus && next === s.chats) return s

  const ids = new Set(next.map((chat) => chat.id))
  const screen =
    status === 'ready'
      ? (remapScreen(s, next) ?? { kind: 'chats' as const })
      : // A receipt is not a chat screen: neither a demo refresh nor a lost list
        // may replace SENT before the tap that leaves it.
        s.screen.kind === 'chats' || s.screen.kind === 'sent'
        ? s.screen
        : ({ kind: 'chats' } as const)

  // A disconnect drops the read map: the demo (and the next account) must not
  // inherit "already handled" from someone else's messages. A refresh inside
  // the demo keeps it — tapping "check again" must not resurrect read chats.
  const read = status === 'demo' && s.feedStatus !== 'demo' ? {} : s.read
  const candidate: AppState = { ...s, chats: next, read, screen, feedStatus: status }

  // The highlight is an index into the visible list; after a refresh the list
  // may be reordered, so find the same chat again instead of keeping the row.
  const previous = visibleChats(s)[s.selChat]
  const visible = visibleChats(candidate)
  const found = previous ? visible.findIndex((chat) => chat.id === previous.id) : -1
  const selChat =
    found >= 0 ? found : visible.length === 0 ? 0 : Math.min(s.selChat, visible.length - 1)

  return {
    ...candidate,
    selChat,
    lastChecked: status === 'ready' || status === 'demo' ? timeStr() : s.lastChecked,
    // A receipt is shown for its two seconds even when the chat has just left
    // the list (the reply marked it read); "not sent" only makes sense while
    // the chat is still there.
    flash:
      s.flash && (s.flash.key === 'sent' || ids.has(s.flash.chatId)) ? s.flash : null,
    sendingRow: s.sendingRow && ids.has(s.sendingRow) ? s.sendingRow : null,
    phoneRead: s.phoneRead && ids.has(s.phoneRead) ? s.phoneRead : null,
  }
}

/**
 * A chat that this snapshot did not carry stays on screen with its last known
 * messages. It was real a moment ago; dropping it would make one failed request
 * look like "the chat is gone", and the next full snapshot settles it.
 */
function withKeptChats(old: MockChat[], fresh: MockChat[]): MockChat[] {
  const seen = new Set(fresh.map((chat) => chat.id))
  const kept = old.filter((chat) => !seen.has(chat.id))
  return kept.length === 0 ? fresh : [...fresh, ...kept]
}

/**
 * The same rows in the same places: an existing chat is updated in its old row,
 * a newcomer is appended, a chat the snapshot no longer carries is dropped
 * (`merge` — kept, because an incomplete snapshot says nothing about it).
 *
 * This is what makes a tap safe: only an addition or a removal can move a row,
 * and both are rare enough to be worth the stale index, while "a new message
 * lifts its chat to the top" happens on every update.
 */
function withKeptOrder(old: MockChat[], fresh: MockChat[], merge: boolean): MockChat[] {
  const byId = new Map(fresh.map((chat) => [chat.id, chat]))
  const out: MockChat[] = []
  for (const chat of old) {
    const updated = byId.get(chat.id)
    if (updated) {
      out.push(updated)
      byId.delete(chat.id)
    } else if (merge) {
      out.push(chat)
    }
  }
  // What is left is the newcomer: in the snapshot's own order, after the rows
  // that were already on screen.
  return out.concat([...byId.values()])
}

/**
 * A fresh feed row carries Telegram text only. The summary and the three
 * options are LLM results that were already paid for, so they are copied onto
 * the new message with the same composite id (chat id + Telegram id).
 */
function withLlmData(old: MockChat[], fresh: MockChat[]): MockChat[] {
  const byId = new Map<string, MockMessage>()
  for (const chat of old) {
    for (const message of chat.messages) {
      if (
        message.summary !== undefined ||
        message.replies.length > 0 ||
        message.repliesReady ||
        message.calendar !== undefined ||
        message.transcript === 'done'
      ) {
        byId.set(message.id, message)
      }
    }
  }
  if (byId.size === 0) return fresh
  return fresh.map((chat) => ({
    ...chat,
    messages: chat.messages.map((message) => {
      const known = byId.get(message.id)
      if (!known) return message
      // A transcript that was already paid for survives a feed refresh: the
      // fresh row still says "Voice message", but the text is ours.
      const transcribed = known.transcript === 'done'
      return {
        ...message,
        ...(transcribed ? { text: known.text } : {}),
        ...(transcribed ? { transcript: 'done' as const } : {}),
        ...(known.summary === undefined ? {} : { summary: known.summary }),
        replies: known.replies,
        ...(known.repliesReady ? { repliesReady: true } : {}),
        ...(known.repliesPending ? { repliesPending: true } : {}),
        ...(known.calendar === undefined ? {} : { calendar: known.calendar }),
      }
    }),
  }))
}

/**
 * The same message under a refreshed list. Screens that quote or mark a message
 * keep their `msgIndex`, which would point at a neighbour after a refresh; the
 * index is moved to the message with the same id. `null` — the message is gone,
 * the caller falls back to CHATS.
 */
function remapScreen(s: AppState, next: MockChat[]): Screen | null {
  const screen = s.screen
  if (screen.kind === 'chats') return screen
  // SENT is a receipt, not a chat screen: the reply marked the message read,
  // so this chat may already have left the refreshed feed, and the receipt
  // still belongs on screen until the tap.
  if (screen.kind === 'sent') return screen
  // An attempt carries its own anchor, taken at the tap: a feed refresh under
  // SENDING/OFFLINE must not drop the screen (and with it the receipt or the
  // retry), and a quick reply must not keep the row at `sending…` forever.
  if (screen.kind === 'sending' || screen.kind === 'offline') return screen
  // The meeting attempt carries its own window and title the same way.
  if (screen.kind === 'eventSending' || screen.kind === 'eventResult') return screen
  const chat = next.find((item) => item.id === screen.chatId)
  if (!chat) return null

  // These screens do not point at one message, or point at the chat only:
  // keeping them is safe as long as the chat still exists. The meeting
  // confirmation names its message by id, not by position, so a shifted unread
  // list cannot move it.
  if (
    screen.kind === 'quickConfirm' ||
    screen.kind === 'chatEmpty' ||
    screen.kind === 'eventConfirm'
  ) {
    return screen
  }

  // Everything else remembers one message by its position in the unread list.
  // A refresh can add a newer unread (the list grows at the front) or drop one
  // read on the phone (it shrinks), so the index is moved to the same id.
  const msgIndex = 'msgIndex' in screen ? screen.msgIndex : undefined
  if (msgIndex === undefined) return screen
  const oldChat = chatById(s, screen.chatId)
  const oldMsg = oldChat ? unreadMsgs(oldChat, s.read)[msgIndex] : undefined
  if (!oldMsg) return screen
  const index = unreadMsgs(chat, s.read).findIndex((message) => message.id === oldMsg.id)
  if (index < 0) return null
  return { ...screen, msgIndex: index }
}

function onChats(s: AppState, g: Gesture): AppState {
  // Not linked to Telegram: there is nothing to open and nothing to send —
  // the screen only says what to do on the phone (ux-flow.md inventory).
  if (!s.telegramConnected) return s

  const visible = visibleChats(s)

  switch (g) {
    case 'click': {
      // Empty: tap = "check again" (idle.hint).
      if (visible.length === 0) return checkAgain(s)
      return openChat(s, clampSel(s, visible.length))
    }
    case 'doubleClick':
      // Root page: intercepted in page.ts, which calls
      // shutDownPageContainer(1). The event reaches here only if the bridge
      // stub failed to close the page — then we simply stay put.
      return s
    case 'longPress': {
      // A quick reply is being sent — the gesture is dead (ux-flow: «— (в строке sending…)»).
      if (s.sendingRow !== null) return s
      // It did not go through — holding retries the send (chats.notSent).
      if (s.flash?.key === 'notSent') {
        const chat = chatById(s, s.flash.chatId)
        if (!chat) return { ...s, flash: null }
        return {
          ...s,
          flash: null,
          sendingRow: chat.id,
          screen: {
            kind: 'sending',
            chatId: chat.id,
            // The anchor of the failed attempt, not the newest message: a feed
            // refresh under the flash would otherwise send a second copy.
            messageId: s.flash.messageId ?? anchorId(chat.messages[chat.messages.length - 1]),
            reply: s.quickReplyText,
            mode: 'quick',
            startAt: Date.now(),
          },
        }
      }
      // Normal case: quick reply into the selected chat.
      if (visible.length === 0) return s
      const chat = visible[clampSel(s, visible.length)]
      if (!chat) return s
      return { ...s, screen: { kind: 'quickConfirm', chatId: chat.id } }
    }
    case 'swipeUp':
    case 'swipeDown': {
      // The firmware moves the highlight silently; this is an approximate sync
      // of our copy for the cases when the index did not come with the event.
      if (visible.length === 0) return s
      const delta = g === 'swipeUp' ? -1 : 1
      const next = Math.min(Math.max(s.selChat + delta, 0), visible.length - 1)
      return next === s.selChat ? s : { ...s, selChat: next }
    }
    default:
      return s
  }
}

/**
 * Our copy of the native highlight can point past the end after a chat leaves
 * the list; the firmware always has a row selected, so we clamp instead of
 * falling back to the first chat (that sent quick replies to the wrong person).
 */
function clampSel(s: AppState, length: number): number {
  return Math.min(Math.max(s.selChat, 0), length - 1)
}

function checkAgain(s: AppState): AppState {
  const now = timeStr()
  // The mock inbox belongs to the demo; a real list is refreshed by the page.
  if (s.feedStatus !== 'demo') return { ...s, lastChecked: now }
  const [head, ...rest] = s.inboxQueue
  if (!head) return { ...s, lastChecked: now }
  const chats = s.chats.map((c) =>
    c.id === head.chatId ? { ...c, messages: [...c.messages, head.message] } : c,
  )
  return { ...s, chats, inboxQueue: rest, lastChecked: now }
}

function openChat(s: AppState, index: number): AppState {
  const visible = visibleChats(s)
  const chat = visible[index]
  if (!chat) return s
  // The phone may have read this chat while the glasses list still showed it.
  // Then the tap lands on a chat with nothing unread — that is the
  // «CHAT — непрочитанных нет» state from the ux-flow inventory.
  if (s.phoneRead === chat.id) {
    return {
      ...s,
      read: markAllRead(s, chat.id),
      phoneRead: null,
      selChat: index,
      screen: { kind: 'chatEmpty', chatId: chat.id },
    }
  }
  const msgs = unreadMsgs(chat, s.read)
  if (msgs.length === 0) {
    return { ...s, selChat: index, screen: { kind: 'chatEmpty', chatId: chat.id } }
  }
  return { ...s, selChat: index, screen: { kind: 'chat', chatId: chat.id, msgIndex: 0 } }
}

// ---------------------------------------------------------------------------
// CHAT and FULL TEXT.
// ---------------------------------------------------------------------------

function onChat(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'chat') return s
  const chat = chatById(s, scr.chatId)
  if (!chat) return s
  const msgs = unreadMsgs(chat, s.read)
  const msg = msgs[scr.msgIndex]
  if (msgs.length === 0) return chatsScreen(s)

  switch (g) {
    case 'click':
      return msg ? toReplies(s, scr.chatId, scr.msgIndex) : s
    case 'doubleClick':
      // Back to CHATS, the message stays unread (ux-flow).
      return chatsScreen(s)
    case 'swipeUp': {
      // Cyclic paging: after the first message comes the last.
      const prev = scr.msgIndex <= 0 ? msgs.length - 1 : scr.msgIndex - 1
      return { ...s, screen: { ...scr, msgIndex: prev } }
    }
    case 'swipeDown': {
      // Cyclic paging: after the last comes the first (24.11 fix from testing).
      const next = scr.msgIndex + 1 < msgs.length ? scr.msgIndex + 1 : 0
      return { ...s, screen: { ...scr, msgIndex: next } }
    }
    case 'longPress': {
      if (!msg) return s
      // A picture opens as a picture: the hold is "show me this", and there is
      // no text to read instead (v0.9.2).
      if (msg.photo === true || msg.sticker === true) {
        return { ...s, screen: { kind: 'photo', chatId: scr.chatId, msgIndex: scr.msgIndex } }
      }
      // One gesture, two meanings: long message — full text, short one — skip.
      if (isLongMessage(msg)) {
        return { ...s, screen: { kind: 'fulltext', chatId: scr.chatId, msgIndex: scr.msgIndex } }
      }
      return {
        ...s,
        screen: {
          kind: 'skipConfirm',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          from: 'chat',
        },
      }
    }
    default:
      return s
  }
}

/**
 * PHOTO (v0.9.2). The picture fills the screen, so there is nothing to tap:
 * the hold and the back gesture both return to CHAT, where the message is
 * still unread.
 */
function onPhoto(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'photo') return s
  if (g === 'longPress' || g === 'doubleClick') {
    return { ...s, screen: { kind: 'chat', chatId: scr.chatId, msgIndex: scr.msgIndex } }
  }
  return s
}

function onFulltext(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'fulltext') return s

  // Text overflows the body and the firmware scrolls it natively, so swipes are
  // not ours here. Tap — reply, double tap — back to CHAT, hold — skip.
  switch (g) {
    case 'click':
      return toReplies(s, scr.chatId, scr.msgIndex)
    case 'doubleClick':
      // Back to CHAT, still unread (ux-flow).
      return { ...s, screen: { kind: 'chat', chatId: scr.chatId, msgIndex: scr.msgIndex } }
    case 'longPress':
      return {
        ...s,
        screen: {
          kind: 'skipConfirm',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          from: 'fulltext',
        },
      }
    default:
      return s
  }
}

// ---------------------------------------------------------------------------
// REPLIES.
// ---------------------------------------------------------------------------

function toReplies(s: AppState, chatId: string, msgIndex: number): AppState {
  const chat = chatById(s, chatId)
  if (!chat) return s
  const msg = unreadMsgs(chat, s.read)[msgIndex]
  if (!msg) return s
  // v0.8: the screen opens at once. The two actions work without the model;
  // the variants (and the "thinking" row) follow when the first wave lands.
  const pending =
    msg.replies.length === 0 && !msg.repliesReady && s.llmConfigured && Boolean(msg.remoteId)
  const chats =
    pending && !msg.repliesPending
      ? s.chats.map((item) =>
          item.id !== chatId
            ? item
            : {
                ...item,
                messages: item.messages.map((message) =>
                  message.id === msg.id ? { ...message, repliesPending: true } : message,
                ),
              },
        )
      : s.chats
  return { ...s, chats, screen: { kind: 'replies', chatId, msgIndex, sel: 0 } }
}

/**
 * Start a recording from the given message. Both entry points (an option row on
 * REPLIES and the swipe on the empty REPLIES) produce the same screen: the
 * outcome decides whether the recording is recognized or sent as a note.
 */
function listeningAt(
  s: AppState,
  chatId: string,
  msgIndex: number,
  outcome: 'text' | 'voice',
): AppState {
  return {
    ...s,
    screen: {
      kind: 'listening',
      chatId,
      msgIndex,
      mode: 'tap',
      outcome,
      startAt: Date.now(),
      levels: [],
    },
  }
}

/**
 * What one row of REPLIES does. v0.8.3 order: dictate a text reply, record a
 * voice note, the options as they arrive (with a disabled "thinking" row while
 * the first wave is on its way), then "just read" at the bottom. The meeting is
 * offered on SENT after the send, not here. One source for the view builder,
 * the reducer and the page's read mark.
 */
export type ReplyAction =
  | { kind: 'option'; reply: string }
  | { kind: 'sayText' }
  | { kind: 'sayVoice' }
  | { kind: 'thinking' }
  | { kind: 'read' }

/** Longer than this is not a meeting the assistant can schedule from a reply. */
export const EVENT_MAX_MS = 4 * 60 * 60_000

/**
 * The one rule for a meeting window, wherever it came from: the answer to the
 * sent words. A broken or stale window is not shown at all, and the same check
 * runs again at every step where the window is about to be used
 * (SENT → ВСТРЕЧА? → СОЗДАЁТСЯ): time moves while the screen sits on the glasses.
 */
export function windowOk(fromIso: string, toIso: string, now: number): boolean {
  const from = Date.parse(fromIso)
  const to = Date.parse(toIso)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false
  if (from <= now || to <= from) return false
  return to - from <= EVENT_MAX_MS
}

/**
 * Who a meeting belongs to. Answering a message marks it read, so the chat may
 * already be gone from the refreshed feed by the time the confirmation or the
 * event title is built; the name then travels on the screen itself, and the
 * feed is only the fallback.
 */
export function personOf(s: AppState, chatId: string, carried?: string): string {
  // `||`, not `??`: an empty name is no name, and the feed may still know it.
  return carried || chatById(s, chatId)?.person || ''
}

export function replyItemCount(message: MockMessage): number {
  return 2 + message.replies.length + (message.repliesPending ? 1 : 0) + 1
}

export function replyActionOf(message: MockMessage, index: number): ReplyAction | null {
  if (index === 0) return { kind: 'sayText' }
  if (index === 1) return { kind: 'sayVoice' }
  let rest = index - 2
  // Same order as the view: the options take the rows right after the actions,
  // the "thinking" row is where the first option will appear.
  if (rest >= 0 && rest < message.replies.length) {
    return { kind: 'option', reply: message.replies[rest] as string }
  }
  rest -= message.replies.length
  if (message.repliesPending) {
    if (rest === 0) return { kind: 'thinking' }
    rest -= 1
  }
  if (rest === 0) return { kind: 'read' }
  return null
}

function onReplies(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'replies') return s

  switch (g) {
    case 'click':
      // On the glasses a list tap arrives as listClick; this path is the
      // fallback for when the index did not make it (simulator quirk).
      return onListClick(s, scr.sel)
    case 'doubleClick':
      // Back to CHAT, still unread (ux-flow).
      return { ...s, screen: { kind: 'chat', chatId: scr.chatId, msgIndex: scr.msgIndex } }
    case 'longPress':
      // Holding the temple arm starts a dictated reply (design-system.md §5.1).
      return {
        ...s,
        screen: {
          kind: 'listening',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          mode: 'hold',
          outcome: 'text',
          startAt: Date.now(),
          levels: [],
        },
      }
    case 'swipeUp':
    case 'swipeDown': {
      // Approximate selection sync (as in CHATS).
      const chat = chatById(s, scr.chatId)
      const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
      const n = msg ? replyItemCount(msg) : 0
      const delta = g === 'swipeUp' ? -1 : 1
      const next = Math.min(Math.max(scr.sel + delta, 0), n - 1)
      return next === scr.sel ? s : { ...s, screen: { ...scr, sel: next } }
    }
    default:
      return s
  }
}

/**
 * The receipt SENT shows, kept by the meeting screens: a window that turns out
 * stale at the tap must step back to the same receipt, and its chat may already
 * be out of the feed.
 */
function receiptOf(scr: Extract<Screen, { kind: 'sent' }>): SentReceipt {
  return {
    reply: scr.reply,
    at: scr.at,
    ...(scr.person === undefined ? {} : { person: scr.person }),
    ...(scr.voice === undefined ? {} : { voice: scr.voice }),
  }
}

/**
 * ВСТРЕЧА? / НЕ СОЗДАНА → SENT (ux-flow.md:47,50). `withWindow` is false when
 * the window has gone stale by the tap: the receipt comes back without an
 * offer instead of inviting a meeting in the past.
 */
function backToSent(
  scr: Extract<Screen, { kind: 'eventConfirm' | 'eventResult' }>,
  withWindow: boolean,
): Screen {
  return {
    kind: 'sent',
    chatId: scr.chatId,
    messageId: scr.messageId,
    ...scr.receipt,
    ...(withWindow ? { window: { from: scr.from, to: scr.to } } : {}),
  }
}

/** The receipt: a tap opens the meeting offer when it has one, otherwise leaves. */
function onSent(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'sent') return s
  if (g === 'doubleClick') return chatsScreen(s)
  if (g !== 'click') return s
  // No window (or no anchor to name the attempt): the receipt behaves as before.
  if (!scr.window || !scr.messageId) return chatsScreen(s)
  // The window was checked when it arrived; the person may have left the receipt
  // on screen past its start, and a meeting in the past is worse than no offer.
  if (!windowOk(scr.window.from, scr.window.to, Date.now())) {
    return { ...s, screen: { ...scr, window: undefined } }
  }
  return {
    ...s,
    screen: {
      kind: 'eventConfirm',
      chatId: scr.chatId,
      messageId: scr.messageId,
      from: scr.window.from,
      to: scr.window.to,
      receipt: receiptOf(scr),
    },
  }
}

/** The meeting confirmation: a tap creates, a double tap goes back untouched. */
function onEventConfirm(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'eventConfirm') return s
  if (g === 'click') {
    // The same check as on entry: the window may have expired while the
    // confirmation was on screen. Then nothing is created and the receipt comes
    // back without the offer.
    if (!windowOk(scr.from, scr.to, Date.now())) {
      return { ...s, screen: backToSent(scr, false) }
    }
    return { ...s, screen: { ...scr, kind: 'eventSending' } }
  }
  // "No": back to the receipt, nothing created. The offer is kept only while
  // it is still true: a stale window would draw a footer that promises a tap
  // and then silently drops it.
  if (g === 'doubleClick') {
    return { ...s, screen: backToSent(scr, windowOk(scr.from, scr.to, Date.now())) }
  }
  return s
}

/** NOT CREATED: a tap retries the same window, a double tap goes back. */
function onEventResultScreen(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'eventResult') return s
  if (scr.ok) return g === 'click' || g === 'doubleClick' ? chatsScreen(s) : s
  if (g === 'click') {
    // The retry is a new tap on "create": the window is checked again, and a
    // stale one is not worth a second failing request.
    if (!windowOk(scr.from, scr.to, Date.now())) {
      return { ...s, screen: backToSent(scr, false) }
    }
    return { ...s, screen: { ...scr, kind: 'eventSending' } }
  }
  if (g === 'doubleClick') {
    return { ...s, screen: backToSent(scr, windowOk(scr.from, scr.to, Date.now())) }
  }
  return s
}

function onEventResultEvent(
  s: AppState,
  e: Extract<AppEvent, { type: 'eventResult' }>,
): AppState {
  const scr = s.screen
  // A late answer for an older attempt must not land on a newer screen.
  if (scr.kind !== 'eventSending' || scr.chatId !== e.chatId || scr.messageId !== e.messageId) {
    return s
  }
  return { ...s, screen: { ...scr, kind: 'eventResult', ok: e.ok } }
}

/**
 * The window of the sent words arrived. It replaces the offer on the receipt,
 * and on ВСТРЕЧА? too when the person is already standing there — a late answer
 * is not lost just because the receipt left the screen. A `null` (or stale)
 * answer takes the offer away instead of leaving an older time behind.
 */
function onEventWindow(s: AppState, e: Extract<AppEvent, { type: 'eventWindow' }>): AppState {
  const scr = s.screen
  if (
    scr.kind !== 'sent' &&
    scr.kind !== 'eventConfirm' &&
    scr.kind !== 'eventSending' &&
    scr.kind !== 'eventResult'
  ) {
    return s
  }
  // Every one of these screens names the attempt by the message id, so a late
  // answer for an older send cannot land on the one on screen.
  if (scr.chatId !== e.chatId || scr.messageId !== e.messageId) return s
  // The same rule as everywhere else: a broken or stale window is no offer.
  const window = e.window && windowOk(e.window.from, e.window.to, Date.now()) ? e.window : null

  if (scr.kind === 'sent') {
    if (!window) return scr.window === undefined ? s : { ...s, screen: { ...scr, window: undefined } }
    if (scr.window?.from === window.from && scr.window?.to === window.to) return s
    return { ...s, screen: { ...scr, window } }
  }
  if (scr.kind === 'eventConfirm') {
    if (!window) return { ...s, screen: backToSent(scr, false) }
    if (scr.from === window.from && scr.to === window.to) return s
    return { ...s, screen: { ...scr, from: window.from, to: window.to } }
  }
  // СОЗДАЁТСЯ and the result: the window already left for the backend, so the
  // screen keeps the one that is being (or was) created. Renaming it here would
  // describe an event nobody asked for.
  return s
}

/**
 * The WebView brings the first wave. The data lands on the message either way;
 * the screen is already open, so it only loses the "thinking" row and clamps
 * the highlight to the new row count.
 */
function onLlmReplies(
  s: AppState,
  e: Extract<AppEvent, { type: 'llmReplies' }>,
): AppState {
  const key = `${e.chatId}#${e.messageId}`
  const oldChat = chatById(s, e.chatId)
  if (!oldChat) return s

  let touched = false
  const chats = s.chats.map((chat) => {
    if (chat.id !== e.chatId) return chat
    return {
      ...chat,
      messages: chat.messages.map((message) => {
        if (message.id !== key) return message
        touched = true
        const summary = e.ok && e.summary.trim().length > 0 ? e.summary : undefined
        return {
          ...message,
          // A failure that may pass (429, network) keeps whatever is there and
          // leaves the question open: `repliesReady` stays false, so REPLIES
          // asks again the next time the message is opened. Only a definite
          // answer closes it for good.
          replies: e.ok ? e.replies : e.retry ? message.replies : [],
          repliesReady: !e.retry,
          repliesPending: false,
          // The window is what the meeting is built from; a failed wave clears
          // whatever an older answer left (unless the request may be repeated,
          // then the last known calendar context stays).
          calendar: e.ok ? (e.calendar ?? undefined) : e.retry ? message.calendar : undefined,
          ...(summary === undefined ? {} : { summary }),
        }
      }),
    }
  })
  if (!touched) return s

  const next: AppState = { ...s, chats }
  const scr = s.screen
  if (scr.kind !== 'replies' || scr.chatId !== e.chatId) return next
  const chat = chats.find((item) => item.id === e.chatId)
  const msgs = chat ? unreadMsgs(chat, s.read) : []
  const msg = msgs[scr.msgIndex]
  // The user may have swiped to another message while the request was running.
  if (!msg || msg.id !== key) return next
  const n = replyItemCount(msg)
  return { ...next, screen: { ...scr, sel: Math.min(scr.sel, n - 1) } }
}

/**
 * The calendar-aware wave adds its option after the ones written without the
 * calendar. Nothing is removed and nothing moves up: a yes or a no is the
 * person's intent, and the native list keeps the highlight on a row index the
 * SDK does not let us set — an option inserted on top would move a different
 * row under the finger. The precise option is the last of the options because
 * it arrived last; «Просто прочитать» is always below everything.
 */
function onLlmCalendarReplies(
  s: AppState,
  e: Extract<AppEvent, { type: 'llmCalendarReplies' }>,
): AppState {
  const key = `${e.chatId}#${e.messageId}`
  const incoming = e.replies.filter((reply) => reply.trim().length > 0)
  if (incoming.length === 0) return s
  let touched = false
  // The rows above the insertion keep their indexes, so a highlight on a reply
  // or on «Сказать …» stays put. «Просто прочитать» sits after every option,
  // so it moves down and the highlight has to move with it — otherwise a tap
  // meant for "just read" lands on the option that arrived late.
  let shift = 0
  if (s.screen.kind === 'replies' && s.screen.chatId === e.chatId) {
    const chat = s.chats.find((row) => row.id === e.chatId)
    const message = chat?.messages.find((row) => row.id === key)
    const oldReplies = message?.replies.length ?? 0
    if (s.screen.sel >= 2 + oldReplies) shift = incoming.length
  }
  const chats = s.chats.map((chat) => {
    if (chat.id !== e.chatId) return chat
    return {
      ...chat,
      messages: chat.messages.map((message) => {
        if (message.id !== key) return message
        const added = incoming.filter(
          (reply) =>
            !message.replies.some((existing) => normalizeReply(existing) === normalizeReply(reply)),
        )
        if (added.length === 0) return message
        touched = true
        return { ...message, replies: [...message.replies, ...added] }
      }),
    }
  })
  if (!touched) return s
  const screen =
    shift > 0 && s.screen.kind === 'replies'
      ? { ...s.screen, sel: s.screen.sel + shift }
      : s.screen
  return { ...s, chats, screen }
}

function normalizeReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?…,;:]+$/, '')
}

// ---------------------------------------------------------------------------
// Confirmations: SEND?, QUICK REPLY?, SKIP?.
// ---------------------------------------------------------------------------

function onConfirm(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'confirm') return s
  switch (g) {
    case 'click': {
      const chat = chatById(s, scr.chatId)
      const message = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
      return {
        ...s,
        screen: {
          kind: 'sending',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          messageId: anchorId(message),
          reply: scr.reply,
          mode: 'reply',
          startAt: Date.now(),
        },
      }
    }
    case 'doubleClick':
    case 'swipeUp':
      // "No" — back where the reply came from: the transcript must not be lost
      // because someone changed their mind on the confirmation.
      if (scr.from === 'heard') {
        return {
          ...s,
          screen: {
            kind: 'heard',
            chatId: scr.chatId,
            msgIndex: scr.msgIndex,
            variant: 'ok',
            text: scr.reply,
          },
        }
      }
      return toReplies(s, scr.chatId, scr.msgIndex)
    default:
      return s
  }
}

function onQuickConfirm(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'quickConfirm') return s
  switch (g) {
    case 'click': {
      const chat = chatById(s, scr.chatId)
      return {
        ...s,
        sendingRow: scr.chatId,
        screen: {
          kind: 'sending',
          chatId: scr.chatId,
          messageId: anchorId(chat?.messages[chat.messages.length - 1]),
          reply: s.quickReplyText,
          mode: 'quick',
          startAt: Date.now(),
        },
      }
    }
    case 'doubleClick':
    case 'swipeUp':
      return chatsScreen(s)
    default:
      return s
  }
}

function onSkipConfirm(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'skipConfirm') return s
  switch (g) {
    case 'click': {
      // Skip: mark as read and drop from the list. `readHistory` reads up to
      // this message, so the local map does the same; the chat disappears once
      // the unread pool runs out.
      const chat = chatById(s, scr.chatId)
      const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
      if (!msg) return chatsScreen(s)
      return {
        ...s,
        read: markMessageRead(s, scr.chatId, scr.msgIndex),
        screen: { kind: 'chats' },
      }
    }
    case 'doubleClick':
    case 'swipeUp':
      // "No" returns where we came from (ux-flow § Подтверждения).
      if (scr.from === 'fulltext') {
        return {
          ...s,
          screen: { kind: 'fulltext', chatId: scr.chatId, msgIndex: scr.msgIndex },
        }
      }
      return { ...s, screen: { kind: 'chat', chatId: scr.chatId, msgIndex: scr.msgIndex } }
    default:
      return s
  }
}

// ---------------------------------------------------------------------------
// Send result: SENT / OFFLINE.
// ---------------------------------------------------------------------------

function onOffline(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'offline') return s
  switch (g) {
    case 'click':
      // Tap — retry (error.hint). The anchor is the one the failed attempt
      // used: a new one would get a new `random_id`. A voice note retries the
      // same recording (the page still holds it), not an empty text.
      return {
        ...s,
        screen: {
          kind: 'sending',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          messageId: scr.messageId,
          reply: scr.reply,
          mode: scr.mode,
          startAt: Date.now(),
          ...(scr.voiceText === undefined ? {} : { voiceText: scr.voiceText }),
        },
      }
    case 'swipeDown':
    case 'doubleClick':
      // Swipe ↓ — leave; the table does not describe a double tap, so it goes
      // to the same place.
      return chatsScreen(s)
    default:
      return s
  }
}

// ---------------------------------------------------------------------------
// Voice: LISTENING and HEARD. Recognition is asynchronous (v0.7): a stopped
// dictation stays on LISTENING with `phase: 'recognizing'` and is resolved by
// `heardResult`; the recording itself belongs to the page, which is the only
// layer that sees the microphone.
// ---------------------------------------------------------------------------

function onListening(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'listening') return s
  // Whisper is working: the footer says "recognizing…" and no gesture does
  // anything until the text (or its absence) arrives (task v0.7 §6).
  if (scr.phase === 'recognizing') return s

  switch (g) {
    case 'click':
      // Say it mode: a tap ends the recording. Hold mode: the finger is on the
      // temple arm, a tap never arrives here; ignore it just in case.
      if (scr.mode === 'tap') return stopListening(s)
      return s
    case 'longPressRelease':
      // Hold mode: released - stop and "recognize".
      if (scr.mode === 'hold') return stopListening(s)
      return s
    case 'doubleClick':
      // Two quick taps still mean "stop": the first tap is swallowed by the
      // double-tap window, and in the voice mode nothing else ends the
      // recording (there is no 2 s silence stop there) — ignoring it would
      // record the room until the 120 s cap.
      if (scr.mode === 'tap') return stopListening(s)
      return s
    case 'swipeUp':
      // Cancel without recognition — back to the options (ux-flow).
      return toReplies(s, scr.chatId, scr.msgIndex)
    default:
      return s
  }
}

function stopListening(s: AppState): AppState {
  const scr = s.screen
  if (scr.kind !== 'listening') return s
  // Already waiting for whisper: a second stop must not start another attempt.
  if (scr.phase === 'recognizing') return s
  const dur = Date.now() - scr.startAt
  const base = { chatId: scr.chatId, msgIndex: scr.msgIndex }

  if (scr.outcome === 'voice') {
    // The recording is the message: no recognition and no HEARD. A tap that
    // caught almost nothing goes back to the options instead of a sub-second
    // voice note.
    if (dur < MIN_RECORD_MS) return toReplies(s, scr.chatId, scr.msgIndex)
    return toSendingVoice(s, scr.chatId, scr.msgIndex)
  }

  if (dur < MIN_RECORD_MS) {
    return {
      ...s,
      screen: { kind: 'heard', ...base, variant: 'error', text: '' },
    }
  }
  // Recognition is asynchronous: the screen stays LISTENING, the microphone is
  // closed by the page, and the footer says "recognizing…" instead of showing a
  // blank HEARD. `startAt` names the attempt, so a late answer cannot overwrite
  // a newer recording.
  return { ...s, screen: { ...scr, phase: 'recognizing' } }
}

function onHeard(s: AppState, g: Gesture): AppState {
  const scr = s.screen
  if (scr.kind !== 'heard') return s

  if (scr.variant === 'error') {
    switch (g) {
      case 'click':
        // 24.11 decision: from the error go to REPLIES, not CHAT.
        return toReplies(s, scr.chatId, scr.msgIndex)
      case 'longPress':
        return startListeningAgain(s, 'hold')
      case 'swipeUp':
        // The recording still exists: "did not catch it" does not mean "did not
        // record it". The same audio goes out as a voice note (task v0.7 §7).
        return sendVoiceFrom(s, scr)
      default:
        return s
    }
  }

  // Recognized text: the firmware scrolls the body natively while it overflows,
  // so a swipe over a long transcript is a scroll and nothing else. On a text
  // that fits there is nothing to scroll, and swipe ↑ sends the recording as a
  // voice note — two outcomes of one audio (task v0.7 §7).
  const scrolls = lineCount(scr.text) > BODY_LINES
  switch (g) {
    case 'click':
      return {
        ...s,
        screen: {
          kind: 'confirm',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          reply: scr.text,
          from: 'heard',
        },
      }
    case 'longPress':
      return startListeningAgain(s, 'hold')
    case 'doubleClick':
      // Back to CHAT, still unread (ux-flow: HEARD returns to the message).
      return { ...s, screen: { kind: 'chat', chatId: scr.chatId, msgIndex: scr.msgIndex } }
    case 'swipeUp':
      return scrolls ? s : sendVoiceFrom(s, scr)
    default:
      return s
  }
}

/**
 * SENDING with the recording the page already holds, no text. The screen names
 * the attempt so a late answer resolves the same screen it came from.
 */
function toSendingVoice(
  s: AppState,
  chatId: string,
  msgIndex: number,
  voiceText?: string,
): AppState {
  const chat = chatById(s, chatId)
  const msg = chat ? unreadMsgs(chat, s.read)[msgIndex] : undefined
  return {
    ...s,
    screen: {
      kind: 'sending',
      chatId,
      msgIndex,
      messageId: anchorId(msg),
      reply: '',
      mode: 'voice',
      startAt: Date.now(),
      ...(voiceText === undefined || voiceText.trim().length === 0 ? {} : { voiceText }),
    },
  }
}

/**
 * HEARD → SENDING with the recording: the second outcome of one audio (§7). The
 * words are already known here, so they travel with the attempt — no second
 * recognition of the same recording (v0.8.3).
 */
function sendVoiceFrom(s: AppState, scr: Extract<Screen, { kind: 'heard' }>): AppState {
  return toSendingVoice(s, scr.chatId, scr.msgIndex, scr.variant === 'ok' ? scr.text : undefined)
}

function startListeningAgain(s: AppState, mode: 'hold' | 'tap'): AppState {
  const scr = s.screen
  if (scr.kind !== 'heard') return s
  return {
    ...s,
    screen: {
      kind: 'listening',
      chatId: scr.chatId,
      msgIndex: scr.msgIndex,
      mode,
      outcome: 'text',
      startAt: Date.now(),
      levels: [],
    },
  }
}

// ---------------------------------------------------------------------------
// List: firmware events.
// ---------------------------------------------------------------------------

function onListSelect(s: AppState, index: number): AppState {
  if (index < 0) return s
  switch (s.screen.kind) {
    case 'chats': {
      const n = visibleChats(s).length
      if (n === 0) return s
      const next = Math.min(index, n - 1)
      return next === s.selChat ? s : { ...s, selChat: next }
    }
    case 'replies': {
      const scr = s.screen
      const chat = chatById(s, scr.chatId)
      const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
      const n = msg ? replyItemCount(msg) : 0
      const next = Math.min(index, n - 1)
      return next === scr.sel ? s : { ...s, screen: { ...scr, sel: next } }
    }
    default:
      return s
  }
}

function onListClick(s: AppState, index: number): AppState {
  switch (s.screen.kind) {
    case 'chats': {
      const visible = visibleChats(s)
      // Simulator quirk: the index does not arrive for the first item (index 0).
      // Then the tap means the selected chat — but the selection is ours, and it
      // may be left with a big number after the list shrank (reply, skip).
      // So clamp to the bounds, otherwise the tap is silently dropped.
      const raw = index >= 0 ? index : s.selChat
      const i = Math.min(Math.max(raw, 0), visible.length - 1)
      const chat = visible[i]
      if (!chat) return s
      return openChat(s, i)
    }
    case 'replies': {
      const scr = s.screen
      const chat = chatById(s, scr.chatId)
      const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
      if (!msg) return s
      const i = index >= 0 ? index : scr.sel
      const action = replyActionOf(msg, i)
      if (!action) return s
      if (action.kind === 'option') {
        return {
          ...s,
          screen: {
            kind: 'confirm',
            chatId: scr.chatId,
            msgIndex: scr.msgIndex,
            reply: action.reply,
            from: 'replies',
          },
        }
      }
      if (action.kind === 'read') {
        // "Just read": the same local mark the SKIP? confirmation makes, without
        // the confirmation screen. The page sends it to Telegram (readHandler).
        return {
          ...s,
          read: markMessageRead(s, scr.chatId, scr.msgIndex),
          screen: { kind: 'chats' },
        }
      }
      if (action.kind === 'thinking') return s
      // "Say it (text)" / "Say it (voice message)": tap starts, tap ends
      // (design-system §5.1). The outcome decides what the recording becomes.
      return listeningAt(s, scr.chatId, scr.msgIndex, action.kind === 'sayVoice' ? 'voice' : 'text')
    }
    default:
      return s
  }
}

// ---------------------------------------------------------------------------
// Context menu (demo levers) and timers.
// ---------------------------------------------------------------------------

function onMenu(s: AppState, item: number): AppState {
  switch (item) {
    case 1:
      return { ...s, lang: s.lang === 'en' ? 'ru' : 'en' }
    case 2:
      return { ...s, backendDown: !s.backendDown }
    case 4: {
      // The backend reporting "not linked" takes the glasses back to CHATS:
      // every inner screen belongs to a conversation that cannot be reached.
      const telegramConnected = !s.telegramConnected
      if (telegramConnected) return { ...s, telegramConnected }
      return {
        ...s,
        telegramConnected,
        screen: { kind: 'chats' },
        flash: null,
        sendingRow: null,
      }
    }
    case 5: {
      // "The phone read the selected chat": the list is one tap behind, the
      // tap opens CHAT with nothing unread. Toggling again takes it back.
      const visible = visibleChats(s)
      if (visible.length === 0) return s
      const chat = visible[clampSel(s, visible.length)]
      if (!chat) return s
      return { ...s, phoneRead: s.phoneRead === chat.id ? null : chat.id }
    }
    default:
      return s
  }
}

function onTick(s: AppState, now: number): AppState {
  let next = s

  if (next.screen.kind === 'sending' && next.backendDown && now - next.screen.startAt >= SEND_MS) {
    // Only the demo lever fails by the clock; a real send waits for its answer.
    next = finishSending(next, now, false)
  }

  // The LISTENING indicator is driven by microphone chunks (`audio` events);
  // the tick only keeps the screen alive and resolves timers.
  if (next.flash && next.flash.until > 0 && now >= next.flash.until) {
    next = { ...next, flash: null }
  }

  return next
}

/** One microphone chunk → one column of the indicator; the window is 26 columns. */
function onAudio(s: AppState, level: number): AppState {
  const scr = s.screen
  if (scr.kind !== 'listening') return s
  const levels = [...scr.levels, Math.min(Math.max(level, 0), 1)]
  if (levels.length > WAVE_LEN) levels.splice(0, levels.length - WAVE_LEN)
  return { ...s, screen: { ...scr, levels } }
}

/**
 * The recognizer answered. Only the HEARD screen that asked for this very
 * recording is updated: a late answer for an older attempt is dropped, never
 * pasted over a newer transcript.
 */
function onHeardResult(
  s: AppState,
  e: Extract<AppEvent, { type: 'heardResult' }>,
): AppState {
  const scr = s.screen
  // Whisper answers the recording that is still on LISTENING. `startAt` names
  // the attempt: a late answer for a cancelled or newer recording is dropped.
  if (scr.kind !== 'listening' || scr.phase !== 'recognizing') return s
  if (scr.chatId !== e.chatId || scr.startAt !== e.attempt) return s
  const base = { chatId: scr.chatId, msgIndex: scr.msgIndex }
  if (!e.ok || e.text.trim().length === 0) {
    return { ...s, screen: { kind: 'heard', ...base, variant: 'error', text: '' } }
  }
  return { ...s, screen: { kind: 'heard', ...base, variant: 'ok', text: e.text } }
}

/**
 * An incoming voice message was transcribed. The text replaces the media word
 * on the message; a failed attempt leaves it as it is and is not repeated until
 * the feed is reloaded (otherwise every redraw would hammer the provider).
 */
function onIncomingTranscript(
  s: AppState,
  e: Extract<AppEvent, { type: 'incomingTranscript' }>,
): AppState {
  const key = `${e.chatId}#${e.messageId}`
  let touched = false
  const chats = s.chats.map((chat) => {
    if (chat.id !== e.chatId) return chat
    return {
      ...chat,
      messages: chat.messages.map((message) => {
        if (message.id !== key) return message
        touched = true
        const text = e.ok ? e.text.trim() : ''
        if (text.length === 0) return { ...message, transcript: 'failed' as const }
        return { ...message, text, transcript: 'done' as const }
      }),
    }
  })
  return touched ? { ...s, chats } : s
}

/**
 * Nothing was recorded: the microphone answered but delivered no PCM, so the
 * voice note was never uploaded. Back to the options — CHATS would look like a
 * sent message, and OFFLINE's retry would upload the same empty file.
 */
function onVoiceEmpty(s: AppState): AppState {
  const scr = s.screen
  if (scr.kind !== 'sending' || scr.mode !== 'voice') return s
  const chat = chatById(s, scr.chatId)
  const index = chat
    ? unreadMsgs(chat, s.read).findIndex((msg) => anchorId(msg) === scr.messageId)
    : -1
  if (!chat || index < 0) {
    // The anchor is gone too: there is nothing to return to.
    return { ...s, sendingRow: null, screen: { kind: 'chats' } }
  }
  return toReplies({ ...s, sendingRow: null }, scr.chatId, index)
}

/**
 * A real send is resolved by the WebView's answer, never by the clock. The
 * clock is left for the demo lever "backend not responding" only, and it can
 * only produce a failure — no timer may claim SENT.
 */
function onSendResult(s: AppState, e: Extract<AppEvent, { type: 'sendResult' }>): AppState {
  const scr = s.screen
  if (scr.kind !== 'sending' || scr.chatId !== e.chatId || scr.messageId !== e.messageId) {
    // A late answer for an older attempt: it must not put its receipt on the
    // send that is on screen now.
    return s
  }
  if (e.gone === true) {
    // The message (or the chat) is not there any more: a retry can only 404
    // again. Leave SENDING without a "not sent" flash that invites one.
    return { ...s, sendingRow: null, screen: { kind: 'chats' } }
  }
  return finishSending(s, Date.now(), e.ok, e.at)
}

function finishSending(s: AppState, now: number, ok: boolean, at?: string): AppState {
  const scr = s.screen
  if (scr.kind !== 'sending') return s
  const chat = chatById(s, scr.chatId)
  const person = chat?.person ?? ''

  if (!ok) {
    if (scr.mode === 'reply' || scr.mode === 'voice') {
      return {
        ...s,
        screen: {
          kind: 'offline',
          chatId: scr.chatId,
          msgIndex: scr.msgIndex,
          messageId: scr.messageId,
          reply: scr.reply,
          mode: scr.mode,
          ...(scr.voiceText === undefined ? {} : { voiceText: scr.voiceText }),
        },
      }
    }
    // The quick reply did not go through: the chat stays, the footer shows
    // "not sent — hold to retry" for NOT_SENT_MS — long enough to read and to
    // retry, short enough not to become a permanent screen state.
    return {
      ...s,
      sendingRow: null,
      flash: {
        key: 'notSent',
        person,
        chatId: scr.chatId,
        messageId: scr.messageId,
        until: now + LINES.NOT_SENT_MS,
      },
      screen: { kind: 'chats' },
    }
  }

  // Telegram marks the answered message read, not the whole chat: the other
  // unread messages keep the chat in the list. The QUICK REPLY draft answers
  // the chat as a whole, so it clears every message (ux-flow § Что происходит).
  const read =
    scr.mode === 'quick'
      ? markAllRead(s, scr.chatId)
      : markUpToMessage(s, scr.chatId, scr.messageId)

  if (scr.mode === 'reply' || scr.mode === 'voice') {
    const when = at ? new Date(at) : new Date(now)
    // The person travels with the receipt: after the reply the feed is
    // refreshed and this chat may already be gone from it. No window here: the
    // meeting time belongs to the words that were sent, and only `POST
    // /llm/window` can name it (v0.8.4). Until it answers, SENT has no offer.
    return {
      ...s,
      read,
      screen: {
        kind: 'sent',
        chatId: scr.chatId,
        messageId: scr.messageId,
        reply: scr.reply,
        at: timeStr(Number.isNaN(when.getTime()) ? new Date(now) : when),
        person,
        ...(scr.mode === 'voice' ? { voice: true } : {}),
      },
    }
  }

  return {
    ...s,
    read,
    sendingRow: null,
    flash: { key: 'sent', person, chatId: scr.chatId, until: now + 2000 },
    screen: { kind: 'chats' },
  }
}
