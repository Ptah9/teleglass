import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { decrypt, encrypt } from '../dist/crypto.js'
import { Db } from '../dist/db.js'
import { hashToken } from '../dist/tokens.js'

test('sessions, tokens and single-account replacement', () => {
  const db = new Db(':memory:')
  try {
    db.saveSession({
      id: 's1',
      user_id: '42',
      first_name: 'Anton',
      username: 'anton',
      enc_session: 'v1:aaa:bbb:ccc',
      test_dc: 0,
      created_at: 1,
    })
    db.putAuthToken('hash1', 's1', 1)
    assert.equal(db.getSession('s1')?.user_id, '42')
    assert.equal(db.sessionIdByTokenHash('hash1'), 's1')

    // The cache holds other people's words: a new account must not inherit them.
    db.putSttCache('user:1', '10', 'hello there', 1, 1)
    assert.equal(db.getSttCache('user:1', '10')?.text, 'hello there')
    db.putGoogleAuth({ session_id: 's1', refresh_enc: 'v1:a:b:c', scopes: 'cal', connected_at: 1 })
    db.putLlmClaim('key', '{"replies":["hi"]}', '[]', 1)

    db.saveSession({
      id: 's2',
      user_id: '43',
      first_name: 'Other',
      username: '',
      enc_session: 'v1:ddd:eee:fff',
      test_dc: 0,
      created_at: 2,
    })
    assert.equal(db.getSession('s1'), null)
    assert.equal(db.sessionIdByTokenHash('hash1'), null)
    assert.equal(db.getSession('s2')?.user_id, '43')
    assert.equal(db.getSttCache('user:1', '10'), null)
    // The Google grant and the prompt replay are the replaced account's too.
    assert.equal(db.getGoogleAuth('s1'), null)
    assert.equal(db.getLlmClaim('key', 0), null)

    db.putSttCache('user:43', '11', 'second account', 1, 2)
    db.putGoogleAuth({ session_id: 's2', refresh_enc: 'v1:d:e:f', scopes: 'cal', connected_at: 2 })
    db.putLlmClaim('key2', '{"replies":["yo"]}', '[]', 2)
    db.deleteSession('s2')
    assert.equal(db.getSession('s2'), null)
    assert.equal(db.sessionIdByTokenHash('hash1'), null)
    assert.equal(db.getSttCache('user:43', '11'), null)
    assert.equal(db.getGoogleAuth('s2'), null)
    assert.equal(db.getLlmClaim('key2', 0), null)
  } finally {
    db.close()
  }
})

test('pending rows are readable and clearable', () => {
  const db = new Db(':memory:')
  try {
    db.putPending({
      id: 'p1',
      phone: '+79991234567',
      phone_code_hash: 'hash',
      step: 'code',
      resend_at: 10,
      expires_at: 20,
      created_at: 1,
    })
    assert.equal(db.countPending(), 1)
    assert.equal(db.getPending('p1')?.phone, '+79991234567')

    db.putPending({
      id: 'p1',
      phone: '+79991234567',
      phone_code_hash: 'hash2',
      step: 'password',
      resend_at: 10,
      expires_at: 20,
      created_at: 1,
    })
    assert.equal(db.getPending('p1')?.step, 'password')

    db.deleteAllPending()
    assert.equal(db.countPending(), 0)
  } finally {
    db.close()
  }
})

test('future auth tokens keep the newest 20', () => {
  const db = new Db(':memory:')
  try {
    for (let i = 0; i < 25; i += 1) {
      db.addFutureToken(hashToken(`token-${i}`), `v1:enc-${i}`, 's1', i)
    }
    const tokens = db.futureTokens(50)
    assert.equal(tokens.length, 20)
    assert.deepEqual(tokens[0], { hash: hashToken('token-24'), enc: 'v1:enc-24' })
    assert.equal(tokens.some((row) => row.hash === hashToken('token-5')), true)
    assert.equal(tokens.some((row) => row.hash === hashToken('token-4')), false)

    // Tokens survive the session they came from (logout must not clear them).
    db.saveSession({
      id: 's1',
      user_id: '1',
      first_name: '',
      username: '',
      enc_session: 'v1:a:b:c',
      test_dc: 0,
      created_at: 1,
    })
    db.deleteSession('s1')
    assert.equal(db.futureTokens(50).length, 20)
  } finally {
    db.close()
  }
})

