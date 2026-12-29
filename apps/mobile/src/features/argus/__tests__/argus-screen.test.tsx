import {
  MOBILE_API_VERSION,
  type ChatStreamEvent,
  type ChatThreadDetail,
  type ChatThreadSummary,
  type MobileBootstrap,
  type StoredChatMessage,
  type WriteProposal,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import {
  cancelChatProposal,
  confirmChatProposal,
  createChatThread,
  loadChatThread,
  loadChatThreads,
} from '../../../lib/api/chat';
import { streamChatTurn } from '../../../lib/api/chat-stream';
import { uploadChatAttachment } from '../../../lib/api/chat-attachment';
import { pickDocument } from '../../../lib/device/document';
import { loadLocations } from '../../../lib/api/locations';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { ArgusOfflineScreen, ArgusScreen } from '../argus-screen';
import { useArgusController } from '../use-argus-controller';

jest.mock('../../../lib/api/chat', () => ({
  ...jest.requireActual('../../../lib/api/chat'),
  cancelChatProposal: jest.fn(),
  confirmChatProposal: jest.fn(),
  createChatThread: jest.fn(),
  loadChatThread: jest.fn(),
  loadChatThreads: jest.fn(),
}));
jest.mock('../../../lib/api/chat-stream', () => ({ streamChatTurn: jest.fn() }));
jest.mock('../../../lib/api/chat-attachment', () => ({ uploadChatAttachment: jest.fn() }));
jest.mock('../../../lib/device/document', () => ({ pickDocument: jest.fn() }));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));

const loadThreadsMock = jest.mocked(loadChatThreads);
const loadThreadMock = jest.mocked(loadChatThread);
const createThreadMock = jest.mocked(createChatThread);
const streamTurnMock = jest.mocked(streamChatTurn);
const confirmProposalMock = jest.mocked(confirmChatProposal);
const cancelProposalMock = jest.mocked(cancelChatProposal);
const loadLocationsMock = jest.mocked(loadLocations);
const testQueryClients = new Set<QueryClient>();
const threadId = '11111111-1111-4111-8111-111111111111';
const otherThreadId = '22222222-2222-4222-8222-222222222222';
const userMessageId = '33333333-3333-4333-8333-333333333333';
const assistantMessageId = '44444444-4444-4444-8444-444444444444';
const proposal = {
  tool: 'adjust-quantity',
  itemId: '55555555-5555-4555-8555-555555555555',
  itemName: 'Gloves',
  delta: 3,
  reason: 'Counted the shelf',
} as const;

const actionProposal = {
  tool: 'action',
  kind: 'receiving.check-in',
  display: { title: 'Check in Gloves', rows: [{ label: 'Item', value: 'Gloves' }] },
  payload: { inventoryItemId: '55555555-5555-4555-8555-555555555555', quantity: 12 },
} as const satisfies WriteProposal;

