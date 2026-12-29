import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasCapability: vi.fn(),
  resolveOrCreateCanonical: vi.fn(),
  readUndecidedInRooms: vi.fn(),
}));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/inventory/reads', () => ({ readUndecidedInRooms: mocks.readUndecidedInRooms }));
vi.mock('@/lib/inventory/resolve-canonical', () => ({
  resolveOrCreateCanonical: mocks.resolveOrCreateCanonical,
}));

import {
  ADD_NOT_AVAILABLE_MESSAGE,
  COUNT_UNCHECKED_MESSAGE,
  AddToRoomError,
  addReadingToRoom,
} from '../add-to-room-command';
import { ReviewDecisionError } from '../decide';

const RESULT = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const CANONICAL = '33333333-3333-4333-8333-333333333333';
const ITEM = '44444444-4444-4444-8444-444444444444';
const EXISTING = '55555555-5555-4555-8555-555555555555';
const USER = 'user-1';

const WAITING = {
  status: 'needs_review',
  reviewed_by: null,
  source_room_id: ROOM,
  captured_at: '2026-10-12T10:00:00.000Z',
  created_at: '2026-10-12T10:00:03.000Z',
  pending_deltas: [{ source_index: 0, class_name: 'Listerine Cool Mint', quantity: -1 }],
  summary: {
    contract: 'semantic-v1',
    review_reason: 'semantic_policy_not_accepted',
    quantity_evidence: {
      kind: 'individual',
      packages_moved: 1,
      units_per_package: 1,
      label_text: '',
      before: null,
      after: null,
    },
    semantic: { product: { name: 'Cool Mint', brand: 'Listerine', package_type: 'bottle' } },
  },
};

type Row = Record<string, unknown> | null;

/**
 * A session client: each table answers `select … eq … maybeSingle()` from a
 * queue (or a fixed row), and `rpc` is recorded. Shaped like `decide.test.ts`'s.
 */
function client(
  tables: Record<string, Row | Row[]>,
  rpcResult: unknown = { data: ITEM, error: null },
  recentError: { message: string } | null = null,
) {
  const queues = new Map(
    Object.entries(tables).map(([table, rows]) => [table, Array.isArray(rows) ? [...rows] : rows]),
  );
  const filters: [string, string, unknown][] = [];
  const from = vi.fn((table: string) => {
    const node = {
      select: () => node,
      eq: (column: string, value: unknown) => {
        filters.push([table, column, value]);
        return node;
      },
      is: (column: string, value: unknown) => {
        filters.push([table, column, value]);
        return node;
      },
      gt: (column: string, value: unknown) => {
        filters.push([table, column, value]);
        return node;
      },
      order: () => node,
      limit: (value: number) => {
        filters.push([table, 'limit', value]);
        const entry = queues.get(table);
        return Promise.resolve({
          data: Array.isArray(entry) ? entry : entry ? [entry] : [],
          error: recentError,
        });
      },
      maybeSingle: () => {
        const entry = queues.get(table);
        const row = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
        return Promise.resolve({ data: row ?? null, error: null });
      },
    };
    return node;
  });
  const rpc = vi.fn(() => Promise.resolve(rpcResult));
  return { from, rpc, filters };
}

const service = { from: vi.fn(), rpc: vi.fn() };

function input(overrides: Partial<Parameters<typeof addReadingToRoom>[2]> = {}) {
  return {
    organizationId: 'org-1',
    vertical: 'nursing_home',
    userId: USER,
    resultId: RESULT,
    displayName: 'Listerine Cool Mint',
    quantityOnShelf: 4,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasCapability.mockResolvedValue(true);
  mocks.resolveOrCreateCanonical.mockResolvedValue({
    id: CANONICAL,
    displayName: 'Listerine Cool Mint',
    category: null,
    unit: 'bottle',
  });
});

