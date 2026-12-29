import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RestockHealthStrip } from '../restock-health-strip';
import type { RestockHealth } from '@/lib/buy/restock-health';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const health: RestockHealth = {
  productCount: 2,
  measuredCount: 1,
  countChecks: [{ itemId: 'i', name: 'Cable · Office' }],
  missingTargets: [{ itemId: 'j', name: 'Paper' }],
  limitedHistoryCount: 1,
  plansUnavailable: true,
  fullyStocked: false,
  moveCount: 1,
};
describe('Restock status actions', () => {
  it('keeps retry in place and exposes evidence, affected count and moves', () => {
    render(<RestockHealthStrip health={health} canDecide evidenceHref="?filter=all&focus=i" />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry plans' }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByRole('link', { name: /Verify count/ })).toHaveAttribute(
      'href',
      '/inventory/i',
    );
    expect(screen.getByRole('link', { name: 'Review item evidence' })).toHaveAttribute(
      'href',
      '?filter=all&focus=i',
    );
    expect(screen.getByRole('link', { name: /Move stock/ })).toHaveAttribute(
      'href',
      '/buy?tab=move',
    );
  });
  it('keeps staff guidance read-only', () => {
    render(<RestockHealthStrip health={health} canDecide={false} evidenceHref="?filter=all" />);
    expect(screen.queryByRole('link', { name: 'Set targets' })).toBeNull();
    expect(screen.getByRole('link', { name: 'View item targets' })).toBeInTheDocument();
  });
  it('restores keyboard focus without scrolling after a successful retry', () => {
    const { rerender } = render(
      <RestockHealthStrip health={health} canDecide evidenceHref="?filter=all" />,
    );
    screen.getByRole('button', { name: 'Retry plans' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Retry plans' }));
    rerender(
      <RestockHealthStrip
        health={{ ...health, plansUnavailable: false }}
        canDecide
        evidenceHref="?filter=all"
      />,
    );
    expect(screen.getByRole('heading', { name: 'Stock and planning' })).toHaveFocus();
  });
});
