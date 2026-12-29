import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { assertQaSchema } from '../../e2e/helpers/schema-preflight';

function requestUrl(input?: RequestInfo | URL): string {
  return input instanceof Request ? input.url : (input?.toString() ?? '');
}

function client(consumptionCode: string | null, spendCode: string | null) {
  const fetch = vi.fn((input: RequestInfo | URL) => {
    const url = requestUrl(input);
    const code = url.includes('/rpc/') ? spendCode : consumptionCode;
    return Promise.resolve(
      new Response(JSON.stringify(code ? { code, message: 'fixture schema error' } : []), {
        status: code ? (code === '42501' ? 403 : 404) : 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
  return {
    fetch,
    sb: createClient('http://localhost:15431', 'test-only-key', {
      global: { fetch },
      auth: { persistSession: false, autoRefreshToken: false },
    }),
  };
}

describe('QA schema preflight', () => {
  it('checks zero rows and requires the actual spend permission boundary', async () => {
    const { sb, fetch } = client(null, '42501');
    await expect(assertQaSchema(sb)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(requestUrl(fetch.mock.calls[0]?.[0])).toContain('limit=0');
    expect(requestUrl(fetch.mock.calls[1]?.[0])).toContain('/rpc/load_spend_metrics_v1');
  });
  it('fails before any further request when source-effective columns are missing', async () => {
    const { sb, fetch } = client('42703', '42501');
    await expect(assertQaSchema(sb)).rejects.toThrow(
      '20261026010000_consumption_effective_history.sql',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('independently identifies the missing reporting RPC', async () => {
    await expect(assertQaSchema(client(null, 'PGRST202').sb)).rejects.toThrow(
      '20261025235000_spend_metrics.sql',
    );
  });
  it.each([null, 'PGRST301', 'XX000'])(
    'does not accept success or an unrelated error (%s)',
    async (code) => {
      await expect(assertQaSchema(client(null, code).sb)).rejects.toThrow(
        'spend RPC/permission boundary',
      );
    },
  );
});
