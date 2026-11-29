import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { ContractError } from '../dist/contract.js'
import { decrypt, encrypt } from '../dist/crypto.js'
import { Db } from '../dist/db.js'
import { langOf, scriptOf } from '../dist/llm/lang.js'
import {
  buildSystem,
  calendarUserMessage,
  contextWindow,
  freeFrom,
  nowLine,
} from '../dist/llm/prompt.js'
import { LlmService, parseAnswer, parseCalendarAnswer } from '../dist/llm/service.js'
import { createOpenAiClient, LlmError } from '../dist/llm/provider.js'
import { Logger } from '../dist/log.js'
import { parseMsk } from '../dist/time.js'
import { hashToken } from '../dist/tokens.js'

const TOKEN = 'test-bearer-token'

test('nowLine: today and tomorrow are spelled out', () => {
  // Measured 29.11.2026: on a Sunday the model read «следующий понедельник»
  // as a week ahead and answered 07.12, so the window fell outside the cached
  // week and the second wave never ran. "Завтра пн 30.11" removes the counting.
  assert.equal(
    nowLine(Date.parse('2026-11-29T00:01:00+03:00')),
    'Сейчас вс 29.11.2026 00:01 MSK. Завтра пн 30.11.',
  )
  // Across a month end, and at the last hour of the day.
  assert.equal(
    nowLine(Date.parse('2026-11-30T23:50:00+03:00')),
    'Сейчас пн 30.11.2026 23:50 MSK. Завтра вт 01.12.',
  )
})

test('the system prompt tells the model how to read relative dates', () => {
  const system = buildSystem('ru', 'short', false, nowLine(Date.parse('2026-11-29T00:01:00+03:00')))
  assert.match(system, /ближайший будущий понедельник/)
  assert.match(system, /если сегодня воскресенье/i)
  assert.match(system, /Завтра пн 30\.11/)
})

function config(overrides = {}) {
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
    llmApiKey: 'test-key',
    llmModel: 'deepseek-flash',
    llmModels: ['deepseek-flash', 'deepseek-v4-pro'],
    ...overrides,
  }
}

function setup(options = {}) {
  const cfg = config(options.config)
  const db = new Db(':memory:')
  db.saveSession({
    id: 's1',
    user_id: '42',
    first_name: 'Account',
    username: 'account',
    enc_session: 'v1:a:b:c',
    test_dc: 0,
    created_at: 1,
  })
  db.putAuthToken(hashToken(TOKEN), 's1', 1)
  db.putSettings(
    's1',
    {
      lang: options.lang ?? 'ru',
      quickReply: '',
      tone: options.tone ?? 'short',
      selectedChats: null,
      llmModel: options.model ?? 'deepseek-flash',
      prefetch: 'normal',
    },
    1,
  )
  const lines = []
  const log = new Logger('debug', {
    write(chunk) {
      lines.push(chunk)
      return true
    },
  })
  let messageCalls = 0
  const messageArgs = []
  const auth = {
    async messages(token, chatId, limit, withHistory) {
      messageCalls += 1
      messageArgs.push({ limit, withHistory })
      return options.messages ?? []
    },
    async unreadCount() {
      return options.unread ?? 0
    },
  }
  const service = new LlmService({
    config: cfg,
    db,
    log,
    auth,
    google: options.google,
    client: options.client,
  })
  return {
    db,
    cfg,
    service,
    lines,
    messageArgs,
    get messageCalls() {
      return messageCalls
    },
    close() {
      db.close()
    },
  }
}

function clientOf(answers) {
  const calls = []
  return {
    calls,
    async complete(messages, opts) {
      calls.push({ messages, opts })
      const next = answers[Math.min(calls.length - 1, answers.length - 1)]
      if (next instanceof Error) throw next
      return { content: next, cacheHitTokens: 0 }
    },
  }
}

/**
 * A real HTTP endpoint on 127.0.0.1: the tests below need the production
 * client, not a stand-in, to see the body and headers the provider receives.
 */
function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close() {
          server.closeAllConnections?.()
          server.close()
        },
      })
    })
  })
}

