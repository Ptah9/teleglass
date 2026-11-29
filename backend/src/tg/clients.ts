/**
 * Live Telegram clients, one per purpose:
 *
 * - a **pending** client exists while a login is in progress and MUST stay alive
 *   between requests: `signIn` needs the same auth key as `sendCode`, and the
 *   second `exportLoginToken` needs the same key as the first;
 * - a **session** client is created once per stored session and reused for every
 *   later HTTP request — no new connection per call. It also reports the updates
 *   that can change the chat list to `ChangeBoard`, which is what a held
 *   `GET /chats/wait` waits on.
 *
 * Retries are intentionally off: `requestRetries: 1` means exactly one attempt,
 * so the library never re-sends `auth.sendCode`/`auth.signIn` behind our back.
 * The one repeat we do implement ourselves is a DC migration (`PHONE_MIGRATE_X`
 * / `NETWORK_MIGRATE_X`), because that request was rejected, not executed.
 * `floodSleepThreshold: 0` makes short flood waits surface as `tooMany` instead
 * of sleeping past the WebView's 10 s timeout.
 */

import {
  MTProxyTransport,
  SocksTransport,
  TelegramClient,
  type Transport,
} from 'teleproto'
import { MessageRead, NewMessage } from 'teleproto/events'
import { StringSession } from 'teleproto/sessions'
import type { Config } from '../config.js'
import { ChangeBoard } from './changes.js'

/**
 * Every client here is backed by a `StringSession`, because that is the only
 * representation the task allows in SQLite.
 */
export type TgClient = TelegramClient<StringSession>

/** One subscription: the callback and the builder it is attached with. */
type Handler = (update: unknown) => void
type Builder = Parameters<TgClient['removeEventHandler']>[1]
type Hook = [Handler, Builder]

const APP_VERSION = '0.7.0'
const CONNECT_TIMEOUT_S = 8

export class ClientRegistry {
  private readonly sessionClients = new Map<string, TgClient>()
  private readonly connecting = new Map<string, Promise<boolean>>()
  private readonly transport: Transport | undefined
  /** The handlers attached to each client, so they can be unhooked again. */
  private readonly hooks = new WeakMap<TgClient, Hook[]>()

  constructor(
    private readonly config: Config,
    /** Shared with the service that holds `GET /chats/wait`; injected in tests. */
    private readonly changes: ChangeBoard = new ChangeBoard(),
  ) {
    this.transport = buildTransport(config)
  }

  /** A fresh unauthenticated client for one login attempt. */
  createPending(): TgClient {
    return this.create(new StringSession(''), false)
  }

  /** Hands the pending client over to the session registry after a success. */
  adopt(sessionId: string, client: TgClient): void {
    const existing = this.sessionClients.get(sessionId)
    if (existing && existing !== client) {
      this.unsubscribe(existing)
      void existing.destroy().catch(() => undefined)
    }
    this.sessionClients.set(sessionId, client)
    // The login client was created before there was a session to mark; from now
    // on its updates belong to this account.
    this.subscribe(sessionId, client)
  }

  /**
   * The client for a stored session, connected lazily. Reconnects are handled by
   * the same instance, so the auth key and update state stay in one place.
   */
  async forSession(sessionId: string, sessionString: string): Promise<TgClient> {
    let client = this.sessionClients.get(sessionId)
    if (!client) {
      client = this.create(new StringSession(sessionString), true)
      this.sessionClients.set(sessionId, client)
      this.subscribe(sessionId, client)
    }
    if (client.connected) return client

    let pending = this.connecting.get(sessionId)
    if (!pending) {
      pending = client.connect().then((connected) => {
        // ECONNRESET and a reconnect during the night are ordinary here. What
        // arrived while the socket was down is behind our `pts`, so ask for the
        // difference once the link is back — otherwise a message sent in that
        // window stays invisible until some later event moves the feed.
        // Not awaited: the request that opened the client must not pay for it.
        if (connected) this.catchUp(client)
        return connected
      })
      this.connecting.set(sessionId, pending)
      pending.finally(() => this.connecting.delete(sessionId)).catch(() => undefined)
    }
    await pending
    return client
  }

