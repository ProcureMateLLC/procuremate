import type { Database } from '@procuremate/shared-types';
import { z } from 'zod';
import { qaCameraOwnerSchema, sameQaCameraOwner } from './qa-camera-fixture';

const fixtureSchema = z
  .object({
    suite: z.literal('camera-review-v1'),
    repository: z.literal('ProcureMateLLC/procuremate'),
    roomName: z.string().regex(/^QA Review Bay [a-z0-9]+$/),
    owner: qaCameraOwnerSchema,
  })
  .strict();

export type QaReviewFixture = z.infer<typeof fixtureSchema>;

export function parseQaReviewFixture(deviceInfo: unknown): QaReviewFixture | null {
  const container = z.object({ qa_camera_fixture: z.unknown().optional() }).safeParse(deviceInfo);
  if (!container.success || container.data.qa_camera_fixture === undefined) return null;
  return fixtureSchema.parse(container.data.qa_camera_fixture);
}

interface ReadingInput {
  orgId: string;
  cameraId: string;
  roomId: string;
  label: string;
  brand: string;
  name: string;
  packageType: string;
  quantity: number;
  capturedAt: string;
  run: string;
}

const fixtureHash = `sha256:${'0'.repeat(64)}`;

function reading(input: ReadingInput, itemId: string | null, direction: 'taken' | 'added') {
  const delta = direction === 'taken' ? -input.quantity : input.quantity;
  return {
    organization_id: input.orgId,
    camera_id: input.cameraId,
    source_room_id: input.roomId,
    captured_at: input.capturedAt,
    status: 'needs_review' as const,
    monitoring_config_revision: `qa-review:${input.run}`,
    summary: {
      qa_camera_fixture: input.cameraId,
      contract: 'semantic-v1',
      event_type: 'product_change',
      review_reason: 'semantic_policy_not_accepted',
      semantic: {
        product: {
          name: input.name,
          brand: input.brand,
          variant: '',
          size: '',
          package_type: input.packageType,
        },
        quantity: input.quantity,
        quantity_basis: 'package_count',
        direction,
        model_id: fixtureHash,
        policy_id: fixtureHash,
      },
      catalog_selection: {
        contract: 'room-catalog-v1',
        snapshot_id: fixtureHash,
        status: itemId === null ? 'not_on_list' : 'matched',
        inventory_item_id: itemId,
      },
      catalog_suggestion: {
        suggested_inventory_item_id: itemId,
        reason: itemId === null ? 'not_matched' : 'survived',
      },
      review: { item_name: input.label, quantity: input.quantity, direction },
    },
    pending_deltas: [
      {
        source_index: 0,
        class_name: input.label,
        quantity: delta,
        quantity_basis: 'package_count',
        unit_name: input.packageType,
        ...(itemId === null ? {} : { suggested_inventory_item_id: itemId }),
      },
    ],
  } satisfies Database['public']['Tables']['inference_results']['Insert'];
}

/** Unchecked on purpose: the reviewer must type how many moved. */
export function takeReading(input: ReadingInput & { itemId: string }) {
  return reading(input, input.itemId, 'taken');
}

/** No measured count: adding this product requires the current shelf count. */
export function putAwayNotOnListReading(input: ReadingInput) {
  return reading(input, null, 'added');
}

interface ReviewChange {
  id: string;
  organizationId: string;
  inventoryItemId: string;
  inferenceResultId: string | null;
  undoOfChangeId: string | null;
}

export interface QaReviewSnapshot {
  id: string;
  organizationId: string;
  roomId: string;
  roomName: string;
  connectionType: string;
  agentId: string | null;
  agentRef: string | null;
  ipAddress: string | null;
  rtspUrl: string | null;
  fixture: unknown;
  readings: {
    id: string;
    organizationId: string;
    cameraId: string;
    sourceRoomId: string | null;
    status: string;
    fixtureCameraId: unknown;
  }[];
  readingCount: number | null;
  items: { id: string; organizationId: string; roomId: string | null }[];
  itemCount: number | null;
  changes: ReviewChange[];
  changeCount: number | null;
  /** Independently queried by inference_result_id, including changes outside the bay. */
  linkedChanges: ReviewChange[];
  linkedChangeCount: number | null;
  eventCount: number | null;
  stockReviewCount: number | null;
}