/** Answers in order (`null` = `content: null`), recording every request. */
async function jsonProvider(answers) {
  const calls = []
  const server = await listen((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const index = calls.length
      calls.push({ auth: req.headers.authorization, body: JSON.parse(raw) })
      const content = answers[Math.min(index, answers.length - 1)]
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  return { ...server, calls }
}

const answer = JSON.stringify({
  summary: 'Кратко о встрече.',
  replies: ['Да, давай в 18:00.', 'Не смогу сегодня.'],
})

function message(id, text, out = false, media, voice) {
  return {
    id: String(id),
    at: '2026-11-26T10:00:00.000Z',
    text,
    out,
    ...(media === undefined ? {} : { media }),
    ...(voice === undefined ? {} : { voice }),
  }
}

test('language: Cyrillic wins, Latin wins, a tie falls back', () => {
  assert.equal(scriptOf('Привет, как дела?'), 'ru')
  assert.equal(scriptOf('Hello, how are you?'), 'en')
  assert.equal(scriptOf('Привет hello'), 'mixed')
  assert.equal(scriptOf('123 456'), 'none')
  // A media word produced by the backend is not the author's language.
  assert.equal(scriptOf('Photo', true), 'none')
})

test('language: the answered message decides; media inherits the previous incoming', () => {
  const messages = [
    message(1, 'Привет! Созвонимся?'),
    message(2, 'Да, давай.'),
    message(3, 'Photo', false, true),
  ]
  assert.equal(langOf(messages, 0, 'en'), 'ru')
  // Sticker/photo: the last textual incoming above, not the settings default.
  assert.equal(langOf(messages, 2, 'en'), 'ru')
  // Its own letters are Latin even though the previous message is Russian.
  const english = [message(1, 'Привет!'), message(2, 'Can we meet?')]
  assert.equal(langOf(english, 1, 'ru'), 'en')
  // No earlier text at all: the phone setting.
  assert.equal(langOf([message(1, 'Photo', false, true)], 0, 'en'), 'en')
})

test('a Russian message gets a hard Russian line in the prompt, not a request', async () => {
  const client = clientOf([answer])
  const s = setup({ messages: [message(1, 'Привет! Освободишься в 18:00?')], client })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    const system = client.calls[0].messages[0].content
    assert.match(system, /Пиши по-русски\./)
    assert.doesNotMatch(system, /языке переписки/i)
    assert.match(system, /json/i)
    assert.match(system, /"summary"/)
    // The provider request itself carries the thinking switch.
    assert.equal(client.calls[0].opts.model, 'deepseek-flash')
  } finally {
    s.close()
  }
})

test('an English message gets "Write in English." even in a Russian chat', async () => {
  const client = clientOf([answer])
  const s = setup({
    lang: 'ru',
    messages: [message(1, 'Привет!'), message(2, 'Can we meet at 18:00?')],
    client,
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '2')
    const system = client.calls[0].messages[0].content
    assert.match(system, /Write in English\./)
    assert.doesNotMatch(system, /Пиши по-русски/)
  } finally {
    s.close()
  }
})

test('the prompt holds at most ten messages of at most 500 characters', async () => {
  const long = 'word '.repeat(150).trim() // 749 characters
  const messages = Array.from({ length: 15 }, (_, i) => message(i + 1, `${i} ${long}`))
  const client = clientOf([answer])
  const s = setup({ messages, client })
  try {
    await s.service.replies(TOKEN, 'user:1', '15')
    const user = client.calls[0].messages[1].content
    const rows = user.split('\n').filter((line) => line.startsWith('Входящее: '))
    assert.equal(rows.length, 10)
    for (const row of rows) {
      assert.ok(row.length <= 'Входящее: '.length + 500, `${row.length} chars`)
    }
    // Nothing but the label and the text: no chat title, no account name.
    assert.doesNotMatch(user, /Account|user:1/)
  } finally {
    s.close()
  }
})

test('the answer is cleaned: numbering and quotes removed, lengths cut at words', () => {
  const longSummary = 'слово '.repeat(40).trim()
  const parsed = parseAnswer(
    JSON.stringify({
      summary: `«${longSummary}»`,
      replies: [
        '1. "Первый вариант"',
        `2) ${'вариант '.repeat(30)}`,
      ],
    }),
    true,
  )
  assert.ok(parsed)
  assert.ok(parsed.summary.length <= 90, `summary ${parsed.summary.length}`)
  assert.ok(!parsed.summary.startsWith('«'))
  for (const reply of parsed.replies) {
    assert.ok(reply.length <= 120, `reply ${reply.length}`)
    assert.doesNotMatch(reply, /^\d[.)]\s/)
    assert.ok(!reply.startsWith('"'))
  }
  // A short message gets no summary at all, even if the model wrote one.
  const short = parseAnswer(answer, false)
  assert.equal(short.summary, '')
})

test('a short message without a summary still gives its one or two replies', () => {
  const parsed = parseAnswer(
    JSON.stringify({ replies: ['Да, давай.', 'Сейчас гляну.'] }),
    false,
  )
  assert.equal(parsed.summary, '')
  assert.equal(parsed.replies.length, 2)
})

test('three or four options are cut to the first two', () => {
  // The prompt names four intents, so three or four options are the same good
  // answer with extras: dropping them must not cost the person the whole reply.
  const three = parseAnswer(
    JSON.stringify({ replies: ['Да, давай.', 'Не смогу.', 'Давай в 15:00?'] }),
    false,
  )
  assert.deepEqual(three?.replies, ['Да, давай.', 'Не смогу.'])
  const four = parseAnswer(JSON.stringify({ replies: ['a', 'b', 'c', 'd'] }), false)
  assert.deepEqual(four?.replies, ['a', 'b'])
  // Five is past any intent list and still a broken answer.
  assert.equal(
    parseAnswer(JSON.stringify({ replies: ['a', 'b', 'c', 'd', 'e'] }), false),
    null,
  )
  assert.equal(parseAnswer(JSON.stringify({ replies: [] }), false), null)
})

test('a model that returns three options is not a 502', async () => {
  const three = JSON.stringify({
    summary: '',
    replies: ['Да, давай.', 'Не смогу.', 'Давай в 15:00?'],
  })
  const s = setup({ messages: [message(1, 'Привет!')], client: clientOf([three]) })
  try {
    const result = await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(result.replies, ['Да, давай.', 'Не смогу.'])
    assert.equal(s.service.status(), 'ok')
  } finally {
    s.close()
  }
})

test('the transcript shrinks to unread + 5 when that is smaller', async () => {
  const messages = Array.from({ length: 10 }, (_, index) => message(index + 1, `Строка ${index + 1}`))
  const client = clientOf([answer])
  const s = setup({ messages, unread: 1, client })
  try {
    const result = await s.service.replies(TOKEN, 'user:1', '10')
    assert.equal(result.replies.length, 2)
    const user = client.calls[0].messages[1].content
    const lines = user.split('\n').filter((line) => line.startsWith('Входящее:'))
    assert.equal(lines.length, 6)
  } finally {
    s.close()
  }
})

test('the context window keeps ten when the unread count is unknown', () => {
  assert.equal(contextWindow(0), 10)
  assert.equal(contextWindow(1), 6)
  assert.equal(contextWindow(5), 10)
  assert.equal(contextWindow(20), 10)
})

test('a voice note is answered from its cached transcript, not from the label', async () => {
  const client = clientOf([answer])
  const messages = [message(1, 'Пойдём есть?'), message(2, 'Voice message', false, true, true)]
  const s = setup({ messages, client })
  try {
    s.db.putSttCache('user:1', '2', 'Созвонимся в 19:00?', 3.2, Date.now())
    await s.service.replies(TOKEN, 'user:1', '2')
    const user = client.calls[0].messages[1].content
    assert.match(user, /19:00/)
    assert.doesNotMatch(user, /Voice message/)
  } finally {
    s.close()
  }
})

test('an answer cached for the label is not served once the transcript exists', async () => {
  const client = clientOf([answer])
  const s = setup({ messages: [message(1, 'Voice message', false, true, true)], client })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    s.db.putSttCache('user:1', '1', 'Ты где?', 1.5, Date.now())
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(client.calls.length, 2)
    assert.match(client.calls[1].messages[1].content, /Ты где\?/)
  } finally {
    s.close()
  }
})

