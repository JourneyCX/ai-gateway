import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('../../src/config', () => ({
  config: {
    LOG_LEVEL: 'silent',
    ENABLE_METRICS: false,
    DEEPSEEK_BASE_URL: 'http://deepseek.invalid',
    DEEPSEEK_TIMEOUT_MS: 1000,
    DEEPSEEK_API_KEY: 'x',
    DEEPSEEK_MAX_RETRIES: 1,
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ANTHROPIC_BASE_URL: 'http://anthropic.invalid',
    ANTHROPIC_VERSION: '2023-06-01',
    ANTHROPIC_TIMEOUT_MS: 1000,
    ANTHROPIC_MAX_RETRIES: 3,
    ANTHROPIC_DEFAULT_MAX_TOKENS: 4096,
    ANTHROPIC_COST_RATES: { 'claude-haiku-5-5': { input: 1, output: 5 }, 'claude-sonnet-5-5': { input: 3, output: 15 } },
    ANTHROPIC_NO_SAMPLING_MODELS: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
  },
}));

import {
  toAnthropicRequest,
  fromAnthropicResponse,
  anthropicChatCompletion,
  anthropicRatesFor,
  AnthropicError,
  InvalidToolArgumentsError,
  ProviderNotConfiguredError,
  type AnthropicResponse,
} from '../../src/services/anthropic';
import { GatewayTimeoutError } from '../../src/services/deepseek';
import { providerForModel } from '../../src/services/provider';
import { config } from '../../src/config';
import type { ChatCompletionRequest } from '../../src/types';

const tools = [
  {
    type: 'function' as const,
    function: {
      name: 'get_stock',
      description: 'Current stock',
      parameters: { type: 'object', properties: { item_id: { type: 'integer' } }, required: ['item_id'] },
    },
  },
  { type: 'function' as const, function: { name: 'ping' } },
];

