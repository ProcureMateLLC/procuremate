import type { z } from 'zod';
import {
  addReviewToRoom,
  decideReview,
  loadReviewExtras,
  loadReviewItem,
  loadReviewPage,
  mobileReviewPageSchema,
} from '../review';
import { ids, reviewItem, reviewPage } from '../../../test/tracking-fixtures';

function clientFor(payload: unknown) {
  return {
    get: jest.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(payload)),
  };
}

describe('loadReviewPage', () => {
  it('loads and exactly parses the review page contract', async () => {
    const client = clientFor(reviewPage);

    await expect(loadReviewPage({}, { client: client as never })).resolves.toEqual(reviewPage);
    expect(client.get).toHaveBeenCalledWith('/api/mobile/review', mobileReviewPageSchema, {
      signal: undefined,
    });
  });

  it('serializes the cursor query param when given', async () => {
    const get = jest.fn().mockResolvedValue(reviewPage);
    const signal = new AbortController().signal;

    await loadReviewPage({ cursor: '2' }, { client: { get }, signal });

    expect(get).toHaveBeenCalledWith('/api/mobile/review?cursor=2', mobileReviewPageSchema, {
      signal,
    });
  });

  it('defaults question, issues, and per-change fields for an older server response', async () => {
    const olderChange = {
      changeIndex: 0,
      kind: 'delta' as const,
      inventoryItemId: ids.item,
      itemName: 'Gloves',
      quantity: -2,
      confidence: 0.82,
      ambiguous: false,
      willApply: true,
    };
    const olderItem = {
      id: ids.inference,
      source: 'inference_result' as const,
      capturedAt: '2026-07-31T12:00:00.000Z',
      cameraLabel: 'Supply camera',
      roomId: ids.room,
      roomName: 'Supply',
      imageUrl: null,
      changes: [olderChange],
    };
    const payload = { items: [olderItem], nextCursor: null, total: 1 };

    const page = await loadReviewPage({}, { client: clientFor(payload) as never });

    expect(page.items[0]).toEqual({
      ...olderItem,
      question: null,
      issues: [],
      changes: [
        {
          ...olderChange,
          suggestedItemId: null,
          direction: null,
          needsItemChoice: false,
        },
      ],
    });
  });

  it.each([
    { ...reviewPage, items: [{ ...reviewItem, source: 'unknown' }] },
    { ...reviewPage, items: [{ ...reviewItem, changes: 'not-an-array' }] },
    { ...reviewPage, items: [{ ...reviewItem, extra: true }] },
    { ...reviewPage, total: -1 },
  ])('rejects a malformed review page %#', async (payload) => {
    await expect(loadReviewPage({}, { client: clientFor(payload) as never })).rejects.toThrow();
  });
});

describe('loadReviewItem', () => {
  it('loads a single review record by source and id', async () => {
    const client = clientFor(reviewItem);

    await expect(
      loadReviewItem('inference_result', ids.inference, { client: client as never }),
    ).resolves.toEqual(reviewItem);
    expect(client.get).toHaveBeenCalledWith(
      `/api/mobile/review/inference_result/${ids.inference}`,
      expect.anything(),
      { signal: undefined },
    );
  });

  it('routes a camera_event source correctly', async () => {
    const client = clientFor({ ...reviewItem, source: 'camera_event' });

    await loadReviewItem('camera_event', ids.camera, { client: client as never });

    expect(client.get).toHaveBeenCalledWith(
      `/api/mobile/review/camera_event/${ids.camera}`,
      expect.anything(),
      { signal: undefined },
    );
  });

  it.each(['not-a-uuid', `${ids.inference}/extra`, `https://evil.example/${ids.inference}`])(
    'rejects an invalid review route id before transport: %s',
    (reviewId) => {
      const client = clientFor({});
      expect(() =>
        loadReviewItem('inference_result', reviewId, { client: client as never }),
      ).toThrow();
      expect(client.get).not.toHaveBeenCalled();
    },
  );

  it('rejects an unknown source before transport', () => {
    const client = clientFor({});
    expect(() =>
      loadReviewItem('unknown' as never, ids.inference, { client: client as never }),
    ).toThrow();
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe('decideReview', () => {
  it('posts a reject decision verbatim and validates the receipt', async () => {
    const request = jest.fn().mockResolvedValue({ status: 'rejected' });

    await expect(
      decideReview(
        { source: 'inference_result', id: ids.inference, decision: { action: 'reject' } },
        { client: { request } },
      ),
    ).resolves.toEqual({ status: 'rejected' });

    expect(request).toHaveBeenCalledWith(
      `/api/mobile/review/inference_result/${ids.inference}`,
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: { action: 'reject' },
      }),
    );
  });

  it('posts an approve_items decision verbatim for an inference result', async () => {
    const request = jest.fn().mockResolvedValue({ status: 'approved' });
    const decision = {
      action: 'approve_items' as const,
      items: [{ source_index: 0, inventory_item_id: ids.item, quantity: -2 }],
    };

    await expect(
      decideReview(
        { source: 'inference_result', id: ids.inference, decision },
        { client: { request } },
      ),
    ).resolves.toEqual({ status: 'approved' });

    expect(request).toHaveBeenCalledWith(
      `/api/mobile/review/inference_result/${ids.inference}`,
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: decision,
      }),
    );
  });

  it('posts an approve decision verbatim for a camera event', async () => {
    const request = jest.fn().mockResolvedValue({ status: 'approved' });
    const decision = {
      action: 'approve' as const,
      detections: [
        {
          inventory_item_id: ids.item,
          quantity: 2,
          confidence: 0.9,
          user_confirmed: true as const,
        },
      ],
    };

    await expect(
      decideReview({ source: 'camera_event', id: ids.camera, decision }, { client: { request } }),
    ).resolves.toEqual({ status: 'approved' });

    expect(request).toHaveBeenCalledWith(
      `/api/mobile/review/camera_event/${ids.camera}`,
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: decision,
      }),
    );
  });

  it('does not attach an idempotency key — the server RPC is the conditional transition', async () => {
    const request = jest.fn().mockResolvedValue({ status: 'rejected' });

    await decideReview(
      { source: 'inference_result', id: ids.inference, decision: { action: 'reject' } },
      { client: { request } },
    );

    expect(request).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.not.objectContaining({ idempotencyKey: expect.anything() }),
    );
  });

  it.each(['not-a-uuid', `${ids.inference}/extra`])(
    'rejects an invalid decision route id before transport: %s',
    (reviewId) => {
      const request = jest.fn();
      expect(() =>
        decideReview(
          { source: 'inference_result', id: reviewId, decision: { action: 'reject' } },
          { client: { request } },
        ),
      ).toThrow();
      expect(request).not.toHaveBeenCalled();
    },
  );
});

