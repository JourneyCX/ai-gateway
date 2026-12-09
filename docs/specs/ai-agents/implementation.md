# Stratum AI Agents — Implementation Specification

9 Dec 2026 · Dana. Master copy: https://claude.ai/artifact/3virESafGBtC7YgKivTwWY (this file is a copy for Claude Code sessions; if they differ, the doc wins).
Design spec: https://claude.ai/artifact/UWbCvV2EwVzPPsncfVCbMp

## Summary and scope

This spec turns the AI Agents design spec into buildable work: the shared agent framework plus the first agent, **Replenishment**, delivered in four gated phases in the Laravel platform. It is written to be handed to Claude Code phase by phase, with the prompts at the end.

**In scope**

- Agent framework: triggers, engine, tool registry, model calls through the AI Gateway with tool calling, guardrails, audit log, credit metering.
- Replenishment agent at level 1 (Suggest) and level 2 (Draft purchase order), with the approval inbox.
- Beta instrumentation and an evaluation harness.

**Out of scope**

- Level 3 (autonomous) actions, and any agent other than Replenishment (win-back, listings, Buy Box come later on the same framework).
- Takealot DC restock (separate spec), voice agents, model training or fine-tuning.
- New features in CI3, which stays in maintenance mode.

## Current state (from the code, 9 Dec 2026)

Most of the plumbing an agent needs already exists in `stratum-platform`; the two real gaps are **tool calling in the AI Gateway** and **replenishment data that CI3 does not store** (lead time, pack size, minimum order, preferred supplier).

| Area | What exists | What it means for agents |
| --- | --- | --- |
| Laravel platform (`stratum-platform`) | Laravel 12 modular monolith, Filament v4 staff shell, one database per tenant (`stancl/tenancy`), Pest + Larastan level 8 gate, boundary rules R1–R7 as tests | Agents become a new module under `app/Modules/`, following the B2B module's layout and rules |
| Kernel services | `TenantRunner`, `OutboundCommands` + command ledger (exactly-once commands to CI3), `AuditLog` (append-only), `IdempotencyService`, `NamedLock`, outbox/inbox | Reuse for the agent's write path and audit |
| CI3 bridge | `BridgeClient` signed reads from `/platform/v1` (e.g. `stock`); CI3 `platform_bridge` command registry incl. `notify_staff` | New reads (low stock, sales velocity, supplier links) and one new command (`purchase.draft_order`) on the CI3 side |
| Stock | `Core/Catalog` `StockReader` reads CI3 stock with a 10-second cache and 15-minute stale fallback | Reusable for current stock; minimum levels not exposed yet |
| Minimum stock | CI3 `tblinventory_commodity_min`: `inventory_number_min` and `inventory_number_max` per product, stored as text | Readable through a new bridge read; max can serve as "order up to" |
| Suppliers | CI3 `tblpur_vendor` and `tblpur_vendor_items` (supplier ↔ product links) | No default supplier, lead time, pack size or minimum order quantity anywhere |
| Purchase orders | CI3 `tblpur_orders` with `approve_status` (pending by default) and `tblpur_order_detail` (amounts `DECIMAL(15,0)`) | A "draft" PO = a PO created in pending-approval state |
| AI Analytics | CI3 `ai_assistant` `AI_Assistant_Core`: keyword intent matching plus direct SQL | Not a callable service; sales velocity must be a new bridge read |
| AI Gateway (`ai-gateway`) | Node/TypeScript Fastify service in front of DeepSeek; per-tenant auth, rate limit, quota, 24-hour response cache, usage log | **Blocks agents today:** schema accepts only `system/user/assistant` text messages and silently drops `tools`; responses cached by message text |
| AI credits | CI3 `ai_credits`: balances per client with `credit_type` enum (`ai`, `mail`), allowance-first deduction | Add an `agent` credit type and a bridge command to deduct |
| Staff shell | Home, Launcher, Tasks and search; max 5 work areas per module; modules contribute `ShellTask`s | The approval inbox fits as a module area plus Tasks |

