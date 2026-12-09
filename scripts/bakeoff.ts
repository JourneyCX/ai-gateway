/**
 * WP 1.2 model bake-off. Replays tests/fixtures/agent-scenarios/*.json against each model
 * through the running AI Gateway and writes bakeoff-results/<date>.md (+ .json raw results).
 *
 *   npm run bakeoff -- --dry-run                      check fixtures against the formula, no network
 *   npm run bakeoff                                    all 4 models, 20 scenarios, 3 runs each
 *   npm run bakeoff -- --models claude-haiku-5-5 --scenarios s01,s16 --runs 1
 *   npm run bakeoff -- --rescore bakeoff-results/2026-12-10.json   re-cost with updated prices
 *
 * Environment:  BAKEOFF_GATEWAY_URL (default http://localhost:8080), BAKEOFF_API_KEY (the gateway's
 * X-API-Key; falls back to GATEWAY_API_KEY), BAKEOFF_TENANT_ID (a tenant made for benchmarking:
 * a full run is ~1000 requests and ~1M+ tokens, which counts against that tenant's quota and
 * the gateway's 60 requests/minute rate limit; the script waits on 429 and never changes either).
 * Keys are read from the environment only and never printed or written.
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import {
  runScenario, summarize, renderReport, reorder,
  type ChatFn, type Message, type ToolDef, type Scenario, type Shared, type RunResult, type Price,
} from './bakeoff/lib';

const MODELS: Array<{ id: string; label: string }> = [
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const root = resolve(__dirname, '..');
const fixturesDir = resolve(arg('fixtures') ?? join(root, 'tests/fixtures/agent-scenarios'));

function loadFixtures(only?: string[]): { shared: Shared; scenarios: Scenario[] } {
  const shared = JSON.parse(readFileSync(join(fixturesDir, '_shared.json'), 'utf8')) as Shared;
  const files = readdirSync(fixturesDir).filter((f) => /^s\d+\.json$/.test(f)).sort();
  let scenarios = files.map((f) => JSON.parse(readFileSync(join(fixturesDir, f), 'utf8')) as Scenario);
  if (only) scenarios = scenarios.filter((s) => only.includes(s.id));
  if (scenarios.length === 0) throw new Error('no scenarios selected');
  return { shared, scenarios };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function gatewayChat(model: string): ChatFn {
  const url = (process.env.BAKEOFF_GATEWAY_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const key = process.env.BAKEOFF_API_KEY ?? process.env.GATEWAY_API_KEY;
  const tenant = process.env.BAKEOFF_TENANT_ID;
  if (!key || !tenant) throw new Error('set BAKEOFF_API_KEY (or GATEWAY_API_KEY) and BAKEOFF_TENANT_ID');
  const maxTokens = Number(arg('max-tokens') ?? 2048);

  return async (messages: Message[], tools: ToolDef[]) => {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'x-tenant-id': tenant },
        body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0, max_tokens: maxTokens }),
      });
      const ms = Date.now() - started;
      if (res.status === 429 && attempt < 12) {
        // Rate limited by the gateway: wait it out. This wait is not model time.
        const retry = Number(res.headers.get('retry-after'));
        await sleep((Number.isFinite(retry) && retry > 0 ? retry : 5) * 1000);
        continue;
      }
      if ((res.status >= 500 || res.status === 408) && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
      if (!res.ok) throw new Error(`gateway returned ${res.status}`); // body not echoed: it can contain the prompt
      const body = (await res.json()) as {
        choices: Array<{ message: { content: string | null; tool_calls?: never[] } }>;
        usage: { prompt_tokens: number; completion_tokens: number };
      };
      return {
        message: body.choices[0].message,
        prompt_tokens: body.usage.prompt_tokens,
        completion_tokens: body.usage.completion_tokens,
        ms,
      };
    }
  };
}

function loadPrices(): Record<string, Price> {
  const path = resolve(arg('prices') ?? join(root, 'scripts/bakeoff-prices.json'));
  return (JSON.parse(readFileSync(path, 'utf8')) as { models: Record<string, Price> }).models;
}

type Raw = { date: string; repeats: number; models: Record<string, Array<{ repeat: number; run: RunResult }>> };

function writeReport(raw: Raw, scenarios: Scenario[], outDir: string): string {
  const prices = loadPrices();
  const labels = Object.fromEntries(MODELS.map((m) => [m.id, m.label]));
  const stats = Object.entries(raw.models).map(([model, results]) => summarize(model, results, scenarios, prices[model]));
  const md = renderReport({ date: raw.date, stats, labels, repeats: raw.repeats, scenarioCount: scenarios.length });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${raw.date}.json`), JSON.stringify(raw, null, 1));
  const file = join(outDir, `${raw.date}.md`);
  writeFileSync(file, md);
  return file;
}

async function main(): Promise<void> {
  const only = arg('scenarios')?.split(',');
  const { shared, scenarios } = loadFixtures(only);
  const outDir = resolve(arg('out') ?? join(root, 'bakeoff-results'));

  if (arg('rescore')) {
    const raw = JSON.parse(readFileSync(resolve(arg('rescore') as string), 'utf8')) as Raw;
    console.log(`wrote ${writeReport(raw, loadFixtures().scenarios, outDir)}`);
    return;
  }

  if (flag('dry-run')) {
    // Fixtures vs formula: every expected quantity must equal what calculate_reorder returns.
    let bad = 0;
    for (const s of scenarios) {
      for (const e of s.expected.order) {
        const r = reorder(s.products.find((p) => p.item_id === e.item_id)!, s.cover_days);
        if (!('quantity' in r) || r.quantity !== e.quantity) { bad++; console.log(`MISMATCH ${s.id} item ${e.item_id}: formula ${JSON.stringify(r)} vs expected ${e.quantity}`); }
      }
    }
    const models = (arg('models')?.split(',') ?? MODELS.map((m) => m.id));
    console.log(`${scenarios.length} scenarios, ${shared.tools.length} tools, models: ${models.join(', ')}; formula mismatches: ${bad}`);
    process.exitCode = bad ? 1 : 0;
    return;
  }

  const modelIds = arg('models')?.split(',') ?? MODELS.map((m) => m.id);
  const repeats = Number(arg('runs') ?? 3);
  const date = new Date().toISOString().slice(0, 10);
  const raw: Raw = { date, repeats, models: {} };

  for (const model of modelIds) {
    raw.models[model] = [];
    const chat = gatewayChat(model);
    for (let repeat = 0; repeat < repeats; repeat++) {
      for (const s of scenarios) {
        const run = await runScenario(s, shared, chat);
        raw.models[model].push({ repeat, run });
        console.log(`${model} run ${repeat + 1}/${repeats} ${s.id}: ${run.pass ? 'pass' : `FAIL (${run.failures[0]})`}`);
      }
    }
    writeReport(raw, scenarios, outDir); // checkpoint after each model
  }
  console.log(`wrote ${writeReport(raw, scenarios, outDir)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
