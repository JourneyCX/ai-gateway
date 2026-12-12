import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('../../src/config', () => ({
  config: {
    LOG_LEVEL: 'silent',
    ENABLE_METRICS: false,
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ANTHROPIC_MAX_RETRIES: 1,
    ANTHROPIC_DEFAULT_MAX_TOKENS: 4096,
    ANTHROPIC_NO_SAMPLING_MODELS: ['claude-haiku-5-5'],
  },
}));
jest.mock('../../src/utils/logger', () => ({
  logger: { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import { anthropicChatCompletion, toAnthropicRequest } from '../../src/services/anthropic';
import { logger } from '../../src/utils/logger';
import type { ChatCompletionRequest } from '../../src/types';

const PROMPT = 'The customer Jane Example owes four hundred rand';
const request: ChatCompletionRequest = {
  model: 'claude-haiku-5-5',
  temperature: 0,
  messages: [{ role: 'system', content: 'Private system instructions here' }, { role: 'user', content: PROMPT }],
};

const failWith = (message: string) => {
  const err = Object.assign(new Error('x'), {
    config: { headers: { 'x-api-key': 'sk-ant-test' }, data: PROMPT },
    response: { status: 400, data: { type: 'error', error: { type: 'invalid_request_error', message }, extra: PROMPT } },
  });
  return { post: jest.fn<() => Promise<never>>().mockRejectedValue(err) };
};

const run = async (message: string) => {
  await expect(anthropicChatCompletion(request, 1, failWith(message) as never, 0)).rejects.toMatchObject({
    message: 'Anthropic API error: 400',
  });
  return (logger.warn as jest.Mock).mock.calls;
};

describe('Anthropic error logging', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs the error type and message at warn, and no request content', async () => {
    const calls = await run('`temperature` is deprecated for this model.');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({
      status: 400,
      model: 'claude-haiku-5-5',
      errorType: 'invalid_request_error',
      errorMessage: '`temperature` is deprecated for this model.',
    });
    expect(JSON.stringify(calls)).not.toMatch(/Jane|sk-ant|Private system/);
  });

  it('withholds a message that quotes the request', async () => {
    const calls = await run(`messages.0: unsupported text "${PROMPT}"`);
    expect(calls[0][0]).toMatchObject({ errorMessage: '[withheld: quotes the request]' });
    expect(JSON.stringify(calls)).not.toContain('Jane');
  });

  it('masks key-shaped text', async () => {
    const calls = await run('bad key sk-ant-abc123_XYZ');
    expect(calls[0][0]).toMatchObject({ errorMessage: 'bad key [key]' });
  });

  it('logs only the error code when there is no response', async () => {
    const err = Object.assign(new Error(PROMPT), { code: 'ECONNRESET', config: { data: PROMPT } });
    const http = { post: jest.fn<() => Promise<never>>().mockRejectedValue(err) };
    await expect(anthropicChatCompletion(request, 1, http as never, 0)).rejects.toMatchObject({
      message: 'Anthropic API error: unknown',
    });
    expect((logger.warn as jest.Mock).mock.calls[0][0]).toEqual({ model: 'claude-haiku-5-5', code: 'ECONNRESET' });
  });

  it('logs dropped sampling parameters at debug', () => {
    toAnthropicRequest(request, 1);
    expect(logger.debug).toHaveBeenCalledWith(
      { model: 'claude-haiku-5-5', dropped: ['temperature'] },
      expect.any(String)
    );
  });
});
