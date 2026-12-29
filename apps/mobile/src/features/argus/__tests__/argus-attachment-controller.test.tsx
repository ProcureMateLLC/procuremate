import type { MobileBootstrap, ChatStreamEvent } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import { createChatThread, loadChatThread, loadChatThreads } from '../../../lib/api/chat';
import { streamChatTurn } from '../../../lib/api/chat-stream';
import { uploadChatAttachment } from '../../../lib/api/chat-attachment';
import { pickDocument } from '../../../lib/device/document';
import { useArgusController } from '../use-argus-controller';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
jest.mock('../../../lib/api/chat', () => ({
  createChatThread: jest.fn(),
  loadChatThread: jest.fn(),
  loadChatThreads: jest.fn(),
}));
jest.mock('../../../lib/api/chat-stream', () => ({ streamChatTurn: jest.fn() }));
jest.mock('../../../lib/api/chat-attachment', () => ({ uploadChatAttachment: jest.fn() }));
jest.mock('../../../lib/device/document', () => ({ pickDocument: jest.fn() }));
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

const attachment = {
  path: 'org/org-1/invoice.pdf',
  mime: 'application/pdf' as const,
  name: 'invoice.pdf',
};
const thread = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'New chat',
  pinned: false,
  archived: false,
  last_message_preview: null,
  last_message_at: null,
  created_at: '2026-08-01T12:00:00.000Z',
};
const clients: QueryClient[] = [];
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(loadChatThreads).mockResolvedValue([]);
  jest.mocked(createChatThread).mockResolvedValue(thread);
  jest.mocked(loadChatThread).mockResolvedValue({ thread, messages: [] });
  jest.mocked(pickDocument).mockResolvedValue({
    status: 'selected',
    document: {
      uri: 'file:///test.pdf',
      mimeType: 'application/pdf',
      name: 'test.pdf',
      size: 10,
    },
  });
  jest.mocked(uploadChatAttachment).mockResolvedValue(attachment);
  jest
    .mocked(streamChatTurn)
    .mockImplementation(async function* (): AsyncGenerator<ChatStreamEvent> {
      yield { type: 'error', message: 'Connection interrupted' };
    });
});
afterEach(async () => {
  await cleanup();
  clients.splice(0).forEach((client) => client.clear());
});
async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  const result = await renderHook(
    ({ scope }: { scope: ReadyMobileBootstrap }) => useArgusController(scope),
    {
      initialProps: { scope: bootstrap },
      wrapper: Wrapper,
    },
  );
  await waitFor(() => expect(result.result.current.initialized).toBe(true));
  return result;
}
it('sends an attachment-only request and retains its reference on retry', async () => {
  const { result } = await setup();
  await act(async () => {
    await result.current.attach();
  });
  expect(result.current.attachment).toEqual(attachment);
  await act(async () => {
    await result.current.send();
  });
  expect(jest.mocked(streamChatTurn).mock.calls[0]?.[0]).toMatchObject({
    attachment,
    message: 'Please review this attachment.',
  });
  expect(result.current.attachment).toBeNull();
  expect(result.current.canRetry).toBe(true);
  await act(async () => {
    result.current.retry();
  });
  await waitFor(() => expect(streamChatTurn).toHaveBeenCalledTimes(2));
  expect(jest.mocked(streamChatTurn).mock.calls[1]?.[0]).toMatchObject({ attachment });
  expect(uploadChatAttachment).toHaveBeenCalledTimes(1);
});
it('removes a selected attachment before sending', async () => {
  const { result } = await setup();
  await act(async () => {
    await result.current.attach();
  });
  await act(() => result.current.removeAttachment());
  expect(result.current.attachment).toBeNull();
  await act(async () => {
    await result.current.send('Hello');
  });
  expect(jest.mocked(streamChatTurn).mock.calls[0]?.[0]).not.toHaveProperty('attachment');
});
it('does not upload after the picker is cancelled', async () => {
  jest.mocked(pickDocument).mockResolvedValue({ status: 'cancelled' });
  const { result } = await setup();
  await act(async () => {
    await result.current.attach();
  });
  expect(uploadChatAttachment).not.toHaveBeenCalled();
  expect(result.current.busy).toBe(false);
  expect(result.current.error).toBeNull();
});
it('discards an in-flight upload when the conversation changes', async () => {
  let complete!: (value: typeof attachment) => void;
  jest.mocked(uploadChatAttachment).mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const { result } = await setup();
  let pending!: Promise<void>;
  await act(() => {
    pending = result.current.attach();
  });
  await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalled());
  const signal = jest.mocked(uploadChatAttachment).mock.calls[0]?.[1].signal;
  await act(() => result.current.newConversation());
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    complete(attachment);
    await pending;
  });
  expect(result.current.attachment).toBeNull();
  expect(result.current.attachmentPending).toBe(false);
});
it('discards an in-flight upload after the organization changes', async () => {
  let complete!: (value: typeof attachment) => void;
  jest.mocked(uploadChatAttachment).mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const { result, rerender } = await setup();
  let pending!: Promise<void>;
  await act(() => {
    pending = result.current.attach();
  });
  await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalled());
  const signal = jest.mocked(uploadChatAttachment).mock.calls[0]?.[1].signal;
  await rerender({
    scope: {
      ...bootstrap,
      organization: { ...bootstrap.organization, id: 'org-2' },
    },
  });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    complete(attachment);
    await pending;
  });
  expect(result.current.attachment).toBeNull();
});
