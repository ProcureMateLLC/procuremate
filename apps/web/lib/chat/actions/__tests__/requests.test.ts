import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  approveRequest,
  buyInsteadOfRequest,
  createRequest,
  denyRequest,
  listOpenRequestsRead,
  markRequestSent,
} from '../requests';
import type { ActionContext } from '../index';
import type { OpenRequest } from '@/lib/requests/open-list-load';
import type { HubRunRequestLine } from '@/lib/requests/hub-run';
import type * as CreateCommandModule from '@/lib/requests/create-command';
import type * as HubRunLoadModule from '@/lib/requests/hub-run-load';
import type * as ComposeLoadModule from '@/lib/requests/compose-load';

vi.mock('@/lib/requests/open-list-load', () => ({ loadOpenRequests: vi.fn() }));
// Only the two reads are stubbed: the hub run (the verdict the Requests page
// and the handheld render) and the compose sheet's catalog.
vi.mock('@/lib/requests/hub-run-load', async (importOriginal) => ({
  ...(await importOriginal<typeof HubRunLoadModule>()),
  loadHubRun: vi.fn(),
}));
vi.mock('@/lib/requests/compose-load', async (importOriginal) => ({
  ...(await importOriginal<typeof ComposeLoadModule>()),
  loadRequestCatalog: vi.fn(),
}));
vi.mock('@/lib/requests/commands', () => ({
  approveRequests: vi.fn(),
  buyInsteadOfRequest: vi.fn(),
  denyRequest: vi.fn(),
  sendRequests: vi.fn(),
}));
// The real schema + error class, with only the writer stubbed: the action's
// payload schema IS the route's body schema, so the test exercises the real one.
vi.mock('@/lib/requests/create-command', async (importOriginal) => ({
  ...(await importOriginal<typeof CreateCommandModule>()),
  createRequests: vi.fn(),
}));
vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: vi.fn() }));
// The logger pulls in Sentry, whose cold import can outrun the first test's budget.
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import { loadOpenRequests } from '@/lib/requests/open-list-load';
import {
  approveRequests,
  buyInsteadOfRequest as buyInsteadCommand,
  denyRequest as denyCommand,
  sendRequests,
} from '@/lib/requests/commands';
import { createRequests, RequestCreateError } from '@/lib/requests/create-command';
import { loadHubRun } from '@/lib/requests/hub-run-load';
import { loadRequestCatalog } from '@/lib/requests/compose-load';
import { listBuildings } from '@/lib/locations/building-reads';

const REQ = '11111111-1111-4111-8111-111111111111';
const PROD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HARBOR = '22222222-2222-4222-8222-222222222222';
const NORTH = '33333333-3333-4333-8333-333333333333';

const session = {
  userId: 'u-1',
  email: 'alex@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'staff',
} as ActionContext['session'];

const OPEN: OpenRequest = {
  id: REQ,
  itemName: 'Nitrile Gloves',
  quantity: 4,
  canonicalItemId: PROD,
  requestedBy: 'Alex Stone',
  roomName: 'Pantry',
  buildingName: 'Harbor',
  status: 'requested',
  createdAt: '2026-09-10T12:00:00.000Z',
};

const ROWS = [
  { label: 'Item', value: 'Nitrile Gloves' },
  { label: 'Quantity', value: '4' },
  { label: 'Requested by', value: 'Alex Stone' },
  { label: 'Room', value: 'Pantry · Harbor' },
];

const building = (id: string, name: string) => ({
  id,
  name,
  address: null,
  sortOrder: 0,
  roomCount: 1,
});

/**
 * A context whose client answers the three single-row reads the actions make —
 * `users.home_location_id` for the viewer, `organizations.hub_location_id` for
 * the hub, `locations.name` for a receipt — recording the filters each applied.
 */
