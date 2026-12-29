import { beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RestockFilter } from '../restock-filter';
import { renderToStaticMarkup } from 'react-dom/server';

const push = vi.fn();
let query = '';
beforeEach(() => {
  query = '';
  push.mockClear();
  window.history.replaceState(null, '', '/buy');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(query),
}));

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Show items' }));
}

describe('RestockFilter', () => {
  it('enables filtering only after the server-rendered control has its handler', () => {
    const props = { counts: { all: 5, critical: 2, reorder: 3, again: 0, deals: 0 } };
    const server = document.createElement('div');
    server.innerHTML = renderToStaticMarkup(<RestockFilter {...props} />);
    expect(server.querySelector('button')).toBeDisabled();
    render(<RestockFilter {...props} />);
    expect(screen.getByRole('button', { name: 'Show items' })).toBeEnabled();
  });
  it('preserves search, cart and focus parameters without scrolling', () => {
    query = 'q=cable&cart=product&focus=item&filter=all';
    window.history.replaceState(null, '', '/buy?' + query);
    render(
      <RestockFilter
        counts={{ all: 5, critical: 2, reorder: 3, again: 0, deals: 0 }}
        active="all"
      />,
    );
    openMenu();
    fireEvent.click(screen.getByRole('option', { name: /To restock/i }));
    expect(window.location.search).toBe('?q=cable&cart=product&focus=item&filter=reorder');
    expect(push).not.toHaveBeenCalled();
  });
  it('renders the facets with counts, in the settled vocabulary (PM-430)', () => {
    render(<RestockFilter counts={{ all: 5, critical: 2, reorder: 3, again: 0, deals: 0 }} />);
    openMenu();
    expect(screen.getByRole('option', { name: /^All/ })).toHaveTextContent('5');
    expect(screen.getByRole('option', { name: /Out of stock/i })).toHaveTextContent('2');
    expect(screen.getByRole('option', { name: /To restock/i })).toHaveTextContent('3');
    expect(screen.queryByRole('option', { name: /^Low$/i })).toBeNull();
  });

  it('omits the count badge when a facet is empty but still shows the chip', () => {
    render(<RestockFilter counts={{ all: 4, critical: 0, reorder: 0, again: 0, deals: 0 }} />);
    openMenu();
    const critical = screen.getByRole('option', { name: /Out of stock/i });
    expect(critical).toBeInTheDocument();
    expect(critical.textContent).toBe('Out of stock');
  });

  it('uses the shared dropdown, showing the active facet on its trigger', () => {
    render(<RestockFilter counts={{ all: 5, critical: 2, reorder: 3, again: 0, deals: 0 }} />);
    // Not the operating system's menu: the branded trigger with the current choice.
    expect(document.querySelector('select')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show items' })).toHaveTextContent('To restock (3)');
  });

  it('puts the chosen facet in the URL', () => {
    render(<RestockFilter counts={{ all: 5, critical: 2, reorder: 3, again: 0, deals: 0 }} />);
    openMenu();
    fireEvent.click(screen.getByRole('option', { name: /Out of stock/i }));
    expect(window.location.search).toBe('?filter=critical');
    expect(push).not.toHaveBeenCalled();
  });
});
