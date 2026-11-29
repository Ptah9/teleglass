/**
 * SQLite storage. One account, one session: the schema is deliberately small.
 *
 * `enc_session` and `enc_key` are AES-256-GCM blobs (see `crypto.ts`), never
 * the plaintext session string or LLM key.
 *
 * `pending` mirrors the in-memory login attempt. It is written for TTL and
 * bookkeeping, and dropped on boot: a pending login only works on the client
 * instance that owns the auth key, so a restarted backend cannot continue it.
 *
 * `future_token` outlives `session` on purpose: the whole point of a future
 * auth token is logging in again without the code after a logout. The row keeps
 * only `sha256(token)` as its key and the token encrypted, so a database copy
 * cannot be replayed against Telegram.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SettingsPayload } from './contract.js'

export interface SessionRow {
  id: string
  user_id: string
  first_name: string
  username: string
  enc_session: string
  test_dc: number
  created_at: number
}

export interface PendingRow {
  id: string
  phone: string
  phone_code_hash: string | null
  step: string
  resend_at: number
  expires_at: number
  created_at: number
}

export interface SettingsRow {
  lang: string
  quick_reply: string
  tone: string
  selected_chats: string | null
  llm_model: string
  prefetch: string
  /** Photos and stickers in the model's context; the column is 0/1. */
  media: boolean
}

export interface CachedReply {
  summary: string
  replies: string[]
}

/** The refresh token and the grant behind one Telegram login. */
export interface GoogleAuthRow {
  session_id: string
  refresh_enc: string
  scopes: string
  connected_at: number
}

/**
 * One stored future auth token: `hash` is `sha256(token)` and identifies the
 * token, `enc` is the token itself, encrypted by the caller because this layer
 * has no key (the same rule as `enc_session`).
 */
export interface FutureTokenRow {
  hash: string
  enc: string
}

const FUTURE_TOKEN_SCHEMA = `
CREATE TABLE IF NOT EXISTS future_token (
  token_hash TEXT PRIMARY KEY,
  token_enc TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  enc_session TEXT NOT NULL,
  test_dc INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_token (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_token_session ON auth_token(session_id);

CREATE TABLE IF NOT EXISTS settings (
  session_id TEXT PRIMARY KEY,
  lang TEXT NOT NULL DEFAULT 'en',
  quick_reply TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT '',
  selected_chats TEXT,
  llm_model TEXT NOT NULL DEFAULT '',
  prefetch TEXT NOT NULL DEFAULT 'normal',
  media INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enc_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

${FUTURE_TOKEN_SCHEMA}

CREATE TABLE IF NOT EXISTS pending (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL DEFAULT '',
  phone_code_hash TEXT,
  step TEXT NOT NULL,
  resend_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  replies TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stt_cache (
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  text TEXT NOT NULL,
  seconds INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE TABLE IF NOT EXISTS google_auth (
  session_id TEXT PRIMARY KEY,
  refresh_enc TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '',
  connected_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_claim (
  cache_key TEXT PRIMARY KEY,
  answer TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`

/**
 * A transcript of someone's voice note is text the account produced, not a log:
 * it is useful while the message is fresh and pointless after a week. Purged on
 * write, so the table cannot grow without a bound (T4).
 */
const STT_TTL_MS = 7 * 24 * 60 * 60_000

export class Db {
  private readonly db: DatabaseSync
  private closed = false

