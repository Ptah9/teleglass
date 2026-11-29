import type { TFunc } from '../i18n'
import { chatById, chatLabel, personOf, unreadMsgs, visibleChats } from '../state/reducer'
import type { AppState, Screen } from '../state/types'
import { clipLines, cutBytes, cutChars, cutToChars, cutToPx, byteLength, lineCount, textWidth } from '../state/wrap'
import * as LINES from '../state/limits'
import { stamp } from './stamp'
import { eventStamp } from './event-stamp'
import { BORDER, LIST_ROWS, LIST_ROW, LVL, SLOT } from './geometry'

/**
 * A header is one 536 px line: the name gets what the fixed tail (counter,
 * voice badge) leaves. Cutting by characters overflows with wide letters —
 * the firmware wraps the line and draws a false scrollbar (design-system.md §1).
 */
function fitHeader(name: string, tail: string): string {
  const room = Math.max(1, SLOT.title.w - textWidth(tail))
  const cut = cutToPx(name, room)
  return cut.length === 0 ? tail.replace(/^ · /, '') : `${cut}${tail}`
}

/**
 * Pure screen assembly: (state, dictionary) → set of containers.
 * No SDK and no events — this module can be called from tests and from the
 * browser preview alike.
 *
 * Redraw saving rule: `shape` describes the SET of containers.
 * Same shape = update text only (textContainerUpgrade),
 * different = full rebuild. The list changes only via rebuild —
 * that is a firmware limitation, not our choice.
 */

export interface ViewText {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly content: string
  readonly level: 1 | 2 | 3 | 4
  readonly border?: { width: number; color: number; radius: number }
  /** Layer order; set only where two containers overlap (PHOTO). */
  readonly z?: number
  /** Exactly one container per screen captures events. */
  readonly capture?: boolean
}

export interface ViewList {
  readonly id: 'list'
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly items: string[]
  readonly sel: number
}

/**
 * The picture container (v0.9.2). It is created empty, like every container;
 * the bytes arrive later through `updateImageRawData` (`even/gray4.ts`).
 */
export interface ViewImage {
  readonly id: 'photo'
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  /** Layer order among the page's containers; the text layer is below. */
  readonly z: number
}

export interface View {
  /** container ids; identical → texts can be updated without rebuild. */
  readonly shape: string
  readonly texts: ViewText[]
  readonly list?: ViewList
  readonly image?: ViewImage
}

/** Shared with the logic so the footer hint and the gesture cannot disagree. */
const BODY_LINES = LINES.BODY_LINES
const SUMMARY_LINES = LINES.SUMMARY_LINES
const FULLTEXT_MAX_CHARS = LINES.FULLTEXT_MAX_CHARS
/**
 * A container above 1000 characters makes the SDK reject the whole page — the
 * screen then simply does not appear. Dictated replies and transcripts are the
 * only bodies that can get there, and they are cut here rather than dropped.
 */
const bodyText = (text: string): string => cutToChars(text, FULLTEXT_MAX_CHARS).text
/** A list row is capped at 64 characters (design-system.md §2, display.md). */
const LIST_ITEM_CHARS = 64
/**
 * The firmware rejects a list item above 63 UTF-8 bytes (simulator 26.11.2026,
 * `RebuildPageContainer validation failed: list item text length 79 exceeds
 * limit of 63 bytes`). Cyrillic is two bytes per letter, so this is the real cap.
 */
const LIST_ITEM_BYTES = 63

/**
 * LISTENING indicator: the official block ramp (design-guidelines § Glyphs).
 * One column per SDK audio chunk, the newest on the right.
 */
const WAVE = '▁▂▃▄▅▆▇█'
/** 26 blocks × 20 px = 520 px — the whole 536 px working width (measured). */
const WAVE_LEN = LINES.WAVE_LEN

/** Microphone levels → the block ramp. Silence pads the left side. */
function waveOf(levels: readonly number[]): string {
  const tail = levels
    .slice(-WAVE_LEN)
    .map((l) => WAVE[Math.min(7, Math.max(0, Math.round(l * 7)))] ?? WAVE[0]!)
    .join('')
  return (WAVE[0] ?? '').repeat(WAVE_LEN - tail.length) + tail
}