## Target architecture

Agents are one new capability module, `app/Modules/Agents`, built exactly like B2B: its own manifest, tables, shell contribution and boundary rules. It reads and writes CI3 only through the signed bridge and the command ledger, and calls models only through the AI Gateway.

```
app/Modules/Agents/
  AgentsModule.php            manifest: tables, shell areas, tiles, tasks, commands
  Contracts/                  AgentDefinition, Tool, ToolResult, ModelClient, AgentRunResult
  Domain/                     AutonomyLevel, ActionStatus, ReorderFormula (pure PHP, no framework)
  Application/
    AgentEngine.php           runs one agent turn: prompt → model → tool calls → actions
    ToolRegistry.php          registered tools, read/write flag, JSON schema per tool
    Guardrails.php            autonomy check, limits, expiry, kill switch
    ApprovalService.php       approve / edit / reject an action
    Replenishment/            ReplenishmentAgent, its tools, its prompt
  Infrastructure/
    GatewayModelClient.php    HTTP client for the AI Gateway (tool calling)
    BridgeReplenishmentReads  low stock, velocity, supplier links via BridgeClient
    DraftPurchaseOrderCommand OutboundCommands wrapper for purchase.draft_order
    CreditMeter.php           deducts agent credits via a bridge command
    AgentsServiceProvider.php
  Console/                    agents:sweep --tenant, agents:expire --tenant
  Jobs/                       RunAgentJob (carries its tenant)
app/Shell/Staff/Pages/        Agents inbox, agent settings, run history
```

**Request path for one run:** trigger (schedule, stock event or chat) → `RunAgentJob` entered through `TenantRunner` → `AgentEngine` builds the prompt and tool list → `GatewayModelClient` calls the gateway → model asks for read tools → engine runs them through `BridgeClient` → model proposes actions → `Guardrails` decide suggest or draft → draft actions go through `OutboundCommands` to CI3 → everything lands in `agent_*` tables and `AuditLog` → a `ShellTask` and a CI3 bell notification tell the merchant.

**Changes outside Laravel (kept small):**

- **AI Gateway:** accept OpenAI-style `tools`, `tool_choice`, `tool` role messages and assistant `tool_calls`; skip the response cache when `tools` is present; record tool-call counts in the usage log; add Claude as a second provider (preferred for agents).
- **CI3 `platform_bridge`:** three reads (`replenishment/candidates`, `sales/velocity`, `suppliers/items`) and two commands (`purchase.draft_order`, `credits.deduct_agent`), each with harness tests.
- **CI3 `ai_credits`:** one migration adding `agent` to the `credit_type` enum and seeding agent credit packages.

## Data model

Seven tenant tables in the Laravel tenant database, declared in `AgentsModule::tables()` and `config/modules.php`.

| Table | Purpose | Key columns |
| --- | --- | --- |
| `agent_definitions` | One row per agent a tenant can enable | `agent_key` (unique), `enabled`, `paused_at`, `settings` (json: schedule, cover days, expiry days), `updated_by` |
| `agent_action_policies` | Autonomy level per action type | `agent_key`, `action_type`, `autonomy_level` (`suggest` / `draft`; `auto` reserved, refused in v1), `limits` (json) |
| `agent_runs` | One row per run | ULID `id`, `agent_key`, `trigger_type` (`schedule` / `event` / `chat`), `trigger_ref`, `status` (`running` / `completed` / `failed` / `skipped_no_credit`), `model`, `prompt_tokens`, `completion_tokens`, `tool_calls`, `credits_charged`, `started_at`, `finished_at`, `error` |
| `agent_actions` | Each proposed action | ULID `id`, `run_id`, `action_type`, `tool_name`, `input` (json), `reasoning` (text), `autonomy_level`, `status` (`suggested` / `drafted` / `approved` / `edited` / `rejected` / `expired` / `failed`), `command_key`, `target_ref` (CI3 PO id), `expires_at` |
| `agent_action_lines` | Line items of an action | `action_id`, `item_id`, `vendor_id`, `quantity`, `quantity_edited`, `reason`, `inputs` (json) |
| `agent_approvals` | Merchant decisions | `action_id`, `staff_id`, `decision`, `edits` (json), `note`, `decided_at` |
| `replenishment_item_settings` | Data CI3 lacks, per product | `item_id` (unique), `preferred_vendor_id`, `lead_time_days`, `pack_size`, `min_order_qty`, `cover_days_override`, `excluded` |

