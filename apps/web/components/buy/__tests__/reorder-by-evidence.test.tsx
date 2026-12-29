import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ReorderByEvidenceList } from '../reorder-by-evidence';
import type { ReorderByView } from '@/lib/buy-agent/reorder-by';

const view: ReorderByView = {
  when: 'in 5 days',
  headline: 'Order in 5 days',
  summary: 'About 12 days left. Delivery takes about 5 days.',
  detail: 'At this pace, your stock lasts about 12 days.',
  rows: [
    { label: 'Typical usage', value: '14 units/week' },
    { label: 'Already on the way', value: 'No open orders' },
  ],
  footnote: 'This is a rough estimate from only a few recorded uses.',
  nextAction: null,
  orderToday: false,
};

describe('ReorderByEvidenceList', () => {
  it('lists every fact the date rests on, each label with its value', () => {
    const { container } = render(<ReorderByEvidenceList view={view} />);
    const terms = [...container.querySelectorAll('dt')].map((el) => el.textContent);
    const values = [...container.querySelectorAll('dd')].map((el) => el.textContent);
    expect(terms).toEqual(['Typical usage', 'Already on the way']);
    expect(values).toEqual(['14 units/week', 'No open orders']);
  });

  it('says how rough the estimate is', () => {
    render(<ReorderByEvidenceList view={view} />);
    expect(
      screen.getByText('This is a rough estimate from only a few recorded uses.'),
    ).toBeInTheDocument();
  });

  it('adds no note when the view has none', () => {
    const { container } = render(<ReorderByEvidenceList view={{ ...view, footnote: null }} />);
    expect(container.querySelector('.reorder-by-note')).toBeNull();
  });
});
