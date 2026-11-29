import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { parseConfig } from '../dist/config.js'
import { modelSeesImages } from '../dist/llm/vision.js'

test('vision: the documented models, and an id nobody listed sees nothing', () => {
  // DeepSeek "Models & Pricing", read 29.11.2026: Vision ✓ on deepseek-flash
  // only; the OpenAI ids are the fallback provider's.
  for (const id of [
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4.1-mini',
  ]) {
    assert.equal(modelSeesImages(id, []), true, id)
  }
  for (const id of [
    'deepseek-v4-pro',
    'deepseek-v4-pro-2026',
    'deepseek-chat',
    'deepseek-reasoner',
    'llama-local',
  ]) {
    assert.equal(modelSeesImages(id, []), false, id)
  }
})

test('vision: LLM_VISION_MODELS replaces the table whole, in both directions', () => {
  // A model the table calls text-only can be declared seeing…
  assert.equal(modelSeesImages('deepseek-v4-pro', ['deepseek-v4-pro']), true)
  // …and a model the table calls seeing is not, once the variable exists.
  assert.equal(modelSeesImages('deepseek-flash', ['deepseek-v4-pro']), false)
  // An empty variable is not an override: the documented table is used.
  assert.equal(modelSeesImages('deepseek-flash', []), true)
  // A test config that predates the field passes nothing at all.
  assert.equal(modelSeesImages('deepseek-flash', undefined), true)
})

test('LLM_VISION_MODELS parses into the config; an empty variable is no override', () => {
  const env = {
    TG_API_ID: '1',
    TG_API_HASH: 'a'.repeat(32),
    SESSION_ENC_KEY: randomBytes(32).toString('base64'),
    LLM_MODELS: 'deepseek-flash,deepseek-v4-pro',
  }
  // The variable is absent in today's .env: the documented table still applies.
  assert.deepEqual(parseConfig(env).llmVisionModels, [])
  // One with spaces and an empty item: whitespace is trimmed, blanks dropped.
  assert.deepEqual(
    parseConfig({ ...env, LLM_VISION_MODELS: ' deepseek-v4-pro , ,deepseek-flash ' })
      .llmVisionModels,
    ['deepseek-v4-pro', 'deepseek-flash'],
  )
})
