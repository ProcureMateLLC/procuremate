import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BackToAppLink } from '../back-to-app-link';

/**
 * /notice has a way back (PM-641 review): Desktop loads "Print notice" into its
 * main window, which shows no back control on Windows.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('BackToAppLink', () => {
  it('links to Camera settings and is hidden when printing', () => {
    render(<BackToAppLink />);
    const link = screen.getByRole('link', { name: 'Back to ProcureMate' });
    expect(link).toHaveAttribute('href', '/settings/cameras');
    expect(link).not.toHaveAttribute('target');
    expect(link.className).toContain('print:hidden');
  });

  it('never uses browser history, so a pasted or bookmarked /notice cannot go back to another site', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    render(<BackToAppLink />);
    fireEvent.click(screen.getByRole('link', { name: 'Back to ProcureMate' }));
    expect(back).not.toHaveBeenCalled();
  });
});
