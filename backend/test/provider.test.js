import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { parseConfig } from '../dist/config.js'
import { createModelsClient } from '../dist/llm/models.js'
import { chatBody, createOpenAiClient, DEFAULT_DIALECT, dialectOf } from '../dist/llm/provider.js'
import { Logger } from '../dist/log.js'

/**
 * v0.9.1: the request body is a dialect, not a DeepSeek constant. The first
 * test is the contract with v0.9.0 — a default `.env` sends the same bytes, so
 * the provider's prefix cache and DeepSeek itself see no change at all.
 */

const MESSAGES = [{ role: 'user', content: 'hi' }]
const DEFAULT_JSON =
  '{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}],"temperature":0.3,' +
  '"max_tokens":400,"response_format":{"type":"json_object"},"thinking":{"type":"disabled"}}'

test('chatBody: the default dialect is byte for byte the v0.9.0 body', () => {
  assert.equal(JSON.stringify(chatBody('deepseek-flash', MESSAGES)), DEFAULT_JSON)
  // An explicit default is the same body: the switch is inert until set.
  assert.equal(
    JSON.stringify(chatBody('deepseek-flash', MESSAGES, DEFAULT_DIALECT)),
    DEFAULT_JSON,
  )
})

test('chatBody: none/none/max_completion_tokens drops both DeepSeek fields', () => {
  const body = chatBody('gpt-5-mini', MESSAGES, {
    thinking: false,
    jsonMode: false,
    tokensField: 'max_completion_tokens',
  })
  assert.deepEqual(Object.keys(body), [
    'model',
    'messages',
    'temperature',
    'max_completion_tokens',
  ])
  assert.equal(body.max_completion_tokens, 400)
  assert.equal('max_tokens' in body, false)
  assert.equal('thinking' in body, false)
  assert.equal('response_format' in body, false)
})

test('chatBody: each mixed dialect keeps exactly the fields it names', () => {
  const noThinking = chatBody('m', MESSAGES, {
    thinking: false,
    jsonMode: true,
    tokensField: 'max_tokens',
  })
  assert.equal('thinking' in noThinking, false)
  assert.deepEqual(noThinking.response_format, { type: 'json_object' })
  assert.equal(noThinking.max_tokens, 400)

  const noJson = chatBody('m', MESSAGES, {
    thinking: true,
    jsonMode: false,
    tokensField: 'max_completion_tokens',
  })
  assert.equal('response_format' in noJson, false)
  assert.deepEqual(noJson.thinking, { type: 'disabled' })
  assert.equal(noJson.max_completion_tokens, 400)
  assert.equal('max_tokens' in noJson, false)

  const bare = chatBody('m', MESSAGES, { thinking: false, jsonMode: false, tokensField: 'max_tokens' })
  assert.deepEqual(Object.keys(bare), ['model', 'messages', 'temperature', 'max_tokens'])
})

function env(overrides = {}) {
  return {
    TG_API_ID: '1',
    TG_API_HASH: 'a'.repeat(32),
    SESSION_ENC_KEY: randomBytes(32).toString('base64'),
    ...overrides,
  }
}

test('LLM dialect parses into the config; empty and unknown values are the default', () => {
  const deepseek = parseConfig(env())
  assert.equal(deepseek.llmThinking, 'deepseek')
  assert.equal(deepseek.llmJsonMode, true)
  assert.equal(deepseek.llmTokensField, 'max_tokens')

  const other = parseConfig(
    env({
      LLM_THINKING: 'none',
      LLM_JSON_MODE: 'none',
      LLM_TOKENS_FIELD: 'max_completion_tokens',
    }),
  )
  assert.equal(other.llmThinking, 'none')
  assert.equal(other.llmJsonMode, false)
  assert.equal(other.llmTokensField, 'max_completion_tokens')

  // Case and surrounding spaces are forgiven; a typo is the default, not a crash.
  const spelled = parseConfig(
    env({ LLM_THINKING: ' NONE ', LLM_JSON_MODE: 'JSON', LLM_TOKENS_FIELD: 'MAX_TOKENS' }),
  )
  assert.equal(spelled.llmThinking, 'none')
  assert.equal(spelled.llmJsonMode, true)
  assert.equal(spelled.llmTokensField, 'max_tokens')

  for (const bad of ['', '   ', 'off', 'openai', 'deepseek|none']) {
    const cfg = parseConfig(
      env({ LLM_THINKING: bad, LLM_JSON_MODE: bad, LLM_TOKENS_FIELD: bad }),
    )
    assert.equal(cfg.llmThinking, 'deepseek', bad)
    assert.equal(cfg.llmJsonMode, true, bad)
    assert.equal(cfg.llmTokensField, 'max_tokens', bad)
  }
})

test('dialectOf: a config without the fields is the default, not undefined', () => {
  // Test configs written before v0.9.1 pass no dialect at all.
  assert.deepEqual(dialectOf({}), DEFAULT_DIALECT)
  assert.deepEqual(
    dialectOf({ llmThinking: 'none', llmJsonMode: false, llmTokensField: 'max_completion_tokens' }),
    { thinking: false, jsonMode: false, tokensField: 'max_completion_tokens' },
  )
  // A hand-built config, not the parser's output: case must not flip the dialect.
  assert.equal(dialectOf({ llmThinking: ' NONE ' }).thinking, false)
})