const extras = {
  question: 'Listerine Cool Mint isn’t on Supply’s list.',
  add: {
    name: 'Listerine Cool Mint',
    packageType: 'bottle',
    unitOne: 'bottle',
    unitMany: 'bottles',
    primary: true,
    ask: 'confirm_added',
    shelfCount: 2,
  },
  unitSwitch: {
    kind: 'count_in_package',
    itemId: ids.item,
    itemName: 'Soap',
    packageType: 'bottle',
    packageOne: 'bottle',
    packageMany: 'bottles',
    quantityOnHand: 50,
  },
};

describe('loadReviewExtras', () => {
  it('reads a camera card’s extras by id and exactly parses them', async () => {
    const client = clientFor(extras);

    await expect(loadReviewExtras(ids.inference, { client: client as never })).resolves.toEqual(
      extras,
    );
    expect(client.get).toHaveBeenCalledWith(
      `/api/mobile/review/inference_result/${ids.inference}/extras`,
      expect.anything(),
      { signal: undefined },
    );
  });

  it('parses a card with nothing more to offer, and the other unit note', async () => {
    const other = {
      question: null,
      add: null,
      unitSwitch: {
        kind: 'counted_in_other_unit',
        itemId: ids.item,
        itemName: 'Soap',
        packageMany: 'bottles',
        unitMany: 'cases',
      },
    };
    await expect(
      loadReviewExtras(ids.inference, { client: clientFor(other) as never }),
    ).resolves.toEqual(other);
  });

  it.each([
    { ...extras, extra: true },
    { ...extras, add: { ...extras.add, ask: 'guess' } },
    { ...extras, add: { ...extras.add, shelfCount: -1 } },
    { ...extras, unitSwitch: { ...extras.unitSwitch, kind: 'convert' } },
  ])('rejects malformed extras %#', async (payload) => {
    await expect(
      loadReviewExtras(ids.inference, { client: clientFor(payload) as never }),
    ).rejects.toThrow();
  });

  it('rejects an invalid id before transport', () => {
    const client = clientFor({});
    expect(() => loadReviewExtras('nope', { client: client as never })).toThrow();
    expect(client.get).not.toHaveBeenCalled();
  });
});

describe('addReviewToRoom', () => {
  const input = {
    display_name: 'Listerine Cool Mint',
    quantity_on_shelf: 2,
    count_from_camera: true,
  };

  it('posts the person’s answer verbatim with no request key: the reading is the guard', async () => {
    const added = {
      outcome: 'added',
      inventoryItemId: ids.item,
      displayName: 'Listerine Cool Mint',
      quantityOnHand: 2,
      replayed: false,
    };
    const request = jest.fn(async (_path: string, schema: z.ZodType<unknown>) =>
      schema.parse(added),
    );

    await expect(
      addReviewToRoom({ id: ids.inference, input }, { client: { request } as never }),
    ).resolves.toEqual(added);
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/review/inference_result/${ids.inference}/add-to-room`,
      expect.anything(),
      { body: input, method: 'POST', signal: undefined },
    );
  });

  it('parses an already-listed answer', async () => {
    const listed = {
      outcome: 'already_on_list',
      inventoryItemId: null,
      displayName: null,
      addedAfterReading: true,
      message: 'You added it after this change.',
    };
    const request = jest.fn(async (_path: string, schema: z.ZodType<unknown>) =>
      schema.parse(listed),
    );

    await expect(
      addReviewToRoom({ id: ids.inference, input }, { client: { request } as never }),
    ).resolves.toEqual(listed);
  });
});