/** Text without coordinates: the slot fills them in. */
type TextSpec = Omit<ViewText, 'x' | 'y' | 'w' | 'h'> & { slot?: string }

function at(slot: string, spec: TextSpec): ViewText {
  const r = SLOT[slot] ?? SLOT.body
  return { ...spec, x: r.x, y: r.y, w: r.w, h: r.h }
}

function textsOf(specs: TextSpec[]): ViewText[] {
  return specs.map((spec) => at(spec.slot ?? 'body', spec))
}

/**
 * List window. The firmware centers the row block inside the window (measured:
 * 3 rows in 160 px → 20 px above and below), so "window over all free space"
 * with an incomplete list leaves black bands around the rows. Rule: rows go down
 * from the divider, window height = min(rows, visible rows) × 40.
 */
function listRect(count: number): { x: number; y: number; w: number; h: number } {
  const h = Math.min(count, LIST_ROWS) * LIST_ROW
  return { x: SLOT.body.x, y: SLOT.body.y, w: SLOT.body.w, h }
}

/**
 * Divider — a 1 px container with a border, not a "─" string: on a text line the
 * firmware wraps the 46th char and draws a false scrollbar on the right
 * (measured: 4×10 px at x546). Same container count — the text in it is empty.
 */
function dividerSpec(id: 'divider' | 'divider2'): TextSpec {
  return {
    id,
    slot: id,
    content: '',
    level: LVL.divider,
    border: { width: 1, color: BORDER.divider, radius: 0 },
  }
}

function shapeOf(texts: ViewText[], list?: ViewList): string {
  return texts.map((x) => x.id).join('+') + (list ? '+list' : '')
}

export function buildView(s: AppState, t: TFunc): View {
  switch (s.screen.kind) {
    case 'chats':
      return chatsView(s, t)
    case 'chat':
      return chatView(s, t)
    case 'chatEmpty':
      return chatEmptyView(s, t, s.screen.chatId)
    case 'fulltext':
      return fulltextView(s, t)
    case 'photo':
      return photoView(s, t)
    case 'replies':
      return repliesView(s, t)
    case 'eventConfirm':
      return eventConfirmView(s, t)
    case 'eventSending':
      return eventSendingView(s, t)
    case 'eventResult':
      return eventResultView(s, t)
    case 'confirm':
      return confirmView(s, t)
    case 'quickConfirm':
      return quickConfirmView(s, t)
    case 'skipConfirm':
      return skipConfirmView(s, t)
    case 'sending':
      return sendingView(s, t)
    case 'sent':
      return sentView(s, t)
    case 'offline':
      return offlineView(s, t)
    case 'listening':
      return listeningView(s, t)
    case 'heard':
      return heardView(s, t)
  }
}

// ---------------------------------------------------------------------------
// CHATS.
// ---------------------------------------------------------------------------

