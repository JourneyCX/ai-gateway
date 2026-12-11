import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

loadEnv();

// Per-model prices, USD per 1M tokens, as JSON: {"model-id":{"input":1,"output":5}}.
// A request for a model with no entry is refused (503) rather than served unbilled.
const costRates = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((raw, ctx) => {
      try {
        return z
          .record(z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }))
          .parse(JSON.parse(raw));
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: 'must be JSON like {"model-id":{"input":1,"output":5}} (USD per 1M tokens)',
        });
        return z.NEVER;
      }
    });

const schema = z.object({
  // Server
  PORT: z.coerce.number().default(8080),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),

  // Auth
  GATEWAY_API_KEY: z.string().min(16),
  ADMIN_API_KEY: z.string().min(16),

  // DeepSeek
  DEEPSEEK_API_KEY: z.string().min(1),
  DEEPSEEK_BASE_URL: z.string().url().default('https://api.deepseek.com'),
  DEEPSEEK_TIMEOUT_MS: z.coerce.number().default(30000),
  DEEPSEEK_MAX_RETRIES: z.coerce.number().default(3),
  // Only deepseek-chat has a rate by default (today's 0.56 / 1.68). Add every other DeepSeek model
  // you serve, e.g. deepseek-v4-pro; one without an entry is refused with 503.
  DEEPSEEK_COST_RATES: costRates('{"deepseek-chat":{"input":0.56,"output":1.68}}'),

  // Anthropic (Claude) -- optional: without a key, claude-* requests get 503
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_BASE_URL: z.string().url().default('https://api.anthropic.com'),
  ANTHROPIC_VERSION: z.string().default('2023-06-01'),
  ANTHROPIC_TIMEOUT_MS: z.coerce.number().default(60000),
  ANTHROPIC_MAX_RETRIES: z.coerce.number().default(3),
  // The Messages API requires max_tokens; used when the caller sends none
  ANTHROPIC_DEFAULT_MAX_TOKENS: z.coerce.number().int().positive().default(4096),
  ANTHROPIC_COST_RATES: costRates('{}'),
  // Comma-separated model ids (matched by prefix, like the cost rates) that reject sampling
  // settings: temperature and top_p are dropped before the call.
  ANTHROPIC_NO_SAMPLING_MODELS: z
    .string()
    .default('claude-haiku-5-5,claude-sonnet-5-5')
    .transform((v) => v.split(',').map((m) => m.trim()).filter(Boolean)),

  // Database
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  // Quota defaults
  DEFAULT_MONTHLY_QUERY_LIMIT: z.coerce.number().default(5000),
  DEFAULT_MONTHLY_TOKEN_LIMIT: z.coerce.number().default(1_000_000),
  DEFAULT_MARKUP_MULTIPLIER: z.coerce.number().default(10.0),

  // Rate limiting
  RATE_LIMIT_RPM: z.coerce.number().default(60),
  RATE_LIMIT_BURST: z.coerce.number().default(10),

  // Cache
  ENABLE_CACHE: z.string().transform((v) => v === 'true').default('true'),
  CACHE_TTL_SECONDS: z.coerce.number().default(86400),

  // Metrics
  ENABLE_METRICS: z.string().transform((v) => v === 'true').default('true'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;
