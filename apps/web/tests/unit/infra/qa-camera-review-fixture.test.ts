import { describe, expect, it } from 'vitest';
import { isReviewableInferenceContent, isTextContractResult } from '@/lib/agent/result-routing';
import {
  addFromReadingOffer,
  buildPendingInferenceReviews,
  countUncheckedQuestion,
} from '@/lib/inventory/pending-inference';
import {
  canRecoverQaCamera,
  isVerifiedCompletedAttempt,
} from '../../e2e/helpers/qa-camera-fixture';
import {
  parseQaReviewFixture,
  putAwayNotOnListReading,
  reviewTeardownPlan,
  takeReading,
  type QaReviewFixture,
  type QaReviewSnapshot,
} from '../../e2e/helpers/qa-camera-review-fixture';

const marker: QaReviewFixture = {
  suite: 'camera-review-v1',
  repository: 'ProcureMateLLC/procuremate',
  roomName: 'QA Review Bay abc123',
  owner: { kind: 'github', runId: '36356617504', attempt: 1 },
};
const expected = { organizationId: 'qa-org', cameraId: 'camera-1', fixture: marker };
const inputs = {
  orgId: 'qa-org',
  cameraId: 'camera-1',
  roomId: 'room-1',
  label: 'QA Review Gloves abc123',
  brand: 'QA',
  name: 'Gloves',
  packageType: 'box',
  quantity: 1,
  capturedAt: '2026-10-19T02:00:01Z',
  run: 'abc123',
};
const itemId = '11111111-2222-4333-8444-555555555555';

function asQueueRow(row: ReturnType<typeof takeReading>) {
  return {
    ...row,
    id: 'reading-1',
    thumbnail_url: null,
    thumbnail_path: null,
    camera_label: marker.roomName,
    room_id: row.source_room_id,
    room_name: marker.roomName,
  };
}

function snapshot(): QaReviewSnapshot {
  const readings = ['needs_review', 'approved', 'rejected', 'discarded'].map((status, index) => ({
    id: `reading-${index}`,
    organizationId: 'qa-org',
    cameraId: 'camera-1',
    sourceRoomId: 'room-1',
    status,
    fixtureCameraId: 'camera-1',
  }));
  const changes = [
    {
      id: 'change-1',
      organizationId: 'qa-org',
      inventoryItemId: 'item-1',
      inferenceResultId: 'reading-1',
      undoOfChangeId: null,
    },
    {
      id: 'undo-1',
      organizationId: 'qa-org',
      inventoryItemId: 'item-1',
      inferenceResultId: null,
      undoOfChangeId: 'change-1',
    },
    {
      id: 'manual-1',
      organizationId: 'qa-org',
      inventoryItemId: 'item-1',
      inferenceResultId: null,
      undoOfChangeId: null,
    },
  ];
  return {
    id: 'camera-1',
    organizationId: 'qa-org',
    roomId: 'room-1',
    roomName: marker.roomName,
    connectionType: 'webcam',
    agentId: null,
    agentRef: null,
    ipAddress: null,
    rtspUrl: null,
    fixture: structuredClone(marker),
    readings,
    readingCount: readings.length,
    items: [{ id: 'item-1', organizationId: 'qa-org', roomId: 'room-1' }],
    itemCount: 1,
    changes,
    changeCount: changes.length,
    linkedChanges: [changes[0]!],
    linkedChangeCount: 1,
    eventCount: 0,
    stockReviewCount: 0,
  };
}

