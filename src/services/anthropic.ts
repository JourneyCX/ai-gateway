import axios, { type AxiosInstance, AxiosError } from 'axios';
import { config } from '../config';
import { logger } from '../utils/logger';
import { GatewayTimeoutError } from './deepseek';
import type { ModelRates } from './billing';
import type {
  AssistantMessage,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ToolCall,
} from '../types';

const RETRYABLE_CODES = new Set([429, 500, 502, 503, 504, 529]);

// ── Errors ──────────────────────────────────────────────────

export class AnthropicError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
    this.name = 'AnthropicError';
  }
}

/** The Claude provider has no API key, or the model has no configured cost rate. */
export class ProviderNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderNotConfiguredError';
  }
}

/** An assistant message in the history carries tool_call arguments that are not a JSON object. */
export class InvalidToolArgumentsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidToolArgumentsError';
  }
}

// ── Anthropic Messages API shapes (only what we use) ────────

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

export interface AnthropicRequest {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: string;
  tools?: Array<{ name: string; description?: string; input_schema: Record<string, unknown> }>;
  tool_choice?: { type: 'auto' | 'any' | 'none' } | { type: 'tool'; name: string };
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  metadata?: { user_id: string };
}

export interface AnthropicResponse {
  id: string;
  model: string;
  stop_reason: string | null;
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
    | { type: string }
  >;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
}

// ── OpenAI → Anthropic ──────────────────────────────────────

function parseToolArguments(call: ToolCall): Record<string, unknown> {
  const raw = call.function.arguments.trim();
  if (raw === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidToolArgumentsError(`tool call ${call.id}: arguments are not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidToolArgumentsError(`tool call ${call.id}: arguments must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function pushBlocks(out: AnthropicMessage[], role: 'user' | 'assistant', blocks: AnthropicBlock[]): void {
  if (blocks.length === 0) return;
  const last = out[out.length - 1];
  // The Messages API wants strictly alternating roles; all tool results for one assistant
  // turn belong in a single user message, so merge neighbours of the same role.
  if (last && last.role === role) last.content.push(...blocks);
  else out.push({ role, content: [...blocks] });
}

export function toAnthropicRequest(
  req: ChatCompletionRequest,
  tenantId: number,
  defaultMaxTokens: number = config.ANTHROPIC_DEFAULT_MAX_TOKENS
): AnthropicRequest {
  const system: string[] = [];
  const messages: AnthropicMessage[] = [];

  for (const m of req.messages) {
    switch (m.role) {
      case 'system':
        system.push(m.content);
        break;
      case 'user':
        pushBlocks(messages, 'user', m.content === '' ? [] : [{ type: 'text', text: m.content }]);
        break;
      case 'assistant': {
        const blocks: AnthropicBlock[] = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const call of m.tool_calls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseToolArguments(call) });
        }
        pushBlocks(messages, 'assistant', blocks);
        break;
      }
      case 'tool':
        pushBlocks(messages, 'user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }]);
        break;
    }
  }

  const out: AnthropicRequest = {
    model: req.model,
    max_tokens: req.max_tokens ?? defaultMaxTokens,
    messages,
    metadata: { user_id: String(tenantId) },
  };
  if (system.length > 0) out.system = system.join('\n\n');

  if (req.tools) {
    out.tools = req.tools.map((t) => ({
      name: t.function.name,
      ...(t.function.description !== undefined ? { description: t.function.description } : {}),
      input_schema: t.function.parameters ?? { type: 'object', properties: {} },
    }));
  }
  if (req.tool_choice !== undefined) {
    const c = req.tool_choice;
    out.tool_choice =
      c === 'auto' ? { type: 'auto' }
      : c === 'required' ? { type: 'any' }
      : c === 'none' ? { type: 'none' }
      : { type: 'tool', name: c.function.name };
  }

  // Anthropic's temperature range is 0..1 (OpenAI's is 0..2): clamp. Models do not accept
  // temperature and top_p together, so temperature wins. frequency/presence penalties have
  // no Anthropic equivalent and are dropped.
  if (req.temperature !== undefined) out.temperature = Math.min(req.temperature, 1);
  else if (req.top_p !== undefined) out.top_p = req.top_p;
  if (req.stop) out.stop_sequences = req.stop;
  return out;
}

// ── Anthropic → OpenAI ──────────────────────────────────────

const FINISH_REASONS: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

export function fromAnthropicResponse(res: AnthropicResponse): ChatCompletionResponse {
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const block of res.content) {
    if (block.type === 'text') text += (block as { text: string }).text;
    else if (block.type === 'tool_use') {
      const b = block as { id: string; name: string; input: unknown };
      toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
    }
  }

  const message: AssistantMessage = {
    role: 'assistant',
    content: toolCalls.length > 0 && text === '' ? null : text,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };

  // Cached-prefix tokens are billed by Anthropic too; count them as prompt tokens.
  const prompt =
    res.usage.input_tokens +
    (res.usage.cache_creation_input_tokens ?? 0) +
    (res.usage.cache_read_input_tokens ?? 0);

  return {
    id: res.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: res.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: FINISH_REASONS[res.stop_reason ?? ''] ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: res.usage.output_tokens,
      total_tokens: prompt + res.usage.output_tokens,
    },
  };
}

