import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { Db } from '../dist/db.js'
import { LlmService } from '../dist/llm/service.js'
import { Logger } from '../dist/log.js'

/**
 * v0.9: `/llm/models` has to tell the phone which model can see a picture —
 * the settings switch is greyed out for the others, and the choice is the
 * person's, not ours.
 */

function service(overrides = {}) {
  const db = new Db(':memory:')
  const log = new Logger('error', {
    write() {
      return true
    },
  })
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
    log,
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

test('/llm/models says which model sees pictures', () => {
  const { llm, db } = service()
  try {
    const models = llm.models(null)
    assert.deepEqual(models.models, [
      { id: 'deepseek-flash', label: 'DeepSeek Flash', vision: true },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', vision: false },
    ])
    assert.equal(models.current, 'deepseek-flash')
  } finally {
    db.close()
  }
})

test('/llm/models follows LLM_VISION_MODELS over the built-in table', () => {
  const { llm, db } = service({ llmVisionModels: ['deepseek-v4-pro'] })
  try {
    const models = llm.models(null)
    assert.equal(models.models.find((m) => m.id === 'deepseek-v4-pro')?.vision, true)
    assert.equal(models.models.find((m) => m.id === 'deepseek-flash')?.vision, false)
  } finally {
    db.close()
  }
})
