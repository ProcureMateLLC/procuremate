import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NoSearchMatches, NoUrgencyMatches } from '../empty-states';

describe('Restock empty results', () => {
  it('clears a failed search into all items rather than the default restock filter', () => {
    render(<NoSearchMatches query="paper towels" />);
    expect(screen.getByRole('link', { name: 'Show all items' })).toHaveAttribute(
      'href',
      '?filter=all',
    );
  });

  it('offers all items when the restock filter is empty', () => {
    render(<NoUrgencyMatches urgency="reorder" />);
    expect(
      screen.getByRole('heading', { name: 'No restock items in this view' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show all items' })).toHaveAttribute(
      'href',
      '?filter=all',
    );
  });
});