function ctxWith(
  opts: { home?: string | null; hub?: string | null; buildingName?: string | null } = {},
) {
  const filters: [string, string, unknown[]][] = [];
  const sb = {
    from: vi.fn((table: string) => {
      const row =
        table === 'users'
          ? { home_location_id: opts.home ?? null }
          : table === 'organizations'
            ? { hub_location_id: opts.hub ?? null }
            : opts.buildingName === null
              ? null
              : { name: opts.buildingName ?? 'Harbor' };
      const chain: Record<string, unknown> = {
        maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }),
      };
      for (const fn of ['select', 'eq'] as const) {
        chain[fn] = vi.fn((...args: unknown[]) => {
          filters.push([table, fn, args]);
          return chain;
        });
      }
      return chain;
    }),
    rpc: vi.fn(),
  };
  return { ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext, sb, filters };
}

function open(...requests: OpenRequest[]) {
  vi.mocked(loadOpenRequests).mockResolvedValue({ requests });
}

/** The hub run's verdict on each waiting ask, as buildHubRun would give it. */
function hub(...lines: { requestId: string; hubAvailable: number; approvable: boolean }[]) {
  vi.mocked(loadHubRun).mockResolvedValue({
    hubRoomId: 'hub-room',
    groups: [
      {
        key: HARBOR,
        label: 'Harbor',
        lines: lines.map(({ requestId, hubAvailable, approvable }): HubRunRequestLine => ({
          source: 'request',
          requestId,
          productKey: PROD,
          productName: 'Nitrile Gloves',
          toRoomId: 'room-1',
          toRoomName: 'Pantry',
          quantity: approvable ? 4 : 0,
          fromItemId: approvable ? 'hub-item' : null,
          requestedQuantity: 4,
          hubAvailable,
          shortfall: Math.max(0, 4 - hubAvailable),
          approvable,
          requestedBy: 'Alex Stone',
          requestedAt: OPEN.createdAt,
        })),
        waiting: lines.length,
        approvableCount: lines.filter((l) => l.approvable).length,
        oldestRequestedAt: OPEN.createdAt,
      },
    ],
  });
}

/** The narrowed proposal, so assertions can reach into the envelope. */
function envelope(r: Awaited<ReturnType<typeof approveRequest.build>>) {
  if (r.kind !== 'write' || r.proposal.tool !== 'action') throw new Error('not an action');
  return r.proposal;
}

beforeEach(() => {
  vi.clearAllMocks();
  open(OPEN);
  hub({ requestId: REQ, hubAvailable: 10, approvable: true });
  vi.mocked(loadRequestCatalog).mockResolvedValue([
    { productKey: PROD, productName: 'Nitrile Gloves', suggested: null },
  ]);
  vi.mocked(listBuildings).mockResolvedValue([building(HARBOR, 'Harbor')]);
});

