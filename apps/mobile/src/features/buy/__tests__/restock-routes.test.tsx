import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { act, render, screen } from '@testing-library/react-native';
import type { ComponentProps } from 'react';

import BuyRoute from '../../../../app/(tabs)/buy';
import CheckoutRoute from '../../../../app/checkout';
import CompareStoresRoute from '../../../../app/compare/[itemId]';
import type { BuyScreen } from '../buy-screen';
import type { CheckoutScreen } from '../checkout-screen';
import type { CompareStoresScreen } from '../compare-stores-screen';
import type { RestockCartLine, RestockCartLineInput } from '../restock-cart';

const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockParams: Record<string, string | string[] | undefined> = {};
let mockSessionState: Readonly<{ status: string; bootstrap: MobileBootstrap }>;
const mockCartRemove = jest.fn();
const mockCartSetPacks = jest.fn();
const mockCartUse = jest.fn();
let mockCartLines: readonly RestockCartLine[] = [];
const mockCartScopes: unknown[] = [];
const mockScreens: {
  buy?: ComponentProps<typeof BuyScreen>;
  checkout?: ComponentProps<typeof CheckoutScreen>;
  compare?: ComponentProps<typeof CompareStoresScreen>;
} = {};

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canDismiss: () => false,
    push: mockPush,
    replace: mockReplace,
  }),
}));

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));

jest.mock('../restock-cart', () => ({
  restockCart: {
    remove: (...args: unknown[]) => mockCartRemove(...args),
    setPacks: (...args: unknown[]) => mockCartSetPacks(...args),
    use: (...args: unknown[]) => mockCartUse(...args),
  },
  useRestockCart: (scope: unknown) => {
    mockCartScopes.push(scope);
    return mockCartLines;
  },
}));

jest.mock('../buy-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    BuyScreen: (props: ComponentProps<typeof BuyScreen>) => {
      mockScreens.buy = props;
      return <Text>Buy screen</Text>;
    },
  };
});

jest.mock('../checkout-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    CheckoutScreen: (props: ComponentProps<typeof CheckoutScreen>) => {
      mockScreens.checkout = props;
      return <Text>Checkout screen</Text>;
    },
  };
});

jest.mock('../compare-stores-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    CompareStoresScreen: (props: ComponentProps<typeof CompareStoresScreen>) => {
      mockScreens.compare = props;
      return <Text>Compare screen</Text>;
    },
  };
});

const ids = {
  item: '11111111-1111-4111-8111-111111111111',
  vendor: '22222222-2222-4222-8222-222222222222',
} as const;
const scope = { userId: 'user-1', organizationId: 'org-1' };

const bootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'nursing_home' },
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
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-23T12:00:00.000Z',
};

const line: RestockCartLineInput = {
  itemId: ids.item,
  productName: 'Toilet paper',
  vendorId: ids.vendor,
  vendorName: 'Amazon',
  retailer: 'amazon',
  retailerLabel: 'Amazon',
  productUrl: 'https://www.amazon.com/dp/B000PAPER',
  packSize: 24,
  packPriceCents: 1549,
  packs: 2,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  mockSessionState = { status: 'ready', bootstrap };
  mockCartLines = [];
  mockCartScopes.length = 0;
  delete mockScreens.buy;
  delete mockScreens.checkout;
  delete mockScreens.compare;
});

it('keeps the chosen offer on the order before opening checkout', async () => {
  mockParams = { itemId: ids.item };
  let saved: (() => void) | undefined;
  mockCartUse.mockReturnValue(
    new Promise<void>((resolve) => {
      saved = resolve;
    }),
  );
  await render(<CompareStoresRoute />);
  expect(mockScreens.compare?.itemId).toBe(ids.item);

  let using: Promise<void> | undefined;
  try {
    await act(async () => {
      using = mockScreens.compare?.onUse(line);
    });
    expect(mockCartUse).toHaveBeenCalledWith(scope, line);
    expect(mockPush).not.toHaveBeenCalled();
  } finally {
    // Never left pending, even when an assertion fails: a save that never
    // finishes keeps Jest from exiting.
    await act(async () => {
      saved?.();
      await using;
    });
  }
  expect(mockPush).toHaveBeenCalledWith('/checkout');
});

it('does not open checkout when the offer could not be kept', async () => {
  mockParams = { itemId: ids.item };
  mockCartUse.mockRejectedValue(new Error('Storage full'));
  await render(<CompareStoresRoute />);

  await expect(mockScreens.compare?.onUse(line)).rejects.toThrow('Storage full');
  expect(mockPush).not.toHaveBeenCalled();
});

it('returns from Compare stores to its item, and refuses an invalid item link', async () => {
  mockParams = { itemId: ids.item };
  const valid = await render(<CompareStoresRoute />);
  await act(() => mockScreens.compare?.onBack());
  expect(mockReplace).toHaveBeenCalledWith({ pathname: `/track/item/${ids.item}` });
  await valid.unmount();

  mockParams = { itemId: 'not-an-item' };
  await render(<CompareStoresRoute />);
  expect(screen.getByText('Item unavailable')).toBeTruthy();
  expect(screen.queryByText('Compare screen')).toBeNull();
});

it("hands checkout the workspace's own order and keeps edits in it", async () => {
  mockCartLines = [{ ...line, addedAt: 1 }];
  await render(<CheckoutRoute />);

  expect(mockCartScopes).toContainEqual(scope);
  expect(mockScreens.checkout?.lines).toBe(mockCartLines);
  await act(async () => {
    await mockScreens.checkout?.onSetPacks(ids.item, 3);
    await mockScreens.checkout?.onRemove([ids.item]);
  });
  expect(mockCartSetPacks).toHaveBeenCalledWith(scope, ids.item, 3);
  expect(mockCartRemove).toHaveBeenCalledWith(scope, [ids.item]);

  await act(() => mockScreens.checkout?.onViewOrders());
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/buy', params: { tab: 'orders' } });
  await act(() => mockScreens.checkout?.onBack());
  expect(mockReplace).toHaveBeenCalledWith({ pathname: '/buy' });
});

it('shows the order in the Buy header for owners and managers only', async () => {
  mockCartLines = [{ ...line, addedAt: 1 }];
  const manager = await render(<BuyRoute />);
  expect(mockScreens.buy?.cartCount).toBe(1);
  await act(() => mockScreens.buy?.onCartPress?.());
  expect(mockPush).toHaveBeenCalledWith('/checkout');
  await manager.unmount();

  mockSessionState = { status: 'ready', bootstrap: { ...bootstrap, role: 'staff' } };
  await render(<BuyRoute />);
  expect(mockScreens.buy?.cartCount).toBe(0);
  expect(mockScreens.buy?.onCartPress).toBeUndefined();
});