test('LLM_MODEL is not pushed into LLM_MODELS: the list is what .env says', () => {
  const cfg = parseConfig(env({ LLM_MODEL: 'z', LLM_MODELS: 'a,b' }))
  // v0.9.1: an empty LLM_MODELS means "ask the provider". Pushing the default
  // into the list made every .env look hand-written and turned autoload off.
  assert.deepEqual(cfg.llmModels, ['a', 'b'])
  assert.equal(cfg.llmModel, 'z')

  const auto = parseConfig(env({ LLM_MODELS: '' }))
  assert.deepEqual(auto.llmModels, [])
  assert.equal(auto.llmModel, null)
})

const silent = new Logger('error', { write: () => true })

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close() {
          server.closeAllConnections?.()
          server.close()
        },
      })
    })
  })
}

/** A `/models` endpoint, recording what it was asked and what with. */
async function modelsServer(payload) {
  const calls = []
  const server = await listen((req, res) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
  return { ...server, calls }
}

test('GET /models: both answer shapes are read', async () => {
  const openai = await modelsServer({ data: [{ id: 'gpt-4o-mini' }, { id: 'llama-3.1-8b' }] })
  try {
    const api = createModelsClient(openai.url, 'k', { log: silent })
    assert.deepEqual(await api.list(), [
      { id: 'gpt-4o-mini', vision: null },
      { id: 'llama-3.1-8b', vision: null },
    ])
    assert.equal(openai.calls[0].url, '/v1/models')
    assert.equal(openai.calls[0].auth, 'Bearer k')
  } finally {
    openai.close()
  }

  const compatible = await modelsServer({ models: [{ id: 'qwen2.5-7b' }] })
  try {
    const api = createModelsClient(compatible.url, 'k', { log: silent })
    assert.deepEqual(await api.list(), [{ id: 'qwen2.5-7b', vision: null }])
  } finally {
    compatible.close()
  }
})

test('GET /models: junk is dropped and the list is capped', async () => {
  const server = await modelsServer({
    data: [
      { id: 'ok' },
      { id: '' },
      { id: '   ' },
      { id: 7 },
      { id: null },
      { id: 'x'.repeat(65) },
      { id: 'ok' },
      'not-an-object',
      null,
      { name: 'no-id' },
    ],
  })
  try {
    const api = createModelsClient(server.url, 'k', { log: silent })
    assert.deepEqual(await api.list(), [{ id: 'ok', vision: null }])
  } finally {
    server.close()
  }

  const many = await modelsServer({
    data: Array.from({ length: 80 }, (_, at) => ({ id: `model-${at}` })),
  })
  try {
    const api = createModelsClient(many.url, 'k', { log: silent })
    const ids = await api.list()
    assert.equal(ids.length, 50)
    assert.equal(ids[0].id, 'model-0')
    assert.equal(ids.at(-1).id, 'model-49')
  } finally {
    many.close()
  }
})

test('GET /models: a refusal, a network failure and a wrong shape are null', async () => {
  const lines = []
  const log = new Logger('debug', {
    write(chunk) {
      lines.push(JSON.parse(chunk))
      return true
    },
  })

  const refused = await listen((req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' })
    res.end('boom: the prompt would be here')
  })
  try {
    const api = createModelsClient(refused.url, 'k', { log })
    assert.equal(await api.list(), null)
  } finally {
    refused.close()
  }
  assert.deepEqual(
    lines.filter((line) => line.event === 'llm.models.failed').map((line) => line.status),
    [500],
  )
  // The body is never logged.
  assert.equal(JSON.stringify(lines).includes('boom'), false)

  // A port nobody listens on: `fetch` refuses, the caller gets null.
  const dead = await listen(() => {})
  const deadUrl = dead.url
  dead.close()
  const api = createModelsClient(deadUrl, 'k', { log })
  assert.equal(await api.list(), null)

  const wrong = await modelsServer({ error: 'nope' })
  try {
    assert.equal(await createModelsClient(wrong.url, 'k', { log: silent }).list(), null)
  } finally {
    wrong.close()
  }
})

test('GET /models: the answer is cached for ten minutes, then asked again', async () => {
  const server = await modelsServer({ data: [{ id: 'cached-model' }] })
  let clock = 1_000
  try {
    const api = createModelsClient(server.url, 'k', { log: silent, now: () => clock })
    assert.deepEqual(await api.list(), [{ id: 'cached-model', vision: null }])
    clock += 9 * 60_000
    assert.deepEqual(await api.list(), [{ id: 'cached-model', vision: null }])
    assert.equal(server.calls.length, 1)

    clock += 2 * 60_000
    assert.deepEqual(await api.list(), [{ id: 'cached-model', vision: null }])
    assert.equal(server.calls.length, 2)
  } finally {
    server.close()
  }
})

test('GET /models: a provider that never answers is a timeout, not a hang', async () => {
  const server = await listen(() => {})
  try {
    const api = createModelsClient(server.url, 'k', { log: silent, timeoutMs: 80 })
    const started = Date.now()
    assert.equal(await api.list(), null)
    assert.ok(Date.now() - started < 2_000)
  } finally {
    server.close()
  }
})

test('createOpenAiClient: the wire body of a none dialect has no thinking', async () => {
  let seen = null
  const server = await listen((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      seen = JSON.parse(raw)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '{"replies":["ok"]}' } }] }))
    })
  })
  try {
    const client = createOpenAiClient(server.url, 'k', {
      thinking: false,
      jsonMode: false,
      tokensField: 'max_completion_tokens',
    })
    const completion = await client.complete(MESSAGES, { model: 'm', timeoutMs: 1_000 })
    assert.equal(completion.content, '{"replies":["ok"]}')
    assert.equal('thinking' in seen, false)
    assert.equal('response_format' in seen, false)
    assert.equal(seen.max_completion_tokens, 400)
  } finally {
    server.close()
  }
})
