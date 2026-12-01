/**
 * How long a provider keeps a prompt prefix cached once nothing uses it. While the cache is
 * warm, sending the same conversation again costs little; once it has gone cold, a long
 * transcript is read at full price, so a shorter fresh start is cheaper.
 *
 * - Anthropic: cached entries live 5 minutes and every hit renews them.
 * - OpenAI: in-memory entries usually stay 5 to 10 minutes after their last use.
 * - OpenRouter: OpenAI models keep at least 30 minutes; Claude models keep Anthropic's 5
 *   minutes; others, such as Gemini, keep a few minutes.
 */

/** The lifetime used when a provider's own is not known: the shortest of the common ones. */
export const WARM_SECONDS = 300;

const BY_PROVIDER: Record<string, number> = {
  anthropic: 300,
  openai: 300,
};

/** Seconds a conversation on this provider and model is likely to find its prefix cached. */
export function warmSeconds(provider: string | null, model: string | null): number {
  if (provider === "openrouter") return model?.startsWith("openai/") ? 1800 : WARM_SECONDS;
  return provider !== null && Object.hasOwn(BY_PROVIDER, provider)
    ? (BY_PROVIDER[provider] as number)
    : WARM_SECONDS;
}

/** Whether OpenRouter must be asked to cache: Claude models cache only when told to. */
export function needsCacheMark(provider: string, model: string): boolean {
  return provider === "openrouter" && model.startsWith("anthropic/");
}
