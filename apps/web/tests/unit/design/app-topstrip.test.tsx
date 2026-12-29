import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem } from '@/lib/notifications/feed';
import { AppTopstrip } from '@/components/design/app-topstrip';

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));
vi.mock('@/components/design/mate-search-bar', () => ({ MateSearchBar: () => null }));
vi.mock('@/components/design/notification-bell', () => ({
  NotificationBell: ({
    notifications,
    onOpen,
  }: {
    notifications: FeedItem[];
    onOpen: (ids: string[]) => void;
  }) => (
    <button onClick={() => onOpen(notifications.map((item) => item.id))}>
      {notifications
        .filter((item) => item.readAt === null)
        .map((item) => item.title)
        .join(',') || 'No unread alerts'}
    </button>
  ),
}));
const item: FeedItem = {
  id: 'one',
  kind: 'request_asked',
  title: 'Gloves requested',
  href: '/requests',
  readAt: null,
  createdAt: '2026-09-06T10:00:00Z',
};
const response = (items: FeedItem[]) => new Response(JSON.stringify({ ok: true, data: { items } }));
const clients: QueryClient[] = [];
function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const tree = (scope: string) => (
    <QueryClientProvider client={client}>
      <AppTopstrip notificationScope={scope} />
    </QueryClientProvider>
  );
  return { client, tree, ...render(tree('org:user')) };
}
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  delete window.electronAPI;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('desktop notification feed integration', () => {
  it('polls in the background and sends the shared feed through the optional desktop bridge', async () => {
    vi.useFakeTimers();
    const sync = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { syncNotifications: sync },
    });
    const fetcher = vi.fn().mockResolvedValue(response([item]));
    vi.stubGlobal('fetch', fetcher);
    setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(sync).toHaveBeenCalledWith('org:user', [item]);
    fetcher.mockResolvedValue(response([{ ...item, id: 'two' }]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    expect(sync).toHaveBeenLastCalledWith('org:user', [{ ...item, id: 'two' }]);
  });

  it('retains unread alerts when marking read and the follow-up refresh both fail', async () => {
    const fetcher = vi.fn().mockImplementation(async () => response([item]));
    vi.stubGlobal('fetch', fetcher);
    setup();
    await screen.findByText('Gloves requested');
    fetcher.mockResolvedValue(new Response('', { status: 503 }));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(screen.getByText('Gloves requested')).toBeInTheDocument();
  });

  it('does not show cached notifications from the previous account', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => response([item])),
    );
    const view = setup();
    await screen.findByText('Gloves requested');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));
    view.rerender(view.tree('other:user'));
    expect(screen.queryByText('Gloves requested')).not.toBeInTheDocument();
  });

  it('rolls a delayed read failure back only into the account that started it', async () => {
    let finishRead!: (response: Response) => void;
    const pendingRead = new Promise<Response>((resolve) => {
      finishRead = resolve;
    });
    let switched = false;
    const fetcher = vi.fn(async (input: unknown) => {
      if (input === '/api/notifications/read') return pendingRead;
      return switched ? new Response('', { status: 503 }) : response([item]);
    });
    vi.stubGlobal('fetch', fetcher);
    const view = setup();
    await screen.findByText('Gloves requested');
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    switched = true;
    view.rerender(view.tree('other:user'));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await act(async () => finishRead(new Response('', { status: 503 })));
    await waitFor(() =>
      expect(view.client.getMutationCache().getAll()[0]?.state.status).toBe('error'),
    );
    expect(view.client.getQueryData(['notifications', 'org:user'])).toEqual([item]);
    expect(view.client.getQueryData(['notifications', 'other:user'])).toBeUndefined();
    expect(screen.queryByText('Gloves requested')).not.toBeInTheDocument();
  });
});
