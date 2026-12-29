import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RestockComingSoon } from '../restock-coming-soon';

describe('Restock access next steps', () => {
  it('keeps all users on an accessible inventory route during a closed rollout', () => {
    render(<RestockComingSoon />);
    expect(screen.getByRole('link', { name: 'View inventory' })).toHaveAttribute(
      'href',
      '/inventory',
    );
  });

  it('explains the release restriction without offering a plan upgrade', () => {
    render(<RestockComingSoon />);
    expect(screen.getByText('Restock is coming soon')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View Pro plan' })).toBeNull();
  });
});
