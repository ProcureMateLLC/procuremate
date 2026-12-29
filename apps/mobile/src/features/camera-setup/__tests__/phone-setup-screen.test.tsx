import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactNative from 'react-native';

import {
  loadPhoneSetupOptions,
  phoneSetupCloud,
  type WatchedArea,
} from '../../../lib/api/phone-camera-setup';
import { phoneSetupLocal, supportsPhoneSetup } from '../../../lib/api/phone-camera-local';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { PhoneSetupScreen } from '../phone-setup-screen';

jest.mock('../../../lib/api/phone-camera-setup', () => ({
  ...jest.requireActual('../../../lib/api/phone-camera-setup'),
  loadPhoneSetupOptions: jest.fn(),
  phoneSetupCloud: { start: jest.fn(), read: jest.fn(), commit: jest.fn(), revoke: jest.fn() },
}));
jest.mock('../../../lib/api/phone-camera-local', () => ({
  ...jest.requireActual('../../../lib/api/phone-camera-local'),
  supportsPhoneSetup: jest.fn(),
  phoneSetupLocal: { open: jest.fn(), request: jest.fn(), close: jest.fn() },
}));
jest.mock('expo-crypto', () => ({
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
  getRandomBytes: () => new Uint8Array(32).fill(1),
}));
jest.mock('../setup-store', () => ({
  createSetupStore: () => ({
    read: async () => null,
    write: async () => undefined,
    clear: async () => undefined,
  }),
}));
jest.mock('../watched-area-editor', () => {
  const { Pressable, Text } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    WatchedAreaEditor: ({ onChange }: { onChange: (box: WatchedArea) => void }) => (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Choose synthetic shelf area"
        onPress={() => onChange({ x: 0.1, y: 0.2, width: 0.5, height: 0.5 })}
      >
        <Text>Choose synthetic shelf area</Text>
      </Pressable>
    ),
  };
});

const id = '11111111-1111-4111-8111-111111111111';
const room = '33333333-3333-4333-8333-333333333333';
const camera = {
  id: '22222222-2222-4222-8222-222222222222',
  key: 'camera-key',
  ip: '192.168.1.3',
  brand: 'Tapo',
  model: 'C110',
  needs_credentials: true,
};
const bootstrap: ReadyMobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'test@example.com' },
  organization: { id: 'org-1', name: 'Test facility', vertical: 'nursing_home' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-26T00:00:00.000Z',
};
let queryClient: QueryClient;

beforeEach(() => {
  jest.clearAllMocks();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  jest.mocked(supportsPhoneSetup).mockReturnValue(true);
  jest.mocked(loadPhoneSetupOptions).mockResolvedValue({
    runtimes: [{ id, name: 'Test Mac', state: 'ready' }],
    rooms: [{ id: room, name: 'Test shelf' }],
  });
  const session = {
    id,
    agent_id: id,
    state: 'ready' as const,
    expires_at: new Date(Date.now() + 240_000).toISOString(),
    endpoint: { address: '192.168.1.2', port: 23456, certificate_sha256: 'a'.repeat(64) },
    prepared: null,
    committed_camera_id: null,
  };
  jest.mocked(phoneSetupCloud.start).mockResolvedValue({ session, assertion: 'a'.repeat(64) });
  jest.mocked(phoneSetupCloud.revoke).mockResolvedValue({ ...session, state: 'revoked' });
  jest.mocked(phoneSetupCloud.commit).mockResolvedValue({
    ...session,
    state: 'committed',
    endpoint: null,
    committed_camera_id: camera.id,
    prepared: {
      camera_id: camera.id,
      room_id: room,
      monitoring_box: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 },
    },
  });
  jest.mocked(phoneSetupLocal.open).mockResolvedValue(id);
  jest.mocked(phoneSetupLocal.close).mockResolvedValue(undefined);
  jest.mocked(phoneSetupLocal.request).mockImplementation(async (_handle, operation) => {
    if (operation === 'authorize') return { token: 't'.repeat(43) };
    if (operation === 'cameras') return { cameras: [camera] };
    if (operation === 'credentials') return { ok: true, preview_started: true };
    if (operation === 'preview') return 'data:image/jpeg;base64,c3ludGhldGlj';
    return { ok: true };
  });
});
afterEach(() => {
  queryClient.clear();
});

test('setup requires a drawn area, room and acknowledgement before saving', async () => {
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <PhoneSetupScreen bootstrap={bootstrap} onBack={jest.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText('Test Mac');
  await act(async () => {
    await fireEvent.press(screen.getByText('Use this computer'));
  });
  await screen.findByText('Tapo C110 · 192.168.1.3');
  await fireEvent.press(screen.getByText('Tapo C110 · 192.168.1.3'));
  await fireEvent.changeText(screen.getByLabelText('Camera username'), 'test-user');
  await fireEvent.changeText(screen.getByLabelText('Camera password'), 'test-password');
  await act(async () => {
    await fireEvent.press(screen.getByText('Check live view'));
  });
  await screen.findByText('Which room?');
  expect(
    screen.getByRole('button', { name: 'Save watched area' }).props.accessibilityState.disabled,
  ).toBe(true);
  await fireEvent.press(screen.getByText('Choose synthetic shelf area'));
  await fireEvent.press(screen.getByText('Test shelf'));
  expect(phoneSetupCloud.commit).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('checkbox'));
  await act(async () => {
    await fireEvent.press(screen.getByText('Save watched area'));
  });
  await screen.findByText('Camera saved');
  expect(phoneSetupCloud.commit).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(jest.mocked(phoneSetupCloud.start).mock.calls)).not.toContain(
    'test-password',
  );
  await view.unmount();
});

test('disabled rollout shows the server next action and never starts a local connection', async () => {
  jest.mocked(loadPhoneSetupOptions).mockRejectedValue({
    kind: 'server',
    status: 503,
    code: 'phone_setup_unavailable',
    message: 'Connect the camera on the facility computer.',
  });
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <PhoneSetupScreen bootstrap={bootstrap} onBack={jest.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText('Connect the camera on the facility computer.');
  expect(phoneSetupLocal.open).not.toHaveBeenCalled();
  expect(phoneSetupCloud.start).not.toHaveBeenCalled();
  await view.unmount();
});

test('unsupported phones keep the existing computer guidance without requesting setup access', async () => {
  jest.mocked(supportsPhoneSetup).mockReturnValue(false);
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <PhoneSetupScreen bootstrap={bootstrap} onBack={jest.fn()} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByText('Connect on the facility computer')).toBeTruthy());
  expect(loadPhoneSetupOptions).not.toHaveBeenCalled();
  await view.unmount();
});