describe('listOpenRequestsRead', () => {
  it("reads the inbox narrowed to the viewer's home building and counts what it returns", async () => {
    const { ctx, sb, filters } = ctxWith({ home: HARBOR });
    open(OPEN, { ...OPEN, id: 'r2', status: 'approved' });
    await expect(listOpenRequestsRead.run(ctx, {})).resolves.toEqual({
      data: {
        requests: [
          { ...OPEN, hubAvailable: 10, approvable: true },
          { ...OPEN, id: 'r2', status: 'approved' },
        ],
      },
      resultCount: 2,
    });
    expect(loadOpenRequests).toHaveBeenCalledWith(
      sb,
      'org-1',
      { userId: 'u-1', homeLocationId: HARBOR },
      undefined,
    );
    // The viewer read is the caller's own row, scoped to their org.
    expect(sb.from).toHaveBeenCalledWith('users');
    expect(filters).toContainEqual(['users', 'eq', ['id', 'u-1']]);
    expect(filters).toContainEqual(['users', 'eq', ['organization_id', 'org-1']]);
  });

  // The status is the read's, not a filter over its capped result: the oldest
  // approved asks in a busy org would otherwise fall off before the filter ran.
  it('hands the status to the read when asked', async () => {
    const { ctx, sb } = ctxWith({ home: HARBOR });
    open({ ...OPEN, id: 'r2', status: 'approved' });
    await expect(listOpenRequestsRead.run(ctx, { status: 'approved' })).resolves.toEqual({
      data: { requests: [{ ...OPEN, id: 'r2', status: 'approved' }] },
      resultCount: 1,
    });
    expect(loadOpenRequests).toHaveBeenCalledWith(
      sb,
      'org-1',
      { userId: 'u-1', homeLocationId: HARBOR },
      'approved',
    );
    // Nothing waiting on a decision, so the hub run is not read at all.
    expect(loadHubRun).not.toHaveBeenCalled();
  });

  // The Requests page and the handheld offer Approve only on a line the hub
  // run marks approvable; the model sees the same verdict before it picks.
  it('tells each waiting ask whether the hub can cover it, from the hub run the Requests page renders', async () => {
    const { ctx, sb } = ctxWith({ home: HARBOR });
    const short = { ...OPEN, id: 'r-short' };
    const freeform = { ...OPEN, id: 'r-new', itemName: 'Birthday candles', canonicalItemId: null };
    open(OPEN, short, freeform);
    hub(
      { requestId: REQ, hubAvailable: 10, approvable: true },
      { requestId: 'r-short', hubAvailable: 1, approvable: false },
      { requestId: 'r-new', hubAvailable: 0, approvable: false },
    );
    await expect(listOpenRequestsRead.run(ctx, { status: 'requested' })).resolves.toEqual({
      data: {
        requests: [
          { ...OPEN, hubAvailable: 10, approvable: true },
          { ...short, hubAvailable: 1, approvable: false },
          { ...freeform, hubAvailable: 0, approvable: false },
        ],
      },
      resultCount: 3,
    });
    expect(loadHubRun).toHaveBeenCalledWith(sb, 'org-1', { userId: 'u-1', homeLocationId: HARBOR });
  });

  it('leaves a viewer with no home building on the whole org', async () => {
    const { ctx, sb } = ctxWith({ home: null });
    await listOpenRequestsRead.run(ctx, {});
    expect(loadOpenRequests).toHaveBeenCalledWith(
      sb,
      'org-1',
      { userId: 'u-1', homeLocationId: null },
      undefined,
    );
  });

  it('accepts only an open status', () => {
    const schema = listOpenRequestsRead.tool.inputSchema;
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ status: 'in_transit' }).success).toBe(true);
    expect(schema.safeParse({ status: 'received' }).success).toBe(false);
  });
});