describe('addReadingToRoom', () => {
  it('resolves the product with the package word, then adds it in one RPC', async () => {
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    await expect(addReadingToRoom(c as never, service as never, input())).resolves.toEqual({
      outcome: 'added',
      inventory_item_id: ITEM,
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 4,
      replayed: false,
    });
    expect(mocks.resolveOrCreateCanonical).toHaveBeenCalledTimes(1);
    expect(mocks.resolveOrCreateCanonical).toHaveBeenCalledWith(c, service, {
      vertical: 'nursing_home',
      displayName: 'Listerine Cool Mint',
      unit: 'bottle',
      orgId: 'org-1',
    });
    expect(c.rpc).toHaveBeenCalledTimes(1);
    expect(c.rpc).toHaveBeenCalledWith('add_camera_reading_to_room', {
      p_result: RESULT,
      p_canonical_item_id: CANONICAL,
      p_display_name: 'Listerine Cool Mint',
      p_quantity: 4,
    });
    // The reading is read through the session, scoped to the organization.
    expect(c.filters).toContainEqual(['inference_results', 'organization_id', 'org-1']);
    // Never the review writers: the add closes the reading itself.
    expect(c.rpc).not.toHaveBeenCalledWith('approve_inference_result_items', expect.anything());
    expect(c.rpc).not.toHaveBeenCalledWith('reject_inference_result', expect.anything());
  });

  it('answers a retry by the same person from what the database holds, writing nothing', async () => {
    const c = client({
      inference_results: {
        ...WAITING,
        status: 'rejected',
        reviewed_by: USER,
        summary: { review_resolution: 'added_to_room', added_inventory_item_id: ITEM },
      },
      rooms: { name: 'Supply room' },
      inventory_items: { id: ITEM, display_name: 'Listerine Cool Mint', quantity_on_hand: 4 },
    });
    await expect(
      addReadingToRoom(c as never, service as never, input({ quantityOnShelf: 9 })),
    ).resolves.toEqual({
      outcome: 'added',
      inventory_item_id: ITEM,
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 4,
      replayed: true,
    });
    // A one tap's retry is answered the same way, before any re-check.
    await expect(
      addReadingToRoom(
        c as never,
        service as never,
        input({ quantityOnShelf: 2, countFromCamera: true }),
      ),
    ).resolves.toMatchObject({ outcome: 'added', replayed: true });
    expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('tells anyone else it was already reviewed, before resolving a product', async () => {
    const c = client({
      inference_results: {
        ...WAITING,
        status: 'rejected',
        reviewed_by: 'someone-else',
        summary: { review_resolution: 'added_to_room', added_inventory_item_id: ITEM },
      },
      rooms: { name: 'Supply room' },
    });
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'already_reviewed',
    });
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('refuses a reading it cannot read as not found', async () => {
    const c = client({ inference_results: null });
    const error = await addReadingToRoom(c as never, service as never, input()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AddToRoomError);
    expect(error).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('refuses without the capabilities the RPC checks, and never creates a shared product', async () => {
    mocks.hasCapability.mockImplementation((_sb, _user, cap: string) =>
      Promise.resolve(cap !== 'inventory.create'),
    );
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'rpc',
      message: 'forbidden: capability',
    });
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
  });

  it('refuses a reading that needs setup in the review’s own plain words', async () => {
    const c = client({
      inference_results: {
        ...WAITING,
        summary: { ...WAITING.summary, review_reason: 'multiple_camera_coverage' },
      },
      rooms: { name: 'Supply room' },
    });
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'rpc',
      message:
        'conflict: Check the camera setup or the current stock before making a correction. This observation cannot change counts.',
    });
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
  });

  it('refuses a reading whose room is gone or reserved, before resolving a product', async () => {
    const c = client({ inference_results: WAITING, rooms: { name: 'Unassigned' } });
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'rpc',
      message: 'conflict: That room was removed. Say nothing changed to close this.',
    });
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
  });

  it.each([
    ['before', '2026-10-01T00:00:00.000Z', false, 'Acme Rinse is already on Supply room’s list.'],
    ['after', '2026-10-12T10:00:01.000Z', true, 'You added Acme Rinse after this change'],
  ])(
    'names the row already on the list, added %s the reading',
    async (_label, createdAt, after, said) => {
      const c = client(
        {
          inference_results: WAITING,
          rooms: { name: 'Supply room' },
          inventory_items: {
            id: EXISTING,
            display_name: 'Acme Rinse',
            quantity_on_hand: 7,
            created_at: createdAt,
          },
        },
        {
          data: null,
          error: {
            message: 'conflict: product already on room list',
            code: 'P0001',
            details: EXISTING,
          },
        },
      );
      const result = await addReadingToRoom(c as never, service as never, input());
      expect(result).toMatchObject({
        outcome: 'already_on_list',
        inventory_item_id: EXISTING,
        display_name: 'Acme Rinse',
        added_after_reading: after,
      });
      expect(result.outcome === 'already_on_list' && result.message).toContain(said);
      // The row is read by the id the RPC named, through the session.
      expect(c.filters).toContainEqual(['inventory_items', 'id', EXISTING]);
    },
  );

  it('reads a crossed retry of this person’s own add as that add', async () => {
    const c = client(
      {
        inference_results: [
          WAITING,
          {
            ...WAITING,
            status: 'rejected',
            reviewed_by: USER,
            summary: { review_resolution: 'added_to_room', added_inventory_item_id: ITEM },
          },
        ],
        rooms: { name: 'Supply room' },
        inventory_items: { id: ITEM, display_name: 'Listerine Cool Mint', quantity_on_hand: 4 },
      },
      { data: null, error: { message: 'conflict: result not awaiting review', code: 'P0001' } },
    );
    await expect(addReadingToRoom(c as never, service as never, input())).resolves.toMatchObject({
      outcome: 'added',
      inventory_item_id: ITEM,
      replayed: true,
    });
  });

  it('reads the awaiting-review refusal as already reviewed for anyone else', async () => {
    const c = client(
      {
        inference_results: [WAITING, { ...WAITING, status: 'rejected', reviewed_by: 'other' }],
        rooms: { name: 'Supply room' },
      },
      { data: null, error: { message: 'conflict: result not awaiting review', code: 'P0001' } },
    );
    const error = await addReadingToRoom(c as never, service as never, input()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ReviewDecisionError);
    expect(error).toMatchObject({ kind: 'already_reviewed', message: 'Already reviewed' });
  });

  it('passes the RPC’s other refusals through the plain-language table', async () => {
    const c = client(
      { inference_results: WAITING, rooms: { name: 'Supply room' } },
      { data: null, error: { message: 'conflict: result source room unavailable', code: 'P0001' } },
    );
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'rpc',
      message: 'conflict: That room was removed. Say nothing changed to close this.',
    });
  });

  it('answers a not-in-org RPC race as already reviewed under WS5-D7', async () => {
    const c = client(
      { inference_results: WAITING, rooms: { name: 'Supply room' } },
      { data: null, error: { message: 'forbidden: result not in org', code: 'P0001' } },
    );
    await expect(addReadingToRoom(c as never, service as never, input())).rejects.toMatchObject({
      kind: 'already_reviewed',
      message: 'Already reviewed',
    });
    expect(c.rpc).toHaveBeenCalledOnce();
  });

  it('says plainly when the web is deployed ahead of the database function', async () => {
    const c = client(
      { inference_results: WAITING, rooms: { name: 'Supply room' } },
      {
        data: null,
        error: {
          message: 'Could not find the function public.add_camera_reading_to_room',
          code: 'PGRST202',
        },
      },
    );
    const error = await addReadingToRoom(c as never, service as never, input()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AddToRoomError);
    expect(error).toMatchObject({
      status: 503,
      code: 'not_available',
      message: ADD_NOT_AVAILABLE_MESSAGE,
    });
  });
});