describe('QA review reading builders', () => {
  it('makes an uncounted take the real queue admits and a person can answer', () => {
    const row = takeReading({ ...inputs, itemId });
    expect(row.status).toBe('needs_review');
    expect(row.monitoring_config_revision).toBe('qa-review:abc123');
    expect(row.summary).not.toHaveProperty('quantity_evidence');
    expect(isTextContractResult(row.summary)).toBe(true);
    expect(
      isReviewableInferenceContent({ summary: row.summary, pendingDeltas: row.pending_deltas }),
    ).toBe(true);
    const cards = buildPendingInferenceReviews([asQueueRow(row)]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      countUnchecked: true,
      issues: [],
      guidance: { blocksApproval: false },
      deltas: [{ suggestedInventoryItemId: itemId, signedQuantity: -1 }],
      reviewContext: { direction: 'remove', quantity: 1 },
    });
    expect(countUncheckedQuestion(cards[0]!)).toBe(
      `The camera saw ${inputs.label} taken but could not count them. Check the shelf and set how many before you confirm.`,
    );
  });

  it('makes an unchecked not-on-list put-away ask for a typed shelf count', () => {
    const row = putAwayNotOnListReading({
      ...inputs,
      label: 'QA Paper Towels',
      name: 'Paper Towels',
      packageType: 'packet',
      quantity: 2,
    });
    expect(row.summary).not.toHaveProperty('quantity_evidence');
    expect(row.pending_deltas[0]).not.toHaveProperty('inventory_item_id');
    expect(row.pending_deltas[0]).not.toHaveProperty('suggested_inventory_item_id');
    const review = buildPendingInferenceReviews([asQueueRow(row)])[0]!;
    expect(review.countUnchecked).toBe(true);
    expect(addFromReadingOffer({ ...review, sameProductPending: false })).toEqual({
      addedSince: [],
      primary: true,
      ask: 'count_on_shelf',
      shelfCount: null,
      name: 'QA Paper Towels',
      packageType: 'packet',
      sameNameItemId: null,
    });
  });
});

describe('QA review marker and recovery ownership', () => {
  it('accepts only its own strict suite marker and does not broaden Argus', () => {
    expect(parseQaReviewFixture({ qa_camera_fixture: marker })).toEqual(marker);
    expect(parseQaReviewFixture({})).toBeNull();
    for (const change of [
      { suite: 'argus-camera-v1' },
      { repository: 'other/repo' },
      { roomName: 'Customer Pantry' },
      { extra: true },
      { owner: { ...marker.owner, extra: true } },
    ])
      expect(() => parseQaReviewFixture({ qa_camera_fixture: { ...marker, ...change } })).toThrow();
  });

  it('shares exact-attempt verification but only review recovery admits nightly', () => {
    const current = { kind: 'github' as const, runId: '36357973414', attempt: 2 };
    const response = {
      id: Number(marker.owner.kind === 'github' ? marker.owner.runId : 0),
      run_attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      path: '.github/workflows/qa-nightly.yml',
      repository: { full_name: marker.repository },
    };
    const allowed = ['.github/workflows/test.yml', '.github/workflows/qa-nightly.yml'];
    expect(isVerifiedCompletedAttempt(marker.owner, current, response, allowed)).toBe(true);
    expect(isVerifiedCompletedAttempt(marker.owner, current, response)).toBe(false);
    expect(canRecoverQaCamera({ ...marker, suite: 'argus-camera-v1' }, current, response)).toBe(
      false,
    );
    for (const change of [
      { status: 'in_progress' },
      { run_attempt: 2 },
      { id: 999 },
      { conclusion: null },
      { repository: { full_name: 'other/repo' } },
      { path: '.github/workflows/other.yml' },
    ])
      expect(
        isVerifiedCompletedAttempt(marker.owner, current, { ...response, ...change }, allowed),
      ).toBe(false);
    expect(isVerifiedCompletedAttempt(marker.owner, marker.owner, response, allowed)).toBe(false);
    expect(
      isVerifiedCompletedAttempt(
        { kind: 'local', executionId: 'local' },
        current,
        response,
        allowed,
      ),
    ).toBe(false);
  });
});

