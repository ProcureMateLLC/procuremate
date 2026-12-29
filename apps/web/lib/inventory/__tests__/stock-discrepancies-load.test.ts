import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const { logger } = await import('@/lib/logger');

import { COMMUTING_SOURCES } from '@/lib/review/since-reading';
import {
  AUTOMATIC_WRITE_LIMIT,
  CHANGE_LIMIT,
  ID_CHUNK,
  loadStockDiscrepancies,
} from '../stock-discrepancies-load';

const ORG = 'org-1';
const SOAP = '11111111-1111-4111-8111-111111111111';
const RICE = '22222222-2222-4222-8222-222222222222';
const READING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PANTRY = 'room-pantry';

type Call = [method: string, ...args: unknown[]];
interface Answer {
  data?: unknown[];
  error?: { message: string };
}

interface Fake {
  sb: Parameters<typeof loadStockDiscrepancies>[0];
  calls: Map<string, Call[][]>;
}

/**
 * A query builder per table that records every call and answers its table's rows.
 * A table may answer a list of results, one per call, in order.
 */
function fake(answers: Record<string, Answer | Answer[]>): Fake {
  const calls = new Map<string, Call[][]>();
  const sb = {
    from(table: string) {
      const log: Call[] = [];
      const previous = calls.get(table) ?? [];
      calls.set(table, [...previous, log]);
      const given = answers[table] ?? { data: [] };
      const answer = Array.isArray(given) ? (given[previous.length] ?? { data: [] }) : given;
      const builder: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'in', 'is', 'not', 'or', 'gte', 'order', 'limit']) {
        builder[method] = (...args: unknown[]) => {
          log.push([method, ...args]);
          return builder;
        };
      }
      builder.then = (resolve: (value: unknown) => unknown) =>
        resolve({ data: answer.data ?? null, error: answer.error ?? null });
      return builder;
    },
  } as unknown as Fake['sb'];
  return { sb, calls };
}

const waiting = {
  id: READING,
  captured_at: '2026-10-22T10:00:00.000Z',
  created_at: '2026-10-22T10:00:05.000Z',
  catalog_selection: null,
  catalog_suggestion: null,
  pending_deltas: [{ source_index: 0, quantity: -3, suggested_inventory_item_id: SOAP }],
};
const recount = {
  room_id: PANTRY,
  created_at: '2026-10-22T08:00:00.000Z',
  receipt: { applied: [{ inventory_item_id: RICE, previous_quantity: 6, counted_quantity: 4 }] },
};
const liveItems = [
  { id: SOAP, room_id: PANTRY, quantity_on_hand: 1 },
  { id: RICE, room_id: PANTRY, quantity_on_hand: 4 },
];

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
});

