'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Bell } from '@phosphor-icons/react';
import { buildNotificationFeed, type FeedItem } from '@/lib/notifications/feed';
import { relativeAge } from '@/lib/requests/relative-age';

/**
 * The bell (PM-340).
 *
 * Before this, the only way to learn something had happened here was a once-a-day
 * email to admins, or opening the app and noticing. That is fine for a number and
 * useless for a person: someone at a satellite is stuck until the hub answers,
 * and they should not find that out tomorrow morning.
 *
 * It is deliberately not a requests-only feature. Low stock, the review queue and
 * offline cameras already had somewhere to be told about — an email nobody reads —
 * and giving requests their own private channel would have been a second
 * notification system for one feature. Everything lands here.
 *
 * Every row goes somewhere. A notice you cannot act on is noise, and noise costs
 * us the next one that matters.
 */
export function NotificationBell({
  notifications,
  onOpen,
}: {
  notifications: FeedItem[];
  /** Fired when the panel opens — the caller marks these read for this user. */
  onOpen?: (ids: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { rows, unread } = buildNotificationFeed(notifications);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function toggle() {
    const next = !open;
    setOpen(next);
    // Opening it is reading it. Marking each one by hand is busywork nobody asked
    // for — the point is to be told, not to file things.
    if (next && unread > 0) {
      onOpen?.(notifications.filter((n) => n.readAt === null).map((n) => n.id));
    }
  }

  return (
    <div className="pm-bell-wrap" ref={ref}>
      <button
        type="button"
        className={`pm-bell ${open ? 'is-open' : ''}`}
        onClick={toggle}
        aria-expanded={open}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
      >
        <Bell size={18} weight={unread > 0 ? 'fill' : 'regular'} />
        {unread > 0 && <span className="pm-bell-count">{unread > 9 ? '9+' : unread}</span>}
      </button>

      {open && (
        <div className="pm-bell-panel" role="menu">
          <div className="pm-bell-head">Notifications</div>

          {rows.length === 0 ? (
            /* An empty bell is the good state, so it reads as one. */
            <div className="pm-bell-empty">
              <b>You&apos;re all caught up</b>
              <span>Nobody is waiting on you.</span>
            </div>
          ) : (
            <div className="pm-bell-list">
              {rows.map((row) =>
                row.type === 'item' ? (
                  <Link
                    key={row.item.id}
                    href={row.item.href}
                    role="menuitem"
                    className={`pm-bell-row ${row.item.readAt === null ? 'is-unread' : ''}`}
                    onClick={() => setOpen(false)}
                  >
                    <span className={`pm-bell-dot is-${row.item.kind}`} aria-hidden />
                    <span className="pm-bell-body">
                      <span className="pm-bell-title">{row.item.title}</span>
                      <span className="pm-bell-meta">
                        {row.item.context ? `${row.item.context} · ` : ''}
                        {relativeAge(row.item.createdAt)} ago
                      </span>
                    </span>
                  </Link>
                ) : (
                  <Link
                    key={`more-${row.collapseKey}`}
                    href={row.href}
                    role="menuitem"
                    className="pm-bell-more"
                    onClick={() => setOpen(false)}
                  >
                    {row.count} more →
                  </Link>
                ),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
