/**
 * Which models see images. The source is the provider's documentation, not a
 * guess: DeepSeek "Models & Pricing" (29.11.2026) marks Vision ✓ on
 * `deepseek-flash` only; `deepseek-v4-pro`, `deepseek-chat` and
 * `deepseek-reasoner` are text-only, including every `deepseek-v4-pro-*` build.
 *
 * `LLM_VISION_MODELS` in `.env` replaces the table whole: the provider may
 * change tomorrow, and this file must not become a lie.
 */

/** Vision ✓ per the provider docs; the OpenAI ids are here for the fallback provider. */
const VISION_MODELS: readonly string[] = [
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1-mini',
]

/**
 * A listed model sees, everything else does not. An id nobody listed stays
 * `false` on purpose: an image sent to a text-only model fails the whole
 * request, while a missed picture only costs the picture.
 */
export function modelSeesImages(id: string, override: readonly string[] | undefined): boolean {
  if (Array.isArray(override) && override.length > 0) return override.includes(id)
  return VISION_MODELS.includes(id)
}