const req = (over: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest => ({
  model: 'claude-haiku-5-5',
  messages: [{ role: 'user', content: 'Hi' }],
  ...over,
});

describe('providerForModel', () => {
  it('sends claude-* to Anthropic', () => {
    expect(providerForModel('claude-haiku-5-5')).toBe('anthropic');
    expect(providerForModel('claude-sonnet-5-5')).toBe('anthropic');
    expect(providerForModel('Claude-Opus-5-5')).toBe('anthropic');
  });
  it('keeps DeepSeek as the default for everything else', () => {
    expect(providerForModel('deepseek-chat')).toBe('deepseek');
    expect(providerForModel('deepseek-v4-pro')).toBe('deepseek');
    expect(providerForModel('')).toBe('deepseek');
    expect(providerForModel('not-claude-x')).toBe('deepseek');
  });
});

describe('toAnthropicRequest', () => {
  it('hoists system messages into `system` and defaults max_tokens', () => {
    const out = toAnthropicRequest(
      req({ messages: [{ role: 'system', content: 'A' }, { role: 'user', content: 'Hi' }, { role: 'system', content: 'B' }] }),
      42
    );
    expect(out.system).toBe('A\n\nB');
    expect(out.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
    expect(out.max_tokens).toBe(4096);
    expect(out.metadata).toEqual({ user_id: '42' });
  });

  it('keeps an explicit max_tokens, stop sequences and clamps temperature to 1', () => {
    const out = toAnthropicRequest(req({ model: 'claude-opus-4-6', max_tokens: 100, stop: ['END'], temperature: 1.7 }), 1);
    expect(out).toMatchObject({ max_tokens: 100, stop_sequences: ['END'], temperature: 1 });
  });

  it('sends top_p only when temperature is absent, and drops penalties', () => {
    const model = 'claude-opus-4-6';
    const both = toAnthropicRequest(req({ model, temperature: 0, top_p: 0.5, frequency_penalty: 1, presence_penalty: 1 }), 1);
    expect(both.temperature).toBe(0);
    expect(both).not.toHaveProperty('top_p');
    expect(both).not.toHaveProperty('frequency_penalty');
    expect(toAnthropicRequest(req({ model, top_p: 0.5 }), 1).top_p).toBe(0.5);
  });

  it.each(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5-20990101'])(
    'sends no sampling parameters to %s',
    (model) => {
      for (const over of [{ temperature: 0 }, { top_p: 0.5 }, { temperature: 0.2, top_p: 0.5 }]) {
        const out = toAnthropicRequest(req({ model, ...over }), 1);
        expect(out).not.toHaveProperty('temperature');
        expect(out).not.toHaveProperty('top_p');
      }
    }
  );

  it('maps tools to name / description / input_schema', () => {
    const out = toAnthropicRequest(req({ tools }), 1);
    expect(out.tools).toEqual([
      { name: 'get_stock', description: 'Current stock', input_schema: tools[0].function.parameters },
      { name: 'ping', input_schema: { type: 'object', properties: {} } },
    ]);
  });

  it.each<[unknown, unknown]>([
    ['auto', { type: 'auto' }],
    ['required', { type: 'any' }],
    ['none', { type: 'none' }],
    [{ type: 'function', function: { name: 'ping' } }, { type: 'tool', name: 'ping' }],
  ])('maps tool_choice %j', (choice, expected) => {
    expect(toAnthropicRequest(req({ tools, tool_choice: choice as never }), 1).tool_choice).toEqual(expected);
  });

  it('maps assistant tool_calls to tool_use and tool messages to tool_result in one user turn', () => {
    const out = toAnthropicRequest(
      req({
        tools,
        messages: [
          { role: 'user', content: 'stock of 7 and 8?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } },
              { id: 'call_2', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":8}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"stock":4}' },
          { role: 'tool', tool_call_id: 'call_2', content: '{"stock":9}' },
        ],
      }),
      1
    );
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'stock of 7 and 8?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'get_stock', input: { item_id: 7 } },
          { type: 'tool_use', id: 'call_2', name: 'get_stock', input: { item_id: 8 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: '{"stock":4}' },
          { type: 'tool_result', tool_use_id: 'call_2', content: '{"stock":9}' },
        ],
      },
    ]);
  });

  it('keeps assistant text before its tool_use blocks, and treats empty arguments as {}', () => {
    const out = toAnthropicRequest(
      req({
        tools,
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'c', type: 'function', function: { name: 'ping', arguments: '' } }] },
        ],
      }),
      1
    );
    expect(out.messages[1].content).toEqual([
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'c', name: 'ping', input: {} },
    ]);
  });

  it('merges a user message that follows tool results into the same user turn', () => {
    const out = toAnthropicRequest(
      req({
        tools,
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c', content: 'pong' },
          { role: 'user', content: 'thanks' },
        ],
      }),
      1
    );
    expect(out.messages).toHaveLength(3);
    expect(out.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'c', content: 'pong' },
      { type: 'text', text: 'thanks' },
    ]);
  });

  it.each(['{not json', '[1,2]', '"str"', 'null'])('rejects tool_call arguments that are not a JSON object (%s)', (args) => {
    expect(() =>
      toAnthropicRequest(
        req({
          tools,
          messages: [
            { role: 'user', content: 'x' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'ping', arguments: args } }] },
          ],
        }),
        1
      )
    ).toThrow(InvalidToolArgumentsError);
  });
});

describe('fromAnthropicResponse', () => {
  const resp = (over: Partial<AnthropicResponse> = {}): AnthropicResponse => ({
    id: 'msg_1',
    model: 'claude-haiku-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Hello' }],
    usage: { input_tokens: 10, output_tokens: 5 },
    ...over,
  });

  it('maps a text answer', () => {
    const out = fromAnthropicResponse(resp());
    expect(out).toMatchObject({
      id: 'msg_1',
      object: 'chat.completion',
      model: 'claude-haiku-5-5',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
    expect(out.choices[0].message).not.toHaveProperty('tool_calls');
  });

  it('maps tool_use to tool_calls with JSON-string arguments, content null and finish_reason tool_calls', () => {
    const out = fromAnthropicResponse(
      resp({
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'get_stock', input: { item_id: 7 } },
          { type: 'tool_use', id: 'toolu_2', name: 'ping', input: {} },
        ],
      })
    );
    expect(out.choices[0].finish_reason).toBe('tool_calls');
    expect(out.choices[0].message).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'toolu_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } },
        { id: 'toolu_2', type: 'function', function: { name: 'ping', arguments: '{}' } },
      ],
    });
  });

  it('keeps text that comes with a tool call', () => {
    const out = fromAnthropicResponse(
      resp({ stop_reason: 'tool_use', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't', name: 'ping', input: {} }] })
    );
    expect(out.choices[0].message.content).toBe('Checking.');
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['max_tokens', 'length'],
    ['tool_use', 'tool_calls'],
    ['refusal', 'content_filter'],
  ])('maps stop_reason %s to finish_reason %s', (reason, finish) => {
    const content = reason === 'tool_use' ? [{ type: 'tool_use', id: 't', name: 'ping', input: {} }] : [{ type: 'text', text: 'x' }];
    expect(fromAnthropicResponse(resp({ stop_reason: reason, content })).choices[0].finish_reason).toBe(finish);
  });

  it('counts cache read/creation tokens as prompt tokens and ignores thinking blocks', () => {
    const out = fromAnthropicResponse(
      resp({
        content: [{ type: 'thinking' }, { type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 },
      })
    );
    expect(out.usage).toEqual({ prompt_tokens: 1110, completion_tokens: 5, total_tokens: 1115 });
    expect(out.choices[0].message.content).toBe('ok');
  });
});

