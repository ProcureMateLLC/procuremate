import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AiCreditBanner } from '../ai-credit-banner';

describe('AiCreditBanner', () => {
  it('stays out of the workspace before the 90% action threshold', () => {
    const { container } = render(
      <AiCreditBanner pctUsed={89} blocked={false} canManage={true} purchasedRemainingMicros={0} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('links managers to the canonical AI credit settings at 90%', () => {
    render(
      <AiCreditBanner pctUsed={90} blocked={false} canManage={true} purchasedRemainingMicros={0} />,
    );
    expect(screen.getByText(/90% used/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /manage ai credit/i })).toHaveAttribute(
      'href',
      '/settings/ai-usage',
    );
  });

  it('gives staff a useful status without linking to an admin-only page', () => {
    render(
      <AiCreditBanner
        pctUsed={95}
        blocked={false}
        canManage={false}
        purchasedRemainingMicros={0}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/workspace manager can add more/i);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('uses the paused state when no credit remains', () => {
    render(<AiCreditBanner pctUsed={100} blocked canManage={true} purchasedRemainingMicros={0} />);
    expect(screen.getByText(/ai is paused/i)).toBeInTheDocument();
  });

  it('acknowledges purchased credit instead of asking the manager to buy more', () => {
    render(
      <AiCreditBanner
        pctUsed={100}
        blocked={false}
        canManage={true}
        purchasedRemainingMicros={5_000_000}
      />,
    );
    expect(screen.getByText(/500 purchased Argus tokens are still available/i)).toBeInTheDocument();
    expect(screen.queryByText(/add credit now/i)).toBeNull();
  });
});
