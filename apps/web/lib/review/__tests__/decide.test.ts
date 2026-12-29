import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ hasCapability: vi.fn(), warn: vi.fn() }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn } }));

import type { MobileReviewDecision } from '@procuremate/shared-types';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { ReviewDecisionError, decideReview, reviewDecisionSchema, rpcRefusal } from '../decide';

const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';

const ITEMS = [{ source_index: 0, inventory_item_id: ITEM_ID, quantity: -2 }];
const DETECTIONS = [
  { inventory_item_id: ITEM_ID, quantity: 3, confidence: 0.9, user_confirmed: true as const },
];

interface UpdateOutcome {
  data: { id: string }[] | null;
  error: { message: string } | null;
}

/**
 * A client shaped exactly like the seam's two write paths: `rpc(...)` for the
 * inference-result RPCs and the vision accept, and
 * `from(...).update(...).eq×3.select('id')` for the webcam reject. The eq/select
 * recorders exist so a test can assert the reject's guards (org + status) are
 * really on the statement, not just that it resolved.
 */
interface ReadRows {
  /** The reading's two times, or null when this session cannot read it. */
  reading?: { captured_at: string; created_at: string } | null;
  /** The picked room items as the session reads them. */
  items?: { id: string; display_name: string | null; created_at: string }[];
}

/** Before every item in the default room: nothing was added after the camera saw it. */
const READING = { captured_at: '2026-10-12T10:00:00.000Z', created_at: '2026-10-12T10:00:02.000Z' };
const OLD_ITEM = { id: ITEM_ID, display_name: 'Water', created_at: '2026-01-01T00:00:00.000Z' };

function client(
  overrides: {
    rpcError?: { message: string };
    update?: UpdateOutcome;
    rpcThrows?: string;
  } & ReadRows = {},
) {
  const reads: [string, string, unknown][] = [];
  const eqs: [string, unknown][] = [];
  const updates: unknown[] = [];
  const selects: string[] = [];
  const rpc = vi.fn(() => {
    if (overrides.rpcThrows !== undefined) return Promise.reject(new Error(overrides.rpcThrows));
    return Promise.resolve({ data: null, error: overrides.rpcError ?? null });
  });
  const outcome: UpdateOutcome = overrides.update ?? { data: [{ id: EVENT_ID }], error: null };
  const node = {
    eq: (column: string, value: unknown) => {
      eqs.push([column, value]);
      return node;
    },
    select: (columns: string) => {
      selects.push(columns);
      return Promise.resolve(outcome);
    },
  };
  const update = vi.fn((patch: unknown) => {
    updates.push(patch);
    return node;
  });
  // The approve guard's reads: `select … eq … maybeSingle()` for the reading,
  // `select … eq … in()` for the picked items. Recorded apart from the reject's
  // update guards, which a test asserts exactly.
  const select = (table: string) => {
    const node = {
      eq: (column: string, value: unknown) => {
        reads.push([table, column, value]);
        return node;
      },
      in: (column: string, value: unknown) => {
        reads.push([table, column, value]);
        return Promise.resolve({ data: overrides.items ?? [OLD_ITEM], error: null });
      },
      maybeSingle: () =>
        Promise.resolve({
          data: overrides.reading === undefined ? READING : overrides.reading,
          error: null,
        }),
    };
    return node;
  };
  const from = vi.fn((table: string) => ({ update, select: () => select(table) }));
  return { rpc, from, update, eqs, updates, selects, reads };
}

const base = { organizationId: 'org-1', userId: 'user-1' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasCapability.mockResolvedValue(true);
});

