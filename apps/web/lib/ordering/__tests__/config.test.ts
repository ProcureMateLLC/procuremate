import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnvCache } from '@/lib/env';

const ORIGINAL = { ...process.env };

describe('ordering config', () => {
  beforeEach(() => {
    vi.resetModules();
    resetEnvCache();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL };
    resetEnvCache();
  });

  it('reports ordering unavailable and names the missing var when unset', async () => {
    delete process.env.ZINC_API_KEY;
    delete process.env.ZINC_WEBHOOK_SECRET;
    const mod = await import('../config');
    expect(mod.orderingEnabled()).toBe(false);
    expect(mod.catalogueEnabled()).toBe(false);
    expect(mod.missingOrderingEnv()).toBe('ZINC_API_KEY');
  });

  it('names the webhook secret when only the api key is set', async () => {
    process.env.ZINC_API_KEY = 'zn_test_abcdefghijklmnop';
    delete process.env.ZINC_WEBHOOK_SECRET;
    const mod = await import('../config');
    expect(mod.missingOrderingEnv()).toBe('ZINC_WEBHOOK_SECRET');
    expect(mod.catalogueEnabled()).toBe(true);
    expect(mod.orderingEnabled()).toBe(false);
  });

  it('is enabled and detects test mode from the key prefix', async () => {
    process.env.ZINC_API_KEY = 'zn_test_abcdefghijklmnop';
    process.env.ZINC_WEBHOOK_SECRET = 'zn_whsec_abcdefghijklmnopqrstuvwx';
    const mod = await import('../config');
    expect(mod.orderingEnabled()).toBe(true);
    expect(mod.missingOrderingEnv()).toBeNull();
    expect(mod.isZincTestMode()).toBe(true);
    expect(mod.zincApiKey()).toBe('zn_test_abcdefghijklmnop');
  });

  it('reports live mode for a non-test key', async () => {
    process.env.ZINC_API_KEY = 'zn_live_abcdefghijklmnop';
    process.env.ZINC_WEBHOOK_SECRET = 'zn_whsec_abcdefghijklmnopqrstuvwx';
    const mod = await import('../config');
    expect(mod.isZincTestMode()).toBe(false);
  });

  it('throws rather than returning an empty key when unset', async () => {
    delete process.env.ZINC_API_KEY;
    const mod = await import('../config');
    expect(() => mod.zincApiKey()).toThrow(/ZINC_API_KEY/);
  });
});