const bootstrap = {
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
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const thread: ChatThreadSummary = {
  id: threadId,
  title: 'Stock priorities',
  pinned: false,
  archived: false,
  last_message_preview: 'Move wipes first.',
  last_message_at: '2026-08-01T11:59:00.000Z',
  created_at: '2026-08-01T11:00:00.000Z',
};
const otherThread: ChatThreadSummary = {
  ...thread,
  id: otherThreadId,
  title: 'Vendor savings',
  last_message_preview: null,
};
const messages: StoredChatMessage[] = [
  {
    id: userMessageId,
    role: 'user',
    content: 'What needs attention?',
    payload: null,
    created_at: '2026-08-01T11:58:00.000Z',
  },
  {
    id: assistantMessageId,
    role: 'assistant',
    content: 'Wipes are low in Clinic, but the stockroom can cover it.',
    payload: {
      kind: 'turn',
      readSummary: [{ tool: 'rebalance-check', resultCount: 1 }],
      suggestions: [{ label: 'Plan the move', prompt: 'Plan the wipes move', tone: 'move' }],
    },
    created_at: '2026-08-01T11:59:00.000Z',
  },
];
const detail: ChatThreadDetail = { thread, messages };

beforeEach(() => {
  loadThreadsMock.mockReset().mockResolvedValue([thread, otherThread]);
  loadThreadMock.mockReset().mockResolvedValue(detail);
  createThreadMock.mockReset().mockResolvedValue(thread);
  streamTurnMock.mockReset().mockImplementation(() => events(doneEvent()));
  confirmProposalMock.mockReset();
  cancelProposalMock.mockReset();
  loadLocationsMock.mockReset().mockResolvedValue({ buildings: [] });
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
  jest.restoreAllMocks();
});

it('keeps an exit available while saved conversations load', async () => {
  const onBack = jest.fn();
  const started = deferred<AbortSignal>();
  const settled = deferred<void>();
  loadThreadsMock.mockImplementation(({ signal } = {}) =>
    abortableRequest<ChatThreadSummary[]>(signal, started, settled),
  );

  const { view } = await renderArgus({ onBack });
  const signal = await started.promise;

  const progress = screen.getByLabelText('Loading Argus');
  expect(within(progress).queryByRole('button')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(onBack).toHaveBeenCalledTimes(1);
  await view.unmount();
  await expect(settled.promise).resolves.toBeUndefined();
  expect(signal.aborted).toBe(true);
});

it('loads the newest persisted conversation with grounded trace and a real suggestion', async () => {
  await renderArgus();

  await waitFor(
    () =>
      expect(
        screen.getByText('Wipes are low in Clinic, but the stockroom can cover it.'),
      ).toBeTruthy(),
    // The whole persisted conversation — thread list, transcript, grounded trace
    // and suggestion — has to settle before this resolves. That is ~6s on a
    // developer machine and has run past 15s on a loaded CI runner, so the budget
    // is generous on purpose: a tighter one fails on runner speed, not on a real
    // regression.
    { timeout: 20_000 },
  );
  expect(screen.getByLabelText('Argus sources: Worked out buy vs. move')).toBeTruthy();
  expect(screen.getByRole('header', { name: 'Argus' })).toBeTruthy();
  expect(screen.queryByText(/reading room|59\/3000/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'Attach a file' })).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Plan the move' }));
  expect(streamTurnMock).toHaveBeenCalledWith(
    { threadId, message: 'Plan the wipes move' },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
}, 45_000);

it('opens the source-backed conversation picker and starts a new thread only on first send', async () => {
  await renderArgus();
  await screen.findByRole('button', { name: 'Conversations' });

  await fireEvent.press(screen.getByRole('button', { name: 'Conversations' }));
  expect(screen.getByText('Vendor savings')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'New chat' }));
  expect(screen.getByText('Ask about stock, moves, requests, or savings.')).toBeTruthy();
  expect(createThreadMock).not.toHaveBeenCalled();

  await fireEvent.changeText(screen.getByLabelText('Message Argus'), '  What should I buy?  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  expect(createThreadMock).toHaveBeenCalledTimes(1);
  expect(streamTurnMock).toHaveBeenCalledWith(
    { threadId, message: 'What should I buy?' },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
});

it('opens a typed native product destination without sending a second chat turn', async () => {
  const onOpenDestination = jest.fn();
  const destination = {
    kind: 'product' as const,
    path: '/requests' as const,
    mobile: { kind: 'native' as const, destination: { screen: 'requests' as const } },
  };
  loadThreadMock.mockResolvedValue({
    thread,
    messages: [
      {
        ...messages[1]!,
        payload: {
          kind: 'turn',
          suggestions: [{ label: 'Open Supply requests', prompt: 'Open requests', destination }],
        },
      },
    ],
  });

  await renderArgus({ onOpenDestination });
  await fireEvent.press(await screen.findByRole('button', { name: 'Open Supply requests' }));

  expect(onOpenDestination).toHaveBeenCalledWith(destination);
  expect(streamTurnMock).not.toHaveBeenCalled();
});

it('withholds signed-handoff suggestions when this mobile bundle cannot open them', async () => {
  loadThreadMock.mockResolvedValue({
    thread,
    messages: [
      {
        ...messages[1]!,
        payload: {
          kind: 'turn',
          suggestions: [
            {
              label: 'Open Camera setup',
              prompt: 'Open Camera setup',
              destination: {
                kind: 'product',
                path: '/camera',
                mobile: { kind: 'web_handoff', destination: 'camera' },
              },
            },
          ],
        },
      },
    ],
  });

  await renderArgus();
  await screen.findByText('Wipes are low in Clinic, but the stockroom can cover it.');
  expect(screen.queryByRole('button', { name: 'Open Camera setup' })).toBeNull();
});

it('renders source-backed empty history without creating a thread before the first send', async () => {
  loadThreadsMock.mockResolvedValue([]);
  await renderArgus();

  expect(await screen.findByText('Ask about stock, moves, requests, or savings.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Conversations' }));
  expect(screen.getByText('No saved conversations')).toBeTruthy();
  expect(createThreadMock).not.toHaveBeenCalled();
});

it('retries an initial thread-list failure without forcing an inactive detail request', async () => {
  loadThreadsMock.mockRejectedValueOnce(new Error('Conversation history is unavailable'));
  await renderArgus();

  expect(await screen.findByText('Argus could not load')).toBeTruthy();
  expect(loadThreadMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByRole('button', { name: 'Conversations' })).toBeTruthy();
  expect(loadThreadMock).toHaveBeenCalledWith(
    threadId,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it('renders streamed activity as transient data, then reconciles persisted history', async () => {
  const releaseDone = deferred<void>();
  streamTurnMock.mockImplementation(() => activityEvents(releaseDone));
  await renderArgus();
  await screen.findByRole('button', { name: 'Conversations' });

  await fireEvent.changeText(screen.getByLabelText('Message Argus'), 'What is low?');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Checking what needs attention…')).toBeTruthy();
  expect(screen.getByLabelText('Checking what needs attention…')).toHaveProp(
    'accessibilityLiveRegion',
    'polite',
  );
  expect(screen.queryByLabelText('list-low-stock')).toBeNull();
  expect(screen.queryByText('What is low?')).toBeNull();

  await act(async () => releaseDone.resolve());
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
});

it('renders streamed answer text only as transient data', async () => {
  const releaseDone = deferred<void>();
  streamTurnMock.mockImplementation(() => textEvents(releaseDone));
  await renderArgus();
  await screen.findByRole('button', { name: 'Conversations' });

  await fireEvent.changeText(screen.getByLabelText('Message Argus'), 'What is low?');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Checking shelves…')).toBeTruthy();

  await act(async () => releaseDone.resolve());
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
});

it('exposes one completed-answer alert without announcing every streamed chunk', async () => {
  const releaseDone = deferred<void>();
  const holdCompletion = deferred<void>();
  streamTurnMock.mockImplementation(() =>
    completionAnnouncementEvents(releaseDone, holdCompletion),
  );
  await renderArgus();
  await screen.findByRole('button', { name: 'Conversations' });

  await fireEvent.changeText(screen.getByLabelText('Message Argus'), 'What is low?');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Checking shelves…')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => releaseDone.resolve());
  expect(
    await screen.findByRole('alert', {
      name: 'Argus answered: The current answer is ready.',
    }),
  ).toHaveProp('accessibilityLiveRegion', 'polite');
  expect(
    screen.getAllByRole('alert', {
      name: 'Argus answered: The current answer is ready.',
    }),
  ).toHaveLength(1);

  await act(async () => holdCompletion.resolve());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
});

it('refetches after an SSE error and retries in the same thread without creating another thread', async () => {
  streamTurnMock
    .mockImplementationOnce(() => events({ type: 'error', message: 'Argus lost the connection' }))
    .mockImplementationOnce(() => events(doneEvent()));
  await renderArgus();
  await screen.findByRole('button', { name: 'Conversations' });

  await fireEvent.changeText(screen.getByLabelText('Message Argus'), 'Check gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByText('Argus lost the connection')).toBeTruthy();
  expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2);

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(streamTurnMock).toHaveBeenCalledTimes(2);
  expect(streamTurnMock.mock.calls[1]?.[0]).toEqual({ threadId, message: 'Check gloves' });
  expect(createThreadMock).not.toHaveBeenCalled();
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(3));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
});

it('aborts the active stream from Stop', async () => {
  const started = deferred<AbortSignal>();
  const settled = deferred<void>();
  streamTurnMock.mockImplementation((_input, options) =>
    abortableEvents(options?.signal, started, settled),
  );
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  let sendPromise: Promise<void> | undefined;
  await act(async () => {
    sendPromise = rendered.result.current.send('Keep checking');
    await started.promise;
  });
  const firstSignal = await started.promise;
  expect(firstSignal.aborted).toBe(false);
  await act(async () => {
    await rendered.result.current.stop();
    await sendPromise;
  });
  expect(firstSignal.aborted).toBe(true);
  await expect(settled.promise).resolves.toBeUndefined();
});

it('aborts the active stream on unmount', async () => {
  const secondStarted = deferred<AbortSignal>();
  const secondSettled = deferred<void>();
  streamTurnMock.mockImplementation((_input, options) =>
    abortableEvents(options?.signal, secondStarted, secondSettled),
  );
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  let sendPromise: Promise<void> | undefined;
  await act(async () => {
    sendPromise = rendered.result.current.send('Check again');
    await secondStarted.promise;
  });
  const secondSignal = await secondStarted.promise;
  await rendered.unmount();
  await Promise.all([secondSettled.promise, sendPromise]);
  expect(secondSignal.aborted).toBe(true);
});

it('aborts conversation creation when Stop is pressed before streaming begins', async () => {
  const started = deferred<AbortSignal>();
  const settled = deferred<void>();
  createThreadMock.mockImplementation(({ signal } = {}) =>
    abortableRequest(signal, started, settled),
  );
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  await act(() => rendered.result.current.newConversation());

  let sendPromise!: Promise<void>;
  await act(async () => {
    sendPromise = rendered.result.current.send('Start a new check');
    await started.promise;
  });
  const signal = await started.promise;
  await act(async () => {
    await rendered.result.current.stop();
    await sendPromise;
  });

  expect(signal.aborted).toBe(true);
  await expect(settled.promise).resolves.toBeUndefined();
  expect(streamTurnMock).not.toHaveBeenCalled();
});

it('serializes same-frame sends and keeps Stop attached to the one active turn', async () => {
  const release = deferred<void>();
  streamTurnMock.mockImplementation(() => events(release.promise, doneEvent()));
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));

  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(() => {
    first = rendered.result.current.send('Check gloves');
    second = rendered.result.current.send('Duplicate tap');
  });
  expect(second).toBe(first);
  await waitFor(() => expect(streamTurnMock).toHaveBeenCalledTimes(1));

  await act(async () => {
    release.resolve();
    await first;
  });
  expect(streamTurnMock).toHaveBeenCalledWith(
    { threadId, message: 'Check gloves' },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it('treats a successful HTTP failed receipt as persisted server truth without a false success', async () => {
  confirmProposalMock.mockResolvedValue(receiptMessage('failed', 'Inventory changed elsewhere'));
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));

  await act(async () => {
    await rendered.result.current.confirmProposal(assistantMessageId, proposal, {});
  });

  expect(rendered.result.current.error).toBeNull();
  expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it('cancels a persisted proposal and reconciles the source-backed receipt', async () => {
  cancelProposalMock.mockResolvedValue(receiptMessage('cancelled'));
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));

  await act(async () => {
    await rendered.result.current.cancelProposal(assistantMessageId);
  });

  expect(cancelProposalMock).toHaveBeenCalledWith(
    assistantMessageId,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it('invalidates only the confirmed proposal domain after reconciling the thread', async () => {
  confirmProposalMock.mockResolvedValue(receiptMessage('confirmed'));
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  const invalidate = jest.spyOn(rendered.queryClient, 'invalidateQueries');

  await act(async () => {
    await rendered.result.current.confirmProposal(assistantMessageId, proposal, {});
  });

  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ['mobile', 'product', 'user-1', 'org-1', 'inventory'],
  });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['mobile', 'product'] });
});

it('refreshes every product family after confirming an opaque action envelope', async () => {
  confirmProposalMock.mockResolvedValue(receiptMessage('confirmed'));
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  const invalidate = jest.spyOn(rendered.queryClient, 'invalidateQueries');

  await act(async () => {
    await rendered.result.current.confirmProposal(assistantMessageId, actionProposal, {});
  });

  expect(rendered.result.current.error).toBeNull();
  for (const segment of ['receiving-exceptions', 'requests', 'review', 'invoices']) {
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['mobile', 'product', 'user-1', 'org-1', segment],
    });
  }
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['mobile', 'product'] });
});

