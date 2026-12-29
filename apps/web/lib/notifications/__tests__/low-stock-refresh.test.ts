import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuyLine, ReorderBoard } from '@/lib/buy/reorder-board';
import type { LowStockRecipient } from '../audience';

const mocks = vi.hoisted(() => ({
  board: vi.fn(),
  audience: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock('@/lib/buy/reorder-board-load', () => ({ loadReorderBoard: mocks.board }));
vi.mock('@/lib/notifications/audience', async (importOriginal) => ({
  ...(await importOriginal<typeof AudienceModule>()),
  loadLowStockAudience: mocks.audience,
}));
vi.mock('@/lib/email/resend', () => ({ sendEmail: mocks.sendEmail }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ NEXT_PUBLIC_APP_URL: 'https://app.test' }) }));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import type * as AudienceModule from '../audience';
import { refreshLowStockNotice } from '../write';
import { LOW_STOCK_STATE_KEY } from '../low-stock-plan';

type Row = Record<string, unknown>;

/** An in-memory stand-in for the four tables the writer touches. */
function fakeDb(seed: { notifications?: Row[]; state?: unknown; org?: Row | null }) {
  const tables: Record<string, Row[]> = {
    notifications: [...(seed.notifications ?? [])],
    org_settings:
      seed.state === undefined
        ? []
        : [{ organization_id: 'org-1', key: LOW_STOCK_STATE_KEY, value: seed.state }],
    organizations: seed.org === null ? [] : [seed.org ?? { id: 'org-1', name: 'Ridge House' }],
  };
  let nextId = 0;
  const updates: { table: string; patch: Row }[] = [];
  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let action: { kind: 'select' | 'delete' | 'update'; patch?: Row } = { kind: 'select' };
    const rows = () => tables[table]!.filter((row) => filters.every((f) => f(row)));
    const run = () => {
      if (action.kind === 'delete') {
        const gone = new Set(rows());
        tables[table] = tables[table]!.filter((row) => !gone.has(row));
        return { data: null, error: null };
      }
      if (action.kind === 'update') {
        for (const row of rows()) Object.assign(row, action.patch);
        return { data: null, error: null };
      }
      return { data: rows().map((row) => ({ ...row })), error: null };
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return chain;
      },
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      delete: () => {
        action = { kind: 'delete' };
        return chain;
      },
      update: (patch: Row) => {
        updates.push({ table, patch });
        action = { kind: 'update', patch };
        return chain;
      },
      insert: (inserted: Row[]) => {
        for (const row of inserted)
          tables[table]!.push({ id: `new-${(nextId += 1)}`, read_at: null, ...row });
        return Promise.resolve({ data: null, error: null });
      },
      upsert: (row: Row) => {
        tables[table] = tables[table]!.filter(
          (r) => !(r.organization_id === row.organization_id && r.key === row.key),
        );
        tables[table].push(row);
        return Promise.resolve({ data: null, error: null });
      },
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => void) => resolve(run()),
    };
    return chain;
  };
  return { service: { from } as never, tables, updates };
}

function buy(key: string, name: string, itemId = `item-${name}`): BuyLine {
  return {
    productKey: key,
    productName: name,
    buildingId: 'b-1',
    buildingName: 'Main building',
    locOnhand: 2,
    locPar: 3,
    buyQty: 1,
    rooms: [{ roomId: 'r-1', roomName: 'Room 1', itemId, onhand: 2, par: 3, short: 1 }],
    putaway: [],
    sources: [],
    coverableByMove: 0,
  };
}
const board = (...buys: BuyLine[]): ReorderBoard => ({ buys, rebalances: [] });
const manager: LowStockRecipient = {
  userId: 'mgr',
  email: 'm@test',
  canRestock: true,
  getsEmail: true,
};
const staff: LowStockRecipient = {
  userId: 'staff',
  email: 's@test',
  canRestock: false,
  getsEmail: false,
};
const NOW = new Date('2026-10-23T15:00:00.000Z');
const sentEmail = (index: number) =>
  mocks.sendEmail.mock.calls[index]![0] as { subject: string; html: string };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.audience.mockResolvedValue([manager, staff]);
  mocks.sendEmail.mockResolvedValue({ ok: true });
});

