import { describe, expect, it } from 'vitest';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
import { resolveReviewLines, reviewDocument } from '../purchase-review';
describe('exception purchase review', () => {
  it('resolves eleven exact mappings and asks only for the remaining line', () => {
    const f = reviewFixture();
    const rows = resolveReviewLines(f.document, [], f.mappings, f.products);
    expect(rows.filter((entry) => entry.matched)).toHaveLength(11);
    expect(rows.filter((entry) => entry.issue).map((entry) => entry.line.id)).toEqual(['12']);
  });
  it('does not choose between incompatible mappings or two inventory rooms', () => {
    const f = reviewFixture();
    const other = {
      ...f.mappings[0]!,
      product: {
        ...f.products[0]!,
        id: '00000000-0000-4000-8000-999999999999',
        room: 'Other room',
      },
    };
    expect(
      resolveReviewLines(f.document, [], [...f.mappings, other], f.products)[0]!.issue,
    ).not.toBeNull();
  });
  it('invalidates a formerly matched line after supplier SKU or unit edits', () => {
    const f = reviewFixture();
    f.document.lines[0]!.product.sku = 'OTHER';
    expect(resolveReviewLines(f.document, [], f.mappings, f.products)[0]!.matched).toBe(false);
  });
  it('keeps unknown quantity null and converts only an explicit rational pack', () => {
    const f = reviewFixture();
    f.document.lines[0]!.quantity = null;
    expect(resolveReviewLines(f.document, [], f.mappings, f.products)[0]!.quantity).toBeNull();
    f.document.lines[0]!.quantity = '2.00';
    expect(
      resolveReviewLines(
        f.document,
        [{ lineId: '1', inventoryItemId: f.products[0]!.id, numerator: '12', denominator: '1' }],
        f.mappings,
        f.products,
      )[0]!.quantity,
    ).toBe('24');
  });
  it('recomputes trust instead of accepting forged balanced arithmetic', () => {
    const f = reviewFixture();
    f.document.amounts.gross = '1.00';
    expect(reviewDocument(f.document).trust.arithmetic).toBe('mismatch');
  });
  it('requires an explicit conversion even when the source quantity is unknown', () => {
    const f = reviewFixture();
    f.document.lines[0]!.quantity = null;
    const rows = resolveReviewLines(
      f.document,
      [{ lineId: '1', inventoryItemId: f.products[0]!.id, numerator: '', denominator: '' }],
      f.mappings,
      f.products,
    );
    expect(rows[0]!.issue).toBe('Check the quantity and exact pack conversion.');
  });
});
