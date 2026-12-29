'use client';

import { useState } from 'react';
import { I } from '@/components/design/icons';
import { useMateChat, type ThreadSummary } from '@/components/chat/use-mate-chat';
import { MateConversation, relTime } from '@/components/chat/mate-conversation';

interface AiStats {
  skus: number;
  suppliers: number;
  invoicesThisMonth: number;
}

interface AiPageClientProps {
  stats: AiStats;
}

export function AiPageClient({ stats }: AiPageClientProps) {
  const chat = useMateChat();
  const [search, setSearch] = useState('');

  const filtered = chat.threads.filter(
    (t) => !search || t.title.toLowerCase().includes(search.toLowerCase()),
  );
  const pinned = filtered.filter((t) => t.pinned);
  const recent = filtered.filter((t) => !t.pinned);

  return (
    <main className="ai-main">
      <div className="ai-layout">
        <aside className="ai-threads">
          <div className="ai-threads-head">
            <button
              type="button"
              className="btn primary"
              style={{ width: '100%', justifyContent: 'center' }}
              onClick={() => void chat.createThread()}
            >
              {I.plus} New conversation
            </button>
            <div className="search" style={{ marginTop: 10, minWidth: 0 }}>
              {I.search}
              <input
                placeholder="Search conversations…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
          <div className="ai-threads-body">
            {chat.threads.length === 0 && (
              <div style={{ padding: 18, fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
                No conversations yet. Click <b>New conversation</b> or type a message below.
              </div>
            )}
            {pinned.length > 0 && <div className="ai-thread-section">PINNED</div>}
            {pinned.map((t) => (
              <ThreadRow
                key={t.id}
                t={t}
                active={t.id === chat.activeId}
                disabled={chat.busy}
                onOpen={() => void chat.openThread(t.id)}
                onPin={() => void chat.togglePin(t.id, t.pinned)}
                onArchive={() => void chat.archiveThread(t.id)}
              />
            ))}
            {recent.length > 0 && <div className="ai-thread-section">RECENT</div>}
            {recent.map((t) => (
              <ThreadRow
                key={t.id}
                t={t}
                active={t.id === chat.activeId}
                disabled={chat.busy}
                onOpen={() => void chat.openThread(t.id)}
                onPin={() => void chat.togglePin(t.id, t.pinned)}
                onArchive={() => void chat.archiveThread(t.id)}
              />
            ))}
          </div>
        </aside>

        <MateConversation chat={chat} stats={stats} />
      </div>
    </main>
  );
}

function ThreadRow({
  t,
  active,
  disabled,
  onOpen,
  onPin,
  onArchive,
}: {
  t: ThreadSummary;
  active: boolean;
  /** True mid-turn: openThread is a no-op then, so the row must look it. */
  disabled: boolean;
  onOpen: () => void;
  onPin: () => void;
  onArchive: () => void;
}) {
  return (
    <div
      className={`ai-thread ${active ? 'on' : ''}`}
      style={{ display: 'flex', alignItems: 'center', padding: 0 }}
    >
      <button
        type="button"
        onClick={onOpen}
        disabled={disabled}
        style={{
          flex: 1,
          minWidth: 0,
          background: 'transparent',
          border: 'none',
          textAlign: 'left',
          padding: '10px 12px',
          color: 'inherit',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.5 : 1,
        }}
      >
        <div className="ai-thread-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {t.pinned && <span style={{ display: 'inline-flex' }}>{I.pin}</span>}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {t.title}
          </span>
        </div>
        <div className="ai-thread-preview">{t.last_message_preview ?? 'No messages yet'}</div>
      </button>
      <div
        style={{
          display: 'flex',
          gap: 4,
          alignItems: 'center',
          padding: '0 8px',
          flexShrink: 0,
        }}
      >
        <span className="ai-thread-time" style={{ marginRight: 6 }}>
          {relTime(t.last_message_at ?? t.created_at)}
        </span>
        <button
          type="button"
          onClick={onPin}
          title={t.pinned ? 'Unpin' : 'Pin'}
          style={{
            width: 22,
            height: 22,
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            color: t.pinned ? 'var(--accent-2)' : 'var(--pm-ink-3)',
            fontSize: 11,
          }}
        >
          {I.pin}
        </button>
        <button
          type="button"
          onClick={onArchive}
          title="Archive"
          style={{
            width: 22,
            height: 22,
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            color: 'var(--pm-ink-3)',
            fontSize: 14,
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
}
