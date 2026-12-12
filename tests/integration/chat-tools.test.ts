/**
 * Route tests for tool calling on POST /v1/chat/completions: DeepSeek pass-through,
 * the Claude provider, the cache bypass, the usage log's tool_call_count, the
 * Prometheus counter and unknown request fields. External services are mocked.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';

jest.mock('../../src/config', () => ({
  config: {
    PORT: 0,
    LOG_LEVEL: 'silent',
    GATEWAY_API_KEY: 'test-key-1234567890123456',
    ADMIN_API_KEY: 'admin-key-1234567890123456',
    DEEPSEEK_API_KEY: 'sk-test',
    DEEPSEEK_BASE_URL: 'http://deepseek.invalid',
    DEEPSEEK_TIMEOUT_MS: 1000,
    DEEPSEEK_MAX_RETRIES: 1,
    DEEPSEEK_COST_RATES: {
      'deepseek-chat': { input: 0.56, output: 1.68 },
      'deepseek-v4-pro': { input: 2, output: 8 },
    },
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ANTHROPIC_BASE_URL: 'http://anthropic.invalid',
    ANTHROPIC_VERSION: '2023-06-01',
    ANTHROPIC_TIMEOUT_MS: 1000,
    ANTHROPIC_MAX_RETRIES: 1,
    ANTHROPIC_DEFAULT_MAX_TOKENS: 4096,
    ANTHROPIC_NO_SAMPLING_MODELS: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
    ANTHROPIC_COST_RATES: { 'claude-haiku-5-5': { input: 1, output: 5 } },
    DATABASE_URL: 'postgresql://x:x@localhost/x',
    REDIS_URL: 'redis://localhost:6379',
    DEFAULT_MONTHLY_QUERY_LIMIT: 5000,
    DEFAULT_MONTHLY_TOKEN_LIMIT: 1000000,
    DEFAULT_MARKUP_MULTIPLIER: 10,
    RATE_LIMIT_RPM: 60,
    RATE_LIMIT_BURST: 10,
    ENABLE_CACHE: true,
    CACHE_TTL_SECONDS: 86400,
    ENABLE_METRICS: false,
  },
}));

jest.mock('../../src/services/deepseek', () => ({
  chatCompletion: jest.fn(),
  DeepSeekError: class DeepSeekError extends Error {},
  GatewayTimeoutError: class GatewayTimeoutError extends Error {},
}));

// The Claude adapter runs for real; only its HTTP client is replaced.
jest.mock('axios', () => {
  const post = jest.fn();
  return { __esModule: true, default: { create: jest.fn(() => ({ post })), __post: post } };
});

jest.mock('../../src/db/postgres', () => ({
  getPool: jest.fn(),
  query: jest.fn(),
  queryOne: jest.fn(),
  withTransaction: jest.fn(),
  closePool: jest.fn(),
}));

jest.mock('../../src/db/redis', () => ({
  getRedis: jest.fn(() => ({
    ping: jest.fn(),
    quit: jest.fn(),
    incrby: async () => 100,
  })),
  redisGet: jest.fn(),
  redisSet: jest.fn(),
  redisIncr: jest.fn(),
  redisExpireAt: jest.fn(),
  redisHIncrBy: jest.fn(),
  redisHSet: jest.fn(),
  redisExpire: jest.fn(),
  redisDel: jest.fn(),
  closeRedis: jest.fn(),
}));

jest.mock('../../src/middleware/rateLimit', () => ({
  tenantRateLimit: async () => undefined,
}));

import axios from 'axios';
import { buildServer } from '../../src/server';
import { chatCompletion } from '../../src/services/deepseek';
import { query, queryOne } from '../../src/db/postgres';
import { redisGet, redisSet } from '../../src/db/redis';
import { register } from '../../src/utils/metrics';
import type { FastifyInstance } from 'fastify';

type AnyFn = (...a: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
const mocked = (f: unknown) => f as jest.Mock<AnyFn>;
const anthropicPost = mocked((axios as unknown as { __post: unknown }).__post);

const headers = {
  'x-api-key': 'test-key-1234567890123456',
  'x-tenant-id': '12345',
  'content-type': 'application/json',
};

const tenant = {
  id: 1, tenant_id: 12345, is_enabled: true, subscription_tier: 'starter',
  monthly_query_limit: 5000, monthly_token_limit: 1_000_000, markup_multiplier: 10,
  created_at: new Date(), updated_at: new Date(),
};

const tools = [
  {
    type: 'function',
    function: {
      name: 'get_stock',
      description: 'Current stock',
      parameters: { type: 'object', properties: { item_id: { type: 'integer' } }, required: ['item_id'] },
    },
  },
];

const toolCallResponse = {
  id: 'chatcmpl-tools',
  object: 'chat.completion',
  created: 1,
  model: 'deepseek-chat',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } },
          { id: 'call_2', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":8}' } },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
};

const textResponse = {
  ...toolCallResponse,
  id: 'chatcmpl-text',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
};

const claudeToolUse = {
  id: 'msg_1',
  model: 'claude-haiku-5-5',
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_stock', input: { item_id: 7 } }],
  usage: { input_tokens: 100, output_tokens: 10 },
};

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

const post = (body: unknown) =>
  server.inject({ method: 'POST', url: '/v1/chat/completions', headers, body: JSON.stringify(body) });

/** The params of the usage_logs INSERT (the last one), by column order in insertUsageLog(). */
const lastUsageInsert = () => {
  const calls = mocked(query).mock.calls.filter((c) => String(c[0]).includes('INSERT INTO usage_logs'));
  const params = calls[calls.length - 1]?.[1] as unknown[] | undefined;
  return params ? { model: params[2], promptTokens: params[3], costUsd: params[6], cacheHit: params[10], toolCallCount: params[13] } : undefined;
};

