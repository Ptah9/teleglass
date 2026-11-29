/**
 * `GET /models` of the configured endpoint (v0.9.1). Used only when
 * `LLM_MODELS` is empty: a `.env` list stays authoritative, because it is a
 * deliberate choice and costs no round trip.
 *
 * The answers differ between "compatible" providers, so both shapes are read:
 * `{data:[{id}]}` (OpenAI) and `{models:[{id}]}` (several local gateways).
 * Each entry may also carry `input_modalities`, which is where the provider
 * states that a model takes images (v0.9.1) — that is kept, the rest is not,
 * and the body never reaches the log.
 */

import type { Logger } from '../log.js'

export interface DiscoveredModel {
  id: string
  /**
   * `true` — the provider says the model takes images, `false` — it says it
   * does not, `null` — it says nothing and the built-in table decides (v0.9.1:
   * DeepSeek reports `input_modalities: ["text","image"]`).
   */
  vision: boolean | null
}

export interface ModelsApi {
  /** The provider's models, or `null` when the provider did not answer. */
  list(): Promise<DiscoveredModel[] | null>
}

/** A settings screen waits for this; four seconds is already impatient. */
const TIMEOUT_MS = 4_000
/** A restart-loop must not ask the provider on every tap. */
const CACHE_TTL_MS = 10 * 60_000
/** Enough for any picker; a provider with hundreds is not a picker any more. */
const MAX_MODELS = 50
const MAX_ID = 64

export interface ModelsOptions {
  /** Where `llm.models.failed` goes; absent means silent (tests, one-off use). */
  log?: Logger
  /** Overridable so a timeout test does not have to wait four seconds. */
  timeoutMs?: number
  /** Injected clock for the cache; `Date.now` in production. */
  now?: () => number
}

export function createModelsClient(
  baseUrl: string,
  apiKey: string,
  options: ModelsOptions = {},
): ModelsApi {
  const url = `${baseUrl.replace(/\/+$/, '')}/models`
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const now = options.now ?? Date.now
  let cached: { at: number; ids: DiscoveredModel[] } | null = null

  return {
    async list() {
      const at = now()
      if (cached !== null && at - cached.at < CACHE_TTL_MS) return cached.ids

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        })
        if (!response.ok) {
          // `status` only: an error body can echo the request, and the key is
          // in the header of the same call.
          options.log?.warn('llm.models.failed', { status: response.status })
          return null
        }
        let body: unknown
        try {
          body = await response.json()
        } catch {
          options.log?.warn('llm.models.failed', { status: response.status })
          return null
        }
        const ids = modelsOf(body)
        if (ids === null) {
          options.log?.warn('llm.models.failed', { status: response.status })
          return null
        }
        cached = { at, ids }
        return ids
      } catch {
        // A refused connection, a timeout, a DNS failure: the caller gets `null`
        // and the health check keeps saying what it said before.
        options.log?.warn('llm.models.failed', { status: null })
        return null
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * Both known shapes, junk dropped: a non-string or non-object entry, an empty
 * id, an id longer than any model name. Duplicates are collapsed: a picker
 * with the same model twice is a picker that lies.
 *
 * `input_modalities` is DeepSeek's and OpenAI's newer spelling; `architecture.
 * input_modalities` is OpenRouter's. A provider that says neither leaves the
 * capability to the table rather than guessing.
 */
function modelsOf(body: unknown): DiscoveredModel[] | null {
  if (!body || typeof body !== 'object') return null
  const source = body as { data?: unknown; models?: unknown }
  const raw = Array.isArray(source.data)
    ? source.data
    : Array.isArray(source.models)
      ? source.models
      : null
  if (raw === null) return null

  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = (item as { id?: unknown }).id
    if (typeof id !== 'string') continue
    const clean = id.trim()
    if (clean.length === 0 || clean.length > MAX_ID || seen.has(clean)) continue
    seen.add(clean)
    models.push({ id: clean, vision: visionOf(item) })
    if (models.length >= MAX_MODELS) break
  }
  return models
}

export function visionOf(entry: unknown): boolean | null {
  if (!entry || typeof entry !== 'object') return null
  const own = wordsOf((entry as { input_modalities?: unknown }).input_modalities)
  const arch = wordsOf(
    (entry as { architecture?: { input_modalities?: unknown } }).architecture?.input_modalities,
  )
  // An empty own list is not an answer: fall through to the nested spelling.
  const words = own.length > 0 ? own : arch
  if (words.length === 0) return null
  // "image" is the word both vocabularies use; "text" alone means text-only.
  // Case is not trusted: `["TEXT","IMAGE"]` must not blind a seeing model.
  return words.includes('image')
}

/** Lower-cased modality words, `input_image` folded into `image`. */
function wordsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((word): word is string => typeof word === 'string')
    .map((word) => word.trim().toLowerCase())
    .map((word) => (word === 'input_image' || word === 'image_url' ? 'image' : word))
    .filter((word) => word.length > 0)
}