function complete(rows: { id: string }[], count: number | null): boolean {
  return (
    Number.isInteger(count) &&
    count === rows.length &&
    rows.every((row) => row.id.length > 0) &&
    new Set(rows.map((row) => row.id)).size === count
  );
}

/** Delete each returned group in order; changes must be one statement for undo's self-FK. */
export function reviewTeardownPlan(
  bay: QaReviewSnapshot,
  expected: { organizationId: string; cameraId: string; fixture: QaReviewFixture },
) {
  const refuse = () => {
    throw new Error(
      'Refusing to clean a QA review bay with changed ownership or non-fixture history',
    );
  };
  let fixture: QaReviewFixture;
  try {
    fixture = fixtureSchema.parse(bay.fixture);
    fixtureSchema.parse(expected.fixture);
  } catch {
    return refuse();
  }
  if (
    bay.id !== expected.cameraId ||
    bay.organizationId !== expected.organizationId ||
    bay.roomName !== fixture.roomName ||
    fixture.roomName !== expected.fixture.roomName ||
    !sameQaCameraOwner(fixture.owner, expected.fixture.owner) ||
    bay.connectionType !== 'webcam' ||
    bay.agentId !== null ||
    bay.agentRef !== null ||
    bay.ipAddress !== null ||
    bay.rtspUrl !== null ||
    bay.eventCount !== 0 ||
    bay.stockReviewCount !== 0 ||
    !complete(bay.readings, bay.readingCount) ||
    !complete(bay.items, bay.itemCount) ||
    !complete(bay.changes, bay.changeCount) ||
    !complete(bay.linkedChanges, bay.linkedChangeCount)
  )
    return refuse();

  const readingIds = new Set(bay.readings.map((row) => row.id));
  const itemIds = new Set(bay.items.map((row) => row.id));
  const changeIds = new Set(bay.changes.map((row) => row.id));
  if (
    bay.readings.some(
      (row) =>
        row.organizationId !== bay.organizationId ||
        row.cameraId !== bay.id ||
        row.sourceRoomId !== bay.roomId ||
        row.fixtureCameraId !== bay.id ||
        !['needs_review', 'approved', 'rejected', 'discarded'].includes(row.status),
    ) ||
    bay.items.some(
      (row) => row.organizationId !== bay.organizationId || row.roomId !== bay.roomId,
    ) ||
    bay.changes.some(
      (row) =>
        row.organizationId !== bay.organizationId ||
        !itemIds.has(row.inventoryItemId) ||
        (row.inferenceResultId !== null && !readingIds.has(row.inferenceResultId)) ||
        (row.undoOfChangeId !== null && !changeIds.has(row.undoOfChangeId)),
    )
  )
    return refuse();

  const linked = new Map(
    bay.changes.filter((row) => row.inferenceResultId !== null).map((row) => [row.id, row]),
  );
  if (
    linked.size !== bay.linkedChanges.length ||
    bay.linkedChanges.some((row) => {
      const local = linked.get(row.id);
      return (
        row.organizationId !== local?.organizationId ||
        row.inventoryItemId !== local.inventoryItemId ||
        row.inferenceResultId !== local.inferenceResultId ||
        row.undoOfChangeId !== local.undoOfChangeId
      );
    })
  )
    return refuse();

  return {
    changeIds: [...changeIds],
    readingIds: [...readingIds],
    cameraId: bay.id,
    itemIds: [...itemIds],
    roomId: bay.roomId,
  };
}
