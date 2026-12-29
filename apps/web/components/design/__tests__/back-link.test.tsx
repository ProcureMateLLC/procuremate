import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const back = vi.fn();
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ back, push }) }));

import { BackLink, HistoryBackLink } from '../back-link';

describe('BackLink', () => {
  it('links to its page with a visible label and a hidden chevron', () => {
    const { container } = render(<BackLink href="/settings" label="Settings" />);
    const link = screen.getByRole('link', { name: 'Settings' });
    expect(link).toHaveAttribute('href', '/settings');
    expect(link).toHaveClass('pm-back-link');
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('HistoryBackLink', () => {
  beforeEach(() => {
    back.mockReset();
    push.mockReset();
  });

  it('goes back when there is in-app history', () => {
    window.history.pushState({}, '', '/inventory/abc');
    render(<HistoryBackLink fallbackHref="/inventory" label="Back" />);
    const link = screen.getByRole('link', { name: 'Back' });
    expect(link).toHaveAttribute('href', '/inventory');
    fireEvent.click(link);
    expect(back).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('leaves modified clicks to the browser', () => {
    render(<HistoryBackLink fallbackHref="/inventory" label="Back" />);
    fireEvent.click(screen.getByRole('link', { name: 'Back' }), { metaKey: true });
    expect(back).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
});
