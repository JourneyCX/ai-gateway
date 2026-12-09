export type Provider = 'deepseek' | 'anthropic';

/**
 * Provider is chosen by model name: claude-* goes to Anthropic, everything else
 * (including the default `deepseek-chat`) stays on DeepSeek, so existing callers are unaffected.
 */
export function providerForModel(model: string): Provider {
  return /^claude-/i.test(model) ? 'anthropic' : 'deepseek';
}
