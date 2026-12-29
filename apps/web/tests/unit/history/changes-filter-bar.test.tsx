import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { ChangesFilterBar } from '@/components/history/changes-filter-bar';

const base = {
  current: { source: '', range: 'all', action: 'all', item: '', location: '', person: '' },
  sources: [],
  rooms: [],
};

describe('ChangesFilterBar — person', () => {
  it('renders a Person filter when people are provided', () => {
    render(<ChangesFilterBar {...base} people={[{ id: 'u1', name: 'Maria' }]} />);
    // The FilterSelect labels both its <label> and the inner select, so match all.
    expect(screen.getAllByLabelText(/filter by person/i).length).toBeGreaterThan(0);
  });

  it('omits the Person filter when no people are provided', () => {
    render(<ChangesFilterBar {...base} people={[]} />);
    expect(screen.queryAllByLabelText(/filter by person/i)).toHaveLength(0);
  });
});