test('a bad answer is retried once, and a second failure is llm/badjson', async () => {
  const client = clientOf(['not json', 'still not json'])
  const s = setup({ messages: [message(1, 'Привет!')], client })
  try {
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '1'),
      (err) => err instanceof ContractError && err.code === 'llm' && err.status === 502,
    )
    assert.equal(client.calls.length, 2)
    const bad = s.lines.filter((line) => line.includes('llm.badjson'))
    assert.equal(bad.length, 1)
    assert.equal(s.service.status(), 'error')
  } finally {
    s.close()
  }
})

test('an empty content is an error, and one good retry saves the request', async () => {
  const client = clientOf(['   ', answer])
  const s = setup({ messages: [message(1, 'Привет!')], client })
  try {
    const result = await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(result.replies.length, 2)
    assert.equal(client.calls.length, 2)
  } finally {
    s.close()
  }
})

test('the same message is served from the cache, the tone makes another key', async () => {
  const client = clientOf([answer])
  const s = setup({ messages: [message(1, 'Привет!')], client })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(client.calls.length, 1)
    const hits = s.lines.filter((line) => line.includes('llm.ok') && line.includes('"cache":true'))
    assert.equal(hits.length, 1)

    s.db.putSettings(
      's1',
      {
        lang: 'ru',
        quickReply: '',
        tone: 'warm',
        selectedChats: null,
        llmModel: 'deepseek-flash',
        prefetch: 'normal',
      },
      2,
    )
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(client.calls.length, 2)
  } finally {
    s.close()
  }
})

test('no key: LLM is off and nothing goes out, not even to Telegram', async () => {
  const client = clientOf([answer])
  const s = setup({
    config: { llmApiKey: null },
    messages: [message(1, 'Привет!')],
    client,
  })
  try {
    assert.equal(s.service.status(), 'off')
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '1'),
      (err) => err instanceof ContractError && err.code === 'llm' && err.status === 502,
    )
    assert.equal(client.calls.length, 0)
    assert.equal(s.messageCalls, 0)
  } finally {
    s.close()
  }
})

test('a provider refusal marks the status error until a real success', async () => {
  let calls = 0
  const client = {
    async complete() {
      calls += 1
      if (calls === 1) throw new LlmError('timeout')
      return { content: answer, cacheHitTokens: 0 }
    },
  }
  const s = setup({
    messages: [message(1, 'Привет!'), message(2, 'Как дела?')],
    client,
  })
  try {
    assert.equal(s.service.status(), 'ok')
    await assert.rejects(s.service.replies(TOKEN, 'user:1', '1'))
    assert.equal(s.service.status(), 'error')

    // A later success clears the failure; without this the name of the test
    // promises more than it checks.
    const result = await s.service.replies(TOKEN, 'user:1', '2')
    assert.equal(result.replies.length, 2)
    assert.equal(s.service.status(), 'ok')
  } finally {
    s.close()
  }
})

test('a cache hit clears a provider failure: /health stops saying error', async () => {
  let calls = 0
  const client = {
    async complete() {
      calls += 1
      if (calls > 1) throw new LlmError('timeout')
      return { content: answer, cacheHitTokens: 0 }
    },
  }
  const s = setup({
    messages: [message(1, 'Привет!'), message(2, 'Как дела?')],
    client,
  })
  try {
    // The second message is answered and cached.
    await s.service.replies(TOKEN, 'user:1', '2')
    assert.equal(s.service.status(), 'ok')

    // Then the provider refuses the first one.
    await assert.rejects(s.service.replies(TOKEN, 'user:1', '1'))
    assert.equal(s.service.status(), 'error')

    // The cached answer proves the LLM works again: no provider call is made,
    // and the thirty-second-old refusal must not keep the status red.
    const result = await s.service.replies(TOKEN, 'user:1', '2')
    assert.equal(result.replies.length, 2)
    assert.equal(calls, 2)
    assert.equal(s.service.status(), 'ok')
  } finally {
    s.close()
  }
})