  /** Drops the client of a session (logout, dead key, delete-all). */
  forget(sessionId: string): void {
    const client = this.sessionClients.get(sessionId)
    this.changes.forget(sessionId)
    if (!client) return
    this.sessionClients.delete(sessionId)
    this.unsubscribe(client)
    void client.destroy().catch(() => undefined)
  }

  async destroyAll(): Promise<void> {
    const clients = [...this.sessionClients.values()]
    this.sessionClients.clear()
    this.connecting.clear()
    // Nothing will be marked any more: a held `/chats/wait` must answer now, or
    // it keeps the process alive until its own timer fires.
    this.changes.clear()
    for (const client of clients) this.unsubscribe(client)
    await Promise.all(clients.map((client) => client.destroy().catch(() => undefined)))
  }

  /**
   * Marks the session changed on every update the feed draws: a new message in
   * a dialog, a group or a channel, and a read mark that moves the unread
   * counter. Nothing from the update is stored or logged — only the fact
   * reaches the board.
   *
   * `NewMessage`, not `Raw`: handlers run before the library expands short
   * containers (`updates._dispatch`), and a direct message or a small group
   * arrives as `UpdateShortMessage` / `UpdateShortChatMessage`. A `Raw` filter
   * on the full update classes matched neither, so the feed never woke (B1).
   * `incoming: true` is the second guard: our own send comes back as an update
   * and must not reload the list it was just sent from.
   */
  private subscribe(sessionId: string, client: TgClient): void {
    if (this.hooks.has(client)) return
    const handler = (): void => this.changes.mark(sessionId)
    const hooks: Hook[] = [
      [handler, new NewMessage({ incoming: true })],
      // Read marks have no short form and are not messages; `MessageRead` with
      // `inbox: true` is exactly "we read a chat", which is what moves `unread`.
      [handler, new MessageRead({ inbox: true })],
    ]
    for (const [callback, builder] of hooks) client.addEventHandler(callback, builder)
    this.hooks.set(client, hooks)
  }

  /** The handlers go with the client: a forgotten client must not stay hooked. */
  private unsubscribe(client: TgClient): void {
    const hooks = this.hooks.get(client)
    if (!hooks) return
    this.hooks.delete(client)
    for (const [callback, builder] of hooks) client.removeEventHandler(callback, builder)
  }

  /** Fetch what was missed; a failure is retried by the next reconnect. */
  private catchUp(client: TgClient): void {
    void client.catchUp().catch(() => undefined)
  }

  private create(session: StringSession, autoReconnect: boolean): TgClient {
    return new TelegramClient<StringSession>(
      session,
      this.config.apiId,
      this.config.apiHash,
      {
        testServers: this.config.testDc,
        connectionRetries: 2,
        requestRetries: 1,
        floodSleepThreshold: 0,
        autoReconnect,
        catchUp: false,
        timeout: CONNECT_TIMEOUT_S,
        deviceModel: 'Teleglass',
        systemVersion: process.platform,
        appVersion: APP_VERSION,
        langCode: 'en',
        systemLangCode: 'en',
        ...(this.transport ? { transport: this.transport } : {}),
      },
    ) as TgClient
  }
}

function buildTransport(config: Config): Transport | undefined {
  if (config.mtProxy) {
    const match = /^([^:]+):(\d+):(.+)$/.exec(config.mtProxy)
    if (!match) throw new Error('TG_MT_PROXY must be host:port:secret')
    const [, host, port, secret] = match
    if (!host || !port || !secret) throw new Error('TG_MT_PROXY must be host:port:secret')
    return new MTProxyTransport({ host, port: Number(port), secret })
  }
  if (config.socksProxy) {
    let url: URL
    try {
      url = new URL(config.socksProxy)
    } catch {
      throw new Error('TG_PROXY must be socks5://[user:pass@]host:port')
    }
    if (url.protocol !== 'socks5:' && url.protocol !== 'socks4:') {
      throw new Error('TG_PROXY supports socks5:// and socks4:// only')
    }
    const port = Number(url.port || (url.protocol === 'socks4:' ? 1080 : 1080))
    if (!Number.isInteger(port) || port <= 0) throw new Error('TG_PROXY port is invalid')
    return new SocksTransport({
      host: url.hostname,
      port,
      version: url.protocol === 'socks4:' ? 4 : 5,
      ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    })
  }
  return undefined
}
