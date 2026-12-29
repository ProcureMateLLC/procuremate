import { describe, expect, it, vi } from 'vitest';
import { loadBuyAgainEvidence, loadBuyAgainScopes } from '../buy-again-load';

const org = '11111111-1111-4111-8111-111111111111';
describe('complete repeat-purchase evidence', () => {
  it('reads complete recorded history through the purpose-checked RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { version: 'repeat-purchases-v1', organizationId: org, facts: [], preferences: [] },
      error: null,
    });
    await loadBuyAgainEvidence({ rpc } as never, org, new Date('2026-10-26T12:00:00Z'));
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0]?.[0]).toBe('load_repeat_purchases_v1');
    const args: unknown = rpc.mock.calls[0]?.[1];
    expect(args).toMatchObject({
      p_org: org,
      p_request: { start: '0001-01-01', end: '2026-10-27', filters: { buyerScope: 'all' } },
    });
  });
  it('propagates a denied or failed read instead of presenting no purchase history', async () => {
    await expect(
      loadBuyAgainEvidence(
        { rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'denied' } }) } as never,
        org,
        new Date(),
      ),
    ).rejects.toThrow();
  });
  it('rejects a foreign-tenant response', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        version: 'repeat-purchases-v1',
        organizationId: '22222222-2222-4222-8222-222222222222',
        facts: [],
        preferences: [],
      },
      error: null,
    });
    await expect(loadBuyAgainEvidence({ rpc } as never, org, new Date())).rejects.toThrow();
  });
});

it('loads both empty web scopes from one purpose-checked snapshot', async () => {
  const rpc = vi.fn().mockResolvedValue({
    data: { version: 'repeat-purchases-v1', organizationId: org, facts: [], preferences: [] },
    error: null,
  });
  await expect(
    loadBuyAgainScopes({ rpc } as never, org, new Date('2026-10-26T12:00:00Z'), {
      buyerId: '22222222-2222-4222-8222-222222222222',
    }),
  ).resolves.toEqual({ team: [], buyer: [] });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls[0]?.[1]).toMatchObject({
    p_org: org,
    p_request: { filters: { buyerScope: 'all', buyerId: null } },
  });
});
it('fails both web scopes when the protected reader denies access', async () => {
  const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'denied' } });
  await expect(
    loadBuyAgainScopes({ rpc } as never, org, new Date(), { buyerId: org }),
  ).rejects.toThrow('unavailable');
});
