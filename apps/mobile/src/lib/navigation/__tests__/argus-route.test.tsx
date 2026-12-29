import {
  MOBILE_API_VERSION,
  type FollowUpDestination,
  type MobileBootstrap,
} from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';

import ArgusRoute from '../../../../app/argus';
import { chatMessagePayloadSchema } from '../../api/chat';

const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockSetParams = jest.fn();
const mockHandoffOpen = jest.fn((_destination: string) => Promise.resolve());
let mockCanDismiss = true;
let mockParams: Record<string, string | string[] | undefined> = {};
let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
let mockOpenDestination: ((destination: FollowUpDestination) => void) | undefined;

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canDismiss: () => mockCanDismiss,
    push: mockPush,
    replace: mockReplace,
    setParams: mockSetParams,
  }),
}));

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));

// The signed hand-off is a network call; what this route owes is asking for the
// right destination key. The web side proves each key serves its page.
jest.mock('../../api/web-handoff', () => ({
  mobileWebHandoff: { open: (destination: string) => mockHandoffOpen(destination) },
}));

jest.mock(
  '../../../features/argus/argus-screen',
  () => {
    const { Text, View } = jest.requireActual('react-native');
    return {
      ArgusOfflineScreen: ({ onBack }: { onBack: () => void }) => (
        <Text onPress={onBack}>Argus is unavailable offline</Text>
      ),
      ArgusScreen: ({
        bootstrap,
        onBack,
        onOpenDestination,
        onSeedPromptConsumed,
        seedPromptKey,
      }: {
        bootstrap: MobileBootstrap;
        onBack: () => void;
        onOpenDestination: (destination: FollowUpDestination) => void;
        onSeedPromptConsumed: () => void;
        seedPromptKey: string | null;
      }) => {
        mockOpenDestination = onOpenDestination;
        return (
          <View>
            <Text onPress={onBack}>{`Argus for ${bootstrap.organization?.name}`}</Text>
            <Text>{`Seed: ${seedPromptKey ?? 'none'}`}</Text>
            <Text onPress={onSeedPromptConsumed}>Consume seed</Text>
          </View>
        );
      },
    };
  },
  { virtual: true },
);

const bootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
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
  serverTime: '2026-08-01T12:00:00.000Z',
};

beforeEach(() => {
  mockBack.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  mockSetParams.mockReset();
  mockHandoffOpen.mockClear();
  mockOpenDestination = undefined;
  mockCanDismiss = true;
  mockParams = {};
  mockSessionState = { status: 'ready', bootstrap };
});

it('renders source-backed Argus only for a live ready workspace and retains stack back', async () => {
  await render(<ArgusRoute />);

  await fireEvent.press(screen.getByText('Argus for Harbor'));
  expect(mockBack).toHaveBeenCalledTimes(1);
  expect(mockReplace).not.toHaveBeenCalled();
});

it('falls back to Home when an exact Argus link has no retained stack', async () => {
  mockCanDismiss = false;
  await render(<ArgusRoute />);

  await fireEvent.press(screen.getByText('Argus for Harbor'));
  expect(mockReplace).toHaveBeenCalledWith('/home');
});

it('renders a non-networking offline state and nothing outside an authorized product state', async () => {
  mockSessionState = { status: 'offline_cached', bootstrap };
  const view = await render(<ArgusRoute />);
  expect(screen.getByText('Argus is unavailable offline')).toBeTruthy();
  expect(screen.queryByText('Argus for Harbor')).toBeNull();

  mockSessionState = { status: 'signed_out' };
  await view.rerender(<ArgusRoute />);
  expect(screen.queryByText('Argus is unavailable offline')).toBeNull();
  expect(screen.queryByText('Argus for Harbor')).toBeNull();
});

