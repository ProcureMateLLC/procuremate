import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { loadLocations, saveLocation } from '../../../lib/api/locations';
import { loadInventory, setStockLimit } from '../../../lib/api/inventory';
import { inventoryPage, locationsResponse, ids } from '../../../test/tracking-fixtures';
import { ManageLocationsScreen } from '../../locations/manage-locations-screen';
import { StockLimitsScreen } from '../../inventory/stock-limits-screen';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

jest.mock('../../../lib/api/locations', () => ({
  loadLocations: jest.fn(),
  saveLocation: jest.fn(),
}));
jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  setStockLimit: jest.fn(),
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
jest.mock('../../locations/room-qr-sheet', () => {
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  return { RoomQrSheet: ({ roomId }: { roomId: string }) => <Text>{`QR room ${roomId}`}</Text> };
});
const bootstrap: ReadyMobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: true,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-31T12:00:00.000Z',
};
const clients: QueryClient[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(loadLocations).mockResolvedValue(locationsResponse);
  jest.mocked(loadInventory).mockResolvedValue(inventoryPage);
  jest.mocked(saveLocation).mockResolvedValue({} as never);
  jest.mocked(setStockLimit).mockResolvedValue({} as never);
});
afterEach(async () => {
  await cleanup();
  clients.forEach((client) => client.clear());
});
async function show(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}
it('opens an existing room, saves its actual ID, and opens QR for that same room', async () => {
  await show(<ManageLocationsScreen bootstrap={bootstrap} online onBack={jest.fn()} />);
  await fireEvent.press(await screen.findByRole('button', { name: /^Supply\./ }));
  await fireEvent.press(screen.getByRole('button', { name: /^Room QR\./ }));
  expect(screen.getByText(`QR room ${ids.room}`)).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Room name'), 'Supply closet');
  await fireEvent.press(screen.getByRole('button', { name: 'Save room' }));
  await waitFor(() =>
    expect(saveLocation).toHaveBeenCalledWith(
      { action: 'rename_room', id: ids.room, name: 'Supply closet' },
      expect.any(String),
    ),
  );
});
it('opens only the selected product stock form and saves that product’s real limit', async () => {
  await show(<StockLimitsScreen bootstrap={bootstrap} onBack={jest.fn()} />);
  await fireEvent.press(await screen.findByRole('button', { name: /^Gloves\./ }));
  expect(screen.getByText('Tell us when this item needs attention.')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Minimum to keep (box)'), '12');
  await fireEvent.press(screen.getByRole('button', { name: 'Save stock limit' }));
  await waitFor(() =>
    expect(setStockLimit).toHaveBeenCalledWith({ itemId: inventoryPage.items[0]!.id, par: 12 }),
  );
  expect(screen.queryByLabelText('Minimum to keep (box)')).toBeNull();
});
