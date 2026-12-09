import { describe, it, expect } from '@jest/globals';
import { chatRequestSchema, usesToolCalling } from '../../src/schemas/chat';

const tool = {
  type: 'function',
  function: {
    name: 'get_stock',
    description: 'Current stock',
    parameters: { type: 'object', properties: { item_id: { type: 'integer' } }, required: ['item_id'] },
  },
};

const assistantCall = {
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_stock', arguments: '{"item_id":7}' } }],
};

const base = { messages: [{ role: 'user', content: 'Hi' }] };

describe('chatRequestSchema', () => {
  describe('existing callers (no tools)', () => {
    it('still accepts a plain request and defaults the model to deepseek-chat', () => {
      const r = chatRequestSchema.safeParse(base);
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.model).toBe('deepseek-chat');
    });

    it('still accepts stop sequences (max 4)', () => {
      expect(chatRequestSchema.safeParse({ ...base, stop: ['a', 'b', 'c', 'd'] }).success).toBe(true);
      expect(chatRequestSchema.safeParse({ ...base, stop: ['a', 'b', 'c', 'd', 'e'] }).success).toBe(false);
    });

    it('rejects an empty message list and stream: true', () => {
      expect(chatRequestSchema.safeParse({ messages: [] }).success).toBe(false);
      expect(chatRequestSchema.safeParse({ ...base, stream: true }).success).toBe(false);
    });
  });

  describe('tools', () => {
    it('accepts function tools with a JSON-schema parameters object', () => {
      const r = chatRequestSchema.safeParse({ ...base, tools: [tool] });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.tools?.[0].function.parameters).toEqual(tool.function.parameters);
    });

    it('accepts a tool with no description and no parameters', () => {
      expect(chatRequestSchema.safeParse({ ...base, tools: [{ type: 'function', function: { name: 'ping' } }] }).success).toBe(true);
    });

    it.each([
      ['a non-function tool type', { type: 'retrieval', function: { name: 'x' } }],
      ['a bad tool name', { type: 'function', function: { name: 'has space' } }],
      ['an over-long tool name', { type: 'function', function: { name: 'a'.repeat(65) } }],
      ['non-object parameters', { type: 'function', function: { name: 'x', parameters: { type: 'string' } } }],
    ])('rejects %s', (_label, bad) => {
      expect(chatRequestSchema.safeParse({ ...base, tools: [bad] }).success).toBe(false);
    });

    it('rejects duplicate tool names and an empty tools array', () => {
      expect(chatRequestSchema.safeParse({ ...base, tools: [tool, tool] }).success).toBe(false);
      expect(chatRequestSchema.safeParse({ ...base, tools: [] }).success).toBe(false);
    });
  });

  describe('tool_choice', () => {
    it.each(['none', 'auto', 'required'])('accepts "%s" with tools', (choice) => {
      expect(chatRequestSchema.safeParse({ ...base, tools: [tool], tool_choice: choice }).success).toBe(true);
    });

    it('accepts a named function that exists in tools', () => {
      const r = chatRequestSchema.safeParse({
        ...base,
        tools: [tool],
        tool_choice: { type: 'function', function: { name: 'get_stock' } },
      });
      expect(r.success).toBe(true);
    });

    it('rejects a named function that is not in tools', () => {
      const r = chatRequestSchema.safeParse({
        ...base,
        tools: [tool],
        tool_choice: { type: 'function', function: { name: 'other' } },
      });
      expect(r.success).toBe(false);
    });

    it('rejects tool_choice without tools, and unknown strings', () => {
      expect(chatRequestSchema.safeParse({ ...base, tool_choice: 'auto' }).success).toBe(false);
      expect(chatRequestSchema.safeParse({ ...base, tools: [tool], tool_choice: 'always' }).success).toBe(false);
    });
  });

  describe('assistant tool_calls and tool messages', () => {
    const convo = [
      { role: 'user', content: 'stock of 7?' },
      assistantCall,
      { role: 'tool', tool_call_id: 'call_1', content: '{"stock":4}' },
    ];

    it('accepts assistant content:null + tool_calls followed by a tool result', () => {
      const r = chatRequestSchema.safeParse({ messages: convo, tools: [tool] });
      expect(r.success).toBe(true);
      if (r.success) {
        expect(r.data.messages[1]).toMatchObject({ role: 'assistant', content: null });
        expect(r.data.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
      }
    });

    it('accepts assistant text together with tool_calls', () => {
      const m = [{ role: 'user', content: 'x' }, { ...assistantCall, content: 'Checking.' }, convo[2]];
      expect(chatRequestSchema.safeParse({ messages: m, tools: [tool] }).success).toBe(true);
    });

    it('rejects an assistant message with neither content nor tool_calls', () => {
      const m = [{ role: 'user', content: 'x' }, { role: 'assistant', content: null }];
      expect(chatRequestSchema.safeParse({ messages: m }).success).toBe(false);
    });

    it('rejects a tool message without tool_call_id', () => {
      const m = [...convo.slice(0, 2), { role: 'tool', content: 'x' }];
      expect(chatRequestSchema.safeParse({ messages: m, tools: [tool] }).success).toBe(false);
    });

    it('rejects a tool result that answers no earlier tool call', () => {
      const m = [convo[0], { role: 'tool', tool_call_id: 'call_zzz', content: 'x' }];
      expect(chatRequestSchema.safeParse({ messages: m, tools: [tool] }).success).toBe(false);
    });

    it('rejects a tool call answered twice', () => {
      const m = [...convo, convo[2]];
      expect(chatRequestSchema.safeParse({ messages: m, tools: [tool] }).success).toBe(false);
    });

    it('rejects tool messages when no tools are declared', () => {
      expect(chatRequestSchema.safeParse({ messages: convo }).success).toBe(false);
    });

    it('rejects tool_calls with a non-string arguments value', () => {
      const bad = { ...assistantCall, tool_calls: [{ ...assistantCall.tool_calls[0], function: { name: 'get_stock', arguments: { item_id: 7 } } }] };
      expect(chatRequestSchema.safeParse({ messages: [convo[0], bad], tools: [tool] }).success).toBe(false);
    });
  });

  describe('unknown fields', () => {
    it('are ignored and stripped, never passed on to the provider', () => {
      const r = chatRequestSchema.safeParse({
        ...base,
        tools: [tool],
        parallel_tool_calls: false,
        response_format: { type: 'json_object' },
        user: 'someone',
        messages: [{ role: 'user', content: 'Hi', name: 'bob', extra: 1 }],
      });
      expect(r.success).toBe(true);
      if (r.success) {
        expect(r.data).not.toHaveProperty('parallel_tool_calls');
        expect(r.data).not.toHaveProperty('response_format');
        expect(r.data).not.toHaveProperty('user');
        expect(r.data.messages[0]).toEqual({ role: 'user', content: 'Hi' });
      }
    });
  });
});

describe('usesToolCalling', () => {
  it('is false for a plain request', () => {
    expect(usesToolCalling({ messages: [{ role: 'user' }] })).toBe(false);
  });
  it('is true when tools are present', () => {
    expect(usesToolCalling({ tools: [tool], messages: [{ role: 'user' }] })).toBe(true);
  });
  it('is true when only tool_choice is present', () => {
    expect(usesToolCalling({ tool_choice: 'none', messages: [{ role: 'user' }] })).toBe(true);
  });
  it('is true when a tool message is present', () => {
    expect(usesToolCalling({ messages: [{ role: 'user' }, { role: 'tool' }] })).toBe(true);
  });
  it('is true when an assistant message carries tool_calls', () => {
    expect(usesToolCalling({ messages: [{ role: 'assistant', tool_calls: [] }] })).toBe(true);
  });
});