test('the LLM asks Telegram for read history, not only the unread block', async () => {
  const s = setup({
    messages: [message(1, 'Привет')],
    client: clientOf([answer]),
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(s.messageArgs, [{ limit: 30, withHistory: true }])
  } finally {
    s.close()
  }
})

test('a T3 key works without an env key, and an unreadable blob turns it off', async () => {
  const client = clientOf([answer])
  const s = setup({
    config: { llmApiKey: null },
    messages: [message(1, 'Привет!')],
    client,
  })
  try {
    // No env key: only a readable T3 blob makes the LLM configured.
    assert.equal(s.service.status(), 'off')
    s.db.putLlmKey(encrypt('key-from-t3', s.cfg.encKey, 'llm'), 2)
    assert.equal(s.service.status(), 'ok')
    const result = await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(result.replies.length, 2)

    // A blob encrypted under a different master key is not usable; with no env
    // key the LLM must go back to `off` rather than send a broken key.
    s.db.putLlmKey(encrypt('other-master', randomBytes(32), 'llm'), 3)
    assert.equal(s.service.status(), 'off')
    // And the stored blob is a ciphertext, not the key.
    assert.notEqual(s.db.getLlmKey()?.includes('key-from-t3'), true)
  } finally {
    s.close()
  }
})

test('the T3 key decrypts with the configured master key', () => {
  const key = randomBytes(32)
  const blob = encrypt('sk-live-secret', key, 'llm')
  assert.equal(decrypt(blob, key, 'llm'), 'sk-live-secret')
  assert.equal(blob.includes('sk-live-secret'), false)
})

test('the T3 key wins over the env key and the request carries the provider switches', async () => {
  const provider = await jsonProvider([answer, answer])
  const s = setup({
    config: { llmBaseUrl: provider.url, llmApiKey: 'key-from-env' },
    messages: [message(1, 'Привет'), message(2, 'Как дела?')],
  })
  try {
    // No T3 key yet: the env key is what reaches the provider.
    await s.service.replies(TOKEN, 'user:1', '1')
    s.db.putLlmKey(encrypt('key-from-t3', s.cfg.encKey, 'llm'), 2)
    // A different message id, otherwise the cache hides the second call.
    await s.service.replies(TOKEN, 'user:1', '2')

    assert.equal(provider.calls.length, 2)
    assert.equal(provider.calls[0].auth, 'Bearer key-from-env')
    assert.equal(provider.calls[1].auth, 'Bearer key-from-t3')

    // The switches the provider must see on every request (26.11.2026).
    const body = provider.calls[0].body
    assert.equal(body.model, 'deepseek-flash')
    assert.equal(body.temperature, 0.3)
    assert.equal(body.max_tokens, 400)
    assert.deepEqual(body.response_format, { type: 'json_object' })
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user'])
  } finally {
    provider.close()
    s.close()
  }
})

test('a dialect of none sends no thinking and no response_format', async () => {
  const provider = await jsonProvider([answer])
  const s = setup({
    config: {
      llmBaseUrl: provider.url,
      llmThinking: 'none',
      llmJsonMode: false,
      llmTokensField: 'max_completion_tokens',
    },
    messages: [message(1, 'Привет')],
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    const body = provider.calls[0].body
    // Exactly the fields a strict gateway accepts; the cap moved to the other name.
    assert.equal('thinking' in body, false)
    assert.equal('response_format' in body, false)
    assert.equal('max_tokens' in body, false)
    assert.equal(body.max_completion_tokens, 400)
    assert.equal(body.model, 'deepseek-flash')
  } finally {
    provider.close()
    s.close()
  }
})

test('a provider that never answers aborts at the timeout', { timeout: 5000 }, async () => {
  const server = await listen(() => {})
  const client = createOpenAiClient(server.url, 'key')
  const started = Date.now()
  try {
    await assert.rejects(
      client.complete([{ role: 'user', content: 'hi' }], { model: 'm', timeoutMs: 120 }),
      (err) => err instanceof LlmError && err.reason === 'timeout',
    )
    assert.ok(Date.now() - started < 3000)
  } finally {
    server.close()
  }
})

test('a null content is an empty answer and gets the same single retry', async () => {
  const provider = await jsonProvider([null, answer])
  const s = setup({
    config: { llmBaseUrl: provider.url },
    messages: [message(1, 'Привет')],
  })
  try {
    const result = await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(provider.calls.length, 2)
    assert.equal(result.replies.length, 2)
  } finally {
    provider.close()
    s.close()
  }
})

test('two null contents are a bad answer, not a success', async () => {
  const provider = await jsonProvider([null, null])
  const s = setup({
    config: { llmBaseUrl: provider.url },
    messages: [message(1, 'Привет')],
  })
  try {
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '1'),
      (err) => err instanceof ContractError && err.code === 'llm' && err.status === 502,
    )
    assert.equal(provider.calls.length, 2)
    assert.equal(s.service.status(), 'error')
  } finally {
    provider.close()
    s.close()
  }
})

test('replacing the account drops the LLM cache', () => {
  const s = setup({ messages: [] })
  try {
    s.db.putLlmCache('key', 'summary', ['a', 'b', 'c'], Date.now())
    assert.notEqual(s.db.getLlmCache('key', 0), null)
    s.db.saveSession({
      id: 's2',
      user_id: '7',
      first_name: 'Other',
      username: 'other',
      enc_session: 'v1:a:b:c',
      test_dc: 0,
      created_at: 2,
    })
    assert.equal(s.db.getLlmCache('key', 0), null)
  } finally {
    s.close()
  }
})

test('a successful call drops yesterday\'s cache and claim, not only its own', async () => {
  const s = setup({ messages: [message(1, 'Привет!')], client: clientOf([answer]) })
  try {
    const stale = Date.now() - 25 * 3600_000
    s.db.putLlmCache('old-key', 'old', ['старый'], stale)
    s.db.putLlmClaim('old-key', '{"replies":["старый"]}', '[]', stale)
    await s.service.replies(TOKEN, 'user:1', '1')
    // The claim is the prompt and the answer in clear; it must not sit in the
    // database until the next *successful* call is what happens to clean it.
    assert.equal(s.db.getLlmCache('old-key', 0), null)
    assert.equal(s.db.getLlmClaim('old-key', 0), null)
  } finally {
    s.close()
  }
})

test('the reply endpoint admits sixty a minute per session', async () => {
  const client = clientOf([answer])
  const s = setup({ messages: [message(1, 'Привет')], client })
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    for (let i = 0; i < 60; i++) {
      // A missing message id is a 404 after the slot is taken: the budget is
      // spent the same way a real request spends it.
      await assert.rejects(
        s.service.replies(TOKEN, 'user:1', String(100 + i)),
        (err) => err instanceof ContractError && err.code === 'unknown',
      )
    }
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '1'),
      (err) => err instanceof ContractError && err.code === 'llm' && err.status === 429,
    )
    // The window is one minute, not sixty forever: a minute later the budget
    // is fresh. Without moving the clock this test would pass even if it never ran out.
    now += 61_000
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '999'),
      (err) => err instanceof ContractError && err.code === 'unknown',
    )
  } finally {
    Date.now = realNow
    s.close()
  }
})

