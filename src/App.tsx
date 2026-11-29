import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { toBase64 } from './api/audio'
import { HEALTH_EVENT, UNAUTHORIZED_EVENT } from './api/client'
import { hasDemoFlag } from './api/demo-flags'
import { AuthError } from './api/types'
import { DebugPanel } from './dev/DebugPanel'
import { loadFeed } from './even/feed'
import { getPage, type Page } from './even/page'
import { setLang, useT } from './i18n'
import { PhoneApp } from './phone/PhoneApp'
import { MOCK_QUICK_REPLY } from './state/data'
import type { AppState } from './state/types'
import { loadSettings, saveSettings, type Settings } from './store/settings'

/**
 * One WebView, two surfaces. The phone shows `PhoneApp` (auth, chats, settings);
 * the glasses are a render target driven by `Page` (Even Hub containers). State
 * lives here, in the WebView — the glasses hold none (official FAQ).
 *
 * `?dev=1` swaps the phone surface for the glasses debug panel used during
 * development and by the simulator scripts.
 */
/**
 * The quick reply the product actually uses: an empty field in the settings
 * screen means "keep the default one". It must be the same value on the glasses
 * and in `PUT /settings`, otherwise an empty field rejects the whole payload
 * (the backend refuses an empty string) and tone, language and model stop
 * reaching the server while the screen still says "Saved".
 */
const effectiveQuickReply = (s: Settings): string =>
  s.quickReply.trim().length > 0 ? s.quickReply : MOCK_QUICK_REPLY

const toGlasses = (s: Settings, llmConfigured: boolean) => ({
  lang: s.lang,
  quickReply: effectiveQuickReply(s),
  telegramConnected: s.telegram,
  selectedChats: s.selectedChats,
  prefetch: s.prefetch,
  llmConfigured,
})

/**
 * A failed watch (the backend restarted, the laptop slept) is retried after
 * this pause rather than at once: a loop that fails instantly would hammer a
 * server that is already down.
 */
const FEED_WATCH_RETRY_MS = 5_000
/**
 * The backend answers a second concurrent wait at once, and a quiet answer that
 * returns this fast cannot have been a real hold. Pausing briefly keeps a
 * duplicated loop (a reloaded WebView, a second tab) from spinning.
 */
const FEED_WATCH_SPIN_MS = 1_000
/**
 * A settings write that failed (backend asleep, network gone) is tried again:
 * `media` = "photos may go to the model" is enforced only on the server, so a
 * lost write would leave the server sending what the person just turned off.
 */
const MIRROR_RETRY_MS = 4_000
const MIRROR_TRIES = 5