it('rejects a mismatched confirmed receipt before invalidating proposal data', async () => {
  const mismatched = receiptMessage('confirmed');
  confirmProposalMock.mockResolvedValue({
    ...mismatched,
    payload: { kind: 'receipt', proposalRef: otherThreadId, status: 'confirmed' },
  });
  const rendered = await renderArgusController();
  await waitFor(() => expect(rendered.result.current.initialized).toBe(true));
  const invalidate = jest.spyOn(rendered.queryClient, 'invalidateQueries');

  await act(async () => {
    await rendered.result.current.confirmProposal(assistantMessageId, proposal, {});
  });

  expect(rendered.result.current.error).toBe(
    'Argus returned an invalid action receipt. Refresh and review the action.',
  );
  expect(invalidate).not.toHaveBeenCalledWith({
    queryKey: ['mobile', 'product', 'user-1', 'org-1', 'inventory'],
  });
});

it.each([
  {
    expected: 'This action was already resolved. Refresh to review its current status.',
    kind: 'conflict',
    status: 409,
    message: 'This action was already resolved',
  },
  {
    expected: 'Nothing changed. A manager must start this action in their own Argus conversation.',
    kind: 'forbidden',
    status: 403,
    message: 'forbidden: capability',
  },
] as const)(
  'reconciles a $status proposal response and blocks a same-frame replay',
  async (problem) => {
    const pending = deferred<StoredChatMessage>();
    confirmProposalMock.mockReturnValue(pending.promise);
    const rendered = await renderArgusController();
    await waitFor(() => expect(rendered.result.current.initialized).toBe(true));

    let first!: Promise<void>;
    let duplicate!: Promise<void>;
    await act(() => {
      first = rendered.result.current.confirmProposal(assistantMessageId, proposal, {});
      duplicate = rendered.result.current.confirmProposal(assistantMessageId, proposal, {});
    });
    expect(confirmProposalMock).toHaveBeenCalledTimes(1);
    pending.reject(problem);
    await act(async () => {
      await Promise.all([first, duplicate]);
    });

    expect(rendered.result.current.error).toBe(problem.expected);
    expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  },
);