describe('createRequest.build', () => {
  it('stages one row per item plus the note, for the building named (case-insensitively)', async () => {
    const { ctx, sb } = ctxWith({ home: null });
    vi.mocked(listBuildings).mockResolvedValueOnce([
      building(HARBOR, 'Harbor'),
      building(NORTH, 'North Wing'),
    ]);
    const r = await createRequest.build(ctx, {
      items: [
        { name: 'nitrile GLOVES', quantity: 4 },
        { name: 'Birthday candles', quantity: 2 },
      ],
      building: 'north wing',
      note: 'Before Friday',
    });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.create',
        display: {
          title: 'Request 2 items for North Wing',
          rows: [
            { label: 'Nitrile Gloves', value: '4' },
            { label: 'Birthday candles', value: '2 · New item' },
            { label: 'Note', value: 'Before Friday' },
          ],
          consequence: 'The hub is notified and decides.',
        },
        payload: {
          fromLocationId: NORTH,
          items: [
            { productKey: PROD, productName: 'Nitrile Gloves', quantity: 4 },
            { productName: 'Birthday candles', quantity: 2 },
          ],
          note: 'Before Friday',
        },
      },
    });
    expect(listBuildings).toHaveBeenCalledWith(sb, 'org-1');
    // The compose sheet's own catalog, so a name resolves as it does there.
    expect(loadRequestCatalog).toHaveBeenCalledWith(sb, 'org-1');
  });

  // The compose sheet offers a new item only when no catalog name matches
  // exactly; a name that is merely part of one is not that product.
  it('asks for a name that only partly matches a catalog product as a new item', async () => {
    const { ctx } = ctxWith();
    const p = envelope(
      await createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 3 }] }),
    );
    expect(p.display.rows).toEqual([{ label: 'Gloves', value: '3 · New item' }]);
    expect(p.payload).toEqual({
      fromLocationId: HARBOR,
      items: [{ productName: 'Gloves', quantity: 3 }],
    });
  });

  it('refuses, rather than guesses, a name two catalog products share', async () => {
    const { ctx } = ctxWith();
    vi.mocked(loadRequestCatalog).mockResolvedValueOnce([
      { productKey: PROD, productName: 'Nitrile Gloves', suggested: null },
      {
        productKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        productName: 'nitrile gloves',
        suggested: null,
      },
    ]);
    await expect(
      createRequest.build(ctx, { items: [{ name: 'Nitrile Gloves', quantity: 3 }] }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'more than one catalog product is named "Nitrile Gloves" — pick the right one on the Requests page, or merge the duplicates first',
    });
  });

  // createRequests refuses both of these before any write (403 / 422); the
  // pre-check hands the model the reason instead of staging a doomed card.
  it("refuses, at build, a building that is not the caller's own — naming theirs", async () => {
    const { ctx } = ctxWith({ home: HARBOR });
    vi.mocked(listBuildings).mockResolvedValueOnce([
      building(HARBOR, 'Harbor'),
      building(NORTH, 'North Wing'),
    ]);
    await expect(
      createRequest.build(ctx, {
        items: [{ name: 'Gloves', quantity: 4 }],
        building: 'North Wing',
      }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'you can only request for your own building, Harbor',
    });
  });

  it('refuses, at build, an ask on behalf of the hub', async () => {
    const { ctx, sb, filters } = ctxWith({ home: null, hub: HARBOR });
    await expect(
      createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 4 }] }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Harbor is the hub — it fulfils requests, it does not ask for stock',
    });
    // The hub is read from the caller's own org row.
    expect(sb.from).toHaveBeenCalledWith('organizations');
    expect(filters).toContainEqual(['organizations', 'eq', ['id', 'org-1']]);
  });

  it("defaults to the caller's home building, singular title, no note", async () => {
    const { ctx } = ctxWith({ home: NORTH });
    vi.mocked(listBuildings).mockResolvedValueOnce([
      building(HARBOR, 'Harbor'),
      building(NORTH, 'North Wing'),
    ]);
    const p = envelope(
      await createRequest.build(ctx, { items: [{ name: 'Nitrile Gloves', quantity: 1 }] }),
    );
    expect(p.display).toEqual({
      title: 'Request 1 item for North Wing',
      rows: [{ label: 'Nitrile Gloves', value: '1' }],
      consequence: 'The hub is notified and decides.',
    });
    expect(p.payload).toEqual({
      fromLocationId: NORTH,
      items: [{ productKey: PROD, productName: 'Nitrile Gloves', quantity: 1 }],
    });
  });

  it('falls back to the only building when the caller has no home building', async () => {
    const { ctx } = ctxWith({ home: null });
    const p = envelope(
      await createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 1 }] }),
    );
    expect(p.display.title).toBe('Request 1 item for Harbor');
    expect(p.payload).toMatchObject({ fromLocationId: HARBOR });
  });

  it('asks which building when none is named and several qualify', async () => {
    const { ctx } = ctxWith({ home: null });
    vi.mocked(listBuildings).mockResolvedValueOnce([
      building(HARBOR, 'Harbor'),
      building(NORTH, 'North Wing'),
    ]);
    await expect(
      createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 1 }] }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'which building is this for? The buildings are: Harbor, North Wing',
    });
  });

  it('names the buildings when the one asked for does not exist', async () => {
    const { ctx } = ctxWith();
    await expect(
      createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 1 }], building: 'Annex' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'no building named "Annex" — the buildings are: Harbor',
    });
  });

  it('says so when the org has no buildings at all', async () => {
    const { ctx } = ctxWith();
    vi.mocked(listBuildings).mockResolvedValueOnce([]);
    await expect(
      createRequest.build(ctx, { items: [{ name: 'Gloves', quantity: 1 }] }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'there are no buildings yet — add one first',
    });
  });

  // The route's body schema refuses a repeated line; surfacing that at build
  // gives the model the reason instead of a "no longer matches" at confirm.
  it('refuses duplicate item names at build with the reason', async () => {
    const { ctx } = ctxWith();
    await expect(
      createRequest.build(ctx, {
        items: [
          { name: 'Gloves', quantity: 1 },
          { name: 'gloves', quantity: 2 },
        ],
      }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'items.1: duplicate request line',
    });
    // Two spellings of one catalog product are the same line too.
    await expect(
      createRequest.build(ctx, {
        items: [
          { name: 'Nitrile Gloves', quantity: 1 },
          { name: 'nitrile gloves', quantity: 2 },
        ],
      }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'items.1: duplicate request line',
    });
  });

  it('requires at least one named item with a whole positive quantity', () => {
    const schema = createRequest.tool.inputSchema;
    expect(schema.safeParse({ items: [] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ name: '  ', quantity: 1 }] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ name: 'Gloves', quantity: 0 }] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ name: 'Gloves', quantity: 1.5 }] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ name: ' Gloves ', quantity: 3 }] })).toMatchObject({
      success: true,
      data: { items: [{ name: 'Gloves', quantity: 3 }] },
    });
  });
});

