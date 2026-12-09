import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authenticateRequest } from '../../middleware/auth';
import { resolveTenant } from '../../middleware/tenant';
import { tenantRateLimit } from '../../middleware/rateLimit';
import { enforceQuota } from '../../middleware/quota';
import { requestLogger } from '../../middleware/logging';
import { chatCompletion, DeepSeekError, GatewayTimeoutError } from '../../services/deepseek';
import {
  anthropicChatCompletion,
  anthropicRatesFor,
  AnthropicError,
  InvalidToolArgumentsError,
} from '../../services/anthropic';
import { deepseekRatesFor, ProviderNotConfiguredError } from '../../services/rates';
import { providerForModel } from '../../services/provider';
import { chatRequestSchema, usesToolCalling } from '../../schemas/chat';
import { getCachedResponse, setCachedResponse } from '../../services/cache';
import { buildCostBreakdown } from '../../services/billing';
import { incrementQuotaCounters, recordDailySummary, logUsage, getQuotaStatus } from '../../services/usage';
import { requestsTotal, requestDuration, errorsTotal, toolCallsTotal } from '../../utils/metrics';
import { logger } from '../../utils/logger';
import type { ChatCompletionRequest, ChatCompletionResponse, Tenant } from '../../types';

function countToolCalls(response: ChatCompletionResponse): number {
  return response.choices.reduce((n, c) => n + (c.message?.tool_calls?.length ?? 0), 0);
}