const cacheWrites = () => mocked(redisSet).mock.calls.filter((c) => String(c[0]).startsWith('cache:'));

/** Current value of ai_gateway_tool_calls_total for one label set (0 if never incremented). */
const toolCalls = async (model: string, provider: string): Promise<number> => {
  const text = await register.getSingleMetricAsString('ai_gateway_tool_calls_total');
  const m = text.match(new RegExp(String.raw`tenant_id="12345",model="${model}",provider="${provider}"} (\d+)`));
  return m ? Number(m[1]) : 0;
};

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildServer();
});
afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  mocked(queryOne).mockResolvedValue(tenant);
  mocked(query).mockResolvedValue([]);
  mocked(redisGet).mockResolvedValue(null);
  mocked(chatCompletion).mockResolvedValue(textResponse);
});

describe('DeepSeek (default provider)', () => {
  it('passes tools and tool_choice through and returns tool_calls and finish_reason unchanged', async () => {
    mocked(chatCompletion).mockResolvedValue(toolCallResponse);
    const res = await post({ messages: [{ role: 'user', content: 'stock?' }], tools, tool_choice: 'auto' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message).toEqual(toolCallResponse.choices[0].message);

    const sent = mocked(chatCompletion).mock.calls[0][0];
    expect(sent.tools).toEqual(tools);
    expect(sent.tool_choice).toBe('auto');
    expect(sent.model).toBe('deepseek-chat');
    expect(anthropicPost).not.toHaveBeenCalled();
  });

  it('forwards assistant content:null + tool_calls and tool messages in the history', async () => {
    const messages = [
      { role: 'user', content: 'stock of 7?' },
      toolCallResponse.choices[0].message,
      { role: 'tool', tool_call_id: 'call_1', content: '{"stock":4}' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"stock":9}' },
    ];
    const res = await post({ messages, tools });
    expect(res.statusCode).toBe(200);
    expect(mocked(chatCompletion).mock.calls[0][0].messages).toEqual(messages);
  });

  it('keeps serving existing callers (no tools, default model) from DeepSeek', async () => {
    const res = await post({ messages: [{ role: 'user', content: 'Hello' }] });
    expect(res.statusCode).toBe(200);
    expect(mocked(chatCompletion).mock.calls[0][0].model).toBe('deepseek-chat');
    expect(anthropicPost).not.toHaveBeenCalled();
  });

  it('does not forward unknown request fields', async () => {
    const res = await post({
      messages: [{ role: 'user', content: 'Hello' }],
      tools,
      parallel_tool_calls: false,
      response_format: { type: 'json_object' },
      some_future_field: 1,
    });
    expect(res.statusCode).toBe(200);
    const sent = mocked(chatCompletion).mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(sent).not.toHaveProperty('parallel_tool_calls');
    expect(sent).not.toHaveProperty('response_format');
    expect(sent).not.toHaveProperty('some_future_field');
  });

  it('returns 400 for a malformed tool request without calling the provider', async () => {
    const cases = [
      { messages: [{ role: 'tool', tool_call_id: 'x', content: 'y' }], tools },
      { messages: [{ role: 'user', content: 'x' }], tool_choice: 'auto' },
      { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'bad name' } }] },
    ];
    for (const c of cases) expect((await post(c)).statusCode).toBe(400);
    expect(chatCompletion).not.toHaveBeenCalled();
  });
});