**Rules:** tenant-scoped by database (no `tenant_id` column); ULIDs for runs and actions; the agent stores no money (CI3 prices the PO); audit through `AuditLog` (Kernel, append-only) with actions `agents.run.*`, `agents.action.*`, `agents.approval.*`.

**CI3 (one migration):** `ai_credits` 007: extend `credit_type` to `('ai','mail','agent')` on packages, transactions, payments and balances; seed agent packages.

## Phase 1: Framework

Phase 1 delivers an agent that runs end to end on a test tenant with a dummy tool, metered and audited.

| WP | Work package | Repo | Deliverables |
| --- | --- | --- | --- |
| 1.1 | Gateway tool calling and Claude provider | `ai-gateway` | Extend the zod schema and types: `tools` (function definitions), `tool_choice`, `tool` role with `tool_call_id`, assistant `content: null` + `tool_calls`; add Claude as a second provider through an Anthropic Messages adapter (maps tools, tool_use and tool_result both ways, own API key, own cost rates), selected per request by model name (`claude-*`), with DeepSeek kept as the default for existing callers; bypass the response cache when `tools` or a `tool` message is present; log tool-call counts. Jest tests for each shape and the cache bypass. |
| 1.2 | Model bake-off | `ai-gateway` + script | The 20 scenarios in `tests/fixtures/agent-scenarios/` run against four models: DeepSeek V4 Flash, DeepSeek V4 Pro, Claude Haiku 5.5 and Claude Sonnet 5.5. Measure: scenario pass %, valid tool calls %, wrong-tool %, hijack resistance, tokens and cost per run. Method and scoring: `tests/fixtures/agent-scenarios/README.md`. Decision recorded before 1.4 is finished. |
| 1.3 | Module skeleton | `stratum-platform` | `AgentsModule` manifest, service provider, `config/modules.php` entry, the seven migrations, boundary rules passing, suite minimums raised. |
| 1.4 | Model client | `stratum-platform` | `ModelClient` contract + `GatewayModelClient` (config `platform.ai.gateway.url/key`, tenant header = `ci3_client_id`, timeout, retry on 429/5xx, typed result). Model chosen per agent in config (`agents.replenishment.model`). Fake client for tests. |
| 1.5 | Tool registry and engine | `stratum-platform` | `Tool` contract (name, JSON schema, `isWrite()`, `run()`), `ToolRegistry`, `AgentEngine` loop with hard caps (6 model turns, 20 tool calls, 60 s), schema validation of every tool input, unknown tool = run fails safely. |
| 1.6 | Guardrails and audit | `stratum-platform` | Autonomy check per action type (v1 refuses `auto`), expiry, tenant and platform kill switch (`agents.enabled`), every step written to `AuditLog` with redaction. |
| 1.7 | Credits | CI3 + `stratum-platform` | CI3 migration (`agent` credit type), bridge command `credits.deduct_agent` (idempotent by run id), `CreditMeter` that checks balance before a run and deducts after; no credit = `skipped_no_credit` and one notification. |
| 1.8 | Jobs and schedule | `stratum-platform` | `RunAgentJob` carrying its tenant, `agents:sweep` and `agents:expire` with `--tenant`, schedule wrappers fanning out through `TenantRunner`, plus the isolation test required for a new background path. |

