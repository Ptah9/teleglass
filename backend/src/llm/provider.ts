/**
 * Thin OpenAI-compatible client: one `POST /chat/completions`, one string back.
 * The concrete provider is chosen by `.env`; a local model with the same API
 * drops in here unchanged.
 *
 * Provider-specific knobs (26.11.2026, DeepSeek) are now a dialect (v0.9.1):
 * - `response_format: {"type":"json_object"}` — we validate the schema anyway.
 * - `thinking: {"type":"disabled"}` — thinking mode is on by default, costs
 *   seconds on an 8-second budget and ignores `temperature`; the temperature
 *   line is only meaningful when thinking is off.
 * - `max_tokens` — the field newer OpenAI models spell `max_completion_tokens`.
 * The defaults are DeepSeek's, so a `.env` with no dialect variables sends the
 * same bytes it sent before v0.9.1.
 *
 * The response body is never logged or passed through: it can echo the prompt,
 * and the prompt carries message text by design.
 */

import type { Config } from '../config.js'

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  /** A plain turn is a string; a turn with pictures is OpenAI's content array. */
  content: string | ContentPart[]
}

export type LlmFailure = 'timeout' | 'network' | 'http' | 'shape' | 'empty'

export class LlmError extends Error {
  readonly reason: LlmFailure

  constructor(reason: LlmFailure) {
    super(reason)
    this.name = 'LlmError'
    this.reason = reason
  }
}

/** What one provider call returns. The cache hit is diagnostics only. */
export interface LlmCompletion {
  content: string
  /** `usage.prompt_cache_hit_tokens`; 0 when the provider does not report it. */
  cacheHitTokens: number
}

export interface LlmClient {
  complete(messages: ChatMessage[], opts: { model: string; timeoutMs: number }): Promise<LlmCompletion>
}

/** How one endpoint wants the request body. */
export interface LlmDialect {
  /** Send `thinking: {type:'disabled'}` (DeepSeek's own field). */
  thinking: boolean
  /** Send `response_format: {type:'json_object'}`. */
  jsonMode: boolean
  /** The token cap field; new OpenAI models prefer `max_completion_tokens`. */
  tokensField: 'max_tokens' | 'max_completion_tokens'
}

/** DeepSeek, i.e. what every version before v0.9.1 sent unconditionally. */
export const DEFAULT_DIALECT: LlmDialect = {
  thinking: true,
  jsonMode: true,
  tokensField: 'max_tokens',
}

/**
 * The dialect from `.env`. Fields that are absent (a hand-built config in a
 * test) fall back to the default: the request body never depends on a value
 * being remembered somewhere else.
 */
export function dialectOf(
  config: Partial<Pick<Config, 'llmThinking' | 'llmJsonMode' | 'llmTokensField'>>,
): LlmDialect {
  return {
    thinking: String(config.llmThinking ?? 'deepseek').trim().toLowerCase() !== 'none',
    jsonMode: config.llmJsonMode !== false,
    tokensField:
      config.llmTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
  }
}

/** Low on purpose: three options, not a creative essay. */
const TEMPERATURE = 0.3
/** Summary ≤ 90 + three options ≤ 120; 400 leaves room for JSON syntax. */
const MAX_TOKENS = 400

/**
 * The request body, built in the same key order as before v0.9.1: the provider
 * caches on the prefix, and a default `.env` must send exactly the old bytes.
 */
export function chatBody(
  model: string,
  messages: ChatMessage[],
  dialect: LlmDialect = DEFAULT_DIALECT,
): Record<string, unknown> {
  // A computed key, so the field itself must be a known one: a typo in a
  // hand-built dialect would otherwise become a `"undefined": 400` in the body.
  const tokensField =
    dialect.tokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens'
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: TEMPERATURE,
    [tokensField]: MAX_TOKENS,
  }
  if (dialect.jsonMode) body.response_format = { type: 'json_object' }
  if (dialect.thinking) body.thinking = { type: 'disabled' }
  return body
}

export function createOpenAiClient(
  baseUrl: string,
  apiKey: string,
  dialect: LlmDialect = DEFAULT_DIALECT,
): LlmClient {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  return {
    async complete(messages, { model, timeoutMs }) {
      if (timeoutMs <= 0) throw new LlmError('timeout')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(chatBody(model, messages, dialect)),
          signal: controller.signal,
        })
        if (!response.ok) throw new LlmError('http')
        let body: unknown
        try {
          body = await response.json()
        } catch {
          throw new LlmError('shape')
        }
        const choices = (body as { choices?: unknown }).choices
        const first = Array.isArray(choices) ? (choices[0] as { message?: unknown }) : undefined
        const content = (first?.message as { content?: unknown } | undefined)?.content
        if (typeof content !== 'string') throw new LlmError('empty')
        const usage = (body as { usage?: unknown }).usage
        const cacheHit = (usage as { prompt_cache_hit_tokens?: unknown } | undefined)
          ?.prompt_cache_hit_tokens
        return {
          content,
          cacheHitTokens:
            typeof cacheHit === 'number' && Number.isFinite(cacheHit) && cacheHit > 0 ? cacheHit : 0,
        }
      } catch (err) {
        if (err instanceof LlmError) throw err
        throw new LlmError(controller.signal.aborted ? 'timeout' : 'network')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
