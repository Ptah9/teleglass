import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createHttpServer } from '../dist/http/server.js'
import { encrypt } from '../dist/crypto.js'
import { ContractError } from '../dist/contract.js'
import { Db } from '../dist/db.js'
import { handle } from '../dist/http/handler.js'
import { Logger } from '../dist/log.js'
import { hashToken } from '../dist/tokens.js'
import { ChangeBoard } from '../dist/tg/changes.js'
import { TelegramAuthService } from '../dist/tg/service.js'

const TOKEN = 'wait-test-token'
const SESSION = 's1'

const quiet = new Logger('error', { write: () => true })

function config() {
  return {
    apiId: 1,
    apiHash: 'a'.repeat(32),
    testDc: true,
    host: '127.0.0.1',
    port: 8787,
    dbPath: ':memory:',
    corsOrigins: [],
    encKey: randomBytes(32),
    socksProxy: null,
    mtProxy: null,
    llmBaseUrl: 'https://llm.example',
    llmApiKey: null,
    llmModel: 'deepseek-flash',
    llmModels: [],
  }
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A registry that mirrors the real one where it matters to `waitForChange`: a
 * client is created once, and that creation is also where the update handler is
 * attached. `handlers` therefore proves the subscription exists — with the old
 * service nothing raised the client, so a restart left it empty.
 */
function fakeRegistry({ fail = null } = {}) {
  const calls = []
  const forgotten = []
  const handlers = []
  let client = null
  return {
    calls,
    forgotten,
    handlers,
    forSession(sessionId, sessionString) {
      calls.push([sessionId, sessionString])
      if (fail) return Promise.reject(fail)
      if (!client) {
        client = {
          addEventHandler(handler) {
            handlers.push(handler)
          },
        }
      }
      return Promise.resolve(client)
    },
    forget(sessionId) {
      forgotten.push(sessionId)
    },
  }
}

/** The service with its own board and a shortened hold: no real Telegram here. */
function harness({ holdMs = 5_000, registry = fakeRegistry(), log = quiet } = {}) {
  const board = new ChangeBoard()
  const cfg = config()
  const db = new Db(':memory:')
  db.saveSession({
    id: SESSION,
    user_id: '42',
    first_name: 'Account',
    username: 'account',
    // A real login never stores an empty string; the wait now refuses one.
    enc_session: encrypt('session-blob', cfg.encKey, `session:${SESSION}`),
    test_dc: 1,
    created_at: 1,
  })
  db.putAuthToken(hashToken(TOKEN), SESSION, 1)
  const service = new TelegramAuthService({
    config: cfg,
    db,
    clients: registry,
    log,
    changes: board,
    changesHoldMs: holdMs,
  })
  return { service, board, db, registry, close: () => db.close() }
}

// ---- the board -----------------------------------------------------------

test('every update is one version, even several in the same millisecond', () => {
  const board = new ChangeBoard()
  const seen = []
  for (let i = 0; i < 3; i += 1) {
    board.mark(SESSION)
    seen.push(board.version(SESSION))
  }
  assert.deepEqual(seen, [1, 2, 3])
  assert.equal(board.version('another-session'), 0)
})

// ---- the service ---------------------------------------------------------

test('an update during the wait answers at once with the new version', async () => {
  const h = harness()
  try {
    const waiting = h.service.waitForChange(TOKEN, 0)
    // The client must be up before anything is held.
    await tick()
    assert.equal(h.registry.calls.length, 1, 'the wait raised the client')
    h.board.mark(SESSION)

    const answer = await waiting
    assert.deepEqual(answer, { changed: true, version: 1 })
  } finally {
    h.close()
  }
})

test('a change after the version the client sent is answered immediately', async () => {
  const h = harness({ holdMs: 100 })
  try {
    h.board.mark(SESSION)
    h.board.mark(SESSION)
    const started = Date.now()

    const answer = await h.service.waitForChange(TOKEN, 1)
    assert.deepEqual(answer, { changed: true, version: 2 })
    assert.ok(Date.now() - started < 1_000, 'no hold when the change is already there')
    // The same answer for a client that is up to date: nothing new, after a hold.
    const stale = await h.service.waitForChange(TOKEN, 2)
    assert.deepEqual(stale, { changed: false, version: 2 })
  } finally {
    h.close()
  }
})

test('nothing new: the hold expires into changed:false with the same version', async () => {
  const h = harness({ holdMs: 50 })
  try {
    const started = Date.now()
    const answer = await h.service.waitForChange(TOKEN, 0)
    assert.deepEqual(answer, { changed: false, version: 0 })
    assert.ok(Date.now() - started >= 40, 'the request was actually held')
  } finally {
    h.close()
  }
})

test('a second wait on the same session answers at once and does not stack', async () => {
  const h = harness({ holdMs: 2_000 })
  try {
    const first = h.service.waitForChange(TOKEN, 0)
    await tick()
    const started = Date.now()

    const second = await h.service.waitForChange(TOKEN, 0)
    assert.deepEqual(second, { changed: false, version: 0 })
    assert.ok(Date.now() - started < 500, 'the duplicate did not wait for the hold')

    h.board.mark(SESSION)
    assert.deepEqual(await first, { changed: true, version: 1 }, 'the original wait is still served')
  } finally {
    h.close()
  }
})

test('a token without a session is 401 and no client is raised', async () => {
  const h = harness()
  try {
    await assert.rejects(h.service.waitForChange(null, 0), (err) => err.status === 401)
    await assert.rejects(h.service.waitForChange('unknown-token', 0), (err) => err.status === 401)
    assert.deepEqual(h.registry.calls, [])
  } finally {
    h.close()
  }
})

test('a dead session is 401 at once, and its row is dropped', async () => {
  const dead = new Error('auth key is gone')
  dead.errorMessage = 'AUTH_KEY_UNREGISTERED'
  const h = harness({ registry: fakeRegistry({ fail: dead }) })
  try {
    const started = Date.now()
    await assert.rejects(
      h.service.waitForChange(TOKEN, 0),
      (err) => err instanceof ContractError && err.status === 401,
    )
    assert.ok(Date.now() - started < 1_000, 'not a 25 s hold on a session that cannot work')
    assert.equal(h.db.getSession(SESSION), null, 'the dead row is removed')
    assert.deepEqual(h.registry.forgotten, [SESSION])
  } finally {
    h.close()
  }
})

test('a stored session the master key cannot open is 401, not a hold', async () => {
  const h = harness()
  try {
    // Same row, another key: exactly what an ENC key change leaves behind.
    h.db.saveSession({
      id: SESSION,
      user_id: '42',
      first_name: 'Account',
      username: 'account',
      enc_session: encrypt('session-blob', randomBytes(32), `session:${SESSION}`),
      test_dc: 1,
      created_at: 1,
    })
    await assert.rejects(
      h.service.waitForChange(TOKEN, 0),
      (err) => err instanceof ContractError && err.status === 401,
    )
    assert.equal(h.db.getSession(SESSION), null)
  } finally {
    h.close()
  }
})

test('a client that cannot come up answers changed:false and logs the event only', async () => {
  const lines = []
  const log = new Logger('warn', {
    write(chunk) {
      lines.push(JSON.parse(chunk))
      return true
    },
  })
  const h = harness({ holdMs: 25_000, log, registry: fakeRegistry({ fail: new Error('no route') }) })
  try {
    const started = Date.now()
    const answer = await h.service.waitForChange(TOKEN, 3)
    // Not `0`: a board that saw events keeps its version even with no client.
    assert.deepEqual(answer, { changed: false, version: 0 })
    assert.ok(Date.now() - started < 1_000, 'the next wait retries instead of holding')
    assert.equal(h.db.getSession(SESSION) !== null, true, 'a network failure keeps the session')
    const event = lines.find((line) => line.event === 'auth.wait.noClient')
    assert.ok(event, 'auth.wait.noClient is logged')
    // The log line carries the account, never a chat or a message body.
    assert.deepEqual(Object.keys(event).sort(), ['event', 'level', 't', 'userId'])
  } finally {
    h.close()
  }
})

test('a closed connection releases the waiter and frees the slot', async () => {
  const h = harness({ holdMs: 5_000 })
  try {
    const held = new AbortController()
    const first = h.service.waitForChange(TOKEN, 0, held.signal)
    await tick()
    held.abort()
    assert.deepEqual(await first, { changed: false, version: 0 })

    // The slot is free again: a fresh wait is really held and can be woken.
    const second = h.service.waitForChange(TOKEN, 0)
    await tick()
    h.board.mark(SESSION)
    assert.deepEqual(await second, { changed: true, version: 1 })
  } finally {
    h.close()
  }
})

test('an aborted signal never holds, even before the wait starts', async () => {
  const h = harness({ holdMs: 5_000 })
  try {
    const held = new AbortController()
    held.abort()
    const started = Date.now()
    assert.deepEqual(await h.service.waitForChange(TOKEN, 0, held.signal), {
      changed: false,
      version: 0,
    })
    assert.ok(Date.now() - started < 500)
  } finally {
    h.close()
  }
})

// ---- the HTTP route ------------------------------------------------------

function deps(auth) {
  return { auth, llm: {}, stt: {}, voice: {}, google: {}, log: quiet, corsOrigins: [] }
}

function request(path, { token, signal } = {}) {
  return {
    method: 'GET',
    path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: '',
    ...(signal ? { signal } : {}),
  }
}

test('GET /chats/wait without a bearer is 401 before anything waits', async () => {
  const calls = []
  const auth = {
    async waitForChange(token, version) {
      calls.push([token, version])
      return { changed: false, version: 0 }
    },
  }
  const response = await handle(deps(auth), request('/chats/wait?version=7'))
  assert.equal(response.status, 401)
  assert.deepEqual(JSON.parse(response.body), { error: 'unknown' })
  assert.deepEqual(calls, [])
})

test('GET /chats/wait passes the version and returns the answer as-is', async () => {
  const calls = []
  const auth = {
    async waitForChange(token, version) {
      calls.push([token, version])
      return { changed: true, version: 43 }
    },
  }
  const response = await handle(deps(auth), request('/api/chats/wait?version=42', { token: 't' }))
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body), { changed: true, version: 43 })
  assert.deepEqual(calls, [['t', 42]])
})