function chatsView(s: AppState, t: TFunc): View {
  // Telegram is not linked: there is no list to show, and the only place that
  // can fix it is the phone (ux-flow.md inventory, «Connect Telegram on your
  // phone.»). The footer stays empty — no gesture on this screen does anything.
  if (!s.telegramConnected) {
    const texts = textsOf([
      { id: 'title', slot: 'title', content: t('idle.title'), level: LVL.main },
      dividerSpec('divider'),
      { id: 'body', slot: 'body', content: t('idle.setup'), level: LVL.body, capture: true },
      { id: 'footer', slot: 'footer', content: '', level: LVL.caption },
    ])
    return { shape: shapeOf(texts), texts }
  }

  // A connected account has two honest states before the list exists; neither
  // falls back to the demo chats.
  if (s.feedStatus === 'loading') {
    const texts = textsOf([
      { id: 'title', slot: 'title', content: t('idle.title'), level: LVL.main },
      dividerSpec('divider'),
      { id: 'body', slot: 'body', content: t('chats.loading'), level: LVL.body, capture: true },
      { id: 'footer', slot: 'footer', content: '', level: LVL.caption },
    ])
    return { shape: shapeOf(texts), texts }
  }

  if (s.feedStatus === 'error') {
    const texts = textsOf([
      { id: 'title', slot: 'title', content: t('idle.title'), level: LVL.main },
      dividerSpec('divider'),
      { id: 'body', slot: 'body', content: t('chats.error'), level: LVL.body, capture: true },
      { id: 'footer', slot: 'footer', content: t('chats.retry'), level: LVL.caption },
    ])
    return { shape: shapeOf(texts), texts }
  }

  const visible = visibleChats(s)

  // The CHATS footer changes with the quick reply state: normal, sent (2 s), not sent.
  const footer = s.flash
    ? s.flash.key === 'sent'
      ? t('chats.sent', { chat: s.flash.person })
      : t('chats.notSent')
    : t('chats.hint')

  if (visible.length === 0) {
    // ux-flow: an empty list has nothing to open, so the footer offers the only
    // action that exists — checking again.
    const texts = textsOf([
      { id: 'title', slot: 'title', content: t('idle.title'), level: LVL.main },
      dividerSpec('divider'),
      { id: 'body', slot: 'body', content: t('idle.empty'), level: LVL.body, capture: true },
      { id: 'sub', slot: 'sub', content: t('idle.stamp', { time: s.lastChecked }), level: LVL.caption },
      { id: 'footer', slot: 'footer', content: t('idle.hint'), level: LVL.caption },
    ])
    return { shape: shapeOf(texts), texts }
  }

  // List window: rows are fixed by the firmware (40 px), the window is a whole
  // number of rows. That way the firmware clips and pages the list neatly on its
  // own; a window that is not a multiple of 40 (e.g. 182 px) lets a partial row
  // spill onto the footer (measured).
  // Chat row: "IVAN · PROJECT · 19:31 (3)" — the counter in (n) format
  // (ux-flow, «Что макет добавил сам» №1), the time of the last message like
  // Telegram shows it; while sending — "· sending…".
  const items = visible.map((c) => {
    const last = c.messages[c.messages.length - 1]
    const time = last ? stamp(last.at, s.lang) : '—'
    const n = unreadMsgs(c, s.read).length
    const suffix = s.sendingRow === c.id ? ` · ${t('chats.sending')}` : ''
    // A native row is one 536 px line: the name gets whatever is left after the
    // time, the counter and the sending suffix, cut by width. The 64-character
    // cap is the platform's own item limit, so it bounds the whole item too.
    const tail = t('chats.row', { chat: '', time, n }) + suffix
    const room = Math.max(1, SLOT.body.w - textWidth(tail))
    // The whole row must stay under the firmware's byte cap: give the name
    // whatever the time, counter and suffix leave.
    const name = cutToPx(
      cutBytes(chatLabel(c).toUpperCase(), Math.max(4, LIST_ITEM_BYTES - byteLength(tail))),
      room,
    )
    return cutBytes(t('chats.row', { chat: name, time, n }) + suffix, LIST_ITEM_BYTES)
  })

  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('idle.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'footer', slot: 'footer', content: footer, level: LVL.caption },
  ])
  const list: ViewList = {
    id: 'list',
    ...listRect(items.length),
    items,
    // Selection is an index in the full list: the firmware pages the list and
    // keeps the highlight on a visible row.
    sel: Math.min(Math.max(s.selChat, 0), items.length - 1),
  }
  return { shape: shapeOf(texts, list), texts, list }
}

// ---------------------------------------------------------------------------
// CHAT, empty CHAT, FULL TEXT.
// ---------------------------------------------------------------------------