describe('createRequest.confirm', () => {
  const payload = {
    fromLocationId: HARBOR,
    items: [
      { productName: 'Gloves', quantity: 4 },
      { productName: 'Gauze', quantity: 2 },
    ],
  };

  it('asks through the same command POST /api/requests calls and names the building on the receipt', async () => {
    const { ctx, sb, filters } = ctxWith({ buildingName: 'Harbor' });
    vi.mocked(createRequests).mockResolvedValueOnce({ requested: 2, skipped: [] });
    await expect(createRequest.confirm(ctx, payload)).resolves.toBe(
      '✓ Requested 2 items for Harbor.',
    );
    expect(createRequests).toHaveBeenCalledWith(session, payload);
    // The name read is scoped to the caller's org, not just the id.
    expect(sb.from).toHaveBeenCalledWith('locations');
    expect(filters).toContainEqual(['locations', 'eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['locations', 'eq', ['id', HARBOR]]);
  });

  it('lists what the hub could not take, with each reason', async () => {
    const { ctx } = ctxWith();
    vi.mocked(createRequests).mockResolvedValueOnce({
      requested: 1,
      skipped: [
        { productKey: null, productName: 'Gauze', reason: 'no scannable room in this building' },
        { productKey: PROD, reason: 'not stocked in a scannable room here' },
      ],
    });
    await expect(createRequest.confirm(ctx, payload)).resolves.toBe(
      '✓ Requested 1 item for Harbor. Skipped: Gauze (no scannable room in this building), an item (not stocked in a scannable room here).',
    );
  });

  it("relays the route's refusal sentence rather than a bare category", async () => {
    const { ctx } = ctxWith();
    vi.mocked(createRequests).mockRejectedValueOnce(
      new RequestCreateError('You can only request for your own building', 403, 'forbidden'),
    );
    await expect(createRequest.confirm(ctx, payload)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'You can only request for your own building',
    });
  });

  it('leaves a raw failure untouched, to collapse to a category', async () => {
    const { ctx } = ctxWith();
    const raw = new Error('connection reset');
    vi.mocked(createRequests).mockRejectedValueOnce(raw);
    await expect(createRequest.confirm(ctx, payload)).rejects.toBe(raw);
  });

  it('refuses before writing when the building is not in this org', async () => {
    const { ctx } = ctxWith({ buildingName: null });
    await expect(createRequest.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'not found',
    });
    expect(createRequests).not.toHaveBeenCalled();
  });

  it('re-validates the stored payload with the route body schema', () => {
    const schema = createRequest.payloadSchema;
    expect(schema.safeParse(payload).success).toBe(true);
    expect(
      schema.safeParse({
        ...payload,
        items: [...payload.items, { productName: 'gloves', quantity: 1 }],
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ ...payload, extra: true }).success).toBe(false);
  });
});