**Exit gate:** a test agent with an `echo` tool runs on a test tenant via the real gateway; the run, the tool call, the credit deduction and the audit rows all appear; `composer gate` and the gateway's tests are green.

## Phase 2: Replenishment at Suggest level

| WP | Work package | Repo | Deliverables |
| --- | --- | --- | --- |
| 2.1 | Bridge reads | CI3 `platform_bridge` | `GET replenishment/candidates`: products where stock ≤ `inventory_number_min` (text parsed safely; blank = no minimum), with stock, min, max, units on open POs, linked vendors from `tblpur_vendor_items`. `GET sales/velocity?ids=&days=30,90`: units sold per product per day by channel (confirm the source table with Dana first). `GET suppliers/items`. Harness tests for each. |
| 2.2 | Read tools | `stratum-platform` | `get_low_stock_products`, `get_sales_velocity`, `get_supplier_terms` (merges CI3 links with `replenishment_item_settings`) over `BridgeClient`; "unknown" when CI3 is unreachable, never invented numbers. |
| 2.3 | Reorder formula | `stratum-platform` (Domain) | `ReorderFormula` exactly as in `tests/fixtures/agent-scenarios/README.md` (ai-gateway): velocity × (lead time + cover) − stock − on order, raised to MOQ, rounded up to pack size, capped at max; fallback (min − stock − on order) when history < 14 days, low confidence. Pure PHP, table-driven unit tests. |
| 2.4 | Replenishment agent | `stratum-platform` | System prompt and tools as in the scenario fixtures' `_shared.json` (`get_low_stock_products`, `get_sales_velocity`, `get_supplier_terms`, `calculate_reorder`, `submit_suggestions`, `draft_purchase_order`). The model never sets quantities: `calculate_reorder` wraps the formula. |
| 2.5 | Triggers | `stratum-platform` | Daily sweep at 06:00 tenant time; event trigger when an item crosses its minimum (once per item per day); chat trigger from the AI Center. |
| 2.6 | Inbox (read-only) | Shell | Area "Suggestions": one card per vendor with lines, reasons and inputs; Dismiss with reason; `ShellTask`; CI3 bell through `notify_staff`. |
| 2.7 | Settings | Shell | Area "Settings": enable/pause, cover days, schedule; per-product lead time, pack size, MOQ, preferred vendor, exclude; CSV import. |

**Exit gate:** on a seeded test tenant with 30 known products, every suggested quantity equals the expected value; nothing suggested for products covered by open POs; CI3 unreachable produces "unknown", not a guess.

## Phase 3: Draft purchase orders and approval

| WP | Work package | Repo | Deliverables |
| --- | --- | --- | --- |
| 3.1 | CI3 command | CI3 `platform_bridge` | `purchase.draft_order`: creates `tblpur_orders` (vendor, `approve_status` pending, note naming the run) and `tblpur_order_detail` lines priced by CI3; lock per vendor; refuses unknown items or vendors; returns PO id and number; idempotent by command key; harness tests incl. retry and duplicate. |
| 3.2 | Write tool | `stratum-platform` | `draft_purchase_order`: `OutboundCommands::record()` in the same transaction as the `agent_actions` row, then `attempt()`; handler stores the PO id; `unknown` recovered by `CommandRecovery`. |
| 3.3 | Approval actions | Shell | Approve, Edit quantities, Reject. Approve on a suggestion creates the draft PO; approve on a draft opens it in CI3 Purchasing. Edits saved to `quantity_edited` and the approval row. |
| 3.4 | Expiry | `stratum-platform` | `agents:expire` marks old suggestions; an expired drafted PO is left in CI3 (never deleted by the agent) and flagged. |
| 3.5 | Permissions | `stratum-platform` | `agents.view`, `agents.approve`, `agents.manage` via `RoleMapper`; filtered by tenant entitlement once the package feed lands. |

