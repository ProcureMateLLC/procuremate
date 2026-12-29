import { describe, it, expect } from 'vitest';
import {
  buildTuneProposals,
  DEFAULT_TUNE_CONFIG,
  runParTuning,
  type TuneChange,
  type TuneItem,
} from '@/lib/par/tuning-sweep';
import { changeRow, consumptionTable, fakeSupabase } from '@/tests/helpers/fake-supabase';

const NOW = Date.parse('2026-06-08T00:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

// 40 consumption events over ~80 days at ~5/day → observed burn far below a
// benchmark par of 200, so tuning should propose a much lower par.
function burnSeries(
  itemId: string,
  perEvent: number,
  count: number,
  spanDays: number,
): TuneChange[] {
  return Array.from({ length: count }, (_, i) => ({
    itemId,
    quantityDelta: -perEvent,
    createdAt: daysAgo(Math.round((i / count) * spanDays)),
  }));
}

describe('buildTuneProposals', () => {
  it('proposes a converged par when observed burn diverges from the benchmark', () => {
    const items: TuneItem[] = [{ id: 'a', reorderPoint: 200 }];
    const changes = burnSeries('a', 10, 40, 80); // 400 units / 90d ≈ 4.4/day
    const out = buildTuneProposals(items, changes, NOW, DEFAULT_TUNE_CONFIG, new Set());
    expect(out).toHaveLength(1);
    expect(out[0]!.suggested).toBeLessThan(200);
    expect(out[0]!.basis.source).toBe('self-tuning');
    expect(out[0]!.basis.confidence).toBe('high');
  });

  it('skips items with too few events (noise)', () => {
    const items: TuneItem[] = [{ id: 'a', reorderPoint: 200 }];
    const changes = burnSeries('a', 10, 2, 10);
    expect(buildTuneProposals(items, changes, NOW, DEFAULT_TUNE_CONFIG, new Set())).toHaveLength(0);
  });

  it('skips items that already have a pending proposal', () => {
    const items: TuneItem[] = [{ id: 'a', reorderPoint: 200 }];
    const changes = burnSeries('a', 10, 40, 80);
    const out = buildTuneProposals(items, changes, NOW, DEFAULT_TUNE_CONFIG, new Set(['a']));
    expect(out).toHaveLength(0);
  });

  it('does not propose when observed burn matches the benchmark', () => {
    // benchmark 200 = burn × 14 × 1.1 → burn ≈ 13/day. 13/day over 90d ≈ 1170 units.
    const items: TuneItem[] = [{ id: 'a', reorderPoint: 200 }];
    const perDay = 200 / (14 * 1.1); // ≈ 12.99
    const total = Math.round(perDay * 90);
    const changes = burnSeries('a', 1, total, 89);
    const out = buildTuneProposals(items, changes, NOW, DEFAULT_TUNE_CONFIG, new Set());
    expect(out).toHaveLength(0);
  });
});

describe('runParTuning', () => {
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  // 40 real takes of 10 over 80 days, plus decreases that are not use: a move of
  // 500, a take of 500 that was undone (+500 correction), and the -300 correction
  // that undid an add of 300.
  const realTakes = Array.from({ length: 40 }, (_, n) =>
    changeRow(`b${String(n).padStart(3, '0')}`, 'a', -10, {
      created_at: ago(1 + Math.round((n / 40) * 80)),
      consumption_context: {
        version: 'consumption-coverage-v1',
        sourceKey: 'local-test',
        evidenceId: 'coverage-test',
        ownAnalytics: true,
        verifiedFrom: ago(90),
        verifiedThrough: new Date(now).toISOString(),
        interruptions: [],
      },
    }),
  );
  const notUse = [
    changeRow('x1', 'a', -500, {
      created_at: ago(5),
      source: 'internal_transfer',
      transfer_id: 't1',
    }),
    changeRow('x2', 'a', -500, { created_at: ago(4) }),
    changeRow('x3', 'a', 500, { created_at: ago(3), source: 'correction' }),
    changeRow('x4', 'a', 300, { created_at: ago(2) }),
    changeRow('x5', 'a', -300, { created_at: ago(1), source: 'correction' }),
  ];
  const undos = [
    {
      id: 'x3',
      organization_id: 'org-1',
      inventory_item_id: 'a',
      created_at: ago(3),
      undo_of_change_id: 'x2',
    },
    {
      id: 'x5',
      organization_id: 'org-1',
      inventory_item_id: 'a',
      created_at: ago(1),
      undo_of_change_id: 'x4',
    },
  ];
  const tables = (pending: Record<string, unknown>[] = []) => ({
    pos_consumption_evidence_v1: [],
    inventory_items: [{ id: 'a', organization_id: 'org-1', reorder_point: 200 }],
    reorder_threshold_proposals: pending,
    inventory_changes: consumptionTable([...realTakes, ...notUse], undos),
  });

  it('tunes from real consumption only: a move, an undone take and a correction never count', async () => {
    const { sb, rpcCalls } = fakeSupabase(tables());

    const result = await runParTuning(sb, 'org-1', now);

    expect(result).toEqual({ proposals: 1, failed: 0 });
    expect(rpcCalls).toHaveLength(1);
    const args = rpcCalls[0]?.args as {
      p_item: string;
      p_suggested: number;
      p_basis: { observedBurnPerDay: number };
    };
    expect(args.p_item).toBe('a');
    // 400 units over the 90-day window, not the 1,700 every decrease adds up to.
    expect(args.p_basis.observedBurnPerDay).toBe(4.44);
    expect(args.p_suggested).toBeLessThan(200);
  });

  it('proposes nothing for an item that already has a pending proposal', async () => {
    const { sb, rpcCalls } = fakeSupabase(
      tables([{ inventory_item_id: 'a', organization_id: 'org-1', status: 'pending' }]),
    );

    await expect(runParTuning(sb, 'org-1', now)).resolves.toEqual({ proposals: 0, failed: 0 });
    expect(rpcCalls).toHaveLength(0);
  });

  it('never tunes a par from missing coverage even when many events exist', async () => {
    const { sb, rpcCalls } = fakeSupabase({
      ...tables(),
      inventory_changes: consumptionTable(
        realTakes.map((r) => ({ ...r, consumption_context: null })),
      ),
    });
    await expect(runParTuning(sb, 'org-1', now)).resolves.toEqual({ proposals: 0, failed: 0 });
    expect(rpcCalls).toHaveLength(0);
  });
});