function chatView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'chat') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  if (!chat) return chatsView(s, t)
  const msgs = unreadMsgs(chat, s.read)
  const msg = msgs[scr.msgIndex]
  if (!msg) return chatEmptyView(s, t, scr.chatId)

  // The counter is in the header, not the footer: the footer is taken by gestures (ux-flow § Жесты).
  // A voice note's body is a transcript, not the author's letters: the header
  // says so before the text (owner's call, 27.11) — the sub line holds the time.
  // A picture gets the same badge: the hold opens it, the body says "Photo".
  const voice = msg.voice ? ` · ${t('chat.voiceBadge')}` : ''
  const picture = msg.sticker
    ? ` · ${t('chat.stickerBadge')}`
    : msg.photo
      ? ` · ${t('chat.photoBadge')}`
      : ''
  const tail = ` · ${t('page.counter', {
    page: scr.msgIndex + 1,
    total: msgs.length,
  })}${voice}${picture}`
  const header = fitHeader(chatLabel(chat).toUpperCase(), tail)

  // One gesture, two meanings: long message → full text, short one → skip.
  // "Long" is the measured pixel height, not whether a summary happens to exist:
  // a long message without a summary is clipped with "…" on CHAT but the full
  // text must still be reachable.
  const isLong = lineCount(msg.text) > BODY_LINES
  // A picture has a word for a body ("Photo"); once the model has described it,
  // that description is the body — the hold still opens the picture itself.
  const described = (msg.photo === true || msg.sticker === true) && (msg.summary ?? '').length > 0
  const isSummary = (isLong && msg.summary !== undefined) || described
  // The author's own caption under the picture: `media` is false exactly when
  // the text is words rather than the word "Photo".
  const caption = described && msg.media !== true ? msg.text.trim() : ''

  const body = described
    ? clipLines(
        caption.length > 0
          ? `${msg.summary ?? ''}\n${t('chat.caption', { text: caption })}`
          : (msg.summary ?? ''),
        SUMMARY_LINES,
      )
    : isSummary
      ? clipLines(msg.summary ?? '', SUMMARY_LINES)
      : clipLines(msg.text, BODY_LINES)

  const specs: TextSpec[] = [
    { id: 'title', slot: 'title', content: header, level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: body, level: LVL.body, capture: true },
  ]
  // When the message arrived, always: a summary also carries its badge here.
  specs.push({
    id: 'sub',
    slot: 'sub',
    content: isSummary
      ? t('chat.metaBadge', { time: stamp(msg.at, s.lang), badge: t('chat.summaryBadge') })
      : t('chat.meta', { time: stamp(msg.at, s.lang) }),
    level: LVL.caption,
  })
  specs.push({
    id: 'footer',
    slot: 'footer',
    // A picture has no full text and nothing to skip: the hold opens it.
    content:
      msg.photo || msg.sticker
        ? t('chat.hint.photo')
        : isLong
          ? t('chat.hint.long')
          : t('chat.hint.short'),
    level: LVL.caption,
  })

  const texts = textsOf(specs)
  return { shape: shapeOf(texts), texts }
}

