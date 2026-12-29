import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listRetailerConnectionsRead } from '../ordering';
import type { ActionContext } from '../index';
import { SUPPORTED_RETAILERS } from '@/lib/ordering/retailer';
import { findProductFeature } from '@/lib/chat/product-guide';
import { logger } from '@/lib/logger';

// The Restock gate is the one IO seam faked besides Supabase. Its own rules
// (allowlist, plan, fail-closed) are pinned in lib/buy/__tests__; this file only
// cares that the read reports whatever the gate answers.
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: vi.fn() }));

import { requireRestockAccess } from '@/lib/buy/restock-preview-access';

interface Store {
  retailer: string;
  store: string;
  status: 'connected' | 'needs_reconnecting' | 'not_connected';
  connectedAt: string | null;
}

interface ReadData {
  orderingOpenToYou: boolean;
  orderingUnavailableReason: string | null;
  stores: Store[];
  note: string;
}

const session = {
  userId: 'u-1',
  email: 'staff@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'staff',
} as ActionContext['session'];

/** The gate's refusal, shaped exactly as `fail()` sends it. */
const refusal = (message: string, code: string, status = 403) =>
  Response.json({ ok: false, error: { message, code } }, { status });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireRestockAccess).mockResolvedValue(null);
});

/**
 * A ctx whose retailer_connections select resolves to `rows`. The real
 * loadConnections runs against it, so this exercises its filtering too — and
 * `from` / `eq` are spies, so what the query was scoped to is assertable rather
 * than discarded.
 */
function makeCtx(rows: unknown[]) {
  const order = vi.fn(() => Promise.resolve({ data: rows, error: null }));
  const eq = vi.fn((_column: string, _value: unknown) => ({ order }));
  const select = vi.fn((_columns: string) => ({ eq }));
  const from = vi.fn((_table: string) => ({ select }));
  const ctx = { sb: { from }, session, origin: 'http://test' } as unknown as ActionContext;
  return { ctx, from, eq };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c-1',
  provider: 'zinc',
  retailer: 'amazon',
  external_ref: 'zn_acct_secret',
  status: 'active',
  last_verified_at: '2026-07-02T10:00:00.000Z',
  ...over,
});

async function stores(rows: unknown[]) {
  const r = await listRetailerConnectionsRead.run(makeCtx(rows).ctx, {});
  const data = r.data as ReadData;
  return { ...data, resultCount: r.resultCount };
}

describe('list-retailer-connections', () => {
  it('answers for every store the rail can order from, in the ordering module’s order', async () => {
    const { stores: list } = await stores([]);
    expect(list.map((s) => s.retailer)).toEqual([...SUPPORTED_RETAILERS]);
    expect(list.find((s) => s.retailer === 'amazon')?.store).toBe('Amazon');
    expect(list.find((s) => s.retailer === 'homedepot')?.store).toBe('The Home Depot');
  });

  // Tenant scoping, pinned: the stub resolves the same rows whatever it is
  // filtered on, so without this a refactor that dropped or swapped the org
  // filter (the user id in its place, say) would leave every other test green.
  it("scopes the connections query to the caller's organization and nothing else", async () => {
    const { ctx, from, eq } = makeCtx([row()]);
    await listRetailerConnectionsRead.run(ctx, {});
    expect(from).toHaveBeenCalledWith('retailer_connections');
    expect(eq).toHaveBeenCalledTimes(1);
    expect(eq).toHaveBeenCalledWith('organization_id', 'org-1');
  });

  it('reports a store with no connection row as not connected', async () => {
    const { stores: list, resultCount } = await stores([]);
    expect(list.every((s) => s.status === 'not_connected')).toBe(true);
    expect(list.every((s) => s.connectedAt === null)).toBe(true);
    expect(resultCount).toBe(0);
  });

  it('reports an active connection as connected, with when it was linked', async () => {
    const { stores: list, resultCount } = await stores([row()]);
    expect(list.find((s) => s.retailer === 'amazon')).toEqual({
      retailer: 'amazon',
      store: 'Amazon',
      status: 'connected',
      connectedAt: '2026-07-02T10:00:00.000Z',
    });
    expect(list.find((s) => s.retailer === 'walmart')?.status).toBe('not_connected');
    expect(resultCount).toBe(1);
  });

  // A row that exists but cannot place an order must not read as ready: the
  // ordering RPC only accepts an 'active' connection.
  it.each(['needs_reauth', 'disabled'])(
    'reports a %s connection as needing reconnecting, and not as ready',
    async (status) => {
      const { stores: list, resultCount } = await stores([row({ status })]);
      expect(list.find((s) => s.retailer === 'amazon')?.status).toBe('needs_reconnecting');
      expect(resultCount).toBe(0);
    },
  );

  // The loader drops rows for stores the product no longer orders from. The
  // read must not resurrect one as an eighth store.
  it('never invents a store from a row for a retailer the rail cannot order from', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const { stores: list } = await stores([row({ id: 'c-9', retailer: 'costco' })]);
    expect(list.map((s) => s.retailer)).toEqual([...SUPPORTED_RETAILERS]);
    expect(list.every((s) => s.status === 'not_connected')).toBe(true);
    error.mockRestore();
  });

  // The provider account handle and the connection id are the two things a
  // future spending action would want to ground on. Neither leaves this read.
  it('exposes no provider handle and no connection id', async () => {
    const serialized = JSON.stringify(await stores([row()]));
    expect(serialized).not.toContain('zn_acct_secret');
    expect(serialized).not.toContain('c-1');
  });

  it('says plainly that connected is not a live check', async () => {
    const { note } = await stores([row()]);
    expect(note).toMatch(/does not re-check/i);
  });

  it('takes no arguments and is open to staff', () => {
    expect(listRetailerConnectionsRead.tool.name).toBe('list-retailer-connections');
    expect(listRetailerConnectionsRead.tool.adminOnly).toBeUndefined();
    expect(listRetailerConnectionsRead.tool.inputSchema.safeParse({}).success).toBe(true);
  });

  // The model is told to call find-feature for how-to questions and never to
  // hand-write a route. Pointing it at find-feature for a page the catalog cannot
  // resolve hands the user unrelated suggestions instead of the page the note
  // just named — so the description may only do that once the catalog can.
  it('never sends the model to find-feature for a store-linking page the catalog cannot resolve', () => {
    const catalogResolves = ['connect a store', 'link amazon', 'purchasing settings'].every(
      (phrase) => findProductFeature(phrase, { role: 'owner' }).matched,
    );
    const pointsAtFindFeature =
      listRetailerConnectionsRead.tool.description.includes('find-feature');
    expect(pointsAtFindFeature && !catalogResolves).toBe(false);
  });
});