describe('decideReview — inference_result', () => {
  it('rejects through the web reject RPC', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'reject' },
      }),
    ).resolves.toEqual({ status: 'rejected' });
    expect(c.rpc).toHaveBeenCalledWith('reject_inference_result', { p_result: RESULT_ID });
  });

  it('approves the named items through the web approve RPC, verbatim', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).resolves.toEqual({ status: 'approved' });
    expect(c.rpc).toHaveBeenCalledWith('approve_inference_result_items', {
      p_result: RESULT_ID,
      p_items: ITEMS,
    });
  });

  it('reads the awaiting-review conflict as already reviewed', async () => {
    const c = client({ rpcError: { message: 'conflict: result not awaiting review' } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'reject' },
      }),
    ).rejects.toMatchObject({ kind: 'already_reviewed' });
  });

  // The exact match above must not swallow every other `conflict:`/`forbidden:`
  // message the RPCs raise — those keep their prefix so the route's
  // `fromRpcError` can map them.
  it('passes any other RPC refusal through with its prefix intact', async () => {
    const c = client({ rpcError: { message: 'forbidden: inventory item not in source room' } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({
      kind: 'rpc',
      message: 'forbidden: inventory item not in source room',
    });
  });

  // The RPCs' other refusals are said in words a person on the phone can act
  // on, HERE — the phone never parses message text. The `conflict:` prefix is
  // kept so `fromRpcError` still answers 409 `conflict` and the phone's
  // handling is unchanged; only the sentence after it is rewritten.
  it.each([
    [
      'conflict: removal exceeds quantity on hand',
      'conflict: The room’s count is lower than what was taken. Count the item now, then choose Nothing changed.',
    ],
    [
      'conflict: stock changed after camera observation',
      'conflict: This item’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count this item now.',
    ],
    [
      'conflict: earlier camera movement needs review',
      'conflict: An earlier reading of this item is waiting. Answer that one first.',
    ],
    [
      'conflict: opposing changes for one inventory item',
      'conflict: This record adds and removes the same item, so it cannot be applied as one change. Say nothing changed to close it.',
    ],
    [
      'conflict: result source camera unavailable',
      'conflict: That camera was removed. Say nothing changed to close this.',
    ],
    [
      'conflict: result source room unavailable',
      'conflict: That room was removed. Say nothing changed to close this.',
    ],
    [
      'conflict: movement predates starting stock',
      'conflict: This happened before the shelf was last counted, so that count already includes it. Say nothing changed to close it.',
    ],
  ])('rewrites %j into what to do next, keeping the prefix', async (raw, plain) => {
    const c = client({ rpcError: { message: raw } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({ kind: 'rpc', message: plain });
  });

  it('matches the rewrite table exactly, never by substring', async () => {
    const c = client({ rpcError: { message: 'conflict: removal exceeds quantity on hand for x' } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({
      kind: 'rpc',
      message: 'conflict: removal exceeds quantity on hand for x',
    });
  });

  // An item created after the camera saw the change was counted by a person who
  // could already see the shelf: applying the change again counts it twice. The
  // web card warns; this seam, which the phone shares, refuses.
  it('refuses to apply a change to an item added after the camera saw it', async () => {
    const c = client({
      items: [
        {
          id: ITEM_ID,
          display_name: 'Listerine Cool Mint',
          created_at: '2026-10-12T10:05:00.000Z',
        },
      ],
    });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({
      kind: 'rpc',
      message:
        'conflict: You added Listerine Cool Mint after the camera saw this, so its count already includes it. Say nothing changed to close this.',
    });
    expect(c.rpc).not.toHaveBeenCalled();
    expect(c.reads).toEqual([
      ['inference_results', 'id', RESULT_ID],
      ['inference_results', 'organization_id', 'org-1'],
      ['inventory_items', 'organization_id', 'org-1'],
      ['inventory_items', 'id', [ITEM_ID]],
    ]);
  });

  it('times the reading by the earlier of capture and receipt, so a fast Helper clock cannot hide it', async () => {
    const c = client({
      reading: { captured_at: '2026-10-13T10:00:00.000Z', created_at: '2026-10-12T10:00:02.000Z' },
      items: [{ id: ITEM_ID, display_name: 'Rinse', created_at: '2026-10-12T12:00:00.000Z' }],
    });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({ kind: 'rpc' });
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it.each(['reject', 'approve_items'] as const)(
    'answers an unreadable inference %s as already reviewed under WS5-D7',
    async (action) => {
      const c = client({ reading: null, rpcError: { message: 'forbidden: result not in org' } });
      await expect(
        decideReview(c as never, {
          ...base,
          source: 'inference_result',
          id: RESULT_ID,
          decision: action === 'reject' ? { action } : { action, items: ITEMS },
        }),
      ).rejects.toMatchObject({ kind: 'already_reviewed', message: 'Already reviewed' });
      expect(c.rpc).toHaveBeenCalledTimes(1);
      expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
        'review rpc refused a reading outside the session organization; answered as already reviewed',
        { subsystem: 'web:review' },
      );
    },
  );

  it('normalizes only the exact not-in-org refusal; capability refusals stay forbidden', () => {
    expect(rpcRefusal({ message: ' FORBIDDEN: RESULT NOT IN ORG ' }).kind).toBe('already_reviewed');
    expect(rpcRefusal({ message: 'forbidden: capability' })).toMatchObject({
      kind: 'rpc',
      message: 'forbidden: capability',
    });
    expect(rpcRefusal({ message: 'forbidden: result not in org: additional detail' }).kind).toBe(
      'rpc',
    );
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });

  it('refuses the webcam whole-capture approve on an inference result', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'inference_result',
        id: RESULT_ID,
        decision: { action: 'approve', detections: DETECTIONS },
      }),
    ).rejects.toMatchObject({ kind: 'invalid' });
    expect(c.rpc).not.toHaveBeenCalled();
  });
});

describe('decideReview — camera_event', () => {
  it('approves through the shared vision-accept wrapper', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'approve', detections: DETECTIONS },
      }),
    ).resolves.toEqual({ status: 'approved' });
    expect(c.rpc).toHaveBeenCalledWith('accept_vision_detection', {
      p_camera_event: EVENT_ID,
      p_detections: DETECTIONS,
    });
  });

  it('surfaces a failed accept as an RPC refusal', async () => {
    const c = client({ rpcThrows: 'conflict: event already reviewed' });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'approve', detections: DETECTIONS },
      }),
    ).rejects.toMatchObject({ kind: 'rpc', message: 'conflict: event already reviewed' });
  });

  // The web's webcam reject has no permission check at all; the handheld's must,
  // because rejecting is as final as approving.
  it('refuses a reject without the vision.accept capability, before writing', async () => {
    mocks.hasCapability.mockResolvedValue(false);
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'reject' },
      }),
    ).rejects.toMatchObject({ kind: 'forbidden' });
    expect(mocks.hasCapability).toHaveBeenCalledWith(c, 'user-1', 'vision.accept');
    expect(c.update).not.toHaveBeenCalled();
  });

  it('rejects with the reviewer stamped and the org + status guards on the statement', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'reject' },
      }),
    ).resolves.toEqual({ status: 'rejected' });
    expect(c.from).toHaveBeenCalledWith('camera_events');
    expect(c.updates[0]).toMatchObject({ status: 'rejected', reviewed_by: 'user-1' });
    expect((c.updates[0] as { reviewed_at: string }).reviewed_at).toEqual(expect.any(String));
    expect(c.eqs).toEqual([
      ['id', EVENT_ID],
      ['organization_id', 'org-1'],
      ['status', 'needs_review'],
    ]);
    expect(c.selects).toEqual(['id']);
  });

  it('reads a reject that changed no row as already reviewed', async () => {
    const c = client({ update: { data: [], error: null } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'reject' },
      }),
    ).rejects.toMatchObject({ kind: 'already_reviewed' });
  });

  it('surfaces a failed reject write as an RPC refusal', async () => {
    const c = client({ update: { data: null, error: { message: 'connection reset' } } });
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'reject' },
      }),
    ).rejects.toBeInstanceOf(ReviewDecisionError);
  });

  it('refuses the per-item approve on a webcam capture', async () => {
    const c = client();
    await expect(
      decideReview(c as never, {
        ...base,
        source: 'camera_event',
        id: EVENT_ID,
        decision: { action: 'approve_items', items: ITEMS },
      }),
    ).rejects.toMatchObject({ kind: 'invalid' });
    expect(c.rpc).not.toHaveBeenCalled();
    expect(c.update).not.toHaveBeenCalled();
  });
});

