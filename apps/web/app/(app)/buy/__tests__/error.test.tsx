import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import RestockError from '../error';

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
describe('Restock read failure', () => {
  it('does not invent healthy counts or leak database errors and retries the same route', () => {
    const reset = vi.fn();
    render(<RestockError error={new Error('private SQL failure')} reset={reset} />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Stock and purchasing information is unavailable',
    );
    expect(screen.queryByText(/fully stocked|private SQL failure/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry Restock' }));
    expect(reset).toHaveBeenCalledOnce();
  });
});