it('consumes an allowlisted Home prompt once and never exposes raw prompt text in navigation state', async () => {
  const onSeedPromptConsumed = jest.fn();
  const rendered = await renderArgus({ seedPromptKey: 'find-savings', onSeedPromptConsumed });
  await screen.findByRole('button', { name: 'Conversations' });

  expect(onSeedPromptConsumed).toHaveBeenCalledTimes(1);
  expect(streamTurnMock).toHaveBeenCalledTimes(1);
  expect(streamTurnMock.mock.calls[0]?.[0]).toEqual({
    threadId,
    message: 'Where can ProcureMate save money right now?',
  });
  await waitFor(() => expect(loadThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2));

  await rendered.view.rerender(
    <ArgusScreen
      bootstrap={bootstrap}
      onBack={jest.fn()}
      onSeedPromptConsumed={onSeedPromptConsumed}
      seedPromptKey="find-savings"
    />,
  );
  expect(streamTurnMock).toHaveBeenCalledTimes(1);
});

it('renders a truthful offline-only screen with no network controls', async () => {
  await render(
    <AppThemeProvider>
      <ArgusOfflineScreen onBack={jest.fn()} />
    </AppThemeProvider>,
  );
  expect(screen.getByText('Argus needs a connection')).toBeTruthy();
  expect(screen.queryByLabelText('Message Argus')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  expect(loadThreadsMock).not.toHaveBeenCalled();
});

it('renders an unresolved action with source-backed rooms and confirms through the controller', async () => {
  const roomId = '77777777-7777-4777-8777-777777777777';
  const proposalMessage: StoredChatMessage = {
    id: assistantMessageId,
    role: 'assistant',
    content: 'I found eight boxes of bandages to add.',
    payload: {
      kind: 'turn',
      proposal: {
        tool: 'add-inventory',
        items: [{ name: 'Bandages', quantity: 8, unit: 'box' }],
        roomId: null,
        roomName: null,
      },
    },
    created_at: '2026-08-01T12:00:00.000Z',
  };
  loadThreadMock.mockResolvedValue({ thread, messages: [proposalMessage] });
  loadLocationsMock.mockResolvedValue({
    buildings: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        name: 'Main Building',
        address: null,
        inventoryCount: 0,
        criticalCount: 0,
        moveCount: 0,
        lowCount: 0,
        attentionCount: 0,
        rooms: [
          {
            id: roomId,
            name: 'Clinic',
            buildingId: '88888888-8888-4888-8888-888888888888',
            reservedKind: null,
            canCapture: true,
            cameraLive: false,
            inventoryCount: 0,
            criticalCount: 0,
            moveCount: 0,
            lowCount: 0,
            attentionCount: 0,
          },
        ],
      },
    ],
  });
  confirmProposalMock.mockResolvedValue(receiptMessage('confirmed'));

  await renderArgus();
  expect(await screen.findByRole('header', { name: 'Add 1 item' })).toBeTruthy();
  expect(loadLocationsMock).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Clinic · Main Building' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));

  expect(confirmProposalMock).toHaveBeenCalledWith(
    assistantMessageId,
    { roomId },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it('opens Home history without sending a message or creating a thread', async () => {
  const onEntryConsumed = jest.fn();
  await renderArgus({ entryAction: 'history', onEntryConsumed });
  expect(await screen.findByRole('header', { name: 'Past chats' })).toBeTruthy();
  expect(screen.getByText('Vendor savings')).toBeTruthy();
  expect(onEntryConsumed).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  expect(onEntryConsumed).toHaveBeenCalledTimes(1);
  expect(createThreadMock).not.toHaveBeenCalled();
  expect(streamTurnMock).not.toHaveBeenCalled();
});

it('keeps a Home search as an editable new-chat draft until Send', async () => {
  const onEntryConsumed = jest.fn();
  await renderArgus({ entryQuery: 'Where are the gloves?', onEntryConsumed });
  await waitFor(() =>
    expect(screen.getByLabelText('Message Argus').props.value).toBe('Where are the gloves?'),
  );
  expect(createThreadMock).not.toHaveBeenCalled();
  expect(streamTurnMock).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('Message Argus'), 'Where are the wipes?');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streamTurnMock).toHaveBeenCalledTimes(1));
  expect(streamTurnMock.mock.calls[0]?.[0]).toEqual({ threadId, message: 'Where are the wipes?' });
  expect(onEntryConsumed).toHaveBeenCalledTimes(1);
});