describe('refreshLowStockNotice', () => {
  it('tells everyone when a product goes short: a row each with their own link, and emails who can restock', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service, tables } = fakeDb({});
    const result = await refreshLowStockNotice(service, 'org-1', { now: NOW });

    expect(result).toEqual({ shortProducts: 1 });
    const rows = tables.notifications!;
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.user_id === 'mgr')).toMatchObject({
      kind: 'low_stock',
      title: 'Listerine is running low in Main building',
      href: '/buy?q=Listerine&cart=name%3Alisterine',
    });
    expect(rows.find((r) => r.user_id === 'staff')).toMatchObject({
      href: '/inventory/item-Listerine',
    });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail.mock.calls[0]![0]).toMatchObject({
      to: 'm@test',
      unsubscribe: { orgId: 'org-1', category: 'low_stock' },
      subject: 'Listerine is running low in Main building · Ridge House',
    });
    expect(sentEmail(0).html).toContain(
      'https://app.test/buy?q=Listerine&amp;cart=name%3Alisterine',
    );
    expect(tables.org_settings![0]).toMatchObject({
      key: LOW_STOCK_STATE_KEY,
      value: {
        keys: ['name:listerine'],
        emailed: { 'name:listerine': NOW.toISOString() },
        bannered: { 'name:listerine': NOW.toISOString() },
      },
    });
  });

  it('re-keys the rows (a Desktop banner) when another product goes short, and emails only that one', async () => {
    mocks.board.mockResolvedValue(
      board(buy('name:listerine', 'Listerine'), buy('name:soap', 'Soap')),
    );
    const { service, tables } = fakeDb({
      notifications: [
        {
          id: 'old-mgr',
          organization_id: 'org-1',
          user_id: 'mgr',
          kind: 'low_stock',
          created_at: '2026-10-23T14:00:00Z',
          read_at: '2026-10-23T14:01:00Z',
        },
      ],
      state: { keys: ['name:listerine'], emailed: { 'name:listerine': '2026-10-23' } },
    });
    await refreshLowStockNotice(service, 'org-1', { now: NOW });

    const mgr = tables.notifications!.find((r) => r.user_id === 'mgr')!;
    expect(mgr.id).not.toBe('old-mgr');
    expect(mgr).toMatchObject({
      title: '2 items are running low',
      context: 'Listerine and Soap',
      href: '/buy?filter=reorder',
      read_at: null,
      created_at: NOW.toISOString(),
    });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(sentEmail(0).subject).toBe('Soap is running low in Main building · Ridge House');
  });

  it('rewrites in place, read state kept, with no email, when nothing new went short', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service, tables } = fakeDb({
      notifications: [
        {
          id: 'keep',
          organization_id: 'org-1',
          user_id: 'mgr',
          kind: 'low_stock',
          created_at: '2026-10-23T14:00:00Z',
          read_at: '2026-10-23T14:01:00Z',
          title: 'old',
        },
      ],
      state: { keys: ['name:listerine', 'name:soap'], emailed: {} },
    });
    await refreshLowStockNotice(service, 'org-1', { now: NOW });

    expect(tables.notifications!.find((r) => r.user_id === 'mgr')).toMatchObject({
      id: 'keep',
      title: 'Listerine is running low in Main building',
      read_at: '2026-10-23T14:01:00Z',
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('clears every row once nothing needs buying', async () => {
    mocks.board.mockResolvedValue(board());
    const { service, tables } = fakeDb({
      notifications: [
        {
          id: 'a',
          organization_id: 'org-1',
          user_id: 'mgr',
          kind: 'low_stock',
          created_at: '2026-10-23T14:00:00Z',
        },
        {
          id: 'b',
          organization_id: 'org-1',
          user_id: 'staff',
          kind: 'low_stock',
          created_at: '2026-10-23T14:00:00Z',
        },
        {
          id: 'c',
          organization_id: 'org-1',
          user_id: 'mgr',
          kind: 'needs_review',
          created_at: '2026-10-23T14:00:00Z',
        },
      ],
      state: { keys: ['name:listerine'], emailed: {} },
    });
    expect(await refreshLowStockNotice(service, 'org-1', { now: NOW })).toEqual({
      shortProducts: 0,
    });
    expect(tables.notifications!.map((r) => r.id)).toEqual(['c']);
  });

  it('never emails staff, whose one-click unsubscribe would turn the alert off for everyone', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service } = fakeDb({});
    await refreshLowStockNotice(service, 'org-1', { now: NOW });
    expect(mocks.sendEmail.mock.calls.map((call) => (call[0] as { to: string }).to)).toEqual([
      'm@test',
    ]);
  });

  it('still emails a manager who cannot use Restock yet, with the item instead of the cart', async () => {
    mocks.audience.mockResolvedValue([{ ...manager, canRestock: false }, staff]);
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service } = fakeDb({});
    await refreshLowStockNotice(service, 'org-1', { now: NOW });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const sent = mocks.sendEmail.mock.calls[0]![0] as { to: string; html: string };
    expect(sent.to).toBe('m@test');
    expect(sent.html).toContain('/inventory/item-Listerine');
    expect(sent.html).toContain('Open the item');
    expect(sent.html).not.toContain('/buy?');
  });

  it('brings a row back read, with no banner, when a product dips again the same day', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service, tables } = fakeDb({
      state: {
        keys: [],
        emailed: { 'name:listerine': '2026-10-23' },
        bannered: { 'name:listerine': '2026-10-23T13:00:00.000Z' },
      },
    });
    await refreshLowStockNotice(service, 'org-1', { now: NOW });
    expect(tables.notifications!).toHaveLength(2);
    for (const row of tables.notifications!) expect(row.read_at).toBe(NOW.toISOString());
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('leaves a row that already says the same thing alone', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const same = {
      organization_id: 'org-1',
      kind: 'low_stock',
      created_at: '2026-10-23T14:00:00Z',
      title: 'Listerine is running low in Main building',
      context: null,
    };
    const { service, updates } = fakeDb({
      notifications: [
        { ...same, id: 'm', user_id: 'mgr', href: '/buy?q=Listerine&cart=name%3Alisterine' },
        { ...same, id: 's', user_id: 'staff', href: '/inventory/item-Listerine' },
      ],
      state: { keys: ['name:listerine'], emailed: {}, bannered: {} },
    });
    await refreshLowStockNotice(service, 'org-1', { now: NOW });
    expect(updates.filter((u) => u.table === 'notifications')).toEqual([]);
  });

  it('honours notify_low_stock: off clears the rows and sends nothing', async () => {
    mocks.board.mockResolvedValue(board(buy('name:listerine', 'Listerine')));
    const { service, tables } = fakeDb({
      org: { id: 'org-1', name: 'Ridge House', notify_low_stock: false },
      notifications: [
        {
          id: 'a',
          organization_id: 'org-1',
          user_id: 'mgr',
          kind: 'low_stock',
          created_at: '2026-10-23T14:00:00Z',
        },
      ],
    });
    await refreshLowStockNotice(service, 'org-1', { now: NOW });
    expect(tables.notifications).toEqual([]);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('does nothing for a deleted or missing organization', async () => {
    const { service } = fakeDb({ org: null });
    expect(await refreshLowStockNotice(service, 'org-1', { now: NOW })).toBeNull();
    expect(mocks.board).not.toHaveBeenCalled();
  });

  it('never throws: a failed read is logged and answered with null', async () => {
    mocks.board.mockRejectedValue(new Error('db down'));
    const { service } = fakeDb({});
    await expect(refreshLowStockNotice(service, 'org-1', { now: NOW })).resolves.toBeNull();
  });
});
