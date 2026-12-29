import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NotificationBell } from '@/components/design/notification-bell';
import type { FeedItem } from '@/lib/notifications/feed';

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

const item = (o: Partial<FeedItem> & Pick<FeedItem, 'id'>): FeedItem => ({
  kind: 'request_asked',
  title: 'Alex Stone asked for Nitrile Gloves × 12',
  context: 'Harbor House',
  href: '/requests',
  createdAt: hoursAgo(2),
  readAt: null,
  collapseKey: 'request_asked:harbor',
  ...o,
});

describe('NotificationBell', () => {
  it('does not shout when there is nothing to say', () => {
    const { container } = render(<NotificationBell notifications={[]} />);
    expect(container.querySelector('.pm-bell-count')).toBeNull();
  });

  it('reads an empty bell as the good state, not a blank panel', () => {
    render(<NotificationBell notifications={[]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText(/all caught up/i)).toBeInTheDocument();
    expect(screen.getByText(/Nobody is waiting on you/i)).toBeInTheDocument();
  });

  it('counts what you have not seen', () => {
    render(
      <NotificationBell
        notifications={[item({ id: 'a' }), item({ id: 'b', readAt: hoursAgo(1) })]}
      />,
    );
    expect(screen.getByRole('button', { name: /1 unread/ })).toBeInTheDocument();
  });

  it('caps the badge so it stays a badge', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      item({ id: `x${i}`, collapseKey: undefined }),
    );
    render(<NotificationBell notifications={many} />);
    expect(screen.getByText('9+')).toBeInTheDocument();
  });

  it('names the person rather than counting tickets', () => {
    render(<NotificationBell notifications={[item({ id: 'a' })]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText(/Alex Stone asked for Nitrile Gloves/)).toBeInTheDocument();
  });

  it('sends every row somewhere — a notice you cannot act on is noise', () => {
    render(<NotificationBell notifications={[item({ id: 'a' })]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('menuitem')).toHaveAttribute('href', '/requests');
  });

  it('says where and when', () => {
    render(<NotificationBell notifications={[item({ id: 'a' })]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText(/Harbor House · 2h ago/)).toBeInTheDocument();
  });

  it('opening it is reading it — nobody wants to file things by hand', () => {
    const onOpen = vi.fn();
    render(
      <NotificationBell
        notifications={[item({ id: 'a' }), item({ id: 'b', readAt: hoursAgo(1) })]}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onOpen).toHaveBeenCalledWith(['a']);
  });

  it('does not re-mark what is already read', () => {
    const onOpen = vi.fn();
    render(
      <NotificationBell notifications={[item({ id: 'a', readAt: hoursAgo(1) })]} onOpen={onOpen} />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('folds a pile from one building into a line that goes somewhere', () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      item({ id: `r${i}`, createdAt: hoursAgo(i + 1) }),
    );
    render(<NotificationBell notifications={many} />);
    fireEvent.click(screen.getByRole('button'));
    const more = screen.getByText(/3 more/);
    expect(more).toBeInTheDocument();
    expect(more.closest('a')).toHaveAttribute('href', '/requests');
  });

  it('carries more than requests', () => {
    render(
      <NotificationBell
        notifications={[
          item({ id: 'a', kind: 'low_stock', title: 'Toothpaste is critical', collapseKey: 'l' }),
          item({
            id: 'b',
            kind: 'needs_review',
            title: '6 detections need review',
            collapseKey: 'r',
          }),
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('Toothpaste is critical')).toBeInTheDocument();
    expect(screen.getByText('6 detections need review')).toBeInTheDocument();
  });

  it('closes on escape', () => {
    render(<NotificationBell notifications={[item({ id: 'a' })]} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