describe('loadStockDiscrepancies', () => {
  it('reads waiting readings, counts, live items and later counts for this org only', async () => {
    const { sb, calls } = fake({
      inference_results: { data: [waiting] },
      scan_commits: { data: [recount] },
      inventory_items: { data: liveItems },
      inventory_changes: { data: [] },
    });
    const flags = await loadStockDiscrepancies(sb, ORG);
    expect(flags.get(SOAP)).toMatchObject({ kind: 'count_may_be_off', taken: 3, recorded: 1 });
    expect(flags.get(RICE)).toMatchObject({ kind: 'recount_differed', previous: 6, counted: 4 });

    const [readings] = calls.get('inference_results')!;
    expect(readings).toContainEqual(['eq', 'organization_id', ORG]);
    expect(readings).toContainEqual(['eq', 'status', 'needs_review']);
    // Only the stored proposal, the list answer and the gate's stamp: never label text.
    const [, columns] = readings!.find(([method]) => method === 'select')!;
    expect(columns).toContain('catalog_suggestion:summary->catalog_suggestion');
    expect(String(columns).replace(/summary->catalog_(selection|suggestion)/g, '')).not.toMatch(
      /summary|observed_label|semantic/,
    );
    const [commits] = calls.get('scan_commits')!;
    expect(commits).toContainEqual(['eq', 'organization_id', ORG]);
    expect(commits).toContainEqual(['select', 'room_id, created_at, receipt']);
    const [items] = calls.get('inventory_items')!;
    expect(items).toContainEqual(['eq', 'organization_id', ORG]);
    expect(items).toContainEqual(['is', 'removed_at', null]);
    const [changes] = calls.get('inventory_changes')!;
    expect(changes).toContainEqual(['eq', 'organization_id', ORG]);
    expect(changes).toContainEqual(['is', 'inference_result_id', null]);
    expect(changes).toContainEqual(['is', 'transfer_id', null]);
    // An Undo reverses one change; it is never a person's count.
    expect(changes).toContainEqual(['is', 'undo_of_change_id', null]);
    expect(changes).toContainEqual(['not', 'source', 'in', `(${COMMUTING_SOURCES.join(',')})`]);
    // Each item only after its own flag could start.
    expect(changes).toContainEqual([
      'or',
      `and(inventory_item_id.eq.${SOAP},created_at.gt.2026-10-22T10:00:00.000Z),` +
        `and(inventory_item_id.eq.${RICE},created_at.gt.2026-10-22T08:00:00.000Z)`,
    ]);
    expect(changes).toContainEqual(['order', 'created_at', { ascending: false }]);
    expect(changes).toContainEqual(['limit', CHANGE_LIMIT]);
  });

  it('clears a flag when a later count of the item comes back', async () => {
    const { sb } = fake({
      inference_results: { data: [waiting] },
      scan_commits: { data: [] },
      inventory_items: { data: [liveItems[0]] },
      inventory_changes: {
        data: [
          {
            inventory_item_id: SOAP,
            created_at: '2026-10-22T11:00:00.000Z',
            source: 'manual',
            transfer_id: null,
            inference_result_id: null,
          },
        ],
      },
    });
    expect((await loadStockDiscrepancies(sb, ORG)).size).toBe(0);
  });

  it('leaves out, and logs, items a full read could not settle', async () => {
    // A full page of counts, all for SOAP: RICE got no row, so a later count of it
    // may have been cut off. SOAP's newest count is in the page and settles it.
    const full = Array.from({ length: CHANGE_LIMIT }, (_, n) => ({
      inventory_item_id: SOAP,
      created_at: new Date(Date.parse('2026-10-22T11:00:00.000Z') + n * 1000).toISOString(),
      source: 'manual',
      transfer_id: null,
      inference_result_id: null,
    }));
    const { sb } = fake({
      inference_results: { data: [waiting] },
      scan_commits: { data: [recount] },
      inventory_items: { data: liveItems },
      inventory_changes: { data: full },
    });
    const flags = await loadStockDiscrepancies(sb, ORG);
    expect(flags.size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'stock discrepancy changes truncated; leaving unsettled items unflagged',
      expect.objectContaining({ orgId: ORG, items: 1 }),
    );
  });

  it('asks nothing more when no reading or count names an item', async () => {
    const { sb, calls } = fake({
      inference_results: { data: [{ ...waiting, pending_deltas: [{ quantity: -1 }] }] },
      scan_commits: { data: [] },
    });
    expect((await loadStockDiscrepancies(sb, ORG)).size).toBe(0);
    expect(calls.has('inventory_items')).toBe(false);
    expect(calls.has('inventory_changes')).toBe(false);
  });

  it('never throws: a failed read shows no flags and is logged', async () => {
    const { sb } = fake({
      inference_results: { data: [waiting] },
      scan_commits: { error: { message: 'permission denied' } },
    });
    expect((await loadStockDiscrepancies(sb, ORG)).size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'stock discrepancies unread; no count-may-be-off flags shown',
      expect.objectContaining({ orgId: ORG, error: 'permission denied' }),
    );
  });

  it('reads many items in bounded groups', async () => {
    const ids = Array.from(
      { length: 120 },
      (_, n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`,
    );
    const { sb, calls } = fake({
      inference_results: {
        data: ids.map((id, n) => ({
          ...waiting,
          id: `reading-${n}`,
          pending_deltas: [{ quantity: -1, suggested_inventory_item_id: id }],
        })),
      },
      scan_commits: { data: [] },
      inventory_items: { data: [] },
      inventory_changes: { data: [] },
    });
    await loadStockDiscrepancies(sb, ORG);
    expect(calls.get('inventory_items')).toHaveLength(Math.ceil(120 / ID_CHUNK));
    for (const log of calls.get('inventory_items')!) {
      const [, , page] = log.find(([method]) => method === 'in')!;
      expect((page as string[]).length).toBeLessThanOrEqual(ID_CHUNK);
    }
  });
});

describe('loadStockDiscrepancies: camera drift writes (20261023193000)', () => {
  it('reads recent automatic writes by their receipt and flags an item whose newest was drift', async () => {
    const drift = {
      id: 'drift-1',
      created_at: '2026-10-22T09:00:00.000Z',
      receipt: {
        inventory_item_id: SOAP,
        acceptance: 'autonomous_drift',
        drift: { seen_before: 9, recorded: 4 },
      },
    };
    const { sb, calls } = fake({
      // The waiting readings, then the automatic writes.
      inference_results: [{ data: [] }, { data: [drift] }],
      scan_commits: { data: [] },
      inventory_items: { data: [{ id: SOAP, room_id: PANTRY, quantity_on_hand: 3 }] },
      inventory_changes: { data: [] },
    });

    const flags = await loadStockDiscrepancies(sb, ORG);

    expect(flags.get(SOAP)).toMatchObject({ kind: 'camera_drift', seenBefore: 9, recorded: 4 });
    const [, automatic] = calls.get('inference_results')!;
    expect(automatic).toContainEqual(['select', 'id, created_at, receipt:summary->receipt']);
    expect(automatic).toContainEqual(['eq', 'organization_id', ORG]);
    expect(automatic).toContainEqual(['eq', 'status', 'approved']);
    expect(automatic).toContainEqual([
      'in',
      'summary->receipt->>acceptance',
      ['autonomous', 'autonomous_drift'],
    ]);
    expect(automatic?.some(([method]) => method === 'gte')).toBe(true);
    expect(automatic).toContainEqual(['limit', AUTOMATIC_WRITE_LIMIT]);
  });

  it('shows no flag at all when the automatic read fails', async () => {
    const { sb } = fake({
      inference_results: [{ data: [] }, { error: { message: 'permission denied' } }],
    });
    expect((await loadStockDiscrepancies(sb, ORG)).size).toBe(0);
  });
});

describe('strict count readiness (PM-662)', () => {
  it('does not treat a failed health read as a clean count', async () => {
    const { sb } = fake({ inference_results: { error: { message: 'offline' } } });
    await expect(loadStockDiscrepancies(sb, ORG, { strict: true })).rejects.toThrow('offline');
  });
  it('does not certify bounded/truncated health evidence', async () => {
    const { sb } = fake({
      inference_results: {
        data: Array.from({ length: 200 }, (_, n) => ({ ...waiting, id: String(n) })),
      },
    });
    await expect(loadStockDiscrepancies(sb, ORG, { strict: true })).rejects.toThrow('incomplete');
  });
});