describe('reviewTeardownPlan', () => {
  it('plans all bay changes together before readings, camera, items and room', () => {
    expect(reviewTeardownPlan(snapshot(), expected)).toEqual({
      changeIds: ['change-1', 'undo-1', 'manual-1'],
      readingIds: ['reading-0', 'reading-1', 'reading-2', 'reading-3'],
      cameraId: 'camera-1',
      itemIds: ['item-1'],
      roomId: 'room-1',
    });
  });

  it('allows an empty owned bay left by an interrupted seed', () => {
    const bay = snapshot();
    Object.assign(bay, {
      readings: [],
      readingCount: 0,
      items: [],
      itemCount: 0,
      changes: [],
      changeCount: 0,
      linkedChanges: [],
      linkedChangeCount: 0,
    });
    expect(reviewTeardownPlan(bay, expected).readingIds).toEqual([]);
  });

  it('allows only the same local execution during normal teardown', () => {
    const local = { ...marker, owner: { kind: 'local' as const, executionId: 'local-run' } };
    const bay = { ...snapshot(), fixture: local };
    expect(reviewTeardownPlan(bay, { ...expected, fixture: local }).cameraId).toBe('camera-1');
    expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
  });

  it.each([
    ['camera identity', { id: 'other-camera' }],
    ['organization', { organizationId: 'customer-org' }],
    ['room name', { roomName: 'Customer Pantry' }],
    ['connection type', { connectionType: 'rtsp' }],
    ['old agent', { agentId: 'helper' }],
    ['current agent', { agentRef: 'helper' }],
    ['address', { ipAddress: '192.0.2.1' }],
    ['RTSP URL', { rtspUrl: 'rtsp://camera' }],
    ['event', { eventCount: 1 }],
    ['stock review', { stockReviewCount: 1 }],
    ['other owner', { fixture: { ...marker, owner: { kind: 'local', executionId: 'other' } } }],
    ['Argus marker', { fixture: { ...marker, suite: 'argus-camera-v1' } }],
    ['no marker', { fixture: null }],
  ])('refuses changed %s', (_label, change) => {
    expect(() => reviewTeardownPlan({ ...snapshot(), ...change }, expected)).toThrow(
      'Refusing to clean a QA review bay',
    );
  });

  it.each([
    'readingCount',
    'itemCount',
    'changeCount',
    'linkedChangeCount',
    'eventCount',
    'stockReviewCount',
  ] as const)('requires a complete finite %s', (field) => {
    for (const value of [null, -1, NaN, Infinity, 0.5, 999]) {
      expect(() => reviewTeardownPlan({ ...snapshot(), [field]: value }, expected)).toThrow(
        'Refusing to clean a QA review bay',
      );
    }
  });

  it.each([
    { fixtureCameraId: null },
    { cameraId: 'other-camera' },
    { sourceRoomId: 'other-room' },
    { organizationId: 'other-org' },
    { status: 'pending' },
    { status: 'applied' },
    { status: 'unknown-future-status' },
  ])('refuses a reading outside its marker, camera, room or organization: %j', (change) => {
    const bay = snapshot();
    bay.readings[0] = { ...bay.readings[0]!, ...change };
    expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
  });

  it('checks independently linked changes, including cross-bay references', () => {
    const bay = snapshot();
    bay.linkedChanges.push({
      ...bay.changes[0]!,
      id: 'foreign-change',
      inventoryItemId: 'foreign-item',
    });
    bay.linkedChangeCount = 2;
    expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
  });

  it.each(['linkedChanges', 'changes'] as const)(
    'refuses inconsistent complete %s reads',
    (field) => {
      const bay = snapshot();
      bay[field] = [];
      bay[field === 'changes' ? 'changeCount' : 'linkedChangeCount'] = 0;
      expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
    },
  );

  it.each([
    { inventoryItemId: 'foreign-item' },
    { organizationId: 'other-org' },
    { inferenceResultId: 'foreign-reading' },
    { undoOfChangeId: 'foreign-change' },
  ])('refuses change history outside the bay: %j', (change) => {
    const bay = snapshot();
    bay.changes[2] = { ...bay.changes[2]!, ...change };
    expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
  });

  it.each([{ roomId: 'other-room' }, { organizationId: 'other-org' }])(
    'refuses foreign items: %j',
    (change) => {
      const bay = snapshot();
      bay.items[0] = { ...bay.items[0]!, ...change };
      expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
    },
  );

  it.each(['readings', 'items', 'changes', 'linkedChanges'] as const)(
    'refuses duplicate IDs in %s',
    (field) => {
      const bay = snapshot();
      const counts = {
        readings: 'readingCount',
        items: 'itemCount',
        changes: 'changeCount',
        linkedChanges: 'linkedChangeCount',
      } as const;
      Object.assign(bay, { [field]: [...bay[field], bay[field][0]!] });
      bay[counts[field]] = bay[field].length;
      expect(() => reviewTeardownPlan(bay, expected)).toThrow('Refusing to clean a QA review bay');
    },
  );
});
