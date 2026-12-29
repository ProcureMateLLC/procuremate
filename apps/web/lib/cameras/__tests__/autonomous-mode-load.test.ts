import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAutonomousMode } from '../autonomous-mode-load';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { warn, error: vi.fn(), info: vi.fn() } }));

function client(result: { data: unknown; error: { code?: string; message: string } | null }) {
  const calls: { method: string; args: unknown[] }[] = [];
  const query = {
    select: (...args: unknown[]) => (calls.push({ method: 'select', args }), query),
    eq: (...args: unknown[]) => (calls.push({ method: 'eq', args }), query),
    in: (...args: unknown[]) => (calls.push({ method: 'in', args }), Promise.resolve(result)),
  };
  const sb = { from: (table: string) => (calls.push({ method: 'from', args: [table] }), query) };
  return { sb: sb as unknown as SupabaseClient<Database>, calls };
}

beforeEach(() => vi.clearAllMocks());

describe('loadAutonomousMode', () => {
  it('reads both settings for the session organization', async () => {
    const { sb, calls } = client({
      data: [
        { key: 'vision.auto_apply_enabled', value: true },
        { key: 'vision.semantic_accepted_policy', value: { mode: 'autonomous' } },
      ],
      error: null,
    });
    expect(await loadAutonomousMode(sb, 'org')).toEqual({ enabled: true });
    expect(calls).toEqual([
      { method: 'from', args: ['org_settings'] },
      { method: 'select', args: ['key, value'] },
      { method: 'eq', args: ['organization_id', 'org'] },
      {
        method: 'in',
        args: ['key', ['vision.auto_apply_enabled', 'vision.semantic_accepted_policy']],
      },
    ]);
  });

  it('is off when the workspace never turned it on', async () => {
    expect(await loadAutonomousMode(client({ data: [], error: null }).sb, 'org')).toEqual({
      enabled: false,
    });
  });

  it('answers null, and logs, when the read fails', async () => {
    const { sb } = client({ data: null, error: { code: '57014', message: 'timeout' } });
    expect(await loadAutonomousMode(sb, 'org')).toBeNull();
    expect(warn).toHaveBeenCalledWith('autonomous mode read failed', { code: '57014' });
  });
});
