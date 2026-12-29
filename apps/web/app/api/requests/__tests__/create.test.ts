import { describe, it, expect, vi, beforeEach } from 'vitest';

// A tiny chainable Supabase stand-in: from(table) yields a builder whose chain methods
// return itself, maybeSingle() (and awaiting the builder, for the note update) resolve the
// next queued result for that table, and rpc() is a spy. Mirrors the mocking in the sibling
// approver-actions test, widened for this route's per-line reads.
const H = vi.hoisted(() => {
  const queues: Record<string, { data: unknown; error: unknown }[]> = {
    users: [],
    organizations: [],
    locations: [],
    inventory_items: [],
    stock_requests: [],
    rooms: [], // the freeform path (PM-366) resolves a scannable room here
  };
  const updates: { table: string; values: unknown }[] = [];
  const rpc = vi.fn();
  function builder(table: string) {
    const provide = () => queues[table]!.shift() ?? { data: null, error: null };
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'order', 'limit', 'in']) b[m] = vi.fn(() => b);
    b.update = vi.fn((values: unknown) => {
      updates.push({ table, values });
      return b;
    });
    b.maybeSingle = vi.fn(() => Promise.resolve(provide()));
    // Awaiting the builder itself (the note update chain has no maybeSingle) resolves too.
    b.then = (res: (v: unknown) => void) => res(provide());
    return b;
  }
  const service = { from: vi.fn((t: string) => builder(t)), rpc };
  const getSession = vi.fn();
  const audit = vi.fn().mockResolvedValue(undefined);
  return { queues, updates, rpc, service, getSession, audit };
});