describe('DeepSeek billing per model', () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 };

  it("keeps deepseek-chat on today's rate (0.56 in, 1.68 out, x10 markup)", async () => {
    mocked(chatCompletion).mockResolvedValue({ ...textResponse, usage });
    await post({ messages: [{ role: 'user', content: 'Hello' }] });
    await flush();
    // gateway 0.56 + 1.68 = 2.24; cost_usd = gateway + tenant charge (x10) = 2.24 + 22.4
    expect(lastUsageInsert()?.costUsd).toBeCloseTo(24.64, 4);
  });

  it('bills deepseek-v4-pro at its own rate, not the default', async () => {
    mocked(chatCompletion).mockResolvedValue({ ...textResponse, model: 'deepseek-v4-pro', usage });
    const res = await post({ model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'Hello' }] });
    await flush();
    expect(res.statusCode).toBe(200);
    // gateway 2 + 8 = 10; cost_usd = 10 + 100
    expect(lastUsageInsert()).toMatchObject({ model: 'deepseek-v4-pro' });
    expect(lastUsageInsert()?.costUsd).toBeCloseTo(110, 4);
  });

  it.each(['deepseek-reasoner', 'deepseek-chat-x', 'gpt-4o', 'constructor'])(
    'refuses %s, which has no configured rate (503) before any upstream call',
    async (model) => {
      const res = await post({ model, messages: [{ role: 'user', content: 'Hello' }] });
      expect(res.statusCode).toBe(503);
      expect(chatCompletion).not.toHaveBeenCalled();
      expect(anthropicPost).not.toHaveBeenCalled();
    }
  );

  it('refuses an unrated model even when a cached answer exists', async () => {
    mocked(redisGet).mockImplementation(async (key: string) => (key.startsWith('cache:') ? JSON.stringify(textResponse) : null));
    const res = await post({ model: 'deepseek-reasoner', messages: [{ role: 'user', content: 'Hello' }] });
    expect(res.statusCode).toBe(503);
  });
});

describe('empty user message', () => {
  it.each(['', '   ', '\n\t '])('claude-*: refuses user content %j with 400 before any upstream call', async (content) => {
    const res = await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content }] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'user message content must not be empty' });
    expect(anthropicPost).not.toHaveBeenCalled();
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('claude-*: refuses when any user message in the history is empty', async () => {
    const res = await post({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: ' ' }],
    });
    expect(res.statusCode).toBe(400);
    expect(anthropicPost).not.toHaveBeenCalled();
  });

  it('claude-*: a non-empty user message still goes through', async () => {
    anthropicPost.mockResolvedValue({ data: { ...claudeToolUse, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });
    const res = await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.statusCode).toBe(200);
  });

  it.each(['', '   '])('DeepSeek: unchanged, user content %j is passed through', async (content) => {
    const res = await post({ messages: [{ role: 'user', content }] });
    expect(res.statusCode).toBe(200);
    expect(mocked(chatCompletion).mock.calls[0][0].messages).toEqual([{ role: 'user', content }]);
    expect(anthropicPost).not.toHaveBeenCalled();
  });
});

describe('response cache', () => {
  const cachedHit = JSON.stringify({ ...textResponse, id: 'chatcmpl-from-cache' });

  beforeEach(() => {
    // Any cache key is a hit; quota counters stay empty.
    mocked(redisGet).mockImplementation(async (key: string) => (key.startsWith('cache:') ? cachedHit : null));
  });

  it('control: a plain request is served from the cache and nothing is stored', async () => {
    const res = await post({ messages: [{ role: 'user', content: 'Hello' }] });
    expect(res.json().id).toBe('chatcmpl-from-cache');
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('control: a plain cache miss is stored', async () => {
    mocked(redisGet).mockResolvedValue(null);
    await post({ messages: [{ role: 'user', content: 'Hello' }] });
    expect(cacheWrites()).toHaveLength(1);
  });

  it('never serves or stores a cached response when tools are present', async () => {
    mocked(chatCompletion).mockResolvedValue(toolCallResponse);
    const res = await post({ messages: [{ role: 'user', content: 'Hello' }], tools });
    expect(res.json().id).toBe('chatcmpl-tools');
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(cacheWrites()).toHaveLength(0);
    expect(mocked(redisGet).mock.calls.some((c) => String(c[0]).startsWith('cache:'))).toBe(false);
  });

  it('never serves or stores a cached response when a tool message is present', async () => {
    const messages = [
      { role: 'user', content: 'x' },
      toolCallResponse.choices[0].message,
      { role: 'tool', tool_call_id: 'call_1', content: 'a' },
      { role: 'tool', tool_call_id: 'call_2', content: 'b' },
    ];
    const res = await post({ messages, tools });
    expect(res.json().id).toBe('chatcmpl-text');
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(cacheWrites()).toHaveLength(0);
  });

  it('bypasses the cache for the Claude provider too', async () => {
    anthropicPost.mockResolvedValue({ data: claudeToolUse });
    const res = await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'Hello' }], tools });
    expect(res.json().id).toBe('msg_1');
    expect(cacheWrites()).toHaveLength(0);
  });

  it('a tool_choice alone (no tools) is refused, so it cannot reach the cache either', async () => {
    const res = await post({ messages: [{ role: 'user', content: 'Hello' }], tool_choice: 'none' });
    expect(res.statusCode).toBe(400);
  });
});

