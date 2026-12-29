import { expect, type Page } from '@playwright/test';
import { reviewListSchema } from '../../../lib/invoices/purchase-review';

export type SavedReview = ReturnType<typeof reviewListSchema.parse>['reviews'][number];

/** Follow the existing review pages without assuming a new UUID is on page one. */
export async function openSavedReviews(page: Page, matches: (entry: SavedReview) => boolean) {
  const listResponse = (after: string | null) =>
    page.waitForResponse((response) => {
      const target = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        target.pathname === '/api/buy/purchase-review' &&
        !target.searchParams.has('id') &&
        target.searchParams.get('after') === after
      );
    });
  let response = listResponse(null);
  await page.getByRole('button', { name: 'Review invoices and receipts', exact: true }).click();
  const cursors = new Set<string>();
  for (;;) {
    const result = await response;
    expect(result.status()).toBe(200);
    const list = reviewListSchema.parse(((await result.json()) as { data: unknown }).data);
    if (list.reviews.some(matches)) break;
    // Retained runs legitimately put a new UUID beyond the first 50 reviews.
    // Exercise the real next page once per cursor, never retry the same click.
    expect(list.next, 'The saved review must be reachable through pagination').not.toBeNull();
    const next = list.next!;
    expect(cursors.has(next), 'Review pagination must advance').toBe(false);
    expect(cursors.size, 'Bounded retained-fixture traversal').toBeLessThan(20);
    cursors.add(next);
    response = listResponse(next);
    await page.getByRole('button', { name: 'More saved reviews', exact: true }).click();
  }
}