it('passes only allowlisted internal Home prompt keys and consumes them from route state', async () => {
  mockParams = { prompt: 'find-savings' };
  const view = await render(<ArgusRoute />);
  expect(screen.getByText('Seed: find-savings')).toBeTruthy();
  await fireEvent.press(screen.getByText('Consume seed'));
  expect(mockSetParams).toHaveBeenCalledWith({ prompt: undefined });

  mockParams = { prompt: ['find-savings'] };
  await view.rerender(<ArgusRoute />);
  expect(screen.getByText('Seed: none')).toBeTruthy();

  mockParams = { prompt: 'arbitrary-free-text' };
  await view.rerender(<ArgusRoute />);
  expect(screen.getByText('Seed: none')).toBeTruthy();
});

// The follow-ups Argus's product guide sends for the pages it hands off to when
// it cannot do something itself (link a store, place an order, change alerts,
// billing, AI credit, workspace details and the monitoring notice, which share
// the Workspace tab). Mobile cannot import apps/web, so these pairs mirror the
// ones pinned in apps/web/lib/chat/__tests__/product-guide.test.ts — change both
// or neither. Each must parse on the phone's strict wire schema and then actually
// open something: a native screen, or a signed hand-off. Pages the hand-off
// vocabulary has no key for land on the web page one step away — Settings for
// the settings pages, and web Inventory for the cart, since this app's Buy
// screen cannot place an order.
const HANDOFF_FOLLOW_UPS = [
  {
    path: '/settings/purchasing',
    mobile: { kind: 'web_handoff', destination: 'settings-vendors' },
  },
  {
    path: '/buy?tab=buy',
    mobile: { kind: 'web_handoff', destination: 'inventory' },
  },
  {
    path: '/settings/notifications',
    mobile: { kind: 'web_handoff', destination: 'settings-notifications' },
  },
  {
    path: '/settings?tab=billing',
    mobile: { kind: 'web_handoff', destination: 'settings-billing' },
  },
  {
    path: '/settings/ai-usage',
    mobile: { kind: 'native', destination: { screen: 'profile' } },
    href: { pathname: '/profile' },
  },
  {
    path: '/settings?tab=workspace',
    mobile: { kind: 'web_handoff', destination: 'settings-members' },
  },
] as const;

const turnWithFollowUp = (destination: unknown) => ({
  kind: 'turn',
  readSummary: [{ tool: 'find-feature', resultCount: 1 }],
  suggestions: [{ label: 'Open the page', prompt: 'Open the page', destination }],
});

it.each(HANDOFF_FOLLOW_UPS)(
  'accepts and opens the $path follow-up Argus sends',
  async (followUp) => {
    const payload = chatMessagePayloadSchema.parse(
      turnWithFollowUp({ kind: 'product', path: followUp.path, mobile: followUp.mobile }),
    );
    const destination = payload?.kind === 'turn' ? payload.suggestions?.[0]?.destination : null;
    if (!destination) throw new Error('the follow-up did not survive the wire schema');

    await render(<ArgusRoute />);
    if (!mockOpenDestination) throw new Error('Argus was rendered without a destination opener');
    mockOpenDestination(destination);

    if (followUp.mobile.kind === 'native') {
      expect(mockPush).toHaveBeenCalledWith('href' in followUp ? followUp.href : undefined);
      expect(mockHandoffOpen).not.toHaveBeenCalled();
    } else {
      expect(mockHandoffOpen).toHaveBeenCalledWith(followUp.mobile.destination);
      expect(mockPush).not.toHaveBeenCalled();
    }
  },
);

// The printable notice renders outside the web app's shell with no way back, so
// Argus sends people to the Workspace tab that links to it. A follow-up naming
// the poster page itself is not something Argus sends, and the wire refuses it.
it('refuses a follow-up that opens the out-of-shell notice page', () => {
  const notice = turnWithFollowUp({
    kind: 'product',
    path: '/notice',
    mobile: { kind: 'web_handoff', destination: 'settings-members' },
  });
  expect(chatMessagePayloadSchema.safeParse(notice).success).toBe(false);
});