function chatEmptyView(s: AppState, t: TFunc, chatId: string): View {
  const chat = chatById(s, chatId)
  const header = chat ? cutChars(chatLabel(chat).toUpperCase(), 30) : t('idle.title')
  const texts = textsOf([
    { id: 'title', slot: 'title', content: header, level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: t('chat.empty'), level: LVL.body, capture: true },
    { id: 'footer', slot: 'footer', content: t('chat.emptyHint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function fulltextView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'fulltext') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  if (!chat) return chatsView(s, t)
  const msg = unreadMsgs(chat, s.read)[scr.msgIndex]
  if (!msg) return chatsView(s, t)

  // One container takes at most 1000 characters on a rebuild (display.md
  // § Content limits); Telegram messages are up to 4096. The rest stays on the
  // phone, and the sub line says so instead of silently cutting the text.
  const body = cutToChars(msg.text, FULLTEXT_MAX_CHARS)

  // The header is "{chat} · {time}": the name keeps what the badge and the time
  // leave, cut by pixels so a wide name cannot wrap the line.
  const badge = msg.voice ? ` · ${t('chat.voiceBadge')}` : ''
  const time = stamp(msg.at, s.lang)
  const room = Math.max(1, SLOT.title.w - textWidth(`${badge} · ${time}`))
  const cut = cutToPx(chatLabel(chat).toUpperCase(), room)
  const label = cut.length === 0 ? badge.replace(/^ · /, '') : `${cut}${badge}`

  const texts = textsOf([
    {
      id: 'title',
      slot: 'title',
      content: t('fulltext.title', { chat: label, time }),
      level: LVL.main,
    },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: body.text, level: LVL.body, capture: true },
    {
      id: 'sub',
      slot: 'sub',
      content: body.cut ? t('fulltext.long') : '',
      level: LVL.caption,
    },
    { id: 'footer', slot: 'footer', content: t('fulltext.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

// ---------------------------------------------------------------------------
// PHOTO (v0.9.2).
// ---------------------------------------------------------------------------

/** The picture container covers the middle band: 288 × 144 at 144, 72. */
const PHOTO_RECT: ViewImage = { id: 'photo', x: 144, y: 72, w: 288, h: 144, z: 1 }

/**
 * A photo or a static sticker, full screen. Two containers only: a text layer
 * that captures the gestures (and holds the media word when the bytes never
 * arrive) and the picture above it. Everything else stays off this screen — the
 * firmware would draw it on top of the picture.
 */
function photoView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'photo') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
  const word = msg?.sticker === true ? t('chat.sticker') : t('chat.photo')
  const texts: ViewText[] = [
    {
      id: 'body',
      // The whole canvas, edge to edge: margins would show as a frame.
      x: 0,
      y: 0,
      w: 576,
      h: 288,
      content: scr.failed === true ? word : ' ',
      level: LVL.main,
      z: 0,
      capture: true,
    },
  ]
  return { shape: `${shapeOf(texts)}+image`, texts, image: PHOTO_RECT }
}

// ---------------------------------------------------------------------------
// REPLIES.
// ---------------------------------------------------------------------------

function repliesView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'replies') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const msg = chat ? unreadMsgs(chat, s.read)[scr.msgIndex] : undefined
  if (!msg) return chatsView(s, t)

  // v0.8: the two say-it rows are available before the model answers, the
  // variants are appended as they arrive, "just read" stays at the bottom.
  // While the first wave is in flight one disabled "thinking" row sits where
  // the variants will appear: the screen is never empty and never a skeleton.
  const items = [
    cutBytes(t('options.sayText'), LIST_ITEM_BYTES),
    cutBytes(t('options.sayVoice'), LIST_ITEM_BYTES),
    ...msg.replies.map((reply) =>
      cutBytes(
        cutToPx(cutChars(reply, LIST_ITEM_CHARS), SLOT.body.w - 24),
        LIST_ITEM_BYTES,
      ),
    ),
    ...(msg.repliesPending ? [cutBytes(t('replies.thinking'), LIST_ITEM_BYTES)] : []),
    cutBytes(t('options.justRead'), LIST_ITEM_BYTES),
  ]

  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('options.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'footer', slot: 'footer', content: t('options.hint'), level: LVL.caption },
  ])
  const list: ViewList = {
    id: 'list',
    ...listRect(items.length),
    items,
    // All rows are reachable: the native list scrolls its 4-row window, as in
    // CHATS. Clamping to LIST_ROWS would make the last rows untappable.
    sel: Math.min(Math.max(scr.sel, 0), items.length - 1),
  }
  return { shape: shapeOf(texts, list), texts, list }
}

// ---------------------------------------------------------------------------
// The meeting from the reply's window (v0.8.2): confirm → created / not created.
// ---------------------------------------------------------------------------

/** `Ivan · пн 30.11 12:00–13:00` — the chat and the window, nothing invented. */
function eventLine(s: AppState, chatId: string, from: string, to: string, person?: string): string {
  // The name comes from the screen first: the answer marked the chat read, and a
  // feed refresh may already have dropped it — an empty name would print the
  // event title as «Meeting · ».
  const who = cutChars(personOf(s, chatId, person), 40)
  const when = eventStamp(from, to, s.lang)
  return who.length > 0 && when.length > 0 ? `${who} · ${when}` : when || who
}

function eventConfirmView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'eventConfirm') return chatsView(s, t)
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('event.confirm'), level: LVL.main },
    dividerSpec('divider'),
    {
      id: 'body',
      slot: 'body',
      content: eventLine(s, scr.chatId, scr.from, scr.to, scr.receipt.person),
      level: LVL.body,
      capture: true,
    },
    { id: 'footer', slot: 'footer', content: t('event.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function eventSendingView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'eventSending') return chatsView(s, t)
  // Same composition as SENDING: the window stays on screen, the footer names
  // the wait instead of offering gestures that do nothing.
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('event.confirm'), level: LVL.main },
    dividerSpec('divider'),
    {
      id: 'body',
      slot: 'body',
      content: eventLine(s, scr.chatId, scr.from, scr.to, scr.receipt.person),
      level: LVL.body,
      capture: true,
    },
    { id: 'sub', slot: 'sub', content: t('chats.sending'), level: LVL.caption },
    { id: 'footer', slot: 'footer', content: '', level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function eventResultView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'eventResult') return chatsView(s, t)
  const texts = textsOf([
    {
      id: 'title',
      slot: 'title',
      content: t(scr.ok ? 'event.done' : 'event.failed'),
      level: LVL.main,
    },
    dividerSpec('divider'),
    {
      id: 'body',
      slot: 'body',
      content: eventLine(s, scr.chatId, scr.from, scr.to, scr.receipt.person),
      level: LVL.body,
      capture: true,
    },
    // Created: the tap leaves for the chats. Not created: the same footer as
    // the confirmation, because the tap retries the same window.
    { id: 'footer', slot: 'footer', content: t(scr.ok ? 'sent.hint' : 'event.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

// ---------------------------------------------------------------------------
// Confirmations and the send result: one composition of 5 containers,
// only the text changes — SEND? → SENDING → SENT go without rebuild.
// ---------------------------------------------------------------------------

function confirmView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'confirm') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const to = chat ? t('confirm.to', { chat: cutChars(chatLabel(chat), 40) }) : ''
  // The reply is quoted in full: long ones overflow and the firmware scrolls them.
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('confirm.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: bodyText(`"${scr.reply}"`), level: LVL.body, capture: true },
    { id: 'sub', slot: 'sub', content: to, level: LVL.caption },
    { id: 'footer', slot: 'footer', content: t('confirm.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function quickConfirmView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'quickConfirm') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const n = chat ? unreadMsgs(chat, s.read).length : 0
  const to = chat ? t('quickReply.to', { chat: cutChars(chatLabel(chat), 30), n }) : ''
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('quickReply.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: `"${s.quickReplyText}"`, level: LVL.body, capture: true },
    { id: 'sub', slot: 'sub', content: to, level: LVL.caption },
    { id: 'footer', slot: 'footer', content: t('quickReply.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function skipConfirmView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'skipConfirm') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const msgs = chat ? unreadMsgs(chat, s.read) : []
  const meta = chat
    ? t('skip.meta', {
        chat: cutChars(chatLabel(chat).toUpperCase(), 20),
        page: Math.min(scr.msgIndex + 1, msgs.length),
        total: msgs.length,
      })
    : ''
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('skip.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: t('skip.body'), level: LVL.body, capture: true },
    { id: 'sub', slot: 'sub', content: meta, level: LVL.caption },
    { id: 'footer', slot: 'footer', content: t('skip.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function sendingView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'sending') return chatsView(s, t)
  const voice = scr.mode === 'voice'
  const isQuick = scr.mode === 'quick'
  const texts = textsOf([
    {
      id: 'title',
      slot: 'title',
      content: voice ? t('voice.sending.title') : isQuick ? t('quickReply.title') : t('confirm.title'),
      level: LVL.main,
    },
    dividerSpec('divider'),
    {
      id: 'body',
      slot: 'body',
      content: voice ? t('voice.body') : bodyText(`"${scr.reply}"`),
      level: LVL.body,
      capture: true,
    },
    // Footer without actions — "waiting, no gestures" (ux-flow, SENDING).
    { id: 'sub', slot: 'sub', content: t('chats.sending'), level: LVL.caption },
    { id: 'footer', slot: 'footer', content: '', level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

function sentView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'sent') return chatsView(s, t)
  const chat = chatById(s, scr.chatId)
  const person = scr.person ?? chat?.person ?? ''
  const stamp = person ? `${scr.at} · ${cutChars(person, 30)}` : scr.at
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('sent.title'), level: LVL.main },
    dividerSpec('divider'),
    {
      id: 'body',
      slot: 'body',
      content: scr.voice ? t('voice.body') : bodyText(`"${scr.reply}"`),
      level: LVL.body,
      capture: true,
    },
    { id: 'sub', slot: 'sub', content: stamp, level: LVL.caption },
    {
      id: 'footer',
      slot: 'footer',
      // The receipt is where the meeting is offered (v0.8.3): a second tap
      // opens the confirmation, double tap just leaves.
      content: t(scr.window ? 'event.afterSend' : 'sent.hint'),
      level: LVL.caption,
    },
  ])
  return { shape: shapeOf(texts), texts }
}

function offlineView(s: AppState, t: TFunc): View {
  const voice = s.screen.kind === 'offline' && s.screen.mode === 'voice'
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('error.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: t('error.body'), level: LVL.body, capture: true },
    {
      id: 'sub',
      slot: 'sub',
      content: voice ? t('voice.notSent') : t('error.sub'),
      level: LVL.caption,
    },
    { id: 'footer', slot: 'footer', content: t('error.hint'), level: LVL.caption },
  ])
  return { shape: shapeOf(texts), texts }
}

// ---------------------------------------------------------------------------
// Voice.
// ---------------------------------------------------------------------------

/**
 * LISTENING footer. How the recording was started decides the second action:
 * the hold has no fingers left for a swipe, so the cancel hint goes there.
 */
function listeningHint(scr: Extract<Screen, { kind: 'listening' }>, t: TFunc): string {
  // The mic is closed and whisper works: the footer is the only place that can
  // say so, and a blank screen while waiting is forbidden (task v0.7 §6).
  if (scr.phase === 'recognizing') return t('voice.listening.recognizing')
  return scr.mode === 'hold' ? t('voice.listening.hint') : t('voice.listening.hintTap')
}

function listeningView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'listening') return chatsView(s, t)
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('voice.listening.title'), level: LVL.main },
    dividerSpec('divider'),
    {
      id: 'indicator',
      slot: 'indicator',
      content: waveOf(scr.levels),
      level: LVL.main,
      capture: true,
    },
    dividerSpec('divider2'),
    {
      id: 'footer',
      slot: 'footer',
      content: listeningHint(scr, t),
      level: LVL.caption,
    },
  ])
  return { shape: shapeOf(texts), texts }
}

function heardView(s: AppState, t: TFunc): View {
  const scr = s.screen
  if (scr.kind !== 'heard') return chatsView(s, t)

  if (scr.variant === 'error') {
    const texts = textsOf([
      { id: 'title', slot: 'title', content: t('voice.heard.title'), level: LVL.main },
      dividerSpec('divider'),
      { id: 'body', slot: 'body', content: t('voice.error.body'), level: LVL.body, capture: true },
      { id: 'sub', slot: 'sub', content: '', level: LVL.caption },
      { id: 'footer', slot: 'footer', content: t('voice.heard.errorHint'), level: LVL.caption },
    ])
    return { shape: shapeOf(texts), texts }
  }

  // The transcript is handed to the firmware as is: the body is event-capturing,
  // so the firmware scrolls overflowing text itself and draws its own scrollbar.
  // Our own rail/slider is not needed (and would duplicate the stock one).
  // The footer says "scroll" only when there is something to scroll: on a text
  // that fits, swipe ↑ sends the recording as a voice note (task v0.7 §7).
  const scrolls = lineCount(scr.text) > BODY_LINES
  const texts = textsOf([
    { id: 'title', slot: 'title', content: t('voice.heard.title'), level: LVL.main },
    dividerSpec('divider'),
    { id: 'body', slot: 'body', content: bodyText(scr.text), level: LVL.body, capture: true },
    { id: 'sub', slot: 'sub', content: '', level: LVL.caption },
    {
      id: 'footer',
      slot: 'footer',
      content: scrolls ? t('voice.heard.scrollHint') : t('voice.heard.hint'),
      level: LVL.caption,
    },
  ])
  return { shape: shapeOf(texts), texts }
}