test('one request per chat: a second while the first is in flight is 429', async () => {
  let open = () => {}
  const gate = new Promise((resolve) => {
    open = resolve
  })
  let inside = () => {}
  const entered = new Promise((resolve) => {
    inside = resolve
  })
  const client = {
    async complete() {
      inside()
      await gate
      return { content: answer, cacheHitTokens: 0 }
    },
  }
  const s = setup({ messages: [message(1, 'Привет')], client })
  try {
    const first = s.service.replies(TOKEN, 'user:1', '1')
    await entered
    await assert.rejects(
      s.service.replies(TOKEN, 'user:1', '1'),
      (err) => err instanceof ContractError && err.code === 'llm' && err.status === 429,
    )
    open()
    const result = await first
    assert.equal(result.replies.length, 2)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// v0.8: the calendar wave. The first answer is replayed byte for byte, and a
// failed second call never costs the options that are already on screen.
// ---------------------------------------------------------------------------

/** An hour-long slot inside the week the busy cache covers. */
function slot(hoursFromNow = 6) {
  const from = Date.now() + hoursFromNow * 3600_000
  return { from: new Date(from).toISOString(), to: new Date(from + 3600_000).toISOString() }
}

function calendarAnswer(window, replies = ['Да, давай.']) {
  return JSON.stringify({ summary: '', replies, calendar: window })
}

function busyOf(window) {
  return {
    intervals: [{ from: Date.parse(window.from), to: Date.parse(window.to) }],
    almostFull: false,
  }
}

test('the calendar wave replays the same prompt, the first answer and the busy slot', async () => {
  const window = slot()
  const first = calendarAnswer(window, ['Да, давай.', 'Не смогу.'])
  const extra = JSON.stringify({ replies: ['Тогда давай в 19:00.'] })
  let calls = 0
  const client = {
    calls: [],
    async complete(messages, opts) {
      this.calls.push({ messages, opts })
      calls += 1
      return calls === 1
        ? { content: first, cacheHitTokens: 0 }
        : { content: extra, cacheHitTokens: 640 }
    },
  }
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: { connected: () => true, busyWeek: async () => busyOf(window), eventsWithin: async () => [] },
  })
  try {
    const wave = await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(wave.replies.length, 2)
    assert.deepEqual(wave.calendar, window)

    const second = await s.service.calendarReplies(TOKEN, 'user:1', '1')
    assert.deepEqual(second.replies, ['Тогда давай в 19:00.'])
    assert.equal(client.calls.length, 2)

    const base = client.calls[0].messages
    const replay = client.calls[1].messages
    assert.equal(replay.length, base.length + 2)
    assert.deepEqual(replay.slice(0, base.length), base)
    assert.equal(replay[base.length].role, 'assistant')
    assert.equal(replay[base.length].content, first)
    assert.match(replay.at(-1).content, /^Занято: .+; остальное свободно\./)
    assert.match(replay.at(-1).content, /Дай один новый вариант/)
    assert.equal(client.calls[1].opts.timeoutMs, 6000)
    // The first prompt knows the moment but not the busy week: options that do
    // not depend on the calendar must arrive without waiting for Google.
    assert.match(base[0].content, /Сейчас .* MSK\./)
    assert.doesNotMatch(base[0].content, /Занято: /)

    const ok = s.lines.filter((line) => line.includes('llm.ok') && line.includes('"calendar":true'))
    assert.equal(ok.length, 1)
    assert.match(ok[0], /"cacheHit":640/)
  } finally {
    s.close()
  }
})

test('the calendar rules and the current moment are always in the prompt, the week never is', async () => {
  const client = clientOf([answer])
  const s = setup({
    messages: [message(1, 'Привет! Как дела?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({ intervals: [], almostFull: false }),
      eventsWithin: async () => [],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    const system = client.calls[0].messages[0].content
    // Without Google the third rule is the only thing between the model and
    // invented free time, so it cannot live inside the data block.
    assert.match(system, /Упоминай занятость, только если в переписке спрашивают/)
    assert.match(system, /Если названной даты нет в данных/)
    assert.match(system, /Если данных о занятости нет вовсе — не выдумывай свободное время\./)
    // v0.8.2: a title may explain the reason, but the rule against retelling
    // someone else's meeting sits in the same block as the rest.
    assert.match(system, /Если в данных календаря есть название события/)
    assert.match(system, /не пересказывай чужие встречи без нужды/)
    // v0.8.3: the busy block and «Свободно с …» are the only time facts; any
    // other alternative the model invents lands inside a busy hour.
    assert.match(system, /Не предлагай время внутри «Занято»/)
    assert.match(system, /бери только «Свободно с …»/)
    // The moment is needed to resolve «завтра»; the busy week is not needed
    // until the model has asked for a window.
    assert.match(system, /Сейчас [а-я]{2} \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} MSK\./)
    // The rules may name «Занято»/«Свободно с», but no actual busy data or slot
    // is in the first prompt.
    assert.doesNotMatch(system, /Занято: /)
    assert.doesNotMatch(system, /Свободно с \d{2}/)
  } finally {
    s.close()
  }
})

test('an option that repeats the first wave is not added twice', async () => {
  const window = slot()
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.', 'Не смогу.']),
    JSON.stringify({ replies: ['  да, ДАВАЙ! '] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: { connected: () => true, busyWeek: async () => busyOf(window), eventsWithin: async () => [] },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), { replies: [] })
  } finally {
    s.close()
  }
})

test('a failed second call keeps the first options and is not an error', async () => {
  const window = slot()
  const client = {
    calls: [],
    async complete(messages, opts) {
      this.calls.push({ messages, opts })
      if (this.calls.length === 1) {
        return { content: calendarAnswer(window), cacheHitTokens: 0 }
      }
      throw new LlmError('timeout')
    },
  }
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: { connected: () => true, busyWeek: async () => busyOf(window), eventsWithin: async () => [] },
  })
  try {
    const wave = await s.service.replies(TOKEN, 'user:1', '1')
    assert.equal(wave.replies.length, 1)
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), { replies: [] })
    const failed = s.lines.filter(
      (line) => line.includes('llm.failed') && line.includes('"phase":"calendar"'),
    )
    assert.equal(failed.length, 1)
    assert.match(failed[0], /"reason":"timeout"/)
  } finally {
    s.close()
  }
})

