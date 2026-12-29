import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DealsBoard } from '../deals-board';
import type { DealsBoard as Model } from '@/lib/buy/deals';

const board: Model = {
  count: 2,
  groups: [
    {
      key: 'lowest',
      title: "Lowest price we've seen",
      blurb: 'Below anything you have paid before.',
      items: [
        {
          productKey: 'gloves',
          displayName: 'Nitrile gloves',
          reason: 'You usually pay $48, lowest since February 2026',
          currentPrice: 40,
          priceDateLabel: 'Price from Aug 24',
          card: {} as never,
        },
      ],
    },
    {
      key: 'consider',
      title: 'Worth considering',
      blurb: 'Relevant to your rooms, and not something you already track.',
      items: [
        {
          productKey: 'sharps',
          displayName: 'Sharps disposal container',
          reason: 'Clinic A stocks needles but has no disposal container',
          currentPrice: 24,
          priceDateLabel: null,
          card: null,
        },
      ],
    },
  ],
};

describe('<DealsBoard>', () => {
  it('states a reason on every row rather than a bare percentage', () => {
    render(<DealsBoard board={board} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText('You usually pay $48, lowest since February 2026')).toBeInTheDocument();
    expect(
      screen.getByText('Clinic A stocks needles but has no disposal container'),
    ).toBeInTheDocument();
  });

  it('says when each price is from, and invents no date for a row without one', () => {
    const { container } = render(<DealsBoard board={board} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText('Price from Aug 24')).toBeInTheDocument();
    expect(container.textContent?.match(/Price from/g)).toHaveLength(1);
  });

  it('marks a product you do not stock, so it cannot be mistaken for inventory', () => {
    render(<DealsBoard board={board} onAdd={vi.fn()} inCart={() => 0} />);
    const badges = screen.getAllByText('Not stocked');
    expect(badges).toHaveLength(1);
  });

  it('names each group and explains what it is for', () => {
    render(<DealsBoard board={board} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByRole('heading', { name: "Lowest price we've seen" })).toBeInTheDocument();
    expect(screen.getByText('Below anything you have paid before.')).toBeInTheDocument();
  });

  it('hands the item back on add', async () => {
    const onAdd = vi.fn();
    render(<DealsBoard board={board} onAdd={onAdd} inCart={() => 0} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Add to cart' })[0]!);
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ productKey: 'gloves' }));
  });

  it('shows what is already in the cart instead of inviting a duplicate add', () => {
    render(<DealsBoard board={board} onAdd={vi.fn()} inCart={() => 2} />);
    expect(screen.getAllByRole('button', { name: 'In cart (2)' })).toHaveLength(2);
  });

  it('reads as calm, not broken, when there is nothing on offer', () => {
    render(<DealsBoard board={{ groups: [], count: 0 }} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText('No deals right now')).toBeInTheDocument();
    expect(screen.getByText(/Nothing has dropped below what you usually pay/)).toBeInTheDocument();
  });
});