describe('approveRequest', () => {
  it('stages the card from the grounded request, with what approving does not do', async () => {
    const { ctx, sb } = ctxWith({ home: HARBOR });
    const r = await approveRequest.build(ctx, { requestId: REQ });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.approve',
        display: {
          title: 'Approve Nitrile Gloves × 4 for Pantry',
          rows: ROWS,
          consequence: 'No stock moves yet — counts settle when the asker confirms arrival.',
        },
        payload: { requestId: REQ },
      },
    });
    // Grounded through the viewer's own inbox, like the Requests page.
    expect(loadOpenRequests).toHaveBeenCalledWith(sb, 'org-1', {
      userId: 'u-1',
      homeLocationId: HARBOR,
    });
    // And judged by the same hub run that page renders its Approve button from.
    expect(loadHubRun).toHaveBeenCalledWith(sb, 'org-1', { userId: 'u-1', homeLocationId: HARBOR });
  });

  // Cover it or buy it; never part-fill. The Requests page and the handheld
  // show no Approve on these, so Argus does not stage one either.
  it('refuses, at build, an ask the hub cannot cover in full — steering to buy instead', async () => {
    const { ctx } = ctxWith();
    hub({ requestId: REQ, hubAvailable: 1, approvable: false });
    await expect(approveRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        "the hub has 1 of the 4 Nitrile Gloves asked for, and an ask it can't cover in full can't be approved — use buy-instead-of-request instead",
    });
  });

  it('refuses, at build, a new item the hub does not stock — steering to deny', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, canonicalItemId: null, itemName: 'Birthday candles' });
    hub({ requestId: REQ, hubAvailable: 0, approvable: false });
    await expect(approveRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        "Birthday candles is a new item the hub doesn't stock, so there is nothing to approve and send — deny the request with a reason instead",
    });
  });

  it('refuses before writing when the hub can no longer cover the ask', async () => {
    const { ctx } = ctxWith();
    hub({ requestId: REQ, hubAvailable: 2, approvable: false });
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        "the hub has 2 of the 4 Nitrile Gloves asked for, and an ask it can't cover in full can't be approved — use buy-instead-of-request instead",
    });
    expect(approveRequests).not.toHaveBeenCalled();
  });

  // Decided since the card was staged, the ask has left the hub run; it must
  // say so rather than read as an ask the hub can't cover.
  it('refuses a card whose ask was approved since, in plain words', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, status: 'approved' });
    hub();
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail: "that request is already approved and can't be approved again",
    });
    expect(approveRequests).not.toHaveBeenCalled();
  });

  it('refuses an id that is not an open request, pointing at the read', async () => {
    const { ctx } = ctxWith();
    open();
    await expect(approveRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'not found',
      detail: 'that request is not open — list-open-requests shows the ones that are',
    });
  });

  it('refuses, in plain words, a request that is past deciding', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, status: 'approved' });
    await expect(approveRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail: "that request is already approved and can't be approved again",
    });
    open({ ...OPEN, status: 'in_transit' });
    await expect(approveRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      detail: "that request is already on its way and can't be approved again",
    });
  });

  it('approves through the same command POST /api/requests/approve calls', async () => {
    const { ctx, sb } = ctxWith();
    vi.mocked(approveRequests).mockResolvedValueOnce({ requested: 1, applied: 1, failed: 0 });
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).resolves.toBe(
      '✓ Approved Nitrile Gloves × 4 for Pantry.',
    );
    expect(approveRequests).toHaveBeenCalledWith(sb, session, [REQ]);
  });

  // The command throws the RPC's refusal as its message (RequestDecisionError);
  // the mapping keys on the prefix, not the class, so a plain Error stands in.
  it("relays the RPC's refusal as its sentence, stripped of the prefix", async () => {
    const { ctx } = ctxWith();
    vi.mocked(approveRequests).mockRejectedValueOnce(
      new Error('invalid: request is not open (approved)'),
    );
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'request is not open (approved)',
    });
    vi.mocked(approveRequests).mockRejectedValueOnce(
      new Error('forbidden: request is for another building'),
    );
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'request is for another building',
    });
  });

  // The RPC's `not found: request` is a bare noun — it would read "Request." on
  // the receipt — and it means the row left the inbox between the re-read and
  // the lock, so it gets the grounding sentence.
  it("gives the RPC's not-found the grounding sentence rather than a bare noun", async () => {
    const { ctx } = ctxWith();
    vi.mocked(approveRequests).mockRejectedValueOnce(new Error('not found: request'));
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'not found',
      detail: 'that request is not open — list-open-requests shows the ones that are',
    });
  });

  it('leaves a raw failure untouched, to collapse to a category', async () => {
    const { ctx } = ctxWith();
    const raw = new Error('connection reset');
    vi.mocked(approveRequests).mockRejectedValueOnce(raw);
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toBe(raw);
  });

  it('refuses before writing when the request is no longer open', async () => {
    const { ctx } = ctxWith();
    open();
    await expect(approveRequest.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'not found',
    });
    expect(approveRequests).not.toHaveBeenCalled();
  });
});