vi.mock('@/lib/auth/session', () => ({ getSession: H.getSession }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => H.service }));
// Reads go through the RLS client, writes through the service client — both share one
// stand-in here so the per-table queue serves reads and the rpc/update spies see writes.
vi.mock('@/lib/supabase/server', () => ({ createClient: () => H.service }));
vi.mock('@/lib/audit/log', () => ({ audit: H.audit }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { POST } from '../route';

const LOC = '44444444-4444-4444-8444-444444444444';
const HUB = '55555555-5555-4555-8555-555555555555';
const OTHER = '66666666-6666-4666-8666-666666666666';
const CANON = '33333333-3333-4333-8333-333333333333';
const CANON2 = '77777777-7777-4777-8777-777777777777';
const session = { userId: 'u1', organizationId: 'org-A', email: 'sam@x.com', role: 'owner' };

function post(body: unknown) {
  return new Request('https://x/api/requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function seed(over: {
  user?: { name: string | null; email: string; home_location_id: string | null };
  hub?: string | null;
  location?: unknown;
  shelves?: { data: unknown }[];
}) {
  H.queues.users = [
    {
      data: over.user ?? { name: 'Manager Sam', email: 'sam@x.com', home_location_id: null },
      error: null,
    },
  ];
  H.queues.organizations = [{ data: { hub_location_id: over.hub ?? HUB }, error: null }];
  H.queues.locations = [{ data: 'location' in over ? over.location : { id: LOC }, error: null }];
  H.queues.inventory_items = (
    over.shelves ?? [{ data: { display_name: 'Nitrile gloves (M)', room_id: 'room-1' } }]
  ).map((s) => ({ data: s.data, error: null }));
}

beforeEach(() => {
  for (const k of Object.keys(H.queues)) H.queues[k] = [];
  H.updates.length = 0;
  H.rpc.mockReset();
  H.rpc.mockResolvedValue({ data: 'req-1', error: null });
  H.getSession.mockReset();
  H.getSession.mockResolvedValue(session);
  H.audit.mockClear();
});

describe('POST /api/requests', () => {
  it('401s without a session — only a signed-in user can ask from the app', async () => {
    H.getSession.mockResolvedValueOnce(null);
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(401);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('creates one request per line via the guest writer, routed to the resolved shelf', async () => {
    seed({});
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 12 }] }) as never,
    );
    expect(res.status).toBe(200);
    expect(H.rpc).toHaveBeenCalledWith('room_qr_request_stock', {
      p_org: 'org-A',
      p_room_id: 'room-1',
      p_canonical_item_id: CANON,
      p_display_name: 'Nitrile gloves (M)',
      p_qty: 12,
      p_submitter: 'Manager Sam',
    });
    expect(H.audit).toHaveBeenCalledWith(session, 'request_created', expect.anything());
    const body = (await res.json()) as { data: { requested: number; skipped: unknown[] } };
    expect(body.data.requested).toBe(1);
    expect(body.data.skipped).toEqual([]);
  });

  it('names the asker from their email when they have no display name', async () => {
    seed({ user: { name: null, email: 'sam.hub@x.com', home_location_id: null } });
    await POST(post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 1 }] }) as never);
    expect(H.rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({ p_submitter: 'Sam Hub' }),
    );
  });

  it('refuses to request from the hub — it fulfils, it does not ask', async () => {
    seed({ hub: LOC }); // the chosen building IS the hub
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(422);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('forbids asking for a building that is not the user home building', async () => {
    seed({ user: { name: 'Sam', email: 'sam@x.com', home_location_id: OTHER } });
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(403);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('404s a location outside the caller org', async () => {
    seed({ location: null });
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(404);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('skips a line the building does not stock, but still lands the ones it does', async () => {
    seed({
      shelves: [
        { data: { display_name: 'Nitrile gloves (M)', room_id: 'room-1' } }, // line 1 resolves
        { data: null }, // line 2 not stocked in a scannable room here
      ],
    });
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [
          { productKey: CANON, productName: 'Nitrile gloves (M)', quantity: 12 },
          { productKey: CANON2, productName: 'Adult briefs (L)', quantity: 6 },
        ],
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(H.rpc).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as {
      data: { requested: number; skipped: { productKey: string }[] };
    };
    expect(body.data.requested).toBe(1);
    expect(body.data.skipped).toEqual([
      {
        productKey: CANON2,
        productName: 'Adult briefs (L)',
        reason: 'not stocked in a scannable room here',
      },
    ]);
  });

  it('422s when nothing in the basket could be requested', async () => {
    seed({ shelves: [{ data: null }] });
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(422);
    expect(H.audit).not.toHaveBeenCalled();
  });

  it('stores the basket note on the rows it created', async () => {
    seed({});
    await POST(
      post({
        fromLocationId: LOC,
        items: [{ productKey: CANON, quantity: 4 }],
        note: 'Need it by Friday',
      }) as never,
    );
    expect(H.updates).toContainEqual({
      table: 'stock_requests',
      values: { requested_by: 'u1', note: 'Need it by Friday' },
    });
  });

  it('attributes created requests to the signed-in asker even with no note', async () => {
    seed({});
    await POST(post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never);
    expect(H.updates).toContainEqual({
      table: 'stock_requests',
      values: { requested_by: 'u1' },
    });
  });

  it('skips a per-line RPC failure but still lands the successful lines', async () => {
    seed({
      shelves: [
        { data: { display_name: 'Nitrile gloves (M)', room_id: 'room-1' } },
        { data: { display_name: 'Adult briefs (L)', room_id: 'room-2' } },
      ],
    });
    H.rpc.mockReset();
    H.rpc
      .mockResolvedValueOnce({ data: 'req-1', error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'deadlock' } });
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [
          { productKey: CANON, quantity: 12 },
          { productKey: CANON2, quantity: 6 },
        ],
      }) as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { requested: number; skipped: { productKey: string; reason: string }[] };
    };
    expect(body.data.requested).toBe(1);
    expect(body.data.skipped).toEqual([{ productKey: CANON2, reason: 'could not be requested' }]);
  });

  it('500s (a real incident, not a business 422) when EVERY line fails on a fault', async () => {
    seed({});
    H.rpc.mockReset();
    H.rpc.mockResolvedValue({ data: null, error: { message: 'rpc is down' } });
    const res = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: CANON, quantity: 4 }] }) as never,
    );
    expect(res.status).toBe(500);
    expect(H.audit).not.toHaveBeenCalled();
  });

  it('reports noteSaved:false when the note write fails, without failing the request', async () => {
    seed({});
    H.queues.stock_requests = [{ data: null, error: { message: 'update blocked' } }];
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [{ productKey: CANON, quantity: 4 }],
        note: 'Urgent',
      }) as never,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { requested: number; noteSaved: boolean } };
    expect(body.data.requested).toBe(1);
    expect(body.data.noteSaved).toBe(false);
  });

  it('422s a malformed body (bad uuid, empty basket) before touching the DB', async () => {
    const badUuid = await POST(
      post({ fromLocationId: LOC, items: [{ productKey: 'not-a-uuid', quantity: 1 }] }) as never,
    );
    expect(badUuid.status).toBe(422);
    const emptyBasket = await POST(post({ fromLocationId: LOC, items: [] }) as never);
    expect(emptyBasket.status).toBe(422);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  // ── PM-366: freeform / non-catalog lines ────────────────────────────────────
  it('creates a freeform request on the building scannable room, with a null canonical id', async () => {
    seed({});
    H.queues.rooms = [{ data: { id: 'room-9' }, error: null }];
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [{ productName: 'Elbow crutches', quantity: 2 }],
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(H.rpc).toHaveBeenCalledWith('room_qr_request_stock', {
      p_org: 'org-A',
      p_room_id: 'room-9',
      p_canonical_item_id: null,
      p_display_name: 'Elbow crutches',
      p_qty: 2,
      p_submitter: 'Manager Sam',
    });
    const body = (await res.json()) as { data: { requested: number } };
    expect(body.data.requested).toBe(1);
  });

  it('lands a catalog line and a freeform line together in one basket', async () => {
    seed({}); // catalog shelf resolves for the first line
    H.queues.rooms = [{ data: { id: 'room-9' }, error: null }];
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [
          { productKey: CANON, productName: 'Nitrile gloves (M)', quantity: 12 },
          { productName: 'Elbow crutches', quantity: 2 },
        ],
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(H.rpc).toHaveBeenCalledTimes(2);
    expect(H.rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({ p_canonical_item_id: CANON, p_room_id: 'room-1' }),
    );
    expect(H.rpc).toHaveBeenCalledWith(
      'room_qr_request_stock',
      expect.objectContaining({ p_canonical_item_id: null, p_room_id: 'room-9' }),
    );
    const body = (await res.json()) as { data: { requested: number } };
    expect(body.data.requested).toBe(2);
  });

  it('skips a freeform line (and 422s an all-skipped basket) when the building has no scannable room', async () => {
    seed({});
    H.queues.rooms = [{ data: null, error: null }]; // no qr_enabled room in the building
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [{ productName: 'Elbow crutches', quantity: 2 }],
      }) as never,
    );
    expect(res.status).toBe(422); // nothing could be requested
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('500s (not 422) when the scannable-room lookup itself faults', async () => {
    seed({});
    H.queues.rooms = [{ data: null, error: { message: 'db down' } }];
    const res = await POST(
      post({
        fromLocationId: LOC,
        items: [{ productName: 'Elbow crutches', quantity: 2 }],
      }) as never,
    );
    expect(res.status).toBe(500);
    expect(H.rpc).not.toHaveBeenCalled();
  });

  it('422s a line carrying neither a catalog product nor a name (schema refine)', async () => {
    const res = await POST(post({ fromLocationId: LOC, items: [{ quantity: 1 }] }) as never);
    expect(res.status).toBe(422);
    expect(H.rpc).not.toHaveBeenCalled();
  });
});