test('wipeAll removes sessions, tokens, settings, llm key and pending', () => {
  const db = new Db(':memory:')
  try {
    db.saveSession({
      id: 's1',
      user_id: '1',
      first_name: '',
      username: '',
      enc_session: 'v1:a:b:c',
      test_dc: 0,
      created_at: 1,
    })
    db.putAuthToken('hash', 's1', 1)
    db.putSettings(
      's1',
      {
        lang: 'en',
        quickReply: 'ok',
        tone: 'short',
        selectedChats: ['user:1'],
        llmModel: 'm',
        prefetch: 'normal',
      },
      1,
    )
    db.putLlmKey('v1:x:y:z', 1)
    db.putLlmCache('cache-key', 'short', ['a', 'b', 'c'], 1)
    db.putSttCache('user:1', '10', 'words from a voice note', 1, 1)
    db.addFutureToken(hashToken('token'), 'v1:a:b:c', 's1', 1)
    db.putPending({
      id: 'p1',
      phone: '',
      phone_code_hash: null,
      step: 'link',
      resend_at: 0,
      expires_at: 1,
      created_at: 1,
    })
    assert.equal(db.hasLlmKey(), true)
    assert.ok(db.getLlmCache('cache-key', 0))

    db.wipeAll()

    assert.equal(db.hasLlmKey(), false)
    assert.equal(db.getLlmCache('cache-key', 0), null)
    assert.equal(db.getSttCache('user:1', '10'), null)
    assert.equal(db.getSession('s1'), null)
    assert.equal(db.sessionIdByTokenHash('hash'), null)
    assert.equal(db.countPending(), 0)
    assert.deepEqual(db.futureTokens(), [])
  } finally {
    db.close()
  }
})

test('the LLM cache honours its TTL and does not outlive the session', () => {
  const db = new Db(':memory:')
  try {
    db.saveSession({
      id: 's1',
      user_id: '1',
      first_name: '',
      username: '',
      enc_session: 'v1:a:b:c',
      test_dc: 0,
      created_at: 1,
    })
    db.putLlmCache('k', 's', ['a', 'b', 'c'], 1000)
    assert.deepEqual(db.getLlmCache('k', 0), { summary: 's', replies: ['a', 'b', 'c'] })
    // Older than the 24 h window: not served.
    assert.equal(db.getLlmCache('k', 2000), null)

    db.deleteSession('s1')
    assert.equal(db.getLlmCache('k', 0), null)
  } finally {
    db.close()
  }
})

test('a replacing login does not inherit the previous settings', () => {
  const db = new Db(':memory:')
  try {
    const row = (id) => ({
      id,
      user_id: id,
      first_name: '',
      username: '',
      enc_session: 'v1:a:b:c',
      test_dc: 0,
      created_at: 1,
    })
    db.saveSession(row('s1'))
    db.putSettings(
      's1',
      {
        lang: 'ru',
        quickReply: 'ok',
        tone: 'short',
        selectedChats: ['user:1'],
        llmModel: 'm',
        prefetch: 'normal',
      },
      1,
    )
    // A row no session points at any more: the bulk delete has to catch it too.
    db.putSettings(
      'ghost',
      {
        lang: 'en',
        quickReply: '',
        tone: '',
        selectedChats: null,
        llmModel: '',
        prefetch: 'normal',
      },
      1,
    )

    db.saveSession(row('s2'))
    // `deleteSession` drops them, so replacing the account must drop them too.
    assert.equal(db.getSettings('s1'), null)
    assert.equal(db.getSettings('ghost'), null)

    db.putSettings(
      's2',
      { lang: 'en', quickReply: 'hi', tone: 'warm', selectedChats: null, llmModel: 'm', prefetch: 'normal' },
      2,
    )
    // Saving the same session again keeps its own settings.
    db.saveSession(row('s2'))
    assert.equal(db.getSettings('s2')?.lang, 'en')
  } finally {
    db.close()
  }
})

test('stt_cache drops transcripts older than a week on write', () => {
  const db = new Db(':memory:')
  try {
    const week = 7 * 24 * 60 * 60_000
    db.putSttCache('chat', '1', 'old words', 2, 1_000)
    db.putSttCache('chat', '2', 'fresh words', 2, 1_000 + week + 1)
    // Written with `now` past the TTL of the first row: it goes, the new one stays.
    assert.equal(db.getSttCache('chat', '1'), null)
    assert.equal(db.getSttCache('chat', '2')?.text, 'fresh words')
  } finally {
    db.close()
  }
})

