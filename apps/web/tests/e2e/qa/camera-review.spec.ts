import { expect, test, type Page, type Request } from '@playwright/test';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { putAwayNotOnListReading, takeReading } from '../helpers/qa-camera-review-fixture';
import {
  seedBayItem,
  seedReading,
  seedReviewBay,
  teardownReviewBay,
  type QaReviewBay,
} from '../helpers/qa-camera-review';
import { qaServiceClient } from '../helpers/qa-org';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);
test.describe.configure({ mode: 'serial' });

// A retry starts a new worker, and therefore a fresh, independently owned bay.
const RUN = Date.now().toString(36);
const ITEM_NAME = `QA Review Gloves ${RUN}`;
let bay: QaReviewBay;
let item: Awaited<ReturnType<typeof seedBayItem>>;

function service(): SupabaseClient<Database> {
  return qaServiceClient() as SupabaseClient<Database>;
}

async function readItem(id: string) {
  const { data, error } = await service()
    .from('inventory_items')
    .select('*')
    .eq('organization_id', bay.orgId)
    .eq('id', id)
    .single();
  if (error) throw error;
  return data;
}

async function readResult(id: string) {
  const { data, error } = await service()
    .from('inference_results')
    .select('status, reviewed_by, summary')
    .eq('organization_id', bay.orgId)
    .eq('camera_id', bay.cameraId)
    .eq('id', id)
    .single();
  if (error) throw error;
  return data;
}

async function linkedChanges(resultId: string) {
  const { data, count, error } = await service()
    .from('inventory_changes')
    .select('id, source, quantity_delta, inventory_item_id', { count: 'exact' })
    .eq('organization_id', bay.orgId)
    .eq('inference_result_id', resultId)
    .order('id');
  if (error) throw error;
  expect(data).toHaveLength(count ?? -1);
  return data;
}

async function aliases() {
  const { data, count, error } = await service()
    .from('org_item_aliases')
    .select('*', { count: 'exact' })
    .eq('organization_id', bay.orgId)
    .order('id');
  if (error) throw error;
  expect(data).toHaveLength(count ?? -1);
  return data;
}

async function paperTowelsInBay() {
  const { data, count, error } = await service()
    .from('inventory_items')
    .select('id, quantity_on_hand, unit, canonical_item_id', { count: 'exact' })
    .eq('organization_id', bay.orgId)
    .eq('room_id', bay.roomId)
    .eq('canonical_item_id', bay.baselinePaperTowels.canonicalItemId)
    .order('id');
  if (error) throw error;
  // The query deliberately counts by product key, so a renamed duplicate fails too.
  expect(data).toHaveLength(count ?? -1);
  return data;
}

function isPostTo(path: string) {
  return (request: Request) =>
    request.method() === 'POST' && new URL(request.url()).pathname === path;
}

