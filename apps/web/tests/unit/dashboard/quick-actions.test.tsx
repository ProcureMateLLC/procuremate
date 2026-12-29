import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QuickActions } from '@/app/(app)/dashboard/quick-actions';

describe('QuickActions', () => {
  it('opens the ask sheet rather than repeating the Open requests card', () => {
    render(<QuickActions />);
    expect(screen.getByRole('link', { name: /make a request/i })).toHaveAttribute(
      'href',
      '/requests?compose=1',
    );
  });

  it('links Add inventory to the add-by-hand sheet', () => {
    render(<QuickActions />);
    expect(screen.getByRole('link', { name: /add inventory/i })).toHaveAttribute(
      'href',
      '/inventory?add=1',
    );
  });

  it('links Receive delivery to /receiving', () => {
    render(<QuickActions />);
    expect(screen.getByRole('link', { name: /receive delivery/i })).toHaveAttribute(
      'href',
      '/receiving',
    );
  });

  it('exposes Upload invoice as a button (opens the Argus attach flow)', () => {
    render(<QuickActions />);
    expect(screen.getByRole('button', { name: /upload invoice/i })).toBeInTheDocument();
  });

  it('no longer surfaces Open camera on Home', () => {
    render(<QuickActions />);
    expect(screen.queryByText(/open camera/i)).toBeNull();
  });
});
