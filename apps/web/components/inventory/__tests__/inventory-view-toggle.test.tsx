import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const replace = vi.fn();
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}));

import { InventoryViewToggle } from '../inventory-view-toggle';

beforeEach(() => {
  vi.clearAllMocks();
  search = '';
  document.cookie = 'pm-inv-view=; path=/; max-age=0';
});

describe('<InventoryViewToggle>', () => {
  it('is a pressed-state button group, not an incomplete tab pattern', () => {
    // The markup this replaced used role="tablist"/role="tab" with no tabpanel,
    // so assistive tech announced "tab 1 of 2" and looked for a panel that did
    // not exist. These swap the whole page via the URL.
    render(<InventoryViewToggle view="room" />);
    expect(screen.getByRole('group', { name: 'Inventory view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'By room' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'By item' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('remembers the choice in a cookie so the server can honour it before render', async () => {
    render(<InventoryViewToggle view="room" />);
    await userEvent.click(screen.getByRole('button', { name: 'By item' }));
    expect(document.cookie).toContain('pm-inv-view=list');
    expect(replace).toHaveBeenCalledWith('/inventory?view=list');
  });

  it('drops list-only filters when switching into the room view', async () => {
    // Otherwise they lurk invisibly and reappear as a surprise filter on return.
    search = 'view=list&q=gauze&category=medical&tab=low&building=b1';
    render(<InventoryViewToggle view="list" />);
    await userEvent.click(screen.getByRole('button', { name: 'By room' }));
    const target = replace.mock.calls[0]?.[0] as string;
    expect(target).toContain('view=room');
    expect(target).toContain('building=b1'); // the board honours building scope
    expect(target).not.toContain('q=');
    expect(target).not.toContain('category=');
    expect(target).not.toContain('tab=');
  });

  it('keeps existing params when switching into the item list', async () => {
    search = 'building=b1';
    render(<InventoryViewToggle view="room" />);
    await userEvent.click(screen.getByRole('button', { name: 'By item' }));
    const target = replace.mock.calls[0]?.[0] as string;
    expect(target).toContain('building=b1');
    expect(target).toContain('view=list');
  });

  it('does nothing when you press the view you are already on', async () => {
    render(<InventoryViewToggle view="room" />);
    await userEvent.click(screen.getByRole('button', { name: 'By room' }));
    expect(replace).not.toHaveBeenCalled();
  });
});