**Exit gate:** approved suggestions become pending POs in CI3 with correct lines; rejected ones leave nothing; a forced timeout and retry never creates a second PO; no `agents.approve` = cannot approve.

## Phase 4: Founding-merchant beta

| WP | Work package | Deliverables |
| --- | --- | --- |
| 4.1 | Evaluation harness | The scenarios from 1.2 ported to `tests/Agents/Scenarios`; `agents:eval` replays them against the live gateway and reports pass rate, tokens and cost. Run before every prompt or model change. |
| 4.2 | Telemetry | Run history in the shell; weekly summary per tenant: suggestions made, approved unchanged, approved with edits, rejected (with reasons), expired. |
| 4.3 | Beta enablement | Per-tenant feature flag; Beta label; onboarding note on lead times and pack sizes. |
| 4.4 | Beta review | After four weeks: approval rate without large edits (target ≥ 70%), cost per run, rejection reasons, fixes. Go / no-go. |

## Non-functional requirements

- **Tenant isolation:** every job, command and schedule entry carries its tenant and enters only through `TenantRunner`; new isolation test next to `tests/Feature/Tenancy/Isolation*`; switch on `CacheTenancyBootstrapper` if the module caches. Gateway tenant header = the run's own `ci3_client_id`.
- **The model cannot act directly:** it only proposes tool calls; every input is schema-validated; write tools check autonomy policy and tenant ownership of every id.
- **Prompt injection:** CI3 text is passed as data inside tool results, never as instructions; the system prompt says so; actions limited to registered tools.
- **POPIA:** only what the decision needs is sent; no customer personal data. Provider and processing region recorded in the privacy notice. Claude is the preferred provider for agents; any DeepSeek use for agents needs a POPIA cross-border review first.
- **Secrets:** gateway and provider keys in config only, never logged; `AuditLog` context through `Redactor`.
- **Limits:** 6 model turns, 20 tool calls, 60 s per run; max 200 products per run; backoff on rate limits.
- **Failure:** CI3 or gateway down → run fails cleanly, retried once on the next sweep, nothing half-written.
- **Observability:** structured logs with correlation id per run; run history; gateway metrics with tool-call counts.
- **Quality gate:** `composer gate`, suite minimums raised, gateway Jest, CI3 harness tests. Branches and PRs; no deploys implied.

## Testing and acceptance

| Level | What is tested | Where |
| --- | --- | --- |
| Unit | `ReorderFormula` (25+ cases), guardrails, tool schema validation, engine caps | Pest Unit |
| Feature | Engine with fake model: tool loop, unknown tool, invalid input, caps; credit skip; approvals; permissions; expiry | Pest Feature |
| Isolation | Two tenants, one sweep: each sees and writes only its own data and sends its own gateway tenant id | Pest Feature |
| Concurrency | Two approvals of the same action create one PO | Pest Concurrency |
| Architecture | Agents module obeys R1–R7 | Pest Arch |
| Gateway | Tool shapes, Claude adapter, cache bypass, usage log | Jest |
| CI3 bridge | New reads and commands, idempotency, foreign ids refused | `platform_bridge/tests` |
| Evaluation | Scenario replay against the real model | `scripts/bakeoff.ts`, later `agents:eval` |

## Effort

37–47 developer days (roughly 7–9 weeks) plus a 4-week beta. Phase 1: 17–21 days (1.1 is 3–4). Phase 2: 12–16. Phase 3: 8–10. Start with 1.1 and 1.2.

## Open decisions for Dana

- Model: Claude preferred for agents (9 Dec 2026); bake-off picks Haiku 5.5 or Sonnet 5.5. Keep DeepSeek for the AI Assistant chat or move it too?
- Credit type: new `agent` type or the existing `ai` balance?
- Sales velocity source: `omni_orders`, invoices, or both?
- User-facing name for agents.
- Approvals in the Laravel shell only, or also a CI3 page for now?
- Beta tenants, and whether their supplier links and minimum levels are filled in.