  constructor(filename: string) {
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true })
    }
    this.db = new DatabaseSync(filename)
    if (filename !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec(SCHEMA)
    this.dropLegacyFutureTokens()
    this.ensureSettingsColumns()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /**
   * `future_token` used to keep the token itself. A row cannot be rehashed in
   * place, and a future auth token is only a shortcut for the next login: the
   * table is dropped and recreated on the first start with the new schema, so no
   * plaintext token survives the upgrade. Losing those rows costs one code entry
   * and nothing else (T4).
   */
  private dropLegacyFutureTokens(): void {
    const columns = this.db.prepare('PRAGMA table_info(future_token)').all() as unknown as Array<{
      name: string
    }>
    if (columns.some((column) => column.name === 'token_hash')) return
    this.db.exec('DROP TABLE future_token')
    this.db.exec(FUTURE_TOKEN_SCHEMA)
  }

  /**
   * A file written before v0.8.5 has a `settings` table without `prefetch`, and
   * one before v0.9 has none of `media`. Unlike `future_token`, this row is the
   * person's own settings (tone, chat list, model), so the table is extended in
   * place: `ADD COLUMN` with a default keeps every existing row and gives old
   * ones `normal` / off. Each column is checked on its own — an early return on
   * the first one would leave the second missing after an upgrade.
   */
  private ensureSettingsColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(settings)').all() as unknown as Array<{
      name: string
    }>
    const names = new Set(columns.map((column) => column.name))
    if (!names.has('prefetch')) {
      this.db.exec("ALTER TABLE settings ADD COLUMN prefetch TEXT NOT NULL DEFAULT 'normal'")
    }
    if (!names.has('media')) {
      this.db.exec('ALTER TABLE settings ADD COLUMN media INTEGER NOT NULL DEFAULT 0')
    }
  }

  // ---- session -----------------------------------------------------------

  /** Single account: saving a session replaces any previous one. */
  saveSession(row: SessionRow): void {
    this.transaction(() => {
      const others = this.db.prepare('SELECT id FROM session WHERE id <> ?').all(row.id) as Array<{
        id: string
      }>
      for (const other of others) {
        this.db.prepare('DELETE FROM auth_token WHERE session_id = ?').run(other.id)
        this.db.prepare('DELETE FROM google_auth WHERE session_id = ?').run(other.id)
      }
      this.db.prepare('DELETE FROM session WHERE id <> ?').run(row.id)
      // The previous account's settings are the previous account's: `deleteSession`
      // always dropped them, and a replacement that kept them would leave a
      // stranger's chat list and tone in the file (and on the next login, if an
      // id ever repeated) (T4).
      this.db.prepare('DELETE FROM settings WHERE session_id <> ?').run(row.id)
      if (others.length > 0) {
        // Replacing the account must not leave another login's message text in
        // the LLM cache or the prompt replay; `deleteSession` makes the same
        // promise.
        this.db.exec('DELETE FROM llm_cache')
        this.db.exec('DELETE FROM stt_cache')
        this.db.exec('DELETE FROM llm_claim')
      }
      this.db
        .prepare(
          `INSERT INTO session (id, user_id, first_name, username, enc_session, test_dc, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             user_id = excluded.user_id,
             first_name = excluded.first_name,
             username = excluded.username,
             enc_session = excluded.enc_session,
             test_dc = excluded.test_dc`,
        )
        .run(
          row.id,
          row.user_id,
          row.first_name,
          row.username,
          row.enc_session,
          row.test_dc,
          row.created_at,
        )
    })
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM session WHERE id = ?').get(id)
    return (row as unknown as SessionRow | undefined) ?? null
  }

  deleteSession(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM auth_token WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM settings WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM google_auth WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM session WHERE id = ?').run(id)
      // The cache holds message-derived text; it must not outlive the account
      // and be served to a different login.
      this.db.exec('DELETE FROM llm_cache')
      this.db.exec('DELETE FROM stt_cache')
      this.db.exec('DELETE FROM llm_claim')
    })
  }

  // ---- bearer tokens -----------------------------------------------------

  putAuthToken(tokenHash: string, sessionId: string, now: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO auth_token (token_hash, session_id, created_at) VALUES (?, ?, ?)')
      .run(tokenHash, sessionId, now)
  }

  /** The session a bearer token belongs to, or null for an unknown token. */
  sessionIdByTokenHash(tokenHash: string): string | null {
    const row = this.db
      .prepare('SELECT session_id FROM auth_token WHERE token_hash = ?')
      .get(tokenHash) as unknown as { session_id: string } | undefined
    return row?.session_id ?? null
  }

  deleteAuthToken(tokenHash: string): void {
    this.db.prepare('DELETE FROM auth_token WHERE token_hash = ?').run(tokenHash)
  }

  // ---- pending login -----------------------------------------------------

  putPending(row: PendingRow): void {
    this.db
      .prepare(
        `INSERT INTO pending (id, phone, phone_code_hash, step, resend_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           phone = excluded.phone,
           phone_code_hash = excluded.phone_code_hash,
           step = excluded.step,
           resend_at = excluded.resend_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        row.id,
        row.phone,
        row.phone_code_hash,
        row.step,
        row.resend_at,
        row.expires_at,
        row.created_at,
      )
  }

  getPending(id: string): PendingRow | null {
    const row = this.db.prepare('SELECT * FROM pending WHERE id = ?').get(id)
    return (row as unknown as PendingRow | undefined) ?? null
  }

  deletePending(id: string): void {
    this.db.prepare('DELETE FROM pending WHERE id = ?').run(id)
  }

  deleteAllPending(): void {
    this.db.prepare('DELETE FROM pending').run()
  }

  countPending(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM pending').get() as unknown as {
      n: number
    }
    return Number(row.n)
  }

  // ---- settings ----------------------------------------------------------

  putSettings(sessionId: string, payload: SettingsPayload, now: number): void {
    this.db
      .prepare(
        `INSERT INTO settings (session_id, lang, quick_reply, tone, selected_chats, llm_model, prefetch, media, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           lang = excluded.lang,
           quick_reply = excluded.quick_reply,
           tone = excluded.tone,
           selected_chats = excluded.selected_chats,
           llm_model = excluded.llm_model,
           prefetch = excluded.prefetch,
           media = excluded.media,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        payload.lang,
        payload.quickReply,
        payload.tone,
        payload.selectedChats === null ? null : JSON.stringify(payload.selectedChats),
        payload.llmModel,
        payload.prefetch,
        // A caller that predates the field (an old phone, a test) means "off",
        // not "fail": the handler already normalises it, this is the floor.
        payload.media === true ? 1 : 0,
        now,
      )
  }

  /** Settings the LLM needs: tone, language fallback, model, media. */
  getSettings(sessionId: string): SettingsRow | null {
    const row = this.db
      .prepare(
        'SELECT lang, quick_reply, tone, selected_chats, llm_model, prefetch, media FROM settings WHERE session_id = ?',
      )
      .get(sessionId) as unknown as (Omit<SettingsRow, 'media'> & { media: number }) | undefined
    if (!row) return null
    return { ...row, media: row.media === 1 }
  }

  /**
   * A model the phone has chosen at least once, or `''`. Used by the health
   * check in auto mode: after a restart nothing is discovered yet, but a stored
   * choice means answers can still be produced (v0.9.1).
   */
  storedModel(): string {
    const row = this.db
      .prepare("SELECT llm_model FROM settings WHERE llm_model <> '' LIMIT 1")
      .get() as unknown as { llm_model?: unknown } | undefined
    return typeof row?.llm_model === 'string' ? row.llm_model : ''
  }

  // ---- LLM key -----------------------------------------------------------

  putLlmKey(encrypted: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO llm_key (id, enc_key, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enc_key = excluded.enc_key, updated_at = excluded.updated_at`,
      )
      .run(encrypted, now)
  }

  /** The AES-GCM blob, never the plaintext key. */
  getLlmKey(): string | null {
    const row = this.db.prepare('SELECT enc_key FROM llm_key WHERE id = 1').get() as unknown as
      | { enc_key: string }
      | undefined
    return row?.enc_key ?? null
  }

  hasLlmKey(): boolean {
    const row = this.db.prepare('SELECT 1 AS one FROM llm_key WHERE id = 1').get()
    return row !== undefined
  }

  // ---- LLM reply cache ---------------------------------------------------

  getLlmCache(cacheKey: string, minCreatedAt: number): CachedReply | null {
    const row = this.db
      .prepare('SELECT summary, replies, created_at FROM llm_cache WHERE cache_key = ?')
      .get(cacheKey) as unknown as
      | { summary: string; replies: string; created_at: number }
      | undefined
    if (!row || row.created_at < minCreatedAt) return null
    try {
      const replies = JSON.parse(row.replies) as unknown
      if (!Array.isArray(replies) || replies.some((item) => typeof item !== 'string')) return null
      return { summary: row.summary, replies: replies as string[] }
    } catch {
      return null
    }
  }

  putLlmCache(cacheKey: string, summary: string, replies: string[], now: number): void {
    this.db
      .prepare(
        `INSERT INTO llm_cache (cache_key, summary, replies, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           summary = excluded.summary,
           replies = excluded.replies,
           created_at = excluded.created_at`,
      )
      .run(cacheKey, summary, JSON.stringify(replies), now)
  }

  deleteExpiredLlmCache(before: number): void {
    this.db.prepare('DELETE FROM llm_cache WHERE created_at < ?').run(before)
  }

  // ---- speech-to-text cache ----------------------------------------------

  /**
   * One voice message is recognized once: `chatId + messageId` identifies the
   * recording, and the transcript does not change under it. Rows older than
   * `STT_TTL_MS` are dropped on every write, and the rest die with the account.
   */
  getSttCache(chatId: string, messageId: string): { text: string; seconds: number } | null {
    const row = this.db
      .prepare('SELECT text, seconds FROM stt_cache WHERE chat_id = ? AND message_id = ?')
      .get(chatId, messageId) as unknown as { text: string; seconds: number } | undefined
    return row ?? null
  }

  putSttCache(
    chatId: string,
    messageId: string,
    text: string,
    seconds: number,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO stt_cache (chat_id, message_id, text, seconds, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO UPDATE SET
           text = excluded.text,
           seconds = excluded.seconds,
           created_at = excluded.created_at`,
      )
      .run(chatId, messageId, text, Math.max(0, Math.round(seconds)), now)
    this.db.prepare('DELETE FROM stt_cache WHERE created_at < ?').run(now - STT_TTL_MS)
  }

  // ---- Google grant ------------------------------------------------------

  putGoogleAuth(row: GoogleAuthRow): void {
    this.db
      .prepare(
        `INSERT INTO google_auth (session_id, refresh_enc, scopes, connected_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           refresh_enc = excluded.refresh_enc,
           scopes = excluded.scopes,
           connected_at = excluded.connected_at`,
      )
      .run(row.session_id, row.refresh_enc, row.scopes, row.connected_at)
  }

  /** The encrypted refresh token; the plaintext never reaches this layer. */
  getGoogleAuth(sessionId: string): GoogleAuthRow | null {
    const row = this.db
      .prepare('SELECT * FROM google_auth WHERE session_id = ?')
      .get(sessionId)
    return (row as unknown as GoogleAuthRow | undefined) ?? null
  }

  deleteGoogleAuth(sessionId: string): void {
    this.db.prepare('DELETE FROM google_auth WHERE session_id = ?').run(sessionId)
  }

  // ---- calendar-aware wave ----------------------------------------------

  /**
   * The first LLM answer verbatim, so the second provider call can replay it as
   * the `assistant` turn, plus the exact prompt bytes that produced it: the
   * second call must be the same session, not a rebuild that drifted by a
   * minute ("сейчас 18:04") or by a refreshed feed. It is prompt-derived text
   * and dies with the account, like `llm_cache`.
   */
  putLlmClaim(cacheKey: string, answer: string, prompt: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO llm_claim (cache_key, answer, prompt, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           answer = excluded.answer,
           prompt = excluded.prompt,
           created_at = excluded.created_at`,
      )
      .run(cacheKey, answer, prompt, now)
  }

  getLlmClaim(cacheKey: string, minCreatedAt: number): { answer: string; prompt: string } | null {
    const row = this.db
      .prepare('SELECT answer, prompt, created_at FROM llm_claim WHERE cache_key = ?')
      .get(cacheKey) as unknown as
      | { answer: string; prompt: string; created_at: number }
      | undefined
    if (!row || row.created_at < minCreatedAt) return null
    return { answer: row.answer, prompt: row.prompt }
  }

  deleteExpiredLlmClaim(before: number): void {
    this.db.prepare('DELETE FROM llm_claim WHERE created_at < ?').run(before)
  }

  // ---- future auth tokens ------------------------------------------------

  addFutureToken(hash: string, enc: string, sessionId: string, now: number): void {
    this.transaction(() => {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO future_token (token_hash, token_enc, session_id, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(hash, enc, sessionId, now)
      // The server keeps at most 20; old ones are evicted.
      this.db
        .prepare(
          `DELETE FROM future_token WHERE token_hash NOT IN (
             SELECT token_hash FROM future_token ORDER BY created_at DESC, rowid DESC LIMIT 20
           )`,
        )
        .run()
    })
  }

  /** Newest first: `hash` identifies the row, `enc` is what the caller decrypts. */
  futureTokens(limit = 20): FutureTokenRow[] {
    const rows = this.db
      .prepare(
        'SELECT token_hash, token_enc FROM future_token ORDER BY created_at DESC, rowid DESC LIMIT ?',
      )
      .all(limit) as unknown as Array<{ token_hash: string; token_enc: string }>
    return rows.map((row) => ({ hash: row.token_hash, enc: row.token_enc }))
  }

  // ---- whole-database cleanup -------------------------------------------

  wipeAll(): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM auth_token')
      this.db.exec('DELETE FROM settings')
      this.db.exec('DELETE FROM llm_key')
      this.db.exec('DELETE FROM llm_cache')
      this.db.exec('DELETE FROM stt_cache')
      this.db.exec('DELETE FROM llm_claim')
      this.db.exec('DELETE FROM google_auth')
      this.db.exec('DELETE FROM future_token')
      this.db.exec('DELETE FROM pending')
      this.db.exec('DELETE FROM session')
    })
    // Rewrites the file so a deleted ciphertext is not left in free pages.
    this.db.exec('VACUUM')
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* the transaction is already gone */
      }
      throw err
    }
  }
}