export default function App() {
  const dev = useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    return params.has('dev') || params.has('panel')
  }, [])

  const [page, setPage] = useState<Page | null>(null)
  const [appState, setAppState] = useState<AppState | null>(null)
  // QA only: `?demo=connected` opens the tabs without the fake sign-in.
  // The flag lives in the address, so the packaged build is unaffected. It is
  // read once: the first glasses frame must already agree with it.
  const bootSettings = useMemo(() => {
    const loaded = loadSettings()
    return hasDemoFlag('connected') ? { ...loaded, telegram: true } : loaded
  }, [])
  const [settings, setSettings] = useState<Settings>(bootSettings)
  // Optimistic before the first /health: `false` would show "LLM not
  // configured" for a second after boot and turn a tap into a dead end. If the
  // key is really missing, the request answers 502 in milliseconds and the
  // honest NO REPLIES screen appears.
  const [llmConfigured, setLlmConfigured] = useState(!api.demo)
  const [native, setNative] = useState<boolean | null>(null)
  const [bootFailed, setBootFailed] = useState(false)
  /** One feed request at a time: the empty-CHATS tap and foreground can race. */
  const feedBusy = useRef(false)
  /** A refresh that arrived during a request is replayed once, not dropped. */
  const feedAgain = useRef(false)
  /**
   * A replayed refresh that was deliberate (`reorder`) stays deliberate: the
   * feed that answers it may sort the list even if the request that opened it
   * was a background one (T9).
   */
  const feedReorder = useRef(false)
  /**
   * The last `/chats/wait` counter, from 0 at mount. A counter, not a clock: the
   * browser and the backend do not share a clock, and T8.1 lost events on that
   * disagreement. Every answer carries the value to continue from, including a
   * restarted backend that starts counting again.
   */
  const feedVersion = useRef(0)
  /** The in-flight request must not apply a snapshot after a disconnect. */
  const telegramNow = useRef(settings.telegram)

  // Boot the glasses page once (StrictMode mounts twice; getPage is a singleton).
  useEffect(() => {
    let alive = true
    let stop: (() => void) | undefined
    getPage(toGlasses(bootSettings, !api.demo))
      .then((p) => {
        if (!alive) return
        setPage(p)
        setNative(p.native)
        setAppState(p.state())
        stop = p.subscribe((s) => {
          setAppState(s)
          // The glasses demo lever can change the language from the temple arm;
          // adopt it into the phone setting instead of letting the screens disagree.
          setSettings((prev) => (prev.lang === s.lang ? prev : { ...prev, lang: s.lang }))
        })
      })
      .catch((err: unknown) => {
        // Never leave the screen on "connecting…" — a failed boot is a message.
        console.error('[teleglass] page failed to start:', err)
        if (alive) setBootFailed(true)
      })
    return () => {
      alive = false
      stop?.()
    }
  }, [bootSettings])

  // Settings are the single source for both surfaces: persist and push.
  useEffect(() => {
    telegramNow.current = settings.telegram
    if (!page) return
    saveSettings(settings)
    page.applySettings(toGlasses(settings, llmConfigured))
  }, [page, settings, llmConfigured])

  /**
   * Real chats for the glasses. The page cannot fetch, so the WebView does it
   * and hands over a full snapshot. A connected account never falls back to the
   * mock chats: with no list yet the screen says "checking", and a failed load
   * is an explicit error with a retry, not silence.
   *
   * `reorder` is the difference between "the user asked for this list" (first
   * load, foreground, an empty CHATS) and "something arrived" (the long-poll).
   * Only the first may rebuild the order: rows moving under a debounced tap
   * send the tap to a neighbour (T9).
   */
  const reloadFeed = useCallback(
    async (reorder: boolean): Promise<boolean> => {
      if (!page) return true
      if (!settings.telegram) {
        page.applyChats('demo', null)
        return true
      }
      if (feedBusy.current) {
        // Foreground came back, or the empty list was tapped, while a request is
        // in flight: repeat it once it finishes instead of losing the signal.
        feedAgain.current = true
        if (reorder) feedReorder.current = true
        return true
      }
      feedBusy.current = true
      let ok = true
      try {
        do {
          feedAgain.current = false
          const sortable = reorder || feedReorder.current
          feedReorder.current = false
          // A background refresh keeps the list the user already sees; "checking"
          // is only honest when there is nothing to show yet. The demo set is a
          // list too: going through "loading" would drop the read map and bring
          // back the chat that was just answered.
          const feed = page.state().feedStatus
          const known = feed === 'ready' || feed === 'demo'
          if (!known) page.applyChats('loading', null)
          try {
            // Foreground reorders and loads the whole list; a background refresh
            // is only "something changed" and takes the first few chats, so the
            // screen keeps up on an account with dozens of channels.
            const snapshot = await loadFeed(settings.selectedChats, reorder ? undefined : 8)
            if (!telegramNow.current) continue
            if (snapshot.status === 'error') {
              // A failed refresh keeps the list the user already sees; only the
              // first load has nothing to keep and says "could not load".
              ok = false
              if (!known) page.applyChats('error', null)
              else console.warn('[teleglass] feed refresh failed; keeping the current list')
            } else {
              // An incomplete snapshot still updates the chats it got; `merge`
              // keeps the ones that failed this round instead of dropping them.
              page.applyChats(
                snapshot.status,
                snapshot.chats,
                known && !snapshot.complete,
                sortable,
              )
            }
          } catch (err) {
            ok = false
            console.warn('[teleglass] the glasses feed was not loaded:', err)
            if (!known && telegramNow.current) page.applyChats('error', null)
          }
        } while (feedAgain.current && telegramNow.current)
      } finally {
        feedBusy.current = false
        feedReorder.current = false
      }
      return ok
    },
    [page, settings.telegram, settings.selectedChats],
  )

  useEffect(() => {
    void reloadFeed(true)
  }, [reloadFeed])

  /**
   * The newest `reloadFeed` for the feed watch. The watch must not restart when
   * the chat selection changes: a held request would be left behind and the
   * backend would answer the next one at once as a duplicate. The ref keeps the
   * call pointed at the current settings.
   */
  const reloadFeedRef = useRef(reloadFeed)
  useEffect(() => {
    reloadFeedRef.current = reloadFeed
  }, [reloadFeed])

  // The glasses ask for a refresh themselves: a tap on an empty CHATS, or coming
  // back to the foreground. They hold no network client — this is the hook. The
  // user asked, so the list may be sorted again (nothing is under a finger yet).
  useEffect(() => {
    if (!page) return
    page.onRefresh(() => void reloadFeed(true))
    return () => page.onRefresh(null)
  }, [page, reloadFeed])

  /**
   * The feed watches Telegram by itself (T8, v0.8.6). `GET /chats/wait` is held
   * on the backend until an MTProto update arrives, so a new message reaches the
   * glasses without a foreground and without a polling timer. One loop per
   * mounted page: the backend answers a second concurrent wait at once, which a
   * duplicate loop would turn into a busy spin.
   *
   * The held request is cancelled, not abandoned: a reloaded WebView used to
   * leave its wait on the backend until the hold expired, and the backend then
   * owned the session's only waiting slot with nobody listening (T8.1).
   */
  useEffect(() => {
    if (!page || api.demo || !settings.telegram) return

    let stopped = false
    let inFlight = false
    let timer = 0
    /** The request in flight; `abort()` on unmount and on going hidden. */
    let held: AbortController | null = null

    const step = async (): Promise<void> => {
      // A hidden tab holds no socket: the WebView is not on screen and the
      // next foreground reloads the list on its own (`page.onRefresh`).
      if (stopped || inFlight || document.hidden) return
      inFlight = true
      const started = Date.now()
      const request = new AbortController()
      held = request
      let again = true
      try {
        const change = await api.waitForChange(feedVersion.current, request.signal)
        if (stopped) return
        // The counter always moves to what the backend said: this is what keeps
        // the loop honest across a backend restart, where counting starts over.
        feedVersion.current = change.version
        if (change.changed) {
          // `reloadFeed` is already single-flight: a burst of events during a
          // fetch is coalesced there instead of opening a second request. This
          // one is background work: the rows must stay where the user saw them.
          // A failed fetch keeps the list but would lose the event for good —
          // the version has already moved — so it is retried once, quietly.
          again = false
          void reloadFeedRef.current(false).then((ok) => {
            if (ok || stopped) return
            timer = window.setTimeout(() => {
              timer = 0
              void step()
            }, FEED_WATCH_RETRY_MS)
          })
        } else if (Date.now() - started < FEED_WATCH_SPIN_MS) {
          // A quiet answer this fast is not a real hold: another wait already
          // owns the session. Retrying at once would spin for the whole hold.
          again = false
          timer = window.setTimeout(() => {
            timer = 0
            void step()
          }, FEED_WATCH_SPIN_MS)
        }
      } catch (err) {
        // Our own abort, not a failure: the page is hidden or gone, and the loop
        // must not keep asking. Nothing is logged and nothing is retried.
        if (request.signal.aborted) return
        // A 401 arrives here too; the client has already dropped the token and
        // the effect stops as soon as `settings.telegram` follows.
        console.warn('[teleglass] the feed watch was interrupted:', err)
        again = false
        timer = window.setTimeout(() => {
          timer = 0
          void step()
        }, FEED_WATCH_RETRY_MS)
      } finally {
        inFlight = false
        if (held === request) held = null
      }
      // An expired hold is the very next wait: no interval, no extra timer.
      if (again && !stopped) void step()
    }

    const onVisibility = (): void => {
      if (document.hidden) {
        held?.abort()
        return
      }
      void step()
    }

    document.addEventListener('visibilitychange', onVisibility)
    void step()

    return () => {
      stopped = true
      held?.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [page, settings.telegram])

  /**
   * REPLIES asks for options; the WebView owns the request. A failure (timeout,
   * 502, no key) is passed as `null`, and the page shows NO REPLIES — the same
   * screen as a real empty answer, never invented text.
   */
  useEffect(() => {
    if (!page) return
    page.onReplies((chatId, messageId) => {
      void api
        .replies(chatId, messageId)
        .then((result) => page.applyReplies(chatId, messageId, result))
        .catch((err: unknown) => {
          console.warn('[teleglass] replies were not generated:', err)
          // Flood control (429) and a lost network are not answers: closing the
          // message on them means two 429s in a row leave REPLIES empty forever.
          // They stay askable, so the next opening of the message tries again;
          // a definite refusal (502, no key) is an answer and ends the question.
          const retry =
            err instanceof AuthError && (err.status === 429 || err.code === 'network')
          page.applyReplies(chatId, messageId, null, retry)
        })
    })
    return () => page.onReplies(null)
  }, [page])

  /**
   * The same options, generated when the message arrives instead of when it is
   * opened (v0.8.5). The page owns the queue limits (two at a time, six a
   * minute, one attempt per message) and picks the messages; this is the
   * request itself. Its failure is invisible by design — no screen may change
   * because of background work.
   */
  useEffect(() => {
    if (!page) return
    page.onPrefetchReplies((chatId, messageId) => {
      void api
        .replies(chatId, messageId)
        .then((result) => page.applyReplies(chatId, messageId, result))
        .catch((err: unknown) => {
          // A background 429 or a lost network is expected and stays quiet: only
          // a real refusal is worth a console line, and never the message text.
          const retry =
            err instanceof AuthError && (err.status === 429 || err.code === 'network')
          if (!retry) console.warn('[teleglass] preloaded options were not generated:', err)
          page.applyReplies(chatId, messageId, null, retry)
        })
    })
    return () => page.onPrefetchReplies(null)
  }, [page])

  /**
   * The calendar-aware second wave is asked only when the options are opened,
   * never by the prefetch: preloading it would double the spend for messages
   * nobody looked at. The page knows when the message is on screen and whether
   * its first wave named a window.
   */
  useEffect(() => {
    if (!page) return
    page.onCalendarReplies((chatId, messageId) => {
      void api
        .calendarReplies(chatId, messageId)
        .then((extra) => page.applyCalendarReplies(chatId, messageId, extra.replies))
        .catch((err: unknown) => {
          console.warn('[teleglass] calendar options were not generated:', err)
        })
    })
    return () => page.onCalendarReplies(null)
  }, [page])

  /**
   * SENDING asks the WebView to send: the demo answers from its own data, the
   * backend from Telegram. Either way the page only shows the result — a
   * rejection is OFFLINE with a retry, never a fake SENT.
   */
  useEffect(() => {
    if (!page) return
    page.onSend((chatId, messageId, text, mode) => {
      void api
        .sendReply(chatId, messageId, text)
        .then((sent) => {
          page.applySend({ chatId, messageId, ok: true, at: sent.at })
          // The meeting window belongs to the words that were sent, not to the
          // question the first wave answered (v0.8.4): «Not today, sorry» must
          // not offer the time the model found for the incoming message. Only
          // this answer names a window, so a `null` clears the offer instead of
          // leaving an older one on SENT. A quick reply answers no question and
          // asks for nothing.
          if (mode !== 'quick' && text.trim().length > 0) {
            void api
              .window(chatId, messageId, text)
              .then((window) => page.applyEventWindow(chatId, messageId, window))
              .catch((err: unknown) => {
                // The sent text is the person's, not diagnostics.
                console.warn('[teleglass] the meeting time was not re-read from the reply:', err)
              })
          }
          // SENT does not wait for the mark (ux-flow § Подтверждения), but the
          // refreshed feed must see it: reload after the mark has settled.
          const marked =
            mode === 'quick' ? api.markChatRead(chatId) : api.markRead(chatId, messageId)
          marked
            .then(undefined, (err: unknown) => {
              // Telegram still counts it unread, so the glasses must stop
              // hiding it instead of showing a counter that is not true.
              console.warn('[teleglass] the read mark was not saved:', err)
              page.applyUnread(chatId, mode === 'quick' ? undefined : messageId)
            })
            .finally(() => void reloadFeed(false))
        })
        .catch((err: unknown) => {
          // No text in the log: the reply is the user's, not diagnostics.
          console.warn('[teleglass] the reply was not sent:', err)
          // 400/404 will not change on a retry: leave SENDING for CHATS instead
          // of OFFLINE, whose only action is a retry that cannot work.
          const gone = err instanceof AuthError && (err.status === 400 || err.status === 404)
          page.applySend({ chatId, messageId, ok: false, gone })
          if (gone) void reloadFeed(false)
        })
    })
    return () => page.onSend(null)
  }, [page, reloadFeed])

  useEffect(() => {
    if (!page) return
    page.onCreateEvent((input) => {
      void api
        .createEvent(input)
        .then(() =>
          page.applyEventResult({
            chatId: input.chatId,
            messageId: input.messageId,
            ok: true,
          }),
        )
        .catch((err: unknown) => {
          // The title and the attendee-free window are not diagnostics: log the
          // error only, like the reply path.
          console.warn('[teleglass] the meeting was not created:', err)
          page.applyEventResult({
            chatId: input.chatId,
            messageId: input.messageId,
            ok: false,
          })
        })
    })
    return () => page.onCreateEvent(null)
  }, [page])

  /**
   * A recording stopped: the WebView recognizes it on our backend (whisper), and
   * the page shows the text on HEARD. A refusal is passed as `ok: false` — the
   * screen says "did not catch it", never an empty transcript.
   */
  useEffect(() => {
    if (!page) return
    page.onTranscript((chatId, attempt, pcm) => {
      api
        .transcribe(toBase64(pcm), 'pcm')
        .then((result) => page.applyTranscript(chatId, attempt, { ok: true, text: result.text }))
        .catch((err: unknown) => {
          // The voice itself is never logged; only the fact of a failure.
          console.warn('[teleglass] the recording was not recognized:', err)
          page.applyTranscript(chatId, attempt, { ok: false, text: '' })
        })
    })
    return () => page.onTranscript(null)
  }, [page])

  /**
   * An incoming voice message is shown as text: the backend downloads it,
   * converts it and caches the transcript by chat + message, so opening it
   * again costs no recognition.
   */
  useEffect(() => {
    if (!page) return
    page.onIncomingTranscript((chatId, messageId) => {
      api
        .transcribeMessage(chatId, messageId)
        .then((result) => page.applyIncomingTranscript(chatId, messageId, { ok: true, text: result.text }))
        .catch((err: unknown) => {
          console.warn('[teleglass] the voice message was not transcribed:', err)
          page.applyIncomingTranscript(chatId, messageId, { ok: false, text: '' })
        })
    })
    return () => page.onIncomingTranscript(null)
  }, [page])

  /**
   * HEARD → swipe ↑ sends the same recording as a Telegram voice note. A retry
   * from OFFLINE reuses the same `chatId + messageId` anchor, so `random_id`
   * cannot produce a second note.
   *
   * v0.8.3: the reply's own words may name a time. When the first wave had no
   * window, the receipt gets the meeting offer as soon as the transcript allows:
   * the HEARD text is reused (no second recognition), LISTENING audio is
   * recognized once for this.
   */
  useEffect(() => {
    if (!page) return
    const proposeMeeting = async (
      chatId: string,
      messageId: string,
      said: string | null,
      audio: string,
    ): Promise<void> => {
      try {
        const transcript = said ?? (await api.transcribe(audio, 'pcm')).text
        // Always answered, even with nothing: a voice note that names no time
        // leaves no offer on the receipt, and nothing from an older attempt
        // survives. There is no first wave to inherit a window from (v0.8.4).
        const window =
          transcript.trim().length === 0
            ? null
            : await api.window(chatId, messageId, transcript)
        page.applyEventWindow(chatId, messageId, window)
      } catch (err: unknown) {
        // The words themselves are never logged; only the fact of a failure.
        console.warn('[teleglass] the meeting time was not found in the voice reply:', err)
      }
    }

    page.onSendVoice((chatId, messageId, pcm, text) => {
      if (!api.demo && pcm.byteLength === 0) {
        // Nothing was recorded (capture refused): a retry cannot help.
        page.applySend({ chatId, messageId, ok: false, gone: true })
        return
      }
      const audio = toBase64(pcm)
      api
        .sendVoice(chatId, messageId, audio)
        .then((sent) => {
          page.applySend({ chatId, messageId, ok: true, at: sent.at })
          // Same rule as a text reply: the answered message becomes read.
          api
            .markRead(chatId, messageId)
            .then(undefined, (err: unknown) => {
              console.warn('[teleglass] the read mark was not saved:', err)
              page.applyUnread(chatId, messageId)
            })
            .finally(() => void reloadFeed(false))
          // The meeting is read from the words of this recording, every time:
          // a voice reply never inherits a window from the incoming message.
          void proposeMeeting(chatId, messageId, text, audio)
        })
        .catch((err: unknown) => {
          console.warn('[teleglass] the voice message was not sent:', err)
          const gone = err instanceof AuthError && (err.status === 400 || err.status === 404)
          page.applySend({ chatId, messageId, ok: false, gone })
          if (gone) void reloadFeed(false)
        })
    })
    return () => page.onSendVoice(null)
  }, [page, reloadFeed])

  /**
   * SKIP? marks one message read, and only that one. Opening a chat or leaving
   * it with a double tap marks nothing (Антон, 24.11: viewing ≠ reading).
   */
  useEffect(() => {
    if (!page) return
    page.onMark((chatId, messageId) => {
      void api.markRead(chatId, messageId).catch((err: unknown) => {
        // The phone still shows it unread: put it back on the glasses and take
        // the server's list as the truth.
        console.warn('[teleglass] the read mark was not saved:', err)
        page.applyUnread(chatId, messageId)
        // A correction, not a refresh the user asked for: the row order stays.
        void reloadFeed(false)
      })
    })
    return () => page.onMark(null)
  }, [page, reloadFeed])

  /**
   * Does the backend have an LLM? `off` means no key: REPLIES must say "LLM not
   * configured" and make no request. T3 announces a saved key through
   * HEALTH_EVENT, so the glasses do not need a WebView restart to notice it.
   */
  useEffect(() => {
    let stop = false
    const load = () => {
      api
        .health()
        .then((h) => {
          if (stop) return
          setLlmConfigured(!api.demo && h.llm !== 'off')
        })
        .catch(() => undefined)
    }
    void load()
    const onHealth = () => void load()
    window.addEventListener(HEALTH_EVENT, onHealth)
    return () => {
      stop = true
      window.removeEventListener(HEALTH_EVENT, onHealth)
    }
  }, [])

  // The saved "Telegram connected" flag can outlive the backend session — that
  // is exactly how the tabs once covered a 401. One check on boot drops the
  // flag, but only on a definite answer from the backend: a failed probe (no
  // network, 500, wrong route) is not "not connected" and keeps the link.
  // The demo keeps its own stored step and is left alone.
  useEffect(() => {
    if (api.demo || hasDemoFlag('connected')) return
    let stop = false
    api
      .auth()
      .then((state) => {
        if (stop || state.step === 'connected') return
        setSettings((prev) => (prev.telegram ? { ...prev, telegram: false } : prev))
      })
      .catch(() => undefined)
    return () => {
      stop = true
    }
  }, [])

  // A 401 in the middle of a session (the Telegram link died or the token was
  // revoked) drops the flag too, so the tabs stop claiming a connection. The QA
  // flag is exempt: it exists precisely to open the tabs without a token.
  useEffect(() => {
    if (api.demo || hasDemoFlag('connected')) return
    const onLost = () => {
      setSettings((prev) => (prev.telegram ? { ...prev, telegram: false } : prev))
    }
    window.addEventListener(UNAUTHORIZED_EVENT, onLost)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onLost)
  }, [])

  // Mirror to the backend for the LLM (tone) and the server-side flow. Debounced:
  // typing a quick reply must not send a request per keystroke.
  //
  // A failed write is retried: `media` is consent to send pictures to the model,
  // and only the backend acts on it — a lost PUT would leave the server sending
  // photos the person had just turned off, while the phone showed "off".
  useEffect(() => {
    if (!page) return
    let stopped = false
    let timer = 0
    const mirror = (attempt: number) => {
      void api
        .putSettings({
          lang: settings.lang,
          quickReply: effectiveQuickReply(settings),
          tone: settings.tone,
          selectedChats: settings.selectedChats,
          llmModel: settings.llmModel,
          prefetch: settings.prefetch,
          media: settings.media,
        })
        // The backend echoes what it stored. The phone stays the source of truth
        // (the glasses read it from here, not from the server), so a mismatch is
        // only worth a line: it means the two disagree on a value, not that a
        // screen has to change under the person.
        .then((stored) => {
          if (stopped || api.demo) return
          if (stored.prefetch !== settings.prefetch) {
            console.warn('[teleglass] the backend stored another prefetch mode:', stored.prefetch)
          }
          if (typeof stored.media === 'boolean' && stored.media !== settings.media) {
            console.warn('[teleglass] the backend stored another media flag:', stored.media)
          }
        })
        .catch((err: unknown) => {
          console.warn('[teleglass] settings were not mirrored:', err)
          if (stopped || attempt + 1 >= MIRROR_TRIES) return
          timer = window.setTimeout(() => mirror(attempt + 1), MIRROR_RETRY_MS)
        })
    }
    timer = window.setTimeout(() => mirror(0), 600)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [page, settings])

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => ({ ...prev, ...patch }))
  }, [])

  // Settings stay the source of truth for both surfaces; i18next follows them.
  useEffect(() => {
    setLang(settings.lang)
  }, [settings.lang])

  const t = useT()

  if (bootFailed) {
    return (
      <div className="phone">
        <div className="auth">
          <div className="auth__success">
            <span className="h-large">{t('app.name')}</span>
            <span className="detail dim">{t('dev.bootError')}</span>
          </div>
        </div>
      </div>
    )
  }

  if (!page || !appState) {
    return (
      <div className="phone">
        <div className="auth">
          <div className="auth__success">
            <span className="h-large">{t('app.name')}</span>
            <span className="detail dim">{t('dev.connecting')}</span>
          </div>
        </div>
      </div>
    )
  }

  if (dev) {
    return <DebugPanel page={page} state={appState} native={native} />
  }

  return (
    <PhoneApp
      t={t}
      settings={settings}
      onChange={updateSettings}
    />
  )
}