it('attaches a real selected file and sends its reference from the composer', async () => {
  const attachment = {
    path: 'org/org-1/invoice.pdf',
    mime: 'application/pdf' as const,
    name: 'invoice.pdf',
  };
  jest.mocked(pickDocument).mockResolvedValue({
    status: 'selected',
    document: {
      uri: 'file:///invoice.pdf',
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      size: 20,
    },
  });
  jest.mocked(uploadChatAttachment).mockResolvedValue(attachment);
  await renderArgus();
  await fireEvent.press(await screen.findByRole('button', { name: 'Attach a file' }));
  expect(await screen.findByText('invoice.pdf')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Remove attachment' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streamTurnMock).toHaveBeenCalledTimes(1));
  expect(streamTurnMock.mock.calls[0]?.[0]).toEqual({
    threadId,
    message: 'Please review this attachment.',
    attachment,
  });
});

async function renderArgus(props: Partial<React.ComponentProps<typeof ArgusScreen>> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false, staleTime: 30_000 } },
  });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>
        <AppThemeProvider>{children}</AppThemeProvider>
      </QueryClientProvider>
    );
  }
  const view = await render(<ArgusScreen bootstrap={bootstrap} onBack={jest.fn()} {...props} />, {
    wrapper: Wrapper,
  });
  return { queryClient, view };
}