describe('usage log and metrics', () => {
  it('logs tool_call_count from the response', async () => {
    mocked(chatCompletion).mockResolvedValue(toolCallResponse);
    await post({ messages: [{ role: 'user', content: 'stock?' }], tools });
    await flush();
    expect(lastUsageInsert()).toMatchObject({ toolCallCount: 2, cacheHit: false });
  });

  it('logs 0 for a text answer', async () => {
    await post({ messages: [{ role: 'user', content: 'Hello' }], tools });
    await flush();
    expect(lastUsageInsert()).toMatchObject({ toolCallCount: 0 });
  });

  it('increments ai_gateway_tool_calls_total by the number of calls', async () => {
    mocked(chatCompletion).mockResolvedValue(toolCallResponse);
    const before = await toolCalls('deepseek-chat', 'deepseek');
    await post({ messages: [{ role: 'user', content: 'stock?' }], tools });
    expect((await toolCalls('deepseek-chat', 'deepseek')) - before).toBe(2);
  });

  it('does not increment it for a text answer', async () => {
    const before = await toolCalls('deepseek-chat', 'deepseek');
    await post({ messages: [{ role: 'user', content: 'Hello' }], tools });
    expect(await toolCalls('deepseek-chat', 'deepseek')).toBe(before);
  });
});

describe('Claude provider (claude-*)', () => {
  it('maps the request to the Messages API and the tool_use answer back to tool_calls', async () => {
    anthropicPost.mockResolvedValue({ data: claudeToolUse });
    const res = await post({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'stock of 7?' }],
      tools,
      tool_choice: 'required',
      temperature: 0,
    });

    expect(res.statusCode).toBe(200);
    expect(chatCompletion).not.toHaveBeenCalled();
    const [url, payload] = anthropicPost.mock.calls[0];
    expect(url).toBe('/v1/messages');
    expect(payload).toMatchObject({
      model: 'claude-haiku-5-5',
      system: 'Be brief.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'stock of 7?' }] }],
      tools: [{ name: 'get_stock', input_schema: tools[0].function.parameters }],
      tool_choice: { type: 'any' },
    });
    expect(payload).not.toHaveProperty('temperature');

    const body = res.json();
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } }],
    });
    expect(body.usage).toEqual({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 });
  });

  it('sends a tool result back as a tool_result block', async () => {
    anthropicPost.mockResolvedValue({ data: { ...claudeToolUse, stop_reason: 'end_turn', content: [{ type: 'text', text: '4 left' }] } });
    const res = await post({
      model: 'claude-haiku-5-5',
      tools,
      messages: [
        { role: 'user', content: 'stock of 7?' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } }] },
        { role: 'tool', tool_call_id: 'toolu_1', content: '{"stock":4}' },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: '4 left' } });
    expect(anthropicPost.mock.calls[0][1].messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"stock":4}' }],
    });
  });

  it('bills at the Claude rates and logs tool_call_count', async () => {
    anthropicPost.mockResolvedValue({ data: { ...claudeToolUse, usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } } });
    await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }], tools });
    await flush();
    const log = lastUsageInsert();
    expect(log).toMatchObject({ model: 'claude-haiku-5-5', toolCallCount: 1 });
    // gateway cost = $1 + $5; cost_usd = gateway + tenant charge (x10 markup) = 6 + 60
    expect(log?.costUsd).toBeCloseTo(66, 4);
  });

  it('counts Claude tool calls in the Prometheus counter', async () => {
    anthropicPost.mockResolvedValue({ data: claudeToolUse });
    const before = await toolCalls('claude-haiku-5-5', 'anthropic');
    await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }], tools });
    expect((await toolCalls('claude-haiku-5-5', 'anthropic')) - before).toBe(1);
  });

  it('refuses a claude model with no configured cost rate (503) before any upstream call', async () => {
    const res = await post({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    expect(res.statusCode).toBe(503);
    expect(anthropicPost).not.toHaveBeenCalled();
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when assistant tool_call arguments are not a JSON object', async () => {
    const res = await post({
      model: 'claude-haiku-5-5',
      tools,
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_stock', arguments: '{oops' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'r' },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(anthropicPost).not.toHaveBeenCalled();
  });

  it('answers 500 without leaking upstream details when Anthropic fails', async () => {
    anthropicPost.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 400, data: { echo: 'secret prompt' } } }));
    const res = await post({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }] });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret prompt');
  });
});