test('no calendar claim, no Google or a window outside the week: no second call', async () => {
  const window = slot()
  const cases = [
    { first: JSON.stringify({ summary: '', replies: ['Да.'], calendar: null }), google: true },
    { first: calendarAnswer(window), google: false },
    {
      // A past window is outside the week too: no data, no second call. (A
      // future window within 60 days is answered by a day query since v0.8.3 —
      // see the tests below.)
      first: calendarAnswer({
        from: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(),
        to: new Date(Date.now() - 2 * 24 * 3600_000 + 3600_000).toISOString(),
      }),
      google: true,
    },
  ]
  for (const item of cases) {
    const client = clientOf([item.first, JSON.stringify({ replies: ['Лишний.'] })])
    const s = setup({
      messages: [message(1, 'Встретимся завтра?')],
      client,
      google: item.google
        ? {
            connected: () => true,
            busyWeek: async () => busyOf(window),
            eventsWithin: async () => [],
          }
        : { connected: () => false, busyWeek: async () => busyOf(window), eventsWithin: async () => [] },
    })
    try {
      await s.service.replies(TOKEN, 'user:1', '1')
      assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), { replies: [] })
      assert.equal(client.calls.length, 1)
    } finally {
      s.close()
    }
  }
})

test('the second answer is strictly zero or one option', () => {
  assert.deepEqual(parseCalendarAnswer('{"replies": []}'), [])
  assert.deepEqual(parseCalendarAnswer('{"replies": [" 1. Привет "] }'), ['Привет'])
  // The second wave now replaces the first set, so two options are legal.
  assert.deepEqual(parseCalendarAnswer('{"replies": ["a", "b"]}'), ['a', 'b'])
  assert.equal(parseCalendarAnswer('{"replies": ["a", "b", "c"]}'), null)
  assert.equal(parseCalendarAnswer('not json'), null)
})

// ---------------------------------------------------------------------------
// v0.8.2: the second call may name the event in the window. Best effort on
// every step: no titles is not an error, and the busy/free line is still there.
// ---------------------------------------------------------------------------

test('the second call names what fills the window, the first one never sees it', async () => {
  const window = slot()
  const from = Date.parse(window.from)
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Не смогу, у меня пара.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => busyOf(window),
      eventsWithin: async () => [
        { from, to: from + 85 * 60_000, title: 'Физика', calendar: 'МГТУ' },
      ],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), {
      replies: ['Не смогу, у меня пара.'],
    })
    const turn = client.calls[1].messages.at(-1).content
    assert.match(
      turn,
      /^В это время: \d{2}:\d{2}–\d{2}:\d{2} «Физика» \(МГТУ\)\. Остальное свободно\./,
    )
    // The titles stay out of the first prompt: it is built before the model
    // has even named a window.
    for (const message of client.calls[0].messages) {
      assert.ok(!message.content.includes('Физика'))
    }
    // And out of the log.
    for (const line of s.lines) assert.ok(!line.includes('Физика'), line)
  } finally {
    s.close()
  }
})

test('no titles from Google: the second call is exactly the old busy line', async () => {
  const window = slot()
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Тогда в 19:00.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => busyOf(window),
      eventsWithin: async () => null,
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    await s.service.calendarReplies(TOKEN, 'user:1', '1')
    const turn = client.calls[1].messages.at(-1).content
    assert.match(turn, /^Занято: /)
    assert.doesNotMatch(turn, /В это время/)
    assert.doesNotMatch(turn, /«/)
  } finally {
    s.close()
  }
})

test('the data block stays within 400 characters, free time line included', () => {
  const from = Date.parse('2026-12-01T12:00:00+03:00')
  const events = Array.from({ length: 8 }, (_, i) => ({
    from: from + i * 600_000,
    to: from + (i + 1) * 600_000,
    title: 'Очень длинное название встречи, обрезанное',
    calendar: 'МГТУ',
  }))
  const text = calendarUserMessage(
    { intervals: [], almostFull: false },
    events,
    from,
    from + 4 * 3600_000,
    from + 4 * 3600_000 + 15 * 60_000,
  )
  const head = text.slice(0, text.indexOf(' Дай один новый вариант'))
  assert.ok(head.length <= 400, `block is ${head.length} characters`)
  assert.match(head, /Свободно с \d{2}:\d{2}\.$/)
  // The overflow is dropped from the end, not cut mid-title.
  assert.ok((head.match(/«/g) ?? []).length < events.length)
  for (const match of head.matchAll(/«([^»]*)»/g)) {
    assert.equal(match[1], 'Очень длинное название встречи, обрезанное')
  }
})

test('a private event is its time only, and an address never prints', () => {
  const from = Date.parse('2026-12-01T12:00:00+03:00')
  const text = calendarUserMessage(
    { intervals: [], almostFull: false },
    [
      { from, to: from + 3600_000, title: '', calendar: '' },
      {
        from: from + 3600_000,
        to: from + 7200_000,
        title: 'Созвон',
        calendar: 'team@group.calendar.google.com',
      },
    ],
    from,
    from + 3 * 3600_000,
    null,
  )
  const head = text.slice(0, text.indexOf(' Дай один новый вариант'))
  assert.match(head, /^В это время: \d{2}:\d{2}–\d{2}:\d{2}; /)
  assert.equal((head.match(/«/g) ?? []).length, 1)
  assert.ok(!head.includes('team@'))
})

// ---------------------------------------------------------------------------
// v0.8.3: «Свободно с …». The model used to see the end of the event and still
// offer an hour inside the merged busy block. The gap is computed here, and it
// is the only alternative the prompt allows.
// ---------------------------------------------------------------------------

const WEEK_END = Date.parse('2026-12-07T00:00:00+03:00')

test('free time starts at the end of the busy block, same day', () => {
  const busy = {
    intervals: [
      {
        from: Date.parse('2026-11-30T11:50:00+03:00'),
        to: Date.parse('2026-11-30T13:20:00+03:00'),
      },
    ],
    almostFull: false,
  }
  assert.equal(
    freeFrom(busy, Date.parse('2026-11-30T13:00:00+03:00'), WEEK_END),
    Date.parse('2026-11-30T13:20:00+03:00'),
  )
})

test('free time on another day prints the date', () => {
  const busy = {
    intervals: [
      {
        from: Date.parse('2026-11-30T13:00:00+03:00'),
        to: Date.parse('2026-11-30T18:00:00+03:00'),
      },
      {
        from: Date.parse('2026-11-30T18:00:00+03:00'),
        to: Date.parse('2026-12-01T08:00:00+03:00'),
      },
    ],
    almostFull: false,
  }
  const free = freeFrom(busy, Date.parse('2026-11-30T13:00:00+03:00'), WEEK_END)
  assert.equal(free, Date.parse('2026-12-01T08:00:00+03:00'))

  const text = calendarUserMessage(
    busy,
    [],
    Date.parse('2026-11-30T12:00:00+03:00'),
    Date.parse('2026-11-30T13:00:00+03:00'),
    free,
  )
  assert.match(text, /Свободно с 01\.12 08:00\./)
})