async function renderArgusController() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false, staleTime: 30_000 } },
  });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await renderHook(() => useArgusController(bootstrap), { wrapper: Wrapper });
  return Object.assign(rendered, { queryClient });
}

function doneEvent(): ChatStreamEvent {
  return {
    type: 'done',
    message: {
      id: assistantMessageId,
      role: 'assistant',
      content: 'The current answer is ready.',
      payload: { kind: 'turn' },
      created_at: '2026-08-01T12:00:00.000Z',
    },
  };
}

function receiptMessage(
  status: 'confirmed' | 'failed' | 'cancelled',
  error?: string,
): StoredChatMessage {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    role: 'assistant',
    content: status === 'failed' ? 'That action could not be completed.' : 'Done.',
    payload: {
      kind: 'receipt',
      proposalRef: assistantMessageId,
      status,
      ...(error === undefined ? {} : { error }),
    },
    created_at: '2026-08-01T12:01:00.000Z',
  };
}

async function* events(
  ...items: readonly (ChatStreamEvent | Promise<void>)[]
): AsyncGenerator<ChatStreamEvent> {
  for (const item of items) {
    if (item instanceof Promise) await item;
    else yield item;
  }
}

async function* abortableEvents(
  signal: AbortSignal | undefined,
  started: ReturnType<typeof deferred<AbortSignal>>,
  settled: ReturnType<typeof deferred<void>>,
): AsyncGenerator<ChatStreamEvent> {
  if (signal === undefined) throw new Error('Missing AbortSignal');
  started.resolve(signal);
  try {
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        },
        { once: true },
      );
    });
  } finally {
    settled.resolve();
  }
  if (false) yield doneEvent();
}

