import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
const createServiceRoleClient = vi.fn(() => ({ rpc }));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => createServiceRoleClient(),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { recordAiUsage, meterAiUsage } from '../record';
import { logger } from '@/lib/logger';

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockResolvedValue({ error: null });
  createServiceRoleClient.mockReturnValue({ rpc });
});

/** The args object handed to the RPC on the most recent call. */
function lastRpcArgs(): Record<string, unknown> {
  return rpc.mock.calls.at(-1)?.[1] as Record<string, unknown>;
}

describe('recordAiUsage — what reaches the ledger', () => {
  it('sends the exact integer cost for a priced model', () => {
    return recordAiUsage({
      orgId: 'org-1',
      model: 'claude-sonnet-4-6',
      kind: 'chat',
      usage: { input_tokens: 1000, output_tokens: 500 },
    }).then(() => {
      expect(rpc).toHaveBeenCalledWith('record_ai_spend', expect.anything());
      const args = lastRpcArgs();
      // 1000 in @ $3/MTok + 500 out @ $15/MTok = 10_500 micro-dollars.
      expect(args.p_cost_micros).toBe(10_500);
      expect(args.p_org).toBe('org-1');
      expect(args.p_kind).toBe('chat');
      expect(args.p_provider).toBe('anthropic');
      expect(args.p_input_tokens).toBe(1000);
      expect(args.p_output_tokens).toBe(500);
    });
  });

  it('OMITS p_cost_micros entirely for an unpriced model', async () => {
    // This omission is the whole mechanism keeping an unpriced model from
    // billing $0. Rewriting it as `p_cost_micros: cost ?? 0` keeps every other
    // test green while making every unpriced model free forever — sum() skips
    // NULL, so a NULL-cost row can never draw down credit or trip the gate.
    await recordAiUsage({
      orgId: 'org-1',
      model: 'some-model-with-no-price',
      kind: 'vision',
      usage: { input_tokens: 200, output_tokens: 100 },
    });
    const args = lastRpcArgs();
    expect(Object.keys(args)).not.toContain('p_cost_micros');
    // Tokens are still recorded so the gap is reconstructable.
    expect(args.p_input_tokens).toBe(200);
    expect(args.p_output_tokens).toBe(100);
  });

  it('records an unpriced model at ERROR level, not warn', async () => {
    // A warn goes to Sentry Logs and raises no issue. Unlimited free AI on a
    // model nobody priced deserves an issue.
    await recordAiUsage({
      orgId: 'org-1',
      model: 'some-model-with-no-price',
      kind: 'chat',
      usage: { input_tokens: 1 },
    });
    expect(logger.error).toHaveBeenCalled();
  });

  it('passes the provider through so OpenAI turns are not billed as Anthropic', async () => {
    await recordAiUsage({
      orgId: 'org-1',
      model: 'gpt-4o',
      kind: 'chat',
      provider: 'openai',
      usage: { input_tokens: 1_000_000 },
    });
    const args = lastRpcArgs();
    expect(args.p_provider).toBe('openai');
    expect(args.p_cost_micros).toBe(2_500_000); // gpt-4o input, $2.50/MTok
  });
});

describe('recordAiUsage — the non-throwing contract', () => {
  // Metering must never break the AI operation it is only observing. Each of
  // these previously had (or could regain) a path that propagates.

  it('resolves when the RPC rejects', async () => {
    rpc.mockRejectedValue(new Error('connection reset'));
    await expect(
      recordAiUsage({ orgId: 'o', model: 'claude-haiku-4-5', kind: 'chat', usage: {} }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });

  it('resolves when the RPC returns an error field', async () => {
    rpc.mockResolvedValue({ error: { message: 'permission denied' } });
    await expect(
      recordAiUsage({ orgId: 'o', model: 'claude-haiku-4-5', kind: 'chat', usage: {} }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });

  it('resolves when the service-role client cannot even be constructed', async () => {
    // The constructor call sits inside the try today; one refactor moving it
    // out would take down every metered AI operation.
    createServiceRoleClient.mockImplementation(() => {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY missing');
    });
    await expect(
      recordAiUsage({ orgId: 'o', model: 'claude-haiku-4-5', kind: 'chat', usage: {} }),
    ).resolves.toBeUndefined();
  });

  it('reuses a caller-supplied client instead of building a second', async () => {
    const supplied = { rpc: vi.fn().mockResolvedValue({ error: null }) };
    await recordAiUsage({
      orgId: 'o',
      model: 'claude-haiku-4-5',
      kind: 'chat',
      usage: {},
      sb: supplied as never,
    });
    expect(supplied.rpc).toHaveBeenCalled();
    expect(createServiceRoleClient).not.toHaveBeenCalled();
  });
});

describe('meterAiUsage', () => {
  it('forwards the meter org and client to recordAiUsage', async () => {
    const supplied = { rpc: vi.fn().mockResolvedValue({ error: null }) };
    await meterAiUsage({ orgId: 'org-42', sb: supplied as never }, 'claude-haiku-4-5', 'research', {
      input_tokens: 1_000_000,
    });
    const args = supplied.rpc.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(args.p_org).toBe('org-42');
    expect(args.p_kind).toBe('research');
    expect(args.p_cost_micros).toBe(1_000_000); // haiku input, $1.00/MTok
  });
});
