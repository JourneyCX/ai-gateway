import { describe, it, expect, jest } from '@jest/globals';

jest.mock('../../src/config', () => ({
  config: { DEEPSEEK_COST_RATES: { 'deepseek-chat': { input: 0.56, output: 1.68 } } },
}));

import { deepseekRatesFor, ProviderNotConfiguredError } from '../../src/services/rates';
import { calculateGatewayCost } from '../../src/services/billing';

const rates = {
  'deepseek-chat': { input: 0.56, output: 1.68 },
  'deepseek-v4-pro': { input: 2, output: 8 },
};
const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 };

describe('deepseekRatesFor', () => {
  it('returns the configured rate for an exact model id', () => {
    expect(deepseekRatesFor('deepseek-v4-pro', rates)).toEqual({ input: 2, output: 8 });
    expect(deepseekRatesFor('deepseek-chat', rates)).toEqual({ input: 0.56, output: 1.68 });
  });

  it('uses the config default when no table is passed (deepseek-chat only)', () => {
    expect(deepseekRatesFor('deepseek-chat')).toEqual({ input: 0.56, output: 1.68 });
    expect(() => deepseekRatesFor('deepseek-v4-pro')).toThrow(ProviderNotConfiguredError);
  });

  it('never matches by prefix or inherited property', () => {
    expect(() => deepseekRatesFor('deepseek-chat-x', rates)).toThrow(ProviderNotConfiguredError);
    expect(() => deepseekRatesFor('deepseek', rates)).toThrow(ProviderNotConfiguredError);
    expect(() => deepseekRatesFor('toString', rates)).toThrow(ProviderNotConfiguredError);
    expect(() => deepseekRatesFor('', rates)).toThrow(ProviderNotConfiguredError);
  });

  it('keeps deepseek-chat billing identical to the old hard-coded rate', () => {
    expect(calculateGatewayCost(usage, false, deepseekRatesFor('deepseek-chat', rates))).toBeCloseTo(calculateGatewayCost(usage, false), 10);
  });

  it('prices v4-pro differently from the default', () => {
    expect(calculateGatewayCost(usage, false, deepseekRatesFor('deepseek-v4-pro', rates))).toBeCloseTo(10, 10);
  });
});