describe('anthropicRatesFor', () => {
  it('uses the exact model id, then the longest configured prefix', () => {
    expect(anthropicRatesFor('claude-haiku-5-5')).toEqual({ input: 1, output: 5 });
    expect(anthropicRatesFor('claude-sonnet-5-5-20261201')).toEqual({ input: 3, output: 15 });
  });
  it('refuses a model with no configured rate', () => {
    expect(() => anthropicRatesFor('claude-opus-5-5')).toThrow(ProviderNotConfiguredError);
  });
  it('refuses when there is no API key', () => {
    expect(() => anthropicRatesFor('claude-haiku-5-5', config.ANTHROPIC_COST_RATES, '')).toThrow(ProviderNotConfiguredError);
  });
});

describe('anthropicChatCompletion', () => {
  const okBody: AnthropicResponse = {
    id: 'msg_1',
    model: 'claude-haiku-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Hello' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const httpErr = (status: number) => Object.assign(new Error('x'), { response: { status, data: { secret: 'prompt text' } } });
  let post: jest.Mock<(...a: unknown[]) => Promise<unknown>>;

  beforeEach(() => {
    post = jest.fn();
  });

  it('posts to /v1/messages with the mapped payload and returns an OpenAI-shaped response', async () => {
    post.mockResolvedValue({ data: okBody });
    const out = await anthropicChatCompletion(req(), 9, { post } as never, 0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/v1/messages');
    expect(post.mock.calls[0][1]).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 4096 });
    expect(out.choices[0].message.content).toBe('Hello');
  });

  it.each([429, 500, 529])('retries a %i and then succeeds', async (status) => {
    post.mockRejectedValueOnce(httpErr(status)).mockResolvedValue({ data: okBody });
    const out = await anthropicChatCompletion(req(), 9, { post } as never, 0);
    expect(post).toHaveBeenCalledTimes(2);
    expect(out.id).toBe('msg_1');
  });

  it('does not retry a 400 and does not leak the upstream body', async () => {
    post.mockRejectedValue(httpErr(400));
    const p = anthropicChatCompletion(req(), 9, { post } as never, 0);
    await expect(p).rejects.toBeInstanceOf(AnthropicError);
    await expect(p).rejects.toMatchObject({ statusCode: 400, message: 'Anthropic API error: 400' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('gives up after the configured retries', async () => {
    post.mockRejectedValue(httpErr(503));
    await expect(anthropicChatCompletion(req(), 9, { post } as never, 0)).rejects.toBeInstanceOf(AnthropicError);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('turns a client timeout into GatewayTimeoutError', async () => {
    post.mockRejectedValue(Object.assign(new Error('t'), { code: 'ECONNABORTED' }));
    await expect(anthropicChatCompletion(req(), 9, { post } as never, 0)).rejects.toBeInstanceOf(GatewayTimeoutError);
  });

  it('refuses without an API key and makes no upstream call', async () => {
    const saved = config.ANTHROPIC_API_KEY;
    (config as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = undefined;
    try {
      await expect(anthropicChatCompletion(req(), 9, { post } as never, 0)).rejects.toBeInstanceOf(ProviderNotConfiguredError);
      expect(post).not.toHaveBeenCalled();
    } finally {
      (config as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = saved;
    }
  });
});
