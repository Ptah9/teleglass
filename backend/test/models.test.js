import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { Db } from '../dist/db.js'
import { LlmService } from '../dist/llm/service.js'
import { Logger } from '../dist/log.js'

/**
 * v0.9: `/llm/models` has to tell the phone which model can see a picture —
 * the settings switch is greyed out for the others, and the choice is the
 * person's, not ours.
 *
 * v0.9.1: an empty `LLM_MODELS` means "ask the provider" — the list is no
 * longer `.env`-only, and `LLM_MODEL` stays first when it is set.
 */

const silent = new Logger('error', {
  write() {
    return true
  },
})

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

/** A provider with a `/models` list, counting every request it sees. */
async function providerServer(payload) {
  const calls = []
  const server = await listen((req, res) => {
    calls.push(req.url)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
  return { ...server, calls }
}

function service(overrides = {}) {
  const db = new Db(':memory:')
  const llm = new LlmService({
    config: {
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
      llmVisionModels: [],
      ...overrides,
    },
    db,
    log: silent,
    auth: {
      async messages() {
        return []
      },
      async unreadCount() {
        return 0
      },
      async mediaOf() {
        throw new Error('not used')
      },
    },
  })
  return { llm, db }
}

test('/llm/models says which model sees pictures', async () => {
  const { llm, db } = service()
  try {
    const models = await llm.models(null)
    assert.deepEqual(models.models, [
      { id: 'deepseek-flash', label: 'DeepSeek Flash', vision: true },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', vision: false },
    ])
    assert.equal(models.current, 'deepseek-flash')
  } finally {
    db.close()
  }
})

test('/llm/models follows LLM_VISION_MODELS over the built-in table', async () => {
  const { llm, db } = service({ llmVisionModels: ['deepseek-v4-pro'] })
  try {
    const models = await llm.models(null)
    assert.equal(models.models.find((m) => m.id === 'deepseek-v4-pro')?.vision, true)
    assert.equal(models.models.find((m) => m.id === 'deepseek-flash')?.vision, false)
  } finally {
    db.close()
  }
})

test('/llm/models with a non-empty LLM_MODELS never asks the provider', async () => {
  const provider = await providerServer({ data: [{ id: 'from-the-network' }] })
  const { llm, db } = service({ llmBaseUrl: provider.url })
  try {
    const models = await llm.models(null)
    assert.deepEqual(models.models.map((model) => model.id), [
      'deepseek-flash',
      'deepseek-v4-pro',
    ])
    assert.equal(provider.calls.length, 0)
  } finally {
    provider.close()
    db.close()
  }
})

test('/llm/models with an empty LLM_MODELS asks the provider and keeps LLM_MODEL first', async () => {
  const provider = await providerServer({
    data: [{ id: 'llama-3.1-8b' }, { id: 'gpt-4o-mini' }],
  })
  const { llm, db } = service({
    llmBaseUrl: provider.url,
    llmModels: [],
    llmModel: 'my-model',
  })
  try {
    const models = await llm.models(null)
    assert.deepEqual(models.models.map((model) => model.id), [
      'my-model',
      'llama-3.1-8b',
      'gpt-4o-mini',
    ])
    assert.equal(models.current, 'my-model')
    // Vision is still the documented table, not a probe.
    assert.equal(models.models.find((m) => m.id === 'gpt-4o-mini')?.vision, true)
    assert.equal(models.models.find((m) => m.id === 'llama-3.1-8b')?.vision, false)
    assert.deepEqual(provider.calls, ['/v1/models'])

    // Two calls, one request: the client's own cache answers the second.
    await llm.models(null)
    assert.equal(provider.calls.length, 1)
  } finally {
    provider.close()
    db.close()
  }
})

test('/llm/models: a provider that does not answer is an empty list, not a failure', async () => {
  const dead = await listen(() => {})
  const deadUrl = dead.url
  dead.close()

  const noDefault = service({ llmBaseUrl: deadUrl, llmModels: [], llmModel: null })
  try {
    const models = await noDefault.llm.models(null)
    assert.deepEqual(models, { models: [], current: '' })
  } finally {
    noDefault.db.close()
  }

  // With LLM_MODEL set, the fallback is still offered: the phone keeps a
  // model that works even while the picker cannot be filled.
  const withDefault = service({ llmBaseUrl: deadUrl, llmModels: [], llmModel: 'my-model' })
  try {
    const models = await withDefault.llm.models(null)
    assert.deepEqual(models.models.map((model) => model.id), ['my-model'])
  } finally {
    withDefault.db.close()
  }
})

test('vision comes from the provider, not only from the table', async () => {
  const provider = await providerServer({
    data: [
      // The provider is the one shipping the model: its word beats the table.
      { id: 'deepseek-v4-pro', input_modalities: ['text'] },
      { id: 'brand-new-model', input_modalities: ['text', 'image'] },
      // No modalities reported: the table decides.
      { id: 'deepseek-flash' },
      // OpenRouter spells it inside `architecture`.
      { id: 'openrouter-style', architecture: { input_modalities: ['text', 'image'] } },
    ],
  })
  const { llm, db } = service({ llmBaseUrl: provider.url, llmModels: [], llmModel: null })
  try {
    const models = await llm.models(null)
    const vision = Object.fromEntries(models.models.map((m) => [m.id, m.vision]))
    assert.equal(vision['deepseek-v4-pro'], false)
    assert.equal(vision['brand-new-model'], true)
    assert.equal(vision['deepseek-flash'], true)
    assert.equal(vision['openrouter-style'], true)
  } finally {
    provider.close()
    db.close()
  }
})

test('provider says text-only for a model the table calls seeing: the provider wins', async () => {
  const provider = await providerServer({
    data: [{ id: 'deepseek-flash', input_modalities: ['text'] }],
  })
  const { llm, db } = service({ llmBaseUrl: provider.url, llmModels: [], llmModel: null })
  try {
    const models = await llm.models(null)
    // The dangerous direction: the provider is the one shipping the model, so
    // its "text" beats the table's `true` and no picture is sent.
    assert.equal(models.models.find((m) => m.id === 'deepseek-flash')?.vision, false)
  } finally {
    provider.close()
    db.close()
  }
})

test('modalities are lower-cased, and an empty own list falls through to architecture', async () => {
  const provider = await providerServer({
    data: [
      { id: 'upper-case', input_modalities: ['TEXT', 'IMAGE'] },
      { id: 'empty-own', input_modalities: [], architecture: { input_modalities: ['text', 'image'] } },
      { id: 'image-url', input_modalities: ['text', 'input_image'] },
    ],
  })
  const { llm, db } = service({ llmBaseUrl: provider.url, llmModels: [], llmModel: null })
  try {
    const models = await llm.models(null)
    const vision = Object.fromEntries(models.models.map((m) => [m.id, m.vision]))
    assert.equal(vision['upper-case'], true)
    assert.equal(vision['empty-own'], true)
    assert.equal(vision['image-url'], true)
  } finally {
    provider.close()
    db.close()
  }
})

test('a failed refresh keeps the models and pictures we already knew', async () => {
  let alive = true
  const server = await listen((req, res) => {
    if (!alive) {
      res.writeHead(500)
      res.end('boom')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'seeing-model', input_modalities: ['text', 'image'] }] }))
  })
  const { llm, db } = service({ llmBaseUrl: server.url, llmModels: [], llmModel: null })
  try {
    await llm.models(null)
    assert.equal(llm.status(), 'ok')
    // Drop the client so its ten-minute cache does not answer for the provider;
    // the next call really fails. The service must keep what it already knew.
    llm.modelsClient = null
    alive = false
    const after = await llm.models(null)
    assert.equal(after.models.find((m) => m.id === 'seeing-model')?.vision, true)
    assert.equal(llm.status(), 'ok')
  } finally {
    server.close()
    db.close()
  }
})

