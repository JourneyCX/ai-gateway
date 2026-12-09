import { config } from '../config';
import type { ModelRates } from './billing';

/** A provider is not usable for this request: no API key, or the model has no configured cost rate. */
export class ProviderNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderNotConfiguredError';
  }
}

/**
 * Rates for a DeepSeek model. Exact model id only: a different model must never inherit
 * another model's price by name prefix (deepseek-chat-x is not deepseek-chat). Throws, so the
 * request is refused before any tokens are spent rather than billed at a wrong rate.
 */
export function deepseekRatesFor(
  model: string,
  rates: Record<string, ModelRates> = config.DEEPSEEK_COST_RATES
): ModelRates {
  const r = Object.prototype.hasOwnProperty.call(rates, model) ? rates[model] : undefined;
  if (!r) throw new ProviderNotConfiguredError(`No cost rate configured for model ${model}`);
  return r;
}
