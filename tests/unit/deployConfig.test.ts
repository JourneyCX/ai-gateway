import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '../..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

const settings = (read('src/config/index.ts').match(/^ {2}ANTHROPIC_[A-Z_]+(?=:)/gm) ?? []).map((s) => s.trim());
const passed = [...settings, 'DEEPSEEK_COST_RATES'];

describe('docker-compose.yml', () => {
  const compose = read('docker/docker-compose.yml');

  it('finds the Anthropic settings in the config schema', () => {
    expect(settings).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_NO_SAMPLING_MODELS']));
  });

  // Name only: `X=${X}` would set an empty string when unset, which the config schema rejects.
  it.each(passed)('passes %s through by name', (name) => {
    expect(compose).toMatch(new RegExp(`^ {6}- ${name}\\r?$`, 'm'));
  });
});

describe('ANTHROPIC_NO_SAMPLING_MODELS', () => {
  const load = (value?: string): string[] => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      GATEWAY_API_KEY: 'g'.repeat(32),
      ADMIN_API_KEY: 'a'.repeat(32),
      DEEPSEEK_API_KEY: 'x',
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x',
      REDIS_URL: 'redis://127.0.0.1:1',
    });
    if (value === undefined) delete process.env.ANTHROPIC_NO_SAMPLING_MODELS;
    else process.env.ANTHROPIC_NO_SAMPLING_MODELS = value;
    let list: string[] = [];
    // A developer's .env must not take part in the test.
    jest.isolateModules(() => {
      jest.doMock('dotenv', () => ({ config: () => ({}) }));
      list = require('../../src/config').config.ANTHROPIC_NO_SAMPLING_MODELS;
    });
    process.env = saved;
    return list;
  };

  it('defaults to Haiku 5.5 and Sonnet 5.5', () => {
    expect(load()).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
  });

  it('reads a comma-separated list, and an empty value means none', () => {
    expect(load(' claude-a , claude-b,')).toEqual(['claude-a', 'claude-b']);
    expect(load('')).toEqual([]);
  });
});