test('LLM_MODEL stays first when a hand-written list does not contain it', async () => {
  const { llm, db } = service({ llmModel: 'z', llmModels: ['a', 'b'] })
  try {
    const models = await llm.models(null)
    assert.deepEqual(models.models.map((model) => model.id), ['z', 'a', 'b'])
  } finally {
    db.close()
  }
})

test('an explicit LLM_VISION_MODELS still wins over the provider', async () => {
  const provider = await providerServer({
    data: [{ id: 'some-model', input_modalities: ['text', 'image'] }],
  })
  const { llm, db } = service({
    llmBaseUrl: provider.url,
    llmModels: [],
    llmModel: null,
    llmVisionModels: ['other-model'],
  })
  try {
    const models = await llm.models(null)
    assert.equal(models.models.find((m) => m.id === 'some-model')?.vision, false)
  } finally {
    provider.close()
    db.close()
  }
})

test('auto mode: health says off until a discovery has produced a model', async () => {
  const dead = await listen(() => {})
  const deadUrl = dead.url
  dead.close()

  const silentProvider = service({ llmBaseUrl: deadUrl, llmModels: [], llmModel: null })
  try {
    // Nothing is known yet, so no answer can be produced: "off" is the honest
    // word, even though the key and the URL are fine.
    assert.equal(silentProvider.llm.status(), 'off')
  } finally {
    silentProvider.db.close()
  }

  const provider = await providerServer({ data: [{ id: 'llama-3.1-8b' }] })
  const known = service({ llmBaseUrl: provider.url, llmModels: [], llmModel: null })
  try {
    await known.llm.models(null)
    assert.equal(known.llm.status(), 'ok')
  } finally {
    provider.close()
    known.db.close()
  }
})
