/**
 * Critical flows 2–4 (PM-354): the Add Stock sheet's photo, describe, and
 * manual-completion paths, end to end against the real app.
 *
 * Deterministic by design: ONLY the LLM parse endpoints are stubbed at the
 * network layer (`/api/chat/parse`, `/api/inventory/photo-parse` — they call
 * Claude live and are covered by their own unit suites). Everything downstream
 * is real: the confirm step, the room picker, `/api/chat/confirm`, the DB
 * write, and the inventory list render.
 *
 * Data rules: created items use unique per-run names and are hard-deleted in
 * afterAll (tests/e2e/README.md).
 */
import { test, expect, type Page } from '@playwright/test';
import { deleteQaItemsByName } from '../helpers/qa-org';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

const RUN = `${Date.now().toString(36)}`;
const DESCRIBE_ITEM = `QA Describe Broom ${RUN}`;
const MANUAL_ITEM = `QA Manual Bleach ${RUN}`;
const PHOTO_ITEM = `QA Photo Soap ${RUN}`;

test.afterAll(async () => {
  await deleteQaItemsByName([DESCRIBE_ITEM, MANUAL_ITEM, PHOTO_ITEM]);
});

/** Stub the describe-parse LLM endpoint with a fixed item list. */
async function stubDescribeParse(
  page: Page,
  items: { name: string; quantity: number | null; unit: string }[],
) {
  await page.route('**/api/chat/parse', (route) =>
    route.fulfill({ json: { ok: true, data: { items } } }),
  );
}

/** Open the Add Stock sheet from /inventory and switch to the Describe mode. */
async function openDescribeMode(page: Page) {
  await page.goto('/inventory?add=1');
  const dialog = page.getByRole('dialog', { name: 'Add inventory item' });
  await expect(dialog).toBeVisible();
  await dialog.getByText('Describe it').click();
  return dialog;
}

/** Complete the shared confirm step: pick the QA room and save N items.
 *  Scoped to the dialog — the inventory page BEHIND it has a room card that
 *  also matches the accessible name 'QA Pantry'. */
async function confirmIntoQaPantry(page: Page, count: number) {
  const dialog = page.getByRole('dialog', { name: 'Add inventory item' });
  await dialog.getByRole('button', { name: 'QA Pantry' }).click();
  await dialog.getByRole('button', { name: `Add ${count} item${count === 1 ? '' : 's'}` }).click();
  // The sheet closes only after /api/chat/confirm succeeds — waiting here keeps
  // the following navigation from killing the in-flight save. Generous: the
  // confirm resolves canonicals + inserts for real, under worker contention.
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

test('describe path: parsed item is confirmed into a room and lands in inventory', async ({
  page,
}) => {
  await stubDescribeParse(page, [{ name: DESCRIBE_ITEM, quantity: 4, unit: 'ea' }]);
  const dialog = await openDescribeMode(page);

  await dialog.getByPlaceholder('What did you get?').fill(`4 ${DESCRIBE_ITEM}`);
  await dialog.getByRole('button', { name: /add to inventory/i }).click();

  // Confirm step: the parsed row is editable and the room is required.
  await expect(page.getByPlaceholder('Item name').first()).toHaveValue(DESCRIBE_ITEM);
  await confirmIntoQaPantry(page, 1);

  // The sheet closes back to the list; the item is really in the org.
  // Inventory opens on the room view (PM-427), so switch to the per-item list.
  await page.goto('/inventory');
  await page.getByRole('button', { name: 'By item', exact: true }).click();
  await expect(page.getByText(DESCRIBE_ITEM).first()).toBeVisible({ timeout: 15_000 });
});

test('manual completion: a row with no quantity blocks saving until filled in (PM-294)', async ({
  page,
}) => {
  // The old "Type it in" manual form lives inside the describe path's confirm
  // step now — the manual work is editing the row. quantity:null exercises the
  // no-silent-defaults gate.
  await stubDescribeParse(page, [{ name: MANUAL_ITEM, quantity: null, unit: 'bottle' }]);
  const dialog = await openDescribeMode(page);

  await dialog.getByPlaceholder('What did you get?').fill(`some ${MANUAL_ITEM}`);
  await dialog.getByRole('button', { name: /add to inventory/i }).click();

  // Room picked but quantity missing → submit stays disabled, row flagged.
  await dialog.getByRole('button', { name: 'QA Pantry' }).click();
  const submit = dialog.getByRole('button', { name: 'Add 1 item' });
  await expect(submit).toBeDisabled();
  await expect(dialog.getByLabel('Quantity').first()).toHaveAttribute('aria-invalid', 'true');

  await dialog.getByLabel('Quantity').first().fill('6');
  await expect(submit).toBeEnabled();
  await submit.click();
  // Same save-completion sync as confirmIntoQaPantry: navigating during the
  // in-flight confirm POST would silently drop the item.
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  await page.goto('/inventory');
  await page.getByRole('button', { name: 'By item', exact: true }).click();
  await expect(page.getByText(MANUAL_ITEM).first()).toBeVisible({ timeout: 15_000 });
});

test('photo path: uploaded photo parses to rows and saves into the room', async ({ page }) => {
  await page.route('**/api/inventory/photo-parse', (route) =>
    route.fulfill({
      json: { ok: true, data: { items: [{ name: PHOTO_ITEM, quantity: 2, unit: 'bar' }] } },
    }),
  );

  await page.goto('/inventory?add=1');
  const dialog = page.getByRole('dialog', { name: 'Add inventory item' });
  await expect(dialog).toBeVisible();

  // Photo is the default mode. The picker input is a hidden file input — the
  // one place a CSS locator is unavoidable (no role is exposed for it).
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
      '1f15c4890000000d49444154789c626001000000ffff03000006000557' +
      'bfabd40000000049454e44ae426082',
    'hex',
  );
  await dialog
    .locator('input[type=file]')
    .first()
    .setInputFiles({ name: 'qa-shelf.png', mimeType: 'image/png', buffer: png });
  await dialog.getByRole('button', { name: /read photo/i }).click();

  await expect(page.getByPlaceholder('Item name').first()).toHaveValue(PHOTO_ITEM);
  await confirmIntoQaPantry(page, 1);

  await page.goto('/inventory');
  await page.getByRole('button', { name: 'By item', exact: true }).click();
  await expect(page.getByText(PHOTO_ITEM).first()).toBeVisible({ timeout: 15_000 });
});