test('a future auth token is stored as a hash plus ciphertext, never plain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-future-'))
  const file = join(dir, 'db.sqlite')
  const key = randomBytes(32)
  const raw = 'FUTURE-TOKEN-PLAINTEXT-MARKER-7b3d'
  const hash = hashToken(raw)
  try {
    const db = new Db(file)
    db.addFutureToken(hash, encrypt(raw, key, `future:${hash}`), 's1', 1)
    db.close()

    // What the table actually holds, read without our own code in the way.
    const direct = new DatabaseSync(file)
    const rows = direct.prepare('SELECT token_hash, token_enc FROM future_token').all()
    direct.close()
    assert.equal(rows.length, 1)
    assert.equal(JSON.stringify(rows).includes(raw), false, 'the token is in the table')
    assert.equal(rows[0].token_hash, hash)

    const reopened = new Db(file)
    const [row] = reopened.futureTokens()
    // The check the service does: hash the token it has, find the row, replay it.
    assert.equal(row.hash, hashToken(raw))
    assert.equal(decrypt(row.enc, key, `future:${hash}`), raw)
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an old plaintext future_token table is dropped, not migrated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-legacy-'))
  const file = join(dir, 'db.sqlite')
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec(
      `CREATE TABLE future_token (
         token TEXT PRIMARY KEY,
         session_id TEXT NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    )
    legacy.prepare('INSERT INTO future_token (token, session_id, created_at) VALUES (?, ?, ?)').run(
      'LEGACY-PLAINTEXT-TOKEN',
      's1',
      1,
    )
    legacy.close()

    const db = new Db(file)
    // The rows are gone: a code entry is the only thing the upgrade costs.
    assert.deepEqual(db.futureTokens(), [])
    db.addFutureToken(hashToken('new-token'), 'v1:a:b:c', 's2', 2)
    assert.equal(db.futureTokens().length, 1)
    db.close()

    const direct = new DatabaseSync(file)
    const columns = direct.prepare('PRAGMA table_info(future_token)').all()
    direct.close()
    assert.deepEqual(
      columns.map((column) => column.name),
      ['token_hash', 'token_enc', 'session_id', 'created_at'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings carry the media switch through putSettings and getSettings', () => {
  const db = new Db(':memory:')
  try {
    const payload = {
      lang: 'ru',
      quickReply: '',
      tone: 'short',
      selectedChats: null,
      llmModel: 'deepseek-flash',
      prefetch: 'normal',
      media: true,
    }
    db.putSettings('s1', payload, 1)
    assert.equal(db.getSettings('s1')?.media, true)

    // Off is off, not "missing": a settings row always answers the question.
    db.putSettings('s1', { ...payload, media: false }, 2)
    assert.equal(db.getSettings('s1')?.media, false)

    // A caller that predates the field (an old phone, an old test) means off.
    const { media, ...legacy } = payload
    void media
    db.putSettings('s1', legacy, 3)
    assert.equal(db.getSettings('s1')?.media, false)
  } finally {
    db.close()
  }
})

test('a settings table from before v0.9 gains the media column, rows intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teleglass-settings-'))
  const file = join(dir, 'db.sqlite')
  try {
    // v0.8.5 shape: no `media`, a row a person would hate to lose.
    const legacy = new DatabaseSync(file)
    legacy.exec(
      `CREATE TABLE settings (
         session_id TEXT PRIMARY KEY,
         lang TEXT NOT NULL DEFAULT 'en',
         quick_reply TEXT NOT NULL DEFAULT '',
         tone TEXT NOT NULL DEFAULT '',
         selected_chats TEXT,
         llm_model TEXT NOT NULL DEFAULT '',
         prefetch TEXT NOT NULL DEFAULT 'normal',
         updated_at INTEGER NOT NULL
       )`,
    )
    legacy
      .prepare(
        `INSERT INTO settings (session_id, lang, quick_reply, tone, selected_chats, llm_model, prefetch, updated_at)
         VALUES ('s1', 'ru', 'ага', 'warm', NULL, 'deepseek-flash', 'full', 1)`,
      )
      .run()
    legacy.close()

    const db = new Db(file)
    const row = db.getSettings('s1')
    assert.equal(row?.lang, 'ru')
    assert.equal(row?.tone, 'warm')
    assert.equal(row?.prefetch, 'full')
    // The new column arrives with its default: pictures are off until asked for.
    assert.equal(row?.media, false)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