describe('denyRequest', () => {
  it('stages the card with the reason the asker will read', async () => {
    const { ctx } = ctxWith();
    const p = envelope(await denyRequest.build(ctx, { requestId: REQ, reason: 'Out of stock' }));
    expect(p).toEqual({
      tool: 'action',
      kind: 'request.deny',
      display: {
        title: 'Deny Nitrile Gloves × 4 for Pantry',
        rows: [...ROWS, { label: 'Reason', value: 'Out of stock' }],
        consequence: 'The asker is told, with the reason.',
      },
      payload: { requestId: REQ, reason: 'Out of stock' },
    });
  });

  it('refuses a request that is no longer waiting for a decision', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, status: 'in_transit' });
    await expect(
      denyRequest.build(ctx, { requestId: REQ, reason: 'Out of stock' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: "that request is already on its way and can't be denied",
    });
  });

  it('requires a reason, trimmed, as the deny route does', () => {
    const schema = denyRequest.tool.inputSchema;
    expect(schema.safeParse({ requestId: REQ }).success).toBe(false);
    expect(schema.safeParse({ requestId: REQ, reason: '   ' }).success).toBe(false);
    expect(schema.safeParse({ requestId: REQ, reason: ' No ' })).toMatchObject({
      success: true,
      data: { requestId: REQ, reason: 'No' },
    });
  });

  it('denies through the same command POST /api/requests/deny calls', async () => {
    const { ctx, sb } = ctxWith();
    vi.mocked(denyCommand).mockResolvedValueOnce({ denied: true });
    await expect(
      denyRequest.confirm(ctx, { requestId: REQ, reason: 'Out of stock' }),
    ).resolves.toBe('✓ Denied Nitrile Gloves × 4.');
    expect(denyCommand).toHaveBeenCalledWith(sb, session, {
      requestId: REQ,
      reason: 'Out of stock',
    });
  });

  it("relays the RPC's refusal as its sentence", async () => {
    const { ctx } = ctxWith();
    vi.mocked(denyCommand).mockRejectedValueOnce(
      new Error('invalid: request is not open (denied)'),
    );
    await expect(
      denyRequest.confirm(ctx, { requestId: REQ, reason: 'Out of stock' }),
    ).rejects.toMatchObject({ category: 'invalid input', detail: 'request is not open (denied)' });
  });
});

describe('markRequestSent', () => {
  it('stages the card for an approved request', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, status: 'approved' });
    const p = envelope(await markRequestSent.build(ctx, { requestId: REQ }));
    expect(p).toEqual({
      tool: 'action',
      kind: 'request.mark-sent',
      display: {
        title: 'Mark Nitrile Gloves × 4 sent to Pantry',
        rows: ROWS,
        consequence: 'No stock moves yet — counts settle when the asker confirms arrival.',
      },
      payload: { requestId: REQ },
    });
  });

  it('tells the model to approve first, and refuses one already on its way', async () => {
    const { ctx } = ctxWith();
    await expect(markRequestSent.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        "that request is still waiting for a decision and can't be marked sent until it is approved",
    });
    open({ ...OPEN, status: 'in_transit' });
    await expect(markRequestSent.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      detail: "that request is already on its way and can't be marked sent",
    });
  });

  it('marks sent through the same command POST /api/requests/mark-sent calls', async () => {
    const { ctx, sb } = ctxWith();
    open({ ...OPEN, status: 'approved' });
    vi.mocked(sendRequests).mockResolvedValueOnce({ requested: 1, applied: 1, failed: 0 });
    await expect(markRequestSent.confirm(ctx, { requestId: REQ })).resolves.toBe(
      '✓ Marked Nitrile Gloves × 4 as sent to Pantry.',
    );
    expect(sendRequests).toHaveBeenCalledWith(sb, session, [REQ]);
  });

  it("relays the RPC's refusal as its sentence", async () => {
    const { ctx } = ctxWith();
    vi.mocked(sendRequests).mockRejectedValueOnce(
      new Error('invalid: request is not approved (requested)'),
    );
    await expect(markRequestSent.confirm(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'request is not approved (requested)',
    });
  });
});

