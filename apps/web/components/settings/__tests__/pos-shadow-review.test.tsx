import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { PosShadowReview } from '../pos-shadow-review';
import type { PosShadowReview as Review } from '@/lib/pos/normalize';

const review: Review = {
  mode: 'shadow',
  stockEffects: 0,
  supplierSpendEffect: 'none',
  demand: [],
  revisions: [
    {
      observationId: 'observation',
      provider: 'square',
      connectionId: 'connection',
      objectId: 'sale',
      revision: '1',
      kind: 'sale',
      occurredAt: null,
      businessDate: '2026-10-19',
      ingestedAt: '2026-10-25T12:00:00Z',
      status: 'observation',
      reason: null,
      lines: [
        {
          id: 'line',
          label: 'Cable 2m',
          catalogItemId: 'sku2',
          variantKey: '2m',
          inventoryItemId: null,
          unit: null,
          observedQuantity: null,
          observedUnit: null,
          quantityDelta: null,
          stockDelta: '0',
          status: 'mapping_required',
          reason: 'Quantity or unit is unknown.',
          cutover: 'unknown_cutoff',
          authority: 'undeclared',
        },
      ],
    },
  ],
};
describe('POS shadow review', () => {
  it('keeps unsupported lines visible with no stock approval or forged zero', () => {
    const { container } = render(<PosShadowReview review={review} />);
    expect(screen.getByText('Observation preview')).toBeInTheDocument();
    expect(screen.getByText(/This preview does not apply stock changes/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review stock authority' })).toHaveAttribute(
      'href',
      '#stock-authority-title',
    );
    expect(screen.getByText(/Exact mapping needed/)).toBeInTheDocument();
    expect(screen.getByText(/Recorded quantity: unknown/)).toBeInTheDocument();
    expect(container.querySelector('details')?.open).toBe(true);
    expect(container.querySelector('form,button,input')).toBeNull();
    expect(screen.queryByRole('link', { name: 'View item' })).not.toBeInTheDocument();
  });
  it('escapes source text rather than treating it as instructions or markup', () => {
    const hostile = structuredClone(review);
    hostile.revisions[0]!.lines[0]!.label = '<script>purchase()</script>';
    const { container } = render(<PosShadowReview review={hostile} />);
    expect(screen.getByText('<script>purchase()</script>')).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
  });
  it('shows an honest retry on failure and hides a truly empty observation section', () => {
    const { rerender, container } = render(<PosShadowReview review={null} unavailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('status is unknown');
    expect(screen.getByRole('link', { name: 'Reload observations' })).toHaveAttribute(
      'href',
      '/settings/purchasing#pos-shadow-heading',
    );
    rerender(<PosShadowReview review={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