test('a missing or broken version starts from zero, never a 400', async () => {
  const calls = []
  const auth = {
    async waitForChange(token, version) {
      calls.push(version)
      return { changed: false, version }
    },
  }
  for (const path of ['/chats/wait', '/chats/wait?version=nope', '/chats/wait?version=-5']) {
    const response = await handle(deps(auth), request(path, { token: 't' }))
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { changed: false, version: 0 })
  }
  assert.deepEqual(calls, [0, 0, 0])
})

test('a session the service refuses stays 401 with the contract body', async () => {
  const auth = {
    async waitForChange() {
      throw new ContractError('unknown', 401)
    },
  }
  const response = await handle(deps(auth), request('/chats/wait', { token: 'dead' }))
  assert.equal(response.status, 401)
  assert.deepEqual(JSON.parse(response.body), { error: 'unknown' })
})

test('the socket closing releases a held route instead of waiting out the hold', async () => {
  let released = null
  let releasedAt = 0
  const auth = {
    waitForChange(token, version, signal) {
      return new Promise((resolve) => {
        const done = (answer) => {
          released = answer
          releasedAt = Date.now()
          resolve(answer)
        }
        signal.addEventListener('abort', () => done({ changed: false, version }), { once: true })
      })
    },
  }
  const server = createHttpServer(deps(auth))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const started = Date.now()
  const client = new AbortController()
  try {
    const pending = fetch(`http://127.0.0.1:${port}/chats/wait?version=5`, {
      headers: { authorization: 'Bearer t' },
      signal: client.signal,
    }).catch(() => undefined)
    await tick(100)
    client.abort()
    await pending

    // The route must have seen the abort, not the client's death alone.
    for (let i = 0; i < 50 && released === null; i += 1) await tick(20)
    assert.deepEqual(released, { changed: false, version: 5 })
    assert.ok(releasedAt - started < 2_000, `released in ${releasedAt - started} ms, not by a hold`)
  } finally {
    server.close()
    server.closeAllConnections?.()
  }
})
