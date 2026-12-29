import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRestockPreviewer } from '@/lib/buy/restock-availability';

const TEAM = 'riley@procuremateai.com,casey@procuremateai.com,jordan@procuremateai.com';

afterEach(() => vi.unstubAllEnvs());

describe('Restock availability', () => {
  it.each([undefined, 'true'])(
    'opens shopping to ordinary customers with setting %s',
    async (setting) => {
      vi.stubEnv('NEXT_PUBLIC_RESTOCK_READY', setting);
      vi.resetModules();
      const { RESTOCK_READY, isRestockPreviewer: getsAccess } =
        await import('../restock-availability');
      expect(RESTOCK_READY).toBe(true);
      expect(getsAccess('owner@customer.example', undefined)).toBe(true);
    },
  );

  it('preserves an explicitly disabled rollout', async () => {
    vi.stubEnv('NEXT_PUBLIC_RESTOCK_READY', 'false');
    vi.resetModules();
    const { RESTOCK_READY, isRestockPreviewer: getsAccess } =
      await import('../restock-availability');
    expect(RESTOCK_READY).toBe(false);
    expect(getsAccess('owner@customer.example', undefined)).toBe(false);
    expect(getsAccess('riley@procuremateai.com', TEAM)).toBe(true);
  });

  it('admits only exact allowlisted addresses while the switch is off', () => {
    expect(isRestockPreviewer('riley@procuremateai.com', TEAM, false)).toBe(true);
    expect(isRestockPreviewer('notriley@procuremateai.com', TEAM, false)).toBe(false);
    expect(isRestockPreviewer('owner@customer.example', undefined, false)).toBe(false);
  });
});
