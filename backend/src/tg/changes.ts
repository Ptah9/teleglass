/**
 * "This account has something new" — the only thing the glasses can be woken
 * by. The WebView holds `GET /chats/wait` open; an MTProto update for the same
 * session resolves that wait, and the phone fetches `GET /chats` itself.
 *
 * Only the fact and a counter are stored here: no message text, no chat id, no
 * sender. A read mark counts as a change too — the unread counter lives in the
 * same list, so the feed has to be fetched again for it as well.
 *
 * The counter, not the clock: the WebView compared a browser `Date.now()` with
 * the backend's own time and silently lost events when the two disagreed (T8.1).
 */

/** What a held request answers: the fact and the version to continue from. */
export interface ChangeAnswer {
  changed: boolean
  version: number
}

/** How long one `GET /chats/wait` is held before it answers "nothing yet". */
export const CHANGE_HOLD_MS = 25_000

interface Waiter {
  /** Always clears this waiter's abort listener before it answers. */
  resolve: (answer: ChangeAnswer) => void
  timer: ReturnType<typeof setTimeout>
}

export class ChangeBoard {
  /** `sessionId → version`; each update is exactly one more than the last. */
  private readonly versions = new Map<string, number>()
  /** At most one held request per session, so a reloaded WebView cannot pile up. */
  private readonly waiting = new Map<string, Waiter>()

  /**
   * An update arrived for this session. The counter is monotonic: two updates in
   * the same millisecond must still be two versions, otherwise the second change
   * would be answered as "nothing yet" to a client that saw the first.
   */
  mark(sessionId: string): void {
    const version = this.version(sessionId) + 1
    this.versions.set(sessionId, version)
    this.settle(sessionId, { changed: true, version })
  }

  /** The last version of this session; 0 means "never changed since boot". */
  version(sessionId: string): number {
    return this.versions.get(sessionId) ?? 0
  }

  /**
   * Resolves as soon as the session changes, or `{ changed: false }` after
   * `holdMs`. A second concurrent wait on the same session answers immediately:
   * the caller's loop is duplicated (two tabs, a reloaded WebView), and a queue
   * of sockets is worse than one round trip. `signal` releases the wait as soon
   * as the client hangs up, so a departed WebView does not own the slot.
   */
  wait(
    sessionId: string,
    version: number,
    holdMs: number,
    signal?: AbortSignal,
  ): Promise<ChangeAnswer> {
    const current = this.version(sessionId)
    if (current > version) return Promise.resolve({ changed: true, version: current })
    // A client from a previous backend process (or the previous account) may
    // carry a version this board has never reached, since the counter starts at
    // zero. Waiting would hold for the full timeout and then answer with the
    // board's number anyway; answer at once so the caller re-syncs instead of
    // hanging on a phantom future (final review S2).
    if (version > current) return Promise.resolve({ changed: false, version: current })
    if (signal?.aborted) return Promise.resolve({ changed: false, version: current })
    if (this.waiting.has(sessionId)) return Promise.resolve({ changed: false, version: current })

    return new Promise<ChangeAnswer>((resolve) => {
      const entry: Waiter = {
        resolve: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
        timer: setTimeout(() => {
          // Only this entry may be released: a newer wait could already own the
          // session when an old timer surfaces.
          if (this.waiting.get(sessionId) !== entry) return
          this.waiting.delete(sessionId)
          entry.resolve({ changed: false, version: this.version(sessionId) })
        }, holdMs),
      }
      const onAbort = (): void => {
        this.settle(sessionId, { changed: false, version: this.version(sessionId) })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      // A pending wait must not keep the process alive on shutdown.
      entry.timer.unref?.()
      this.waiting.set(sessionId, entry)
    })
  }

  /** The session is gone (logout, delete-all, dead key): release its waiter. */
  forget(sessionId: string): void {
    this.versions.delete(sessionId)
    this.settle(sessionId, { changed: false, version: 0 })
  }

  /** Shutdown: nothing will ever be marked, so held requests must not linger. */
  clear(): void {
    for (const sessionId of [...this.waiting.keys()]) {
      this.settle(sessionId, { changed: false, version: 0 })
    }
    this.versions.clear()
  }

  private settle(sessionId: string, answer: ChangeAnswer): void {
    const waiter = this.waiting.get(sessionId)
    if (!waiter) return
    this.waiting.delete(sessionId)
    clearTimeout(waiter.timer)
    waiter.resolve(answer)
  }
}