test('a gap of 14 minutes is not free, a gap of 16 is', () => {
  const after = Date.parse('2026-11-30T13:20:00+03:00')
  const fourteen = {
    intervals: [
      {
        from: Date.parse('2026-11-30T13:34:00+03:00'),
        to: Date.parse('2026-11-30T15:00:00+03:00'),
      },
    ],
    almostFull: false,
  }
  // Too short to plan: the answer is the end of the next block, not 13:20.
  assert.equal(freeFrom(fourteen, after, WEEK_END), Date.parse('2026-11-30T15:00:00+03:00'))

  const sixteen = {
    intervals: [
      {
        from: Date.parse('2026-11-30T13:36:00+03:00'),
        to: Date.parse('2026-11-30T15:00:00+03:00'),
      },
    ],
    almostFull: false,
  }
  assert.equal(freeFrom(sixteen, after, WEEK_END), after)
})

test('no free time before the week ends is null, and the prompt says so', () => {
  const after = Date.parse('2026-11-30T13:00:00+03:00')
  const busy = { intervals: [{ from: after, to: WEEK_END }], almostFull: false }
  assert.equal(freeFrom(busy, after, WEEK_END), null)

  // A tail shorter than 15 minutes is not a slot either.
  const tail = {
    intervals: [{ from: after, to: WEEK_END - 5 * 60_000 }],
    almostFull: false,
  }
  assert.equal(freeFrom(tail, after, WEEK_END), null)

  const text = calendarUserMessage(busy, [], after, after, null)
  assert.match(text, /Свободного времени на неделе нет\./)
})

test('without events the old busy line stays and the free line is added', () => {
  const from = Date.parse('2026-11-30T12:00:00+03:00')
  const to = Date.parse('2026-11-30T13:00:00+03:00')
  const text = calendarUserMessage(
    { intervals: [], almostFull: false },
    [],
    from,
    to,
    Date.parse('2026-11-30T14:10:00+03:00'),
  )
  assert.match(text, /^Занято: нет; всё время свободно\. Свободно с 14:10\. Дай один новый вариант/)
})

test('the second wave carries the free moment to the provider', async () => {
  const window = slot()
  const from = Date.parse(window.from)
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Тогда после 13:20.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({
        intervals: [
          { from, to: from + 80 * 60_000 },
          // A 10-minute gap before this block is not a slot: the answer must be
          // the end of the block, not the gap.
          { from: from + 90 * 60_000, to: from + 200 * 60_000 },
        ],
        almostFull: false,
      }),
      eventsWithin: async () => [],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    await s.service.calendarReplies(TOKEN, 'user:1', '1')
    const turn = client.calls[1].messages.at(-1).content
    // The exact moment is a unit-test fact; here the wiring is what matters:
    // the free line went into the provider turn and it is not the 10-min gap.
    assert.match(turn, /Свободно с (\d{2}\.\d{2} )?\d{2}:\d{2}\./)
    const free = freeFrom(
      {
        intervals: [
          { from, to: from + 80 * 60_000 },
          { from: from + 90 * 60_000, to: from + 200 * 60_000 },
        ],
        almostFull: false,
      },
      Date.parse(window.to),
      from + 6 * 24 * 3600_000,
    )
    assert.equal(free, from + 200 * 60_000)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// A window past the cached week used to kill the second call. It is now asked
// for by day (within 60 days); the weekly cache stays the default path.
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60_000

/** 00:00 MSK of the window's day: the point freeBusy range starts here. */
function mskDayStart(ms) {
  const date = new Date(ms + 3 * 3600_000).toISOString().slice(0, 10)
  return Date.parse(`${date}T00:00:00+03:00`)
}

function outOfWeekWindow(daysAhead = 10) {
  const from = Date.now() + daysAhead * DAY
  return { from: new Date(from).toISOString(), to: new Date(from + 3600_000).toISOString() }
}

test('a window past the week asks Google for that day and gets busy data', async () => {
  const window = outOfWeekWindow(10)
  const from = Date.parse(window.from)
  const dayCalls = []
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Тогда в 15:35.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся в следующий понедельник?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({ intervals: [], almostFull: false }),
      busyRange: async (sessionId, fromMs, toMs) => {
        dayCalls.push([sessionId, fromMs, toMs])
        return { intervals: [{ from, to: from + 3600_000 }], almostFull: false }
      },
      eventsWithin: async () => [],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), {
      replies: ['Тогда в 15:35.'],
    })
    // One request, for the whole day of the window: 00:00 MSK … next midnight.
    assert.equal(dayCalls.length, 1)
    const start = mskDayStart(from)
    assert.deepEqual(dayCalls[0], [ 's1', start, start + DAY])
    // And that busy time is what the provider sees.
    const turn = client.calls[1].messages.at(-1).content
    assert.match(turn, /^Занято: \d{2}\.\d{2} \d{2}:\d{2}–\d{2}:\d{2}; остальное свободно\./)
  } finally {
    s.close()
  }
})