describe('buyInsteadOfRequest', () => {
  it('stages the card carrying the catalog item and quantity the route records', async () => {
    const { ctx } = ctxWith();
    const p = envelope(await buyInsteadOfRequest.build(ctx, { requestId: REQ }));
    expect(p).toEqual({
      tool: 'action',
      kind: 'request.buy-instead',
      display: {
        title: 'Buy Nitrile Gloves × 4 instead',
        rows: ROWS,
        consequence: 'Denies the request; the buy shows up on the Buy board instead.',
      },
      payload: { requestId: REQ, canonicalItemId: PROD, quantity: 4 },
    });
  });

  it('explains that a freeform ask cannot be bought', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, canonicalItemId: null, itemName: 'Birthday candles' });
    await expect(buyInsteadOfRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'Birthday candles is not a catalog item, so there is nothing to put on the Buy board — deny the request with a reason instead',
    });
  });

  it('refuses a request that is past deciding', async () => {
    const { ctx } = ctxWith();
    open({ ...OPEN, status: 'approved' });
    await expect(buyInsteadOfRequest.build(ctx, { requestId: REQ })).rejects.toMatchObject({
      detail: "that request is already approved and can't be bought instead",
    });
  });

  it("hands the route's own command the catalog item and quantity, then reads the receipt", async () => {
    const { ctx, sb } = ctxWith();
    vi.mocked(buyInsteadCommand).mockResolvedValueOnce({ buyInstead: true });
    await expect(
      buyInsteadOfRequest.confirm(ctx, { requestId: REQ, canonicalItemId: PROD, quantity: 4 }),
    ).resolves.toBe('✓ Marked Nitrile Gloves × 4 to buy instead.');
    // The denial reason and the audit metadata are the command's (shared with
    // POST /api/requests/buy-instead), so the action only forwards the payload.
    expect(buyInsteadCommand).toHaveBeenCalledWith(sb, session, {
      requestId: REQ,
      canonicalItemId: PROD,
      quantity: 4,
    });
    expect(denyCommand).not.toHaveBeenCalled();
  });

  it("relays the RPC's refusal as its sentence", async () => {
    const { ctx } = ctxWith();
    vi.mocked(buyInsteadCommand).mockRejectedValueOnce(
      new Error('invalid: request is not open (denied)'),
    );
    await expect(
      buyInsteadOfRequest.confirm(ctx, { requestId: REQ, canonicalItemId: PROD, quantity: 4 }),
    ).rejects.toMatchObject({ category: 'invalid input', detail: 'request is not open (denied)' });
  });

  it('re-validates the stored payload: a catalog id and a whole positive quantity', () => {
    const schema = buyInsteadOfRequest.payloadSchema;
    expect(schema.safeParse({ requestId: REQ, canonicalItemId: PROD, quantity: 4 }).success).toBe(
      true,
    );
    expect(schema.safeParse({ requestId: REQ, quantity: 4 }).success).toBe(false);
    expect(schema.safeParse({ requestId: REQ, canonicalItemId: PROD, quantity: 0 }).success).toBe(
      false,
    );
  });
});

describe('tool declarations', () => {
  // The request routes have no role gate — staff decide by design, the RPC
  // scopes by home building — so the tools declare none either.
  it('carry no admin gate and no capability key', () => {
    for (const def of [
      createRequest,
      approveRequest,
      denyRequest,
      markRequestSent,
      buyInsteadOfRequest,
    ]) {
      expect(def.tool.adminOnly).toBeUndefined();
      expect(def.tool.capability).toBeUndefined();
      expect(def.tool.description.length).toBeGreaterThan(20);
    }
    expect(listOpenRequestsRead.tool.adminOnly).toBeUndefined();
  });

  it('point every write at the read that grounds it', () => {
    for (const def of [approveRequest, denyRequest, markRequestSent, buyInsteadOfRequest]) {
      expect(def.tool.description).toContain('list-open-requests');
    }
    expect(createRequest.tool.description).toContain('list-buildings');
  });
});
