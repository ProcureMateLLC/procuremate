import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ListsMenu, type InventoryExportRow } from '../lists-menu';

vi.mock('@/components/inventory/csv-importer', () => ({
  CsvImporter: () => <div>importer</div>,
}));

// jsdom has no matchMedia; the menu uses it to decide dropdown vs bottom
// sheet. Default to desktop; individual tests flip `phone` to exercise the
// portalled sheet path.
let phone = false;
beforeEach(() => {
  phone = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

const rows: InventoryExportRow[] = [
  {
    name: 'Gloves',
    category: 'PPE',
    location: 'Storage',
    quantity: 2,
    unit: 'box',
    par: 6,
    status: 'running_low',
    daysRemaining: 3,
    daysLabel: '3 days',
  },
  {
    name: 'Wipes',
    category: null,
    location: null,
    quantity: 40,
    unit: 'pack',
    par: 10,
    status: 'plenty',
    daysRemaining: null,
    daysLabel: '—',
  },
];

function openMenu() {
  render(<ListsMenu rows={rows} canImport />);
  fireEvent.click(screen.getByRole('button', { name: /lists/i }));
}

describe('<ListsMenu>', () => {
  it('opens as the design-system popover with its phone backdrop', () => {
    openMenu();

    // The panel takes its geometry from design.css (dropdown on wide screens,
    // bottom sheet below 720px — PM-454), not from inline positioning.
    expect(screen.getByRole('menu', { name: /inventory lists/i })).toHaveClass('inv-lists-pop');
    expect(document.querySelector('.inv-lists-backdrop')).toBeInTheDocument();
  });

  it('portals the panel to <body> on a phone so it outranks .pm-main overlays', () => {
    phone = true;
    openMenu();

    const panel = screen.getByRole('menu', { name: /inventory lists/i });
    // Inside .pm-main (z-index: 1) no z value can beat root-level overlays —
    // the sheet must escape to the body to layer like the dialog system.
    expect(panel.parentElement).toBe(document.body);
  });

  it('closes when the backdrop is tapped', () => {
    phone = true;
    openMenu();

    fireEvent.click(document.querySelector('.inv-lists-backdrop')!);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes on Escape', () => {
    openMenu();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('switches to the wide preview view without losing the sheet classes', () => {
    openMenu();

    fireEvent.click(screen.getByRole('menuitem', { name: /full inventory/i }));
    const dialog = screen.getByRole('dialog', { name: /inventory list/i });
    expect(dialog).toHaveClass('inv-lists-pop', 'is-wide');
    expect(screen.getByText(/2 rows/i)).toBeInTheDocument();
  });

  it('keeps the portalled panel interactive: inside clicks do not close it', () => {
    phone = true;
    openMenu();

    // mousedown inside the portalled panel is outside the trigger's DOM
    // subtree — the outside-click handler must consult the panel ref too.
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: /full inventory/i }));
    expect(screen.getByRole('menu', { name: /inventory lists/i })).toBeInTheDocument();
  });

  it('only offers the shopping list when something is low', () => {
    render(<ListsMenu rows={rows.filter((r) => r.status === 'plenty')} canImport={false} />);
    fireEvent.click(screen.getByRole('button', { name: /lists/i }));

    expect(screen.getByRole('menuitem', { name: /shopping list/i })).toBeDisabled();
    expect(screen.queryByText(/import from file/i)).not.toBeInTheDocument();
  });
});