describe('reviewDecisionSchema', () => {
  /**
   * The other half of the contract check. The `z.ZodType<MobileReviewDecision>`
   * annotation on the schema catches a variant the contract does NOT have
   * (assignability fails), but not a MISSING one — `ZodType`'s output position
   * is covariant, so a narrower union still assigns. This `Record` keyed by the
   * contract's own action union is exhaustive: a new contract action fails
   * typecheck here, and a variant dropped from the schema fails the loop.
   */
  const SAMPLES: Record<MobileReviewDecision['action'], MobileReviewDecision> = {
    reject: { action: 'reject' },
    approve_items: { action: 'approve_items', items: ITEMS },
    approve: { action: 'approve', detections: DETECTIONS },
  };

  it('accepts every shape the contract defines, and only those', () => {
    for (const [action, sample] of Object.entries(SAMPLES)) {
      expect([action, reviewDecisionSchema.safeParse(sample).success]).toEqual([action, true]);
    }
  });

  // Strict at every level: an unrecognised key is a client that thinks it is
  // sending something we do not read, which is a bug worth failing loudly.
  it('refuses unknown keys at every level', () => {
    expect(reviewDecisionSchema.safeParse({ action: 'reject', why: 'x' }).success).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve_items',
        items: [{ ...ITEMS[0], note: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], note: 'x' }],
      }).success,
    ).toBe(false);
  });

  it('refuses a zero or out-of-range quantity, an unconfirmed detection, and an empty list', () => {
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve_items',
        items: [{ ...ITEMS[0], quantity: 0 }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve_items',
        items: [{ ...ITEMS[0], quantity: 1_000_001 }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve_items',
        items: [{ ...ITEMS[0], source_index: 500 }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], user_confirmed: false }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], confidence: 1.5 }],
      }).success,
    ).toBe(false);
    // A webcam approval carries the SAME magnitude clamp as an inference one.
    // Without it the RPC casts straight to int4 and applies the delta, and a
    // value past int4 raises 22003 — a client-supplied 500 + Sentry page.
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], quantity: MAX_INFERENCE_DELTA_QUANTITY + 1 }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], quantity: -(MAX_INFERENCE_DELTA_QUANTITY + 1) }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], quantity: 0 }],
      }).success,
    ).toBe(false);
    expect(
      reviewDecisionSchema.safeParse({
        action: 'approve',
        detections: [{ ...DETECTIONS[0], quantity: MAX_INFERENCE_DELTA_QUANTITY }],
      }).success,
    ).toBe(true);
    expect(reviewDecisionSchema.safeParse({ action: 'approve_items', items: [] }).success).toBe(
      false,
    );
    expect(reviewDecisionSchema.safeParse({ action: 'approve', detections: [] }).success).toBe(
      false,
    );
  });
});
