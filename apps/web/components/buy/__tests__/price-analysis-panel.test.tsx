import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PriceAnalysisPanel } from '../price-analysis-panel';
import { buildPriceAnalysis } from '@/lib/pricing/price-analysis';
import { offerFixture, priceRequest } from '@/lib/pricing/__tests__/price-evidence-fixture';

function value() {
  const request = { ...priceRequest, requiredUnits: '13' };
  const offer = offerFixture();
  offer.costs.tax = { state: 'unknown', amountMinor: null, basis: 'order' };
  return {
    comparison: { rows: [], notes: [] },
    canRefresh: false,
    refresh: null,
    analysis: buildPriceAnalysis({
      organizationId: request.organizationId,
      productId: request.productId,
      destinationId: request.destinationId,
      asOf: request.asOf,
      plan: request.plan,
      requiredUnits: '13',
      stored: [
        {
          id: 'stored-point',
          comparison_evidence: {
            version: 'stored-comparison-v1',
            offer,
            request,
            availableAt: request.asOf,
          },
        },
      ],
      legacy: [],
      purchases: [],
      cash: [],
      allocations: [],
      financialAccess: 'available',
    }),
  };
}
describe('price analysis presentation', () => {
  it('shows quantity, excess, separate costs, unknowns, timestamps and unsafe delivery without recommending waiting', () => {
    render(
      <PriceAnalysisPanel value={value()} busy={false} onQuantity={vi.fn()} onRefresh={vi.fn()} />,
    );
    expect(screen.getByLabelText('Required units')).toHaveValue('13');
    expect(screen.getByText(/2 packs · 24 each supplied · 11 excess/)).toBeInTheDocument();
    expect(screen.getByText('No verified delivered winner')).toBeInTheDocument();
    expect(screen.getByText(/Delivered total: Unknown/)).toBeInTheDocument();
    expect(screen.getByText(/Delivery feasibility: not established/)).toBeInTheDocument();
    expect(screen.getByText(/Observed .* expires/)).toBeInTheDocument();
    expect(screen.getByText(/Customer waiting advice is disabled/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Check current prices/ })).toBeNull();
  });
  it('presents only stored observations, separately dated, and makes a provider check explicit', () => {
    const onRefresh = vi.fn(),
      onQuantity = vi.fn();
    render(
      <PriceAnalysisPanel
        value={{ ...value(), canRefresh: true }}
        busy={false}
        onRefresh={onRefresh}
        onQuantity={onQuantity}
      />,
    );
    expect(onRefresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(/Observed quote history/));
    const table = screen.getByRole('table', { name: 'Original observations only' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('Insufficient evidence')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Required units'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare quantity' }));
    expect(onQuantity).toHaveBeenCalledWith('25');
    fireEvent.click(screen.getByRole('button', { name: 'Check current prices · uses AI credit' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