// The Restock gate decides whether THIS session can order at all — per person,
// through the preview allowlist. A connection row does not answer that,
// so a read that said "Amazon: connected" without it sent people to a Buy board
// that shows them "coming soon".
describe('list-retailer-connections — whether ordering is open to this user', () => {
  it('says ordering is open, and where it happens, when the gate admits the session', async () => {
    const data = await stores([row()]);
    expect(data.orderingOpenToYou).toBe(true);
    expect(data.orderingUnavailableReason).toBeNull();
    expect(data.note).toMatch(/cart on the Buy board/);
    expect(data.resultCount).toBe(1);
  });

  // The read runs many model steps into a turn. Called with no session, the gate
  // looks one up again, and a lookup that misses an expiring token reads as "no
  // session" — which the gate admits, telling a refused person ordering is open.
  it("judges the gate on the turn's own session, never a fresh lookup", async () => {
    await stores([row()]);
    expect(requireRestockAccess).toHaveBeenCalledTimes(1);
    expect(requireRestockAccess).toHaveBeenCalledWith(session);
  });

  // The scenario the finding names: the owner on the allowlist linked Amazon; a
  // staff member who is not on it asks whether they can order gloves.
  it('reports a connected store as not orderable for a session outside the preview allowlist', async () => {
    vi.mocked(requireRestockAccess).mockResolvedValue(
      refusal('Restock is coming soon.', 'restock_unavailable'),
    );
    const data = await stores([row()]);

    // The store fact stays true — someone did link it...
    expect(data.stores.find((s) => s.retailer === 'amazon')?.status).toBe('connected');
    // ...but the answer to "can I order" is no, in the gate's own words.
    expect(data.orderingOpenToYou).toBe(false);
    expect(data.orderingUnavailableReason).toBe('Restock is coming soon.');
    expect(data.note).toContain('not open to you');
    expect(data.note).toContain('Restock is coming soon.');
    // The dead end itself: never point a refused session at the cart.
    expect(data.note).not.toMatch(/an order is placed from the cart/);
    expect(data.note).toMatch(/do not send the user there/);
    expect(data.resultCount).toBe(0);
  });

  // A refusal whose body cannot be read is still a refusal: fail closed.
  it('treats a refusal with no readable body as closed, with a plain fallback reason', async () => {
    vi.mocked(requireRestockAccess).mockResolvedValue(new Response(null, { status: 403 }));
    const data = await stores([row()]);
    expect(data.orderingOpenToYou).toBe(false);
    expect(data.orderingUnavailableReason).toBe(
      'Ordering is not switched on for this account yet.',
    );
    expect(data.resultCount).toBe(0);
  });

  it('tells the model to lead with a closed gate before any store status', () => {
    const { description } = listRetailerConnectionsRead.tool;
    expect(description).toContain('orderingOpenToYou');
    expect(description).toMatch(/When orderingOpenToYou is false, lead with that/);
  });
});
