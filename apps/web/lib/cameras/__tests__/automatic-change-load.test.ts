import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAutomaticCameraNames } from '../automatic-change-load';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { warn, error: vi.fn(), info: vi.fn() } }));

interface Answer {
  data: unknown;
  error: { code?: string; message: string } | null;
}

function client(answers: Record<string, Answer>) {
  const calls: { table: string; args: unknown[] }[] = [];
  const from = vi.fn((table: string) => {
    const query = {
      select: () => query,
      eq: (...args: unknown[]) => (calls.push({ table, args }), query),
      in: (...args: unknown[]) => (calls.push({ table, args }), Promise.resolve(answers[table])),
    };
    return query;
  });
  return { sb: { from } as unknown as { from: SupabaseClient['from'] }, from, calls };
}

beforeEach(() => vi.clearAllMocks());

describe('loadAutomaticCameraNames', () => {
  it('names each reading by its camera, numbered within the room', async () => {
    const { sb, calls } = client({
      inference_results: {
        data: [
          { id: 'r1', camera_id: 'c1' },
          { id: 'r2', camera_id: 'c2' },
          { id: 'r3', camera_id: null },
        ],
        error: null,
      },
      cameras: {
        data: [
          {
            id: 'c1',
            rooms: {
              name: 'Pantry',
              cameras: [
                { id: 'c1', created_at: '2026-10-01' },
                { id: 'c9', created_at: '2026-10-02' },
              ],
            },
          },
          { id: 'c2', rooms: { name: 'Supply', cameras: [{ id: 'c2' }] } },
        ],
        error: null,
      },
    });
    const names = await loadAutomaticCameraNames(sb, 'org', ['r1', 'r2', 'r3', 'r1']);
    expect([...names]).toEqual([
      ['r1', 'Pantry 1'],
      ['r2', 'Supply'],
    ]);
    expect(calls).toContainEqual({ table: 'inference_results', args: ['organization_id', 'org'] });
    expect(calls).toContainEqual({ table: 'inference_results', args: ['id', ['r1', 'r2', 'r3']] });
    expect(calls).toContainEqual({ table: 'cameras', args: ['organization_id', 'org'] });
  });

  it('reads nothing when no change is automatic', async () => {
    const { sb, from } = client({});
    expect((await loadAutomaticCameraNames(sb, 'org', [])).size).toBe(0);
    expect(from).not.toHaveBeenCalled();
  });

  it('answers an empty map, and logs, when a read fails', async () => {
    const { sb } = client({
      inference_results: { data: null, error: { code: '57014', message: 'timeout' } },
    });
    expect((await loadAutomaticCameraNames(sb, 'org', ['r1'])).size).toBe(0);
    expect(warn).toHaveBeenCalledWith('automatic change camera read failed', { code: '57014' });
  });
});