// ── Rates ───────────────────────────────────────────────────

/**
 * Cost rates for a claude-* model: exact id first, then the longest configured prefix
 * (so a dated snapshot id uses its family's rate). Throws if the provider is not usable,
 * so a request is refused before any tokens are spent rather than served unbilled.
 */
export function anthropicRatesFor(
  model: string,
  rates: Record<string, ModelRates> = config.ANTHROPIC_COST_RATES,
  apiKey: string | undefined = config.ANTHROPIC_API_KEY
): ModelRates {
  if (!apiKey) throw new ProviderNotConfiguredError('Anthropic API key is not configured');
  if (rates[model]) return rates[model];
  const prefix = Object.keys(rates)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  if (!prefix) throw new ProviderNotConfiguredError(`No cost rate configured for model ${model}`);
  return rates[prefix];
}

// ── Client ──────────────────────────────────────────────────

let defaultClient: AxiosInstance | null = null;

function getClient(): AxiosInstance {
  defaultClient ??= axios.create({
    baseURL: config.ANTHROPIC_BASE_URL,
    timeout: config.ANTHROPIC_TIMEOUT_MS,
    headers: {
      'x-api-key': config.ANTHROPIC_API_KEY ?? '',
      'anthropic-version': config.ANTHROPIC_VERSION,
      'content-type': 'application/json',
    },
  });
  return defaultClient;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function anthropicChatCompletion(
  request: ChatCompletionRequest,
  tenantId: number,
  http: Pick<AxiosInstance, 'post'> = getClient(),
  backoffBaseMs = 1000
): Promise<ChatCompletionResponse> {
  if (!config.ANTHROPIC_API_KEY) throw new ProviderNotConfiguredError('Anthropic API key is not configured');
  const payload = toAnthropicRequest(request, tenantId);
  const maxRetries = config.ANTHROPIC_MAX_RETRIES;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await http.post<AnthropicResponse>('/v1/messages', payload);
      return fromAnthropicResponse(response.data);
    } catch (err) {
      const axiosErr = err as AxiosError;
      const status = axiosErr.response?.status;

      if (status && RETRYABLE_CODES.has(status) && attempt < maxRetries - 1) {
        const backoffMs = Math.pow(2, attempt) * backoffBaseMs;
        logger.warn({ attempt, status, backoffMs }, 'Anthropic API error, retrying');
        await sleep(backoffMs);
        continue;
      }
      if (axiosErr.code === 'ECONNABORTED' || axiosErr.code === 'ETIMEDOUT') {
        throw new GatewayTimeoutError('Anthropic request timed out');
      }
      // Never include the response body: it can echo the prompt.
      throw new AnthropicError(`Anthropic API error: ${status ?? 'unknown'}`, status ?? 500);
    }
  }
  throw new AnthropicError('Anthropic API request failed after retries', 500);
}