describe('addReadingToRoom with the camera’s own count', () => {
  const other = (overrides: Record<string, unknown> = {}) => ({
    id: '66666666-6666-4666-8666-666666666666',
    source_room_id: ROOM,
    summary: { contract: 'semantic-v1', semantic: { product: { name: 'Coolmint' } } },
    pending_deltas: [{ class_name: 'Coolmint', quantity: 1 }],
    status: 'needs_review',
    ...overrides,
  });
  const self = { id: RESULT, source_room_id: ROOM, summary: WAITING.summary };

  it.each([undefined, null, { packages_moved: 1 }])(
    'refuses unchecked camera quantities before any race check or write (%s)',
    async (evidence) => {
      mocks.readUndecidedInRooms.mockResolvedValue([]);
      const c = client({
        inference_results: {
          ...WAITING,
          summary: { ...WAITING.summary, quantity_evidence: evidence },
        },
        rooms: { name: 'Supply room' },
      });
      const result = addReadingToRoom(
        c as never,
        service as never,
        input({ countFromCamera: true }),
      );
      await expect(result).rejects.toBeInstanceOf(AddToRoomError);
      await expect(result).rejects.toMatchObject({
        status: 409,
        code: 'count_needed',
        message: COUNT_UNCHECKED_MESSAGE,
      });
      expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
      expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
      expect(c.rpc).not.toHaveBeenCalled();
    },
  );

  it('accepts a shelf count typed for an unchecked reading', async () => {
    const c = client({
      inference_results: { ...WAITING, summary: { ...WAITING.summary, quantity_evidence: null } },
      rooms: { name: 'Supply room' },
    });
    await expect(
      addReadingToRoom(
        c as never,
        service as never,
        input({ countFromCamera: false, quantityOnShelf: 7 }),
      ),
    ).resolves.toMatchObject({ outcome: 'added', quantity_on_hand: 7 });
    expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
    expect(c.rpc).toHaveBeenCalledWith(
      'add_camera_reading_to_room',
      expect.objectContaining({ p_quantity: 7 }),
    );
  });

  it('asks for the shelf count when another new-product reading waits in the room', async () => {
    mocks.readUndecidedInRooms.mockResolvedValue([self, other()]);
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    const result = addReadingToRoom(
      c as never,
      service as never,
      input({ quantityOnShelf: 2, countFromCamera: true }),
    );
    await expect(result).rejects.toBeInstanceOf(AddToRoomError);
    await expect(result).rejects.toMatchObject({ status: 409, code: 'count_needed' });
    await expect(result).rejects.toThrow(/Supply room/);
    expect(mocks.readUndecidedInRooms).toHaveBeenCalledWith(c, 'org-1', [ROOM]);
    // Refused before the product name resolves: no shared catalog entry, no write.
    expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('holds the camera’s count back when the waiting readings cannot be read', async () => {
    mocks.readUndecidedInRooms.mockResolvedValue(null);
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    await expect(
      addReadingToRoom(c as never, service as never, input({ countFromCamera: true })),
    ).rejects.toMatchObject({ status: 409, code: 'count_needed' });
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('adds the camera’s count when no other reading may be of the product', async () => {
    // Only itself, one tied to a listed item, and one already decided.
    mocks.readUndecidedInRooms.mockResolvedValue([
      self,
      other({
        captured_at: '2026-10-12T09:55:00Z',
        pending_deltas: [{ quantity: -1, inventory_item_id: EXISTING }],
      }),
      other({ id: '77777777-7777-4777-8777-777777777777', status: 'rejected' }),
    ]);
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    await expect(
      addReadingToRoom(
        c as never,
        service as never,
        input({ quantityOnShelf: 2, countFromCamera: true }),
      ),
    ).resolves.toMatchObject({ outcome: 'added', quantity_on_hand: 2 });
    expect(c.rpc).toHaveBeenCalledTimes(1);
  });

  it('never re-checks a count the person typed', async () => {
    const c = client({ inference_results: WAITING, rooms: { name: 'Supply room' } });
    await expect(addReadingToRoom(c as never, service as never, input())).resolves.toMatchObject({
      outcome: 'added',
    });
    expect(mocks.readUndecidedInRooms).not.toHaveBeenCalled();
  });
});

describe('fresh one-tap safety recheck', () => {
  it.each(['recent-item', 'settling', 'pending', 'invalid-time', 'unread-items'])(
    'refuses %s before creating any product or stock row',
    async (kind) => {
      mocks.readUndecidedInRooms.mockResolvedValue(
        kind === 'pending' ? [{ id: 'another', source_room_id: ROOM, status: 'pending' }] : [],
      );
      const reading =
        kind === 'settling'
          ? { ...WAITING, created_at: new Date().toISOString() }
          : kind === 'invalid-time'
            ? { ...WAITING, captured_at: 'invalid', created_at: 'invalid' }
            : WAITING;
      const c = client(
        {
          inference_results: reading,
          rooms: { name: 'Supply room' },
          inventory_items:
            kind === 'recent-item'
              ? [
                  {
                    id: ITEM,
                    display_name: 'Cool Mint Listerine',
                    created_at: '2026-10-12T10:01:00Z',
                  },
                ]
              : [],
        },
        undefined,
        kind === 'unread-items' ? { message: 'permission denied' } : null,
      );
      const error: unknown = await addReadingToRoom(
        c as never,
        service as never,
        input({ countFromCamera: true }),
      ).catch((e: unknown) => e);
      if (kind === 'unread-items') expect(error).toBeInstanceOf(ReviewDecisionError);
      else expect(error).toMatchObject({ status: 409, code: 'count_needed' });
      if (kind === 'recent-item') {
        expect(error).toBeInstanceOf(AddToRoomError);
        const refusal = error as AddToRoomError;
        expect(refusal.message).toContain('You added Cool Mint Listerine to Supply room');
        expect(refusal.message).toContain('close this without changing any count');
        expect(c.filters).toEqual(
          expect.arrayContaining([
            ['inventory_items', 'organization_id', 'org-1'],
            ['inventory_items', 'room_id', ROOM],
            ['inventory_items', 'removed_at', null],
            ['inventory_items', 'created_at', WAITING.captured_at],
            ['inventory_items', 'limit', 3],
          ]),
        );
      }
      expect(mocks.resolveOrCreateCanonical).not.toHaveBeenCalled();
      expect(c.rpc).not.toHaveBeenCalled();
    },
  );

  it('leaves a typed shelf count available even after another item was added', async () => {
    const c = client({
      inference_results: WAITING,
      rooms: { name: 'Supply room' },
      inventory_items: [{ id: ITEM, display_name: 'Other product' }],
    });
    await expect(addReadingToRoom(c as never, service as never, input())).resolves.toMatchObject({
      outcome: 'added',
    });
    expect(c.from).not.toHaveBeenCalledWith('inventory_items');
  });
});
