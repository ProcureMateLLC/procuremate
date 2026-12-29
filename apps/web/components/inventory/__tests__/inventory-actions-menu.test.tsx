import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { InventoryActionsMenu } from '../inventory-actions-menu';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/components/locations/add-building-button', () => ({
  AddBuildingButton: () => <button type="button">Add building</button>,
}));
vi.mock('@/components/locations/add-room-button', () => ({
  AddRoomButton: () => <button type="button">Add room</button>,
}));
vi.mock('@/components/inventory/lists-menu', () => ({
  ListsMenu: () => <button type="button">Import or export</button>,
}));

describe('<InventoryActionsMenu>', () => {
  it('does not accept a menu click before hydration attaches its handler', () => {
    const props = { rooms: [], buildings: [], canManage: true, exportRows: [] };
    const server = document.createElement('div');
    server.innerHTML = renderToStaticMarkup(<InventoryActionsMenu {...props} />);
    expect(server.querySelector('button[aria-label="Inventory actions"]')).toBeDisabled();
    render(<InventoryActionsMenu {...props} />);
    expect(screen.getByRole('button', { name: 'Inventory actions' })).toBeEnabled();
  });
  it('keeps camera management visible beside the compact actions menu', () => {
    render(<InventoryActionsMenu rooms={[]} buildings={[]} canManage exportRows={[]} />);

    expect(screen.getByRole('link', { name: /cameras/i })).toHaveAttribute('href', '/camera');
    expect(screen.getByRole('button', { name: /inventory actions/i })).toBeInTheDocument();
  });

  it('opens the existing inventory actions without swallowing the camera entry', () => {
    render(<InventoryActionsMenu rooms={[]} buildings={[]} canManage exportRows={[]} />);

    fireEvent.click(screen.getByRole('button', { name: /inventory actions/i }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /add item/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /cameras/i })).toHaveAttribute('href', '/camera');
  });
});