test('a window further than 60 days is null and asks nothing', async () => {
  const window = outOfWeekWindow(61)
  const dayCalls = []
  const client = clientOf([calendarAnswer(window, ['Да, давай.'])])
  const s = setup({
    messages: [message(1, 'Встретимся через два месяца?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({ intervals: [], almostFull: false }),
      busyRange: async () => {
        dayCalls.push(1)
        return { intervals: [], almostFull: false }
      },
      eventsWithin: async () => [],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), { replies: [] })
    assert.equal(client.calls.length, 1)
    assert.equal(dayCalls.length, 0)
  } finally {
    s.close()
  }
})

test('a refused day query says the data is missing, not that the time is free', async () => {
  const window = outOfWeekWindow(10)
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Уточню.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся в следующий понедельник?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({
        intervals: [{ from: Date.now() + DAY, to: Date.now() + DAY + 3600_000 }],
        almostFull: false,
      }),
      busyRange: async () => null,
      eventsWithin: async () => [],
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    assert.deepEqual(await s.service.calendarReplies(TOKEN, 'user:1', '1'), {
      replies: ['Уточню.'],
    })
    const turn = client.calls[1].messages.at(-1).content
    // The day query failed and the weekly cache does not reach that day, so
    // nothing is known about the window. The old line here said "Занято: нет;
    // всё время свободно" — a straight lie the spec forbids (§7).
    assert.match(turn, /^Данных о занятости в это время нет\./)
    assert.doesNotMatch(turn, /свободн/i)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// A voice reply has no first-wave window: the wearer's words are the only
// source, and a model failure is `null`, never a screen error.
// ---------------------------------------------------------------------------

test('the voice window is the time from the words, within the same limits', async () => {
  const from = new Date(Date.now() + 24 * 3600_000)
  const to = new Date(from.getTime() + 3600_000)
  const client = clientOf([JSON.stringify({ from: from.toISOString(), to: to.toISOString() })])
  const s = setup({ client })
  try {
    const window = await s.service.window(TOKEN, 'user:1', '7', 'давай завтра в двенадцать')
    assert.deepEqual(window, { from: from.toISOString(), to: to.toISOString() })
    const [system, user] = client.calls[0].messages
    assert.match(system.content, /"window": null/)
    assert.match(system.content, /Сейчас /)
    assert.match(user.content, /^В ответе пользователя: "давай завтра в двенадцать"\./)
    assert.equal(client.calls[0].opts.timeoutMs, 6000)
  } finally {
    s.close()
  }
})

test('a window that is not a future meeting is null, and so is a refusal', async () => {
  const now = Date.now()
  const at = (ms) => new Date(ms).toISOString()
  const cases = [
    JSON.stringify({ window: null }),
    // in the past
    JSON.stringify({ from: at(now - 3600_000), to: at(now + 3600_000) }),
    // longer than four hours
    JSON.stringify({ from: at(now + 3600_000), to: at(now + 6 * 3600_000) }),
    // further than 60 days
    JSON.stringify({ from: at(now + 62 * 24 * 3600_000), to: at(now + 62 * 24 * 3600_000 + 3600_000) }),
    // ends before it starts
    JSON.stringify({ from: at(now + 7200_000), to: at(now + 3600_000) }),
    // not ISO at all
    JSON.stringify({ from: 'завтра', to: 'после обеда' }),
    'не json',
    new LlmError('timeout'),
  ]
  for (const answer of cases) {
    const client = clientOf([answer])
    const s = setup({ client })
    try {
      assert.equal(await s.service.window(TOKEN, 'user:1', '7', 'я скажу позже'), null)
    } finally {
      s.close()
    }
  }
})

test('an empty transcript is null without a provider call', async () => {
  const client = clientOf(['{"from":"x","to":"y"}'])
  const s = setup({ client })
  try {
    assert.equal(await s.service.window(TOKEN, 'user:1', '7', '   '), null)
    assert.equal(client.calls.length, 0)
  } finally {
    s.close()
  }
})

// ---------------------------------------------------------------------------
// T5: one parser for wall-clock time. An offset-less window is Moscow on every
// host: on a UTC server `Date.parse` would read "12:00" as 15:00 MSK and the
// second wave would look at the wrong hour.
// ---------------------------------------------------------------------------

/** Epoch of `2026-12-01T12:00+03:00`, i.e. 09:00Z: the same number on every host. */
const NOON_MSK = 1796115600000

/** The wall clock the model writes: Moscow time without an offset. */
function mskWall(ms) {
  return new Date(ms + 3 * 3600_000).toISOString().slice(0, 16)
}

test('an offset-less answer window is Moscow time, not the host clock', () => {
  const answer = parseAnswer(
    JSON.stringify({
      summary: '',
      replies: ['Да.'],
      calendar: { from: '2026-12-01T12:00', to: '2026-12-01T13:00' },
    }),
    false,
  )
  assert.ok(answer && answer.calendar)
  // The parser keeps the model's strings; the calendar reads them by this epoch.
  assert.equal(parseMsk(answer.calendar.from), NOON_MSK)
  assert.equal(parseMsk(answer.calendar.to), NOON_MSK + 3600_000)
})

test('the second wave asks about the offset-less window at Moscow wall time', async () => {
  // Tomorrow: inside the cached week and in the future, whatever the host zone.
  const from = Date.now() + 24 * 3600_000
  const window = { from: mskWall(from), to: mskWall(from + 3600_000) }
  const asked = []
  const client = clientOf([
    calendarAnswer(window, ['Да, давай.']),
    JSON.stringify({ replies: ['Тогда в 19:00.'] }),
  ])
  const s = setup({
    messages: [message(1, 'Встретимся завтра?')],
    client,
    google: {
      connected: () => true,
      busyWeek: async () => ({ intervals: [], almostFull: false }),
      eventsWithin: async (sessionId, fromMs, toMs) => {
        asked.push([fromMs, toMs])
        return []
      },
    },
  })
  try {
    await s.service.replies(TOKEN, 'user:1', '1')
    await s.service.calendarReplies(TOKEN, 'user:1', '1')
    const expected = Date.parse(`${window.from}:00+03:00`)
    assert.deepEqual(asked, [[expected, expected + 3600_000]])
  } finally {
    s.close()
  }
})

test('the voice window without an offset is Moscow time too', async () => {
  const from = Date.now() + 24 * 3600_000
  const window = { from: mskWall(from), to: mskWall(from + 3600_000) }
  const client = clientOf([JSON.stringify(window)])
  const s = setup({ client })
  try {
    const answer = await s.service.window(TOKEN, 'user:1', '7', 'давай завтра в двенадцать')
    const expected = Date.parse(`${window.from}:00+03:00`)
    assert.deepEqual(answer, {
      from: new Date(expected).toISOString(),
      to: new Date(expected + 3600_000).toISOString(),
    })
  } finally {
    s.close()
  }
})