async function abortableRequest<T>(
  signal: AbortSignal | undefined,
  started: ReturnType<typeof deferred<AbortSignal>>,
  settled: ReturnType<typeof deferred<void>>,
): Promise<T> {
  if (signal === undefined) throw new Error('Missing AbortSignal');
  started.resolve(signal);
  try {
    return await new Promise<T>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        },
        { once: true },
      );
    });
  } finally {
    settled.resolve();
  }
}

async function* activityEvents(
  releaseDone: ReturnType<typeof deferred<void>>,
): AsyncGenerator<ChatStreamEvent> {
  yield { type: 'activity', tool: 'list-low-stock' };
  await releaseDone.promise;
  yield doneEvent();
}

async function* textEvents(
  releaseDone: ReturnType<typeof deferred<void>>,
): AsyncGenerator<ChatStreamEvent> {
  yield { type: 'text', delta: 'Checking shelves…' };
  await releaseDone.promise;
  yield doneEvent();
}

async function* completionAnnouncementEvents(
  releaseDone: ReturnType<typeof deferred<void>>,
  holdCompletion: ReturnType<typeof deferred<void>>,
): AsyncGenerator<ChatStreamEvent> {
  yield { type: 'text', delta: 'Checking shelves…' };
  await releaseDone.promise;
  yield doneEvent();
  await holdCompletion.promise;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}
