import { z } from 'zod';

/**
 * Request schema for POST /v1/chat/completions (OpenAI-compatible, with tool calling).
 *
 * Unknown top-level fields are ignored and are NOT forwarded to the provider
 * (zod strips them). This keeps existing callers that send extra fields working,
 * and means a field the gateway does not support can never reach a provider by accident.
 */

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({
    name: z.string().regex(TOOL_NAME),
    // JSON string, exactly as OpenAI/DeepSeek send it
    arguments: z.string(),
  }),
});

const systemMessage = z.object({ role: z.literal('system'), content: z.string() });
const userMessage = z.object({ role: z.literal('user'), content: z.string() });
const assistantMessage = z
  .object({
    role: z.literal('assistant'),
    content: z.string().nullable().default(null),
    tool_calls: z.array(toolCallSchema).min(1).optional(),
  })
  .refine((m) => m.content !== null || (m.tool_calls?.length ?? 0) > 0, {
    message: 'assistant message needs content or tool_calls',
    path: ['content'],
  });
const toolMessage = z.object({
  role: z.literal('tool'),
  tool_call_id: z.string().min(1),
  content: z.string(),
});

const messageSchema = z.union([systemMessage, userMessage, assistantMessage, toolMessage]);

const toolSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().regex(TOOL_NAME),
    description: z.string().max(4000).optional(),
    parameters: z
      .record(z.unknown())
      .refine((p) => p.type === 'object', { message: 'parameters must be a JSON Schema with type "object"' })
      .optional(),
  }),
});

const toolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({ type: z.literal('function'), function: z.object({ name: z.string().regex(TOOL_NAME) }) }),
]);

export const chatRequestSchema = z
  .object({
    model: z.string().min(1).default('deepseek-chat'),
    messages: z.array(messageSchema).min(1),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().positive().max(32_768).optional(),
    stream: z.literal(false).default(false),
    top_p: z.number().min(0).max(1).optional(),
    frequency_penalty: z.number().optional(),
    presence_penalty: z.number().optional(),
    // Matches DeepSeek's own real limit (max 4 stop sequences) -- capped here,
    // not just left to DeepSeek to reject, so a caller gets an immediate 400
    // instead of an opaque upstream error.
    stop: z.array(z.string()).max(4).optional(),
    tools: z.array(toolSchema).min(1).max(128).optional(),
    tool_choice: toolChoiceSchema.optional(),
  })
  .superRefine((req, ctx) => {
    const toolNames = new Set<string>();
    for (const [i, t] of (req.tools ?? []).entries()) {
      if (toolNames.has(t.function.name)) {
        ctx.addIssue({ code: 'custom', path: ['tools', i, 'function', 'name'], message: 'duplicate tool name' });
      }
      toolNames.add(t.function.name);
    }

    if (req.tool_choice !== undefined && !req.tools) {
      ctx.addIssue({ code: 'custom', path: ['tool_choice'], message: 'tool_choice requires tools' });
    }
    if (typeof req.tool_choice === 'object' && !toolNames.has(req.tool_choice.function.name)) {
      ctx.addIssue({ code: 'custom', path: ['tool_choice'], message: 'tool_choice names a tool that is not in tools' });
    }

    // Tool results must answer a tool call made earlier in the conversation, once.
    const open = new Set<string>();
    const answered = new Set<string>();
    let usesTools = false;
    for (const [i, m] of req.messages.entries()) {
      if (m.role === 'assistant' && m.tool_calls) {
        usesTools = true;
        for (const c of m.tool_calls) {
          if (open.has(c.id) || answered.has(c.id)) {
            ctx.addIssue({ code: 'custom', path: ['messages', i, 'tool_calls'], message: `duplicate tool call id ${c.id}` });
          }
          open.add(c.id);
        }
      } else if (m.role === 'tool') {
        usesTools = true;
        if (!open.has(m.tool_call_id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['messages', i, 'tool_call_id'],
            message: answered.has(m.tool_call_id)
              ? 'tool_call_id was already answered'
              : 'tool_call_id does not match a tool call from an earlier assistant message',
          });
        }
        open.delete(m.tool_call_id);
        answered.add(m.tool_call_id);
      }
    }
    if (usesTools && !req.tools) {
      ctx.addIssue({ code: 'custom', path: ['tools'], message: 'tools are required when messages contain tool calls or tool results' });
    }
  });

export type ParsedChatRequest = z.infer<typeof chatRequestSchema>;

/** True when the request is part of a tool-calling exchange: such responses are never cached. */
export function usesToolCalling(req: {
  tools?: unknown;
  tool_choice?: unknown;
  messages: Array<{ role: string; tool_calls?: unknown }>;
}): boolean {
  return (
    req.tools !== undefined ||
    req.tool_choice !== undefined ||
    req.messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls !== undefined))
  );
}