export async function chatRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post(
    '/v1/chat/completions',
    {
      preHandler: [
        authenticateRequest,
        resolveTenant,
        requestLogger,
        tenantRateLimit,
        enforceQuota,
      ],
    },
    async (request: FastifyRequest, reply) => {
      const tenant = request.tenant as Tenant;
      const tenantId = request.tenantId as number;
      const requestId = request.requestId ?? 'unknown';
      const startTime = Date.now();

      // Validate body
      const parsed = chatRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid request body',
          details: parsed.error.flatten().fieldErrors,
        });
      }

      const body = parsed.data as ChatCompletionRequest;
      const endTimer = requestDuration.startTimer({ tenant_id: String(tenantId), model: body.model });

      const provider = providerForModel(body.model);

      // Anthropic rejects empty or whitespace-only text blocks. Refuse such a user message here,
      // before any upstream call. DeepSeek requests are left exactly as they were.
      if (provider === 'anthropic' && body.messages.some((m) => m.role === 'user' && m.content.trim() === '')) {
        endTimer();
        requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '400' });
        return reply.code(400).send({ error: 'user message content must not be empty' });
      }
      // A tool-calling exchange is never served from, or stored in, the response cache:
      // the same messages can legitimately need a different tool call, and a cached
      // tool_calls reply would replay an action the caller never asked for this time.
      const bypassCache = usesToolCalling(body);

      // Every model needs a configured cost rate; without one the request is refused before
      // any upstream call, so nothing is ever served unbilled or billed at another model's rate.
      let rates;
      try {
        rates = provider === 'anthropic' ? anthropicRatesFor(body.model) : deepseekRatesFor(body.model);
      } catch (err) {
        endTimer();
        if (err instanceof ProviderNotConfiguredError) {
          errorsTotal.inc({ tenant_id: String(tenantId), error_type: 'provider_not_configured' });
          requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '503' });
          return reply.code(503).send({ error: 'Model is not available on this gateway.' });
        }
        throw err;
      }

      // ── 1. Cache check ───────────────────────────────────
      const cached = bypassCache ? null : await getCachedResponse(tenantId, body.messages, body.model);
      if (cached) {
        endTimer();
        const quota = await getQuotaStatus(tenant);

        requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '200' });

        void logUsage({
          tenant_id: tenantId,
          request_id: requestId,
          model: body.model,
          prompt_tokens: cached.usage.prompt_tokens,
          completion_tokens: cached.usage.completion_tokens,
          total_tokens: cached.usage.total_tokens,
          cost_usd: 0,
          gateway_cost_usd: 0,
          tenant_charge_usd: 0,
          response_time_ms: Date.now() - startTime,
          cache_hit: true,
          status_code: 200,
        });

        return reply.code(200).send({
          ...cached,
          'x-tenant-usage': {
            current_month_queries: quota.queries_used,
            current_month_tokens: quota.tokens_used,
            monthly_quota_queries: quota.queries_limit,
            monthly_quota_tokens: quota.tokens_limit,
          },
        });
      }

      // ── 2. Call the provider ─────────────────────────────
      try {
        const response =
          provider === 'anthropic'
            ? await anthropicChatCompletion(body, tenantId)
            : await chatCompletion(body, tenantId);
        const responseTimeMs = Date.now() - startTime;
        const toolCallCount = countToolCalls(response);

        const costs = buildCostBreakdown(response.usage, tenant.markup_multiplier, false, rates);

        // ── 3. Update counters (non-blocking) ─────────────
        await Promise.all([
          incrementQuotaCounters(tenantId, response.usage.total_tokens),
          recordDailySummary(tenantId, response.usage.total_tokens, costs.tenant_charge_usd),
          bypassCache ? Promise.resolve() : setCachedResponse(tenantId, body.messages, body.model, response),
        ]);
        if (toolCallCount > 0) {
          toolCallsTotal.inc({ tenant_id: String(tenantId), model: body.model, provider }, toolCallCount);
        }

        void logUsage({
          tenant_id: tenantId,
          request_id: requestId,
          model: body.model,
          prompt_tokens: response.usage.prompt_tokens,
          completion_tokens: response.usage.completion_tokens,
          total_tokens: response.usage.total_tokens,
          cost_usd: costs.gateway_cost_usd + costs.tenant_charge_usd,
          gateway_cost_usd: costs.gateway_cost_usd,
          tenant_charge_usd: costs.tenant_charge_usd,
          response_time_ms: responseTimeMs,
          cache_hit: false,
          status_code: 200,
          tool_call_count: toolCallCount,
        });

        endTimer();
        requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '200' });

        const quota = await getQuotaStatus(tenant);

        return reply.code(200).send({
          ...response,
          'x-tenant-usage': {
            current_month_queries: quota.queries_used,
            current_month_tokens: quota.tokens_used,
            monthly_quota_queries: quota.queries_limit,
            monthly_quota_tokens: quota.tokens_limit,
          },
        });
      } catch (err) {
        endTimer();
        const responseTimeMs = Date.now() - startTime;

        if (err instanceof GatewayTimeoutError) {
          errorsTotal.inc({ tenant_id: String(tenantId), error_type: 'timeout' });
          requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '503' });
          void logUsage({
            tenant_id: tenantId, request_id: requestId, model: body.model,
            prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
            cost_usd: 0, gateway_cost_usd: 0, tenant_charge_usd: 0,
            response_time_ms: responseTimeMs, cache_hit: false,
            status_code: 503, error_message: err.message,
          });
          return reply.code(503).send({ error: 'AI service request timed out. Please retry.' });
        }

        if (err instanceof InvalidToolArgumentsError) {
          requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '400' });
          return reply.code(400).send({ error: 'Invalid request body', details: { messages: [err.message] } });
        }

        if (err instanceof DeepSeekError || err instanceof AnthropicError) {
          errorsTotal.inc({ tenant_id: String(tenantId), error_type: err instanceof AnthropicError ? 'anthropic_error' : 'deepseek_error' });
          requestsTotal.inc({ tenant_id: String(tenantId), model: body.model, status: '500' });
          void logUsage({
            tenant_id: tenantId, request_id: requestId, model: body.model,
            prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
            cost_usd: 0, gateway_cost_usd: 0, tenant_charge_usd: 0,
            response_time_ms: responseTimeMs, cache_hit: false,
            status_code: 500, error_message: err.message,
          });
          return reply.code(500).send({ error: 'AI service temporarily unavailable.' });
        }

        logger.error({ err, tenantId, requestId }, 'Unexpected chat error');
        errorsTotal.inc({ tenant_id: String(tenantId), error_type: 'unexpected' });
        return reply.code(500).send({ error: 'Internal server error' });
      }
    }
  );
}
