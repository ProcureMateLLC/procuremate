import type {
  MobileReviewAddInput,
  MobileReviewAddOffer,
  MobileReviewAddResult,
  MobileReviewChange,
  MobileReviewDecision,
  MobileReviewDecisionReceipt,
  MobileReviewExtras,
  MobileReviewItem,
  MobileReviewPage,
  MobileReviewSource,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import { encodeRouteUuid } from '../navigation/route-id';
import type { MobileReadOptions } from './read-options';

const mobileReviewSourceSchema = z.enum(['camera_event', 'inference_result']);
const mobileReviewDirectionSchema = z.enum(['add', 'remove']);

/**
 * `.strict()` with defaults for every field an older server may not send yet:
 * `question`, `issues`, and, per change, `suggestedItemId`, `direction`,
 * `needsItemChoice`. A server ahead of this client can only ever ADD an
 * optional field here in a compatible way — it never removes one — so the
 * defaults exist purely to keep an old build talking to a newer server, the
 * same contract every other mobile schema keeps.
 */
const mobileReviewChangeSchema: z.ZodType<MobileReviewChange> = z
  .object({
    changeIndex: z.number().int().nonnegative(),
    kind: z.enum(['added', 'removed', 'moved', 'delta']),
    inventoryItemId: z.string().uuid().nullable(),
    suggestedItemId: z.string().uuid().nullable().default(null),
    itemName: z.string().min(1),
    quantity: z.number().int(),
    direction: mobileReviewDirectionSchema.nullable().default(null),
    confidence: z.number().min(0).max(1),
    ambiguous: z.boolean(),
    willApply: z.boolean(),
    needsItemChoice: z.boolean().default(false),
  })
  .strict();

const mobileReviewItemSchema: z.ZodType<MobileReviewItem> = z
  .object({
    id: z.string().uuid(),
    source: mobileReviewSourceSchema,
    capturedAt: z.string().datetime({ offset: true }),
    cameraLabel: z.string().min(1),
    roomId: z.string().uuid().nullable(),
    roomName: z.string().nullable(),
    imageUrl: z.string().url().nullable(),
    question: z.string().nullable().default(null),
    issues: z.array(z.string()).default([]),
    changes: z.array(mobileReviewChangeSchema),
  })
  .strict();

export const mobileReviewPageSchema: z.ZodType<MobileReviewPage> = z
  .object({
    items: z.array(mobileReviewItemSchema),
    nextCursor: z.string().min(1).nullable(),
    total: z.number().int().nonnegative(),
  })
  .strict();

const mobileReviewDecisionReceiptSchema: z.ZodType<MobileReviewDecisionReceipt> = z
  .object({
    status: z.enum(['approved', 'rejected']),
  })
  .strict();

export function loadReviewPage(
  query: Readonly<{ cursor?: string }> = {},
  { client = defaultReviewClient, signal }: MobileReadOptions = {},
): Promise<MobileReviewPage> {
  const suffix = query.cursor === undefined ? '' : `?cursor=${encodeURIComponent(query.cursor)}`;
  return client.get(`/api/mobile/review${suffix}`, mobileReviewPageSchema, { signal });
}

export function loadReviewItem(
  source: MobileReviewSource,
  id: string,
  { client = defaultReviewClient, signal }: MobileReadOptions = {},
): Promise<MobileReviewItem> {
  const parsedSource = mobileReviewSourceSchema.parse(source);
  return client.get(
    `/api/mobile/review/${parsedSource}/${encodeRouteUuid(id)}`,
    mobileReviewItemSchema,
    { signal },
  );
}

type ReviewWriteOptions = Readonly<{ client?: Pick<ApiClient, 'request'>; signal?: AbortSignal }>;

/**
 * Decides one queued review. The server's decision is a conditional state
 * transition on `status = 'needs_review'` (`reject_inference_result`,
 * `approve_inference_result_items`, `accept_vision_detection`, or the guarded
 * webcam reject), never a ledger-claimed write — a replayed decision comes
 * back as 409 `already_reviewed` rather than deciding twice, so no request
 * key travels here. The body is the caller's `MobileReviewDecision` verbatim:
 * this client never decides anything, it forwards.
 */
export function decideReview(
  input: Readonly<{ source: MobileReviewSource; id: string; decision: MobileReviewDecision }>,
  { client = defaultReviewWriteClient, signal }: ReviewWriteOptions = {},
): Promise<MobileReviewDecisionReceipt> {
  const source = mobileReviewSourceSchema.parse(input.source);
  return client.request(
    `/api/mobile/review/${source}/${encodeRouteUuid(input.id)}`,
    mobileReviewDecisionReceiptSchema,
    { body: input.decision, method: 'POST', signal },
  );
}

const mobileReviewAddOfferSchema: z.ZodType<MobileReviewAddOffer> = z
  .object({
    name: z.string().min(1).max(200),
    packageType: z.string().min(1),
    unitOne: z.string().min(1),
    unitMany: z.string().min(1),
    primary: z.boolean(),
    ask: z.enum(['confirm_added', 'count_left', 'count_on_shelf']),
    shelfCount: z.number().int().positive().nullable(),
  })
  .strict();

const mobileReviewUnitSwitchSchema: z.ZodType<MobileReviewUnitSwitch> = z.discriminatedUnion(
  'kind',
  [
    z
      .object({
        kind: z.literal('count_in_package'),
        itemId: z.string().uuid(),
        itemName: z.string().min(1),
        packageType: z.string().min(1),
        packageOne: z.string().min(1),
        packageMany: z.string().min(1),
        quantityOnHand: z.number().int().nullable(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('counted_in_other_unit'),
        itemId: z.string().uuid(),
        itemName: z.string().min(1),
        packageMany: z.string().min(1),
        unitMany: z.string().min(1),
      })
      .strict(),
  ],
);

const mobileReviewExtrasSchema: z.ZodType<MobileReviewExtras> = z
  .object({
    question: z.string().min(1).nullable(),
    add: mobileReviewAddOfferSchema.nullable(),
    unitSwitch: mobileReviewUnitSwitchSchema.nullable(),
  })
  .strict();

const mobileReviewAddResultSchema: z.ZodType<MobileReviewAddResult> = z.discriminatedUnion(
  'outcome',
  [
    z
      .object({
        outcome: z.literal('added'),
        inventoryItemId: z.string().uuid(),
        displayName: z.string().min(1),
        quantityOnHand: z.number().int().nonnegative(),
        replayed: z.boolean(),
      })
      .strict(),
    z
      .object({
        outcome: z.literal('already_on_list'),
        inventoryItemId: z.string().uuid().nullable(),
        displayName: z.string().nullable(),
        addedAfterReading: z.boolean(),
        message: z.string().min(1),
      })
      .strict(),
  ],
);

/**
 * What a queued camera reading's card offers beyond confirm / name the item /
 * nothing changed: the one-step add of a product the room does not list and the
 * unit switch, both decided on the server by the web card's own rules. A route
 * of its own (installed builds parse `MobileReviewItem` `.strict()`), so a
 * server without it answers 404 and the card simply offers what it always did.
 */
export function loadReviewExtras(
  id: string,
  { client = defaultReviewClient, signal }: MobileReadOptions = {},
): Promise<MobileReviewExtras> {
  return client.get(
    `/api/mobile/review/inference_result/${encodeRouteUuid(id)}/extras`,
    mobileReviewExtrasSchema,
    { signal },
  );
}

/**
 * Adds the product a camera reading saw to the reading's room with the count the
 * person confirmed, and closes the reading without applying its change. The
 * reading's own `needs_review` → `rejected` transition is the retry guard (a
 * retry by the same person answers with the row it made), so no request key
 * travels here. The body is the person's answer verbatim: nothing is decided on
 * the phone.
 */
export function addReviewToRoom(
  args: Readonly<{ id: string; input: MobileReviewAddInput }>,
  { client = defaultReviewWriteClient, signal }: ReviewWriteOptions = {},
): Promise<MobileReviewAddResult> {
  return client.request(
    `/api/mobile/review/inference_result/${encodeRouteUuid(args.id)}/add-to-room`,
    mobileReviewAddResultSchema,
    { body: args.input, method: 'POST', signal },
  );
}

const defaultReviewClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultReviewWriteClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
