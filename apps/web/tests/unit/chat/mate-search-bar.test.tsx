import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { UseMateChat, ThreadSummary } from '@/components/chat/use-mate-chat';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    show: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
// The conversation itself is exercised by the chat e2e + unit suites; stub it
// so this test isolates the search-bar shell.
vi.mock('@/components/chat/mate-conversation', () => ({
  MateConversation: () => <div data-testid="mate-conversation" />,
}));

const openThread = vi.fn(async () => {});
const createThread = vi.fn(async () => 't-new');
const send = vi.fn(async () => {});
const setDraft = vi.fn();

function thread(over: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: 'id',
    title: 'Untitled',
    pinned: false,
    archived: false,
    last_message_preview: null,
    last_message_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...over,
  };
}

const mockChat: UseMateChat = {
  threads: [],
  activeId: null,
  messages: [],
  draft: '',
  setDraft,
  busy: false,
  loadingThread: false,
  ready: true,
  error: null,
  creditExhausted: false,
  activeTitle: 'Argus assistant',
  streaming: false,
  activity: null,
  attachment: null,
  attaching: false,
  stop: vi.fn(),
  openThread,
  createThread,
  send,
  attachFile: vi.fn(async () => {}),
  clearAttachment: vi.fn(),
  confirmProposal: vi.fn(async () => {}),
  cancelProposal: vi.fn(async () => {}),
  togglePin: vi.fn(async () => {}),
  archiveThread: vi.fn(async () => {}),
};

vi.mock('@/components/chat/use-mate-chat', () => ({
  useMateChat: () => mockChat,
}));

// Imported after the mocks are registered.
import { MateSearchBar } from '@/components/design/mate-search-bar';

beforeEach(() => {
  vi.clearAllMocks();
  mockChat.threads = [];
  mockChat.draft = '';
  mockChat.busy = false;
  mockChat.ready = true;
});

describe('MateSearchBar', () => {
  it('renders the Ask Argus input and a send control', () => {
    render(<MateSearchBar />);
    expect(screen.getByPlaceholderText(/ask argus or search/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to Argus' })).toBeInTheDocument();
  });

  it('does NOT expose a button whose accessible name is exactly "Send" (would collide with the /ai composer in e2e)', () => {
    render(<MateSearchBar />);
    expect(screen.queryByRole('button', { name: /^send$/i })).toBeNull();
  });

  it('disables send when the draft is empty and enables it with text', () => {
    const { rerender } = render(<MateSearchBar />);
    expect(screen.getByRole('button', { name: 'Send to Argus' })).toBeDisabled();

    mockChat.draft = 'add 20 toilet paper';
    rerender(<MateSearchBar />);
    expect(screen.getByRole('button', { name: 'Send to Argus' })).toBeEnabled();
  });

  it('sends on the send button and on Enter', () => {
    mockChat.draft = 'check bleach';
    render(<MateSearchBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to Argus' }));
    expect(send).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByPlaceholderText(/ask argus/i), { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('opens the conversation panel (with foot row) when the input is focused', () => {
    render(<MateSearchBar />);
    expect(screen.queryByTestId('mate-conversation')).toBeNull();
    fireEvent.focus(screen.getByPlaceholderText(/ask argus/i));
    expect(screen.getByTestId('mate-conversation')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /attach/i })).toBeInTheDocument();
  });

  it('starts a new chat from the + control', () => {
    render(<MateSearchBar />);
    fireEvent.click(screen.getByRole('button', { name: /new chat/i }));
    expect(createThread).toHaveBeenCalledTimes(1);
  });

  // The past-chats menu is a Radix DropdownMenu, which opens on pointerdown (not
  // click) and renders into a portal on <body>. `screen` queries document.body,
  // so the portalled content is still reachable.
  function openHistory() {
    fireEvent.pointerDown(
      screen.getByRole('button', { name: /past chats/i }),
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  }

  it('lists past chats grouped by day and opens one on click', async () => {
    mockChat.threads = [
      thread({ id: 't1', title: 'Add 20 toilet paper · low bleach' }),
      thread({
        id: 't2',
        title: 'Switch hand soap to Webstaurant',
        last_message_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      }),
    ];
    render(<MateSearchBar />);
    openHistory();

    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('Today')).toBeInTheDocument();
    expect(within(menu).getByText('This week')).toBeInTheDocument();

    fireEvent.click(within(menu).getByText('Add 20 toilet paper · low bleach'));
    expect(openThread).toHaveBeenCalledWith('t1');
  });

  it('routes to /ai from "See all chats"', async () => {
    mockChat.threads = [thread({ id: 't1', title: 'Recent' })];
    render(<MateSearchBar />);
    openHistory();
    fireEvent.click(await screen.findByRole('menuitem', { name: /see all chats/i }));
    expect(pushMock).toHaveBeenCalledWith('/ai');
  });

  it('shows an empty state when there are no past chats', async () => {
    render(<MateSearchBar />);
    openHistory();
    expect(await screen.findByText(/no past chats yet/i)).toBeInTheDocument();
  });
});