function replay(page: Page, request: Request) {
  const data: unknown = request.postDataJSON();
  return page.request.post(request.url(), {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
}

test.beforeAll(async () => {
  bay = await seedReviewBay(RUN);
  item = await seedBayItem({ bay, name: ITEM_NAME, quantity: 5, unit: 'box' });
});

test.afterAll(async () => {
  // Also runs after failed assertions or a later seed failure. If setup never
  // returns, it removes only a proven-empty room; uncertain tagged bays stay
  // available for recovery after GitHub verifies this attempt completed.
  if (bay) await teardownReviewBay(bay.cameraId);
});

test('a typed camera count changes stock once, and Activity undo restores it once', async ({
  page,
}) => {
  const resultId = await seedReading(
    bay,
    takeReading({
      orgId: bay.orgId,
      cameraId: bay.cameraId,
      roomId: bay.roomId,
      itemId: item.id,
      label: ITEM_NAME,
      brand: 'QA',
      name: 'Gloves',
      packageType: 'box',
      quantity: 1,
      capturedAt: item.created_at,
      run: RUN,
    }),
    item.created_at,
  );
  const aliasesBefore = await aliases();
  expect((await readItem(item.id)).quantity_on_hand).toBe(5);
  expect(await linkedChanges(resultId)).toHaveLength(0);

  await page.goto(`/inventory/review?camera=${bay.cameraId}#camera-review-${resultId}`);
  // The badge is in the article header, outside the linked answer region.
  const card = page.getByRole('article').filter({
    has: page.locator(`#camera-review-${resultId}`),
  });
  const quantity = card.getByRole('spinbutton', {
    name: 'How many boxes were taken?',
    exact: true,
  });
  const confirm = card.getByRole('button', { name: 'Confirm change', exact: true });
  await expect(card.getByText('How many?', { exact: true })).toBeVisible();
  await expect(quantity).toHaveValue('');
  // One confirm on the card, and no one-tap: it waits for a typed count.
  await expect(confirm).toHaveCount(1);
  await expect(confirm).toBeDisabled();
  // A different number from the unchecked guess proves the typed count wins.
  await quantity.fill('2');
  await expect(confirm).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse((candidate) =>
      isPostTo(`/api/inference-results/${resultId}/review`)(candidate.request()),
    ),
    confirm.click(),
  ]);
  expect(await response.finished()).toBeNull();
  expect(response.status()).toBe(200);
  const request = response.request();
  expect(request.postDataJSON()).toEqual({
    action: 'approve_items',
    items: [{ source_index: 0, inventory_item_id: item.id, quantity: -2 }],
  });
  await expect(card).toHaveCount(0, { timeout: 15_000 });

  expect(await readResult(resultId)).toMatchObject({
    status: 'approved',
    reviewed_by: bay.adminUserId,
  });
  const changes = await linkedChanges(resultId);
  expect(changes).toHaveLength(1);
  const change = changes[0]!;
  expect(change).toMatchObject({
    source: 'camera',
    quantity_delta: -2,
    inventory_item_id: item.id,
  });
  expect((await readItem(item.id)).quantity_on_hand).toBe(3);
  expect(await aliases()).toEqual(aliasesBefore);

  const repeatedDecision = await replay(page, request);
  expect(repeatedDecision.status()).toBe(409);
  expect(await repeatedDecision.json()).toMatchObject({
    ok: false,
    error: { code: 'already_reviewed' },
  });
  expect(await linkedChanges(resultId)).toEqual(changes);
  expect((await readItem(item.id)).quantity_on_hand).toBe(3);
  expect(await aliases()).toEqual(aliasesBefore);

  await page.goto(`/timeline?item=${encodeURIComponent(ITEM_NAME)}`);
  const dialog = page.getByRole('dialog');
  // The server-rendered Details button can appear before its click handler is
  // hydrated. Retry only opening this read-only dialog, never the Undo write.
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await page
        .getByRole('button', { name: `View details for ${ITEM_NAME}`, exact: true })
        .click({ timeout: 2_000 });
    }
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  const [undoResponse] = await Promise.all([
    page.waitForResponse((candidate) =>
      isPostTo(`/api/inventory/changes/${change.id}/undo`)(candidate.request()),
    ),
    dialog.getByRole('button', { name: 'Undo this change', exact: true }).click(),
  ]);
  expect(await undoResponse.finished()).toBeNull();
  expect(undoResponse.status()).toBe(200);
  await expect(page.getByText('Count put back', { exact: true })).toBeVisible();

  expect((await readItem(item.id)).quantity_on_hand).toBe(5);
  const corrections = await service()
    .from('inventory_changes')
    .select('id, source, quantity_delta, inventory_item_id', { count: 'exact' })
    .eq('organization_id', bay.orgId)
    .eq('undo_of_change_id', change.id);
  if (corrections.error) throw corrections.error;
  expect(corrections.count).toBe(1);
  expect(corrections.data).toHaveLength(1);
  expect(corrections.data[0]).toMatchObject({
    source: 'correction',
    quantity_delta: 2,
    inventory_item_id: item.id,
  });

  const repeatedUndo = await page.request.post(`/api/inventory/changes/${change.id}/undo`, {
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(repeatedUndo.status()).toBe(409);
  expect((await readItem(item.id)).quantity_on_hand).toBe(5);
  const afterUndoReplay = await service()
    .from('inventory_changes')
    .select('id', { count: 'exact' })
    .eq('organization_id', bay.orgId)
    .eq('undo_of_change_id', change.id);
  if (afterUndoReplay.error) throw afterUndoReplay.error;
  expect(afterUndoReplay.count).toBe(1);
  expect(afterUndoReplay.data).toEqual([{ id: corrections.data[0]!.id }]);
});

test('a typed shelf count reuses the product and its retry returns the same room item', async ({
  page,
}) => {
  const baselineBefore = await readItem(bay.baselinePaperTowels.id);
  const resultId = await seedReading(
    bay,
    putAwayNotOnListReading({
      orgId: bay.orgId,
      cameraId: bay.cameraId,
      roomId: bay.roomId,
      label: 'QA Paper Towels',
      brand: 'QA',
      name: 'Paper Towels',
      packageType: 'packet',
      quantity: 2,
      capturedAt: item.created_at,
      run: RUN,
    }),
    item.created_at,
  );
  expect(await paperTowelsInBay()).toHaveLength(0);
  expect(await linkedChanges(resultId)).toHaveLength(0);
  await page.goto(`/inventory/review?camera=${bay.cameraId}#camera-review-${resultId}`);
  const card = page.locator(`#camera-review-${resultId}`);
  const shelfCount = card.getByRole('spinbutton', {
    name: 'How many are on the shelf now?',
    exact: true,
  });
  const add = card.getByRole('button', {
    name: `Add QA Paper Towels to ${bay.roomName}`,
    exact: true,
  });
  await expect(shelfCount).toHaveValue('');
  await expect(add).toBeDisabled();
  await expect(
    card.getByRole('button', { name: new RegExp(`^Add 2 .* to ${bay.roomName}$`) }),
  ).toHaveCount(0);

  // A stale tab cannot submit the unchecked camera count behind this form.
  const staleAdd = await page.request.post(`/api/inference-results/${resultId}/add-to-room`, {
    headers: { Origin: new URL(page.url()).origin },
    data: { display_name: 'QA Paper Towels', quantity_on_shelf: 2, count_from_camera: true },
  });
  expect(staleAdd.status()).toBe(409);
  expect(await staleAdd.json()).toMatchObject({ ok: false, error: { code: 'count_needed' } });
  expect(await paperTowelsInBay()).toHaveLength(0);
  expect(await linkedChanges(resultId)).toHaveLength(0);
  expect(await readResult(resultId)).toMatchObject({ status: 'needs_review' });

  await shelfCount.fill('3');
  await expect(add).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse((candidate) =>
      isPostTo(`/api/inference-results/${resultId}/add-to-room`)(candidate.request()),
    ),
    add.click(),
  ]);
  expect(await response.finished()).toBeNull();
  expect(response.status()).toBe(200);
  const request = response.request();
  expect(request.postDataJSON()).toEqual({ display_name: 'QA Paper Towels', quantity_on_shelf: 3 });
  await expect(page.getByText(`Added to ${bay.roomName}`, { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0, { timeout: 15_000 });

  const addedItems = await paperTowelsInBay();
  expect(addedItems).toHaveLength(1);
  const addedItem = addedItems[0]!;
  expect(addedItem).toMatchObject({
    quantity_on_hand: 3,
    unit: 'packet',
    canonical_item_id: bay.baselinePaperTowels.canonicalItemId,
  });
  expect(await readResult(resultId)).toMatchObject({
    status: 'rejected',
    summary: { review_resolution: 'added_to_room', added_inventory_item_id: addedItem.id },
  });
  expect(await linkedChanges(resultId)).toHaveLength(0);
  expect(await readItem(bay.baselinePaperTowels.id)).toEqual(baselineBefore);

  const repeatedAdd = await replay(page, request);
  expect(repeatedAdd.status()).toBe(200);
  expect(await repeatedAdd.json()).toMatchObject({
    ok: true,
    data: { replayed: true, inventory_item_id: addedItem.id },
  });
  expect(await paperTowelsInBay()).toEqual(addedItems);
  expect(await linkedChanges(resultId)).toHaveLength(0);
  expect(await readItem(bay.baselinePaperTowels.id)).toEqual(baselineBefore);
});
