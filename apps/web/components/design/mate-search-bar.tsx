'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { useMateChat, type ThreadSummary } from '@/components/chat/use-mate-chat';
import { MateConversation } from '@/components/chat/mate-conversation';
import { useToast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { I } from '@/components/design/icons';
import { MATE_ASK_EVENT, type MateAskDetail } from '@/lib/chat/ask-event';
import {
  attachmentFromClipboard,
  CHAT_ATTACHMENT_ACCEPT,
  CHAT_ATTACHMENT_MAX_BYTES,
} from '@/lib/chat/clipboard';

// Receipt/invoice/photo attach goes through Mate's integrated chat-attachment
// path (the same one the in-conversation composer uses), so the extracted result
// streams back as an inline review card instead of navigating to a separate
// page. The MIME/size limits live in lib/chat/clipboard.ts and mirror what
// /api/chat/attachments enforces (which also converts HEIC/HEIF → JPEG
// server-side).

/**
 * The top "Ask Argus" bar, present on every app page — the expanded design from
 * `Ask Argus.html`. The bar input IS the composer: type and press Enter and the
 * reply streams into a panel that drops down beneath the bar (an overlay so the
 * page never reflows). The right-hand controls expose past chats, a new chat,
 * close, and send; a foot row offers invoice attach.
 *
 * ⌘K focuses the bar; Esc or click-outside closes the panel. The conversation
 * is the same one shared with the `/ai` page (`useMateChat` + `MateConversation`),
 * and keeps confirm-first semantics — nothing writes until you confirm a proposal.
 */

export function MateSearchBar() {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  // Sticks true after the first open so history stays loaded and the hook's
  // initial fetch is deferred until the user actually engages Mate.
  const [activated, setActivated] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const chat = useMateChat({ enabled: activated, resume: 'session' });
  const { draft, setDraft, send, busy, attachment, attaching, ready, loadingThread } = chat;
  // Keep the latest send in a ref so the pm:mate-ask listener (subscribed once)
  // always calls the current closure without re-subscribing on every keystroke
  // (send's identity changes with the draft).
  const sendRef = useRef(send);
  // Queued contextual ask (from pm:mate-ask) and the latest ready/busy/attaching,
  // all kept in refs so the once-subscribed listener below never reads a stale
  // value.
  const pendingAskRef = useRef<string | null>(null);
  const readyRef = useRef(ready);
  const busyRef = useRef(busy);
  const attachingRef = useRef(attaching);
  const loadingThreadRef = useRef(loadingThread);
  // send() clears the composer draft unconditionally (it assumes draft === the
  // message); we pass an explicit prompt instead, so flushPendingAsk snapshots
  // and restores whatever the user was typing.
  const draftRef = useRef(draft);
  // Synced after commit rather than during render (react-hooks/refs). The
  // listeners below only run from DOM/window events, which always fire after
  // the effects of the render that changed these values.
  useEffect(() => {
    sendRef.current = send;
    readyRef.current = ready;
    busyRef.current = busy;
    attachingRef.current = attaching;
    loadingThreadRef.current = loadingThread;
    draftRef.current = draft;
  }, [send, ready, busy, attaching, loadingThread, draft]);

  // Flush a queued contextual ask once the chat client is ready (init/session
  // resume has settled) AND idle — send() silently no-ops while a turn is in
  // flight or a file is attaching, which would drop the ask, so we keep it
  // queued (don't clear pendingAskRef) until it can actually be sent. A thread
  // pick must settle too: send() posts into activeId, which still names the
  // previous thread until the load lands.
  const flushPendingAsk = useCallback(() => {
    const p = pendingAskRef.current;
    if (
      !p ||
      !readyRef.current ||
      busyRef.current ||
      attachingRef.current ||
      loadingThreadRef.current
    ) {
      return;
    }
    pendingAskRef.current = null;
    const savedDraft = draftRef.current;
    void sendRef.current(p);
    if (savedDraft.trim()) setDraft(savedDraft);
  }, [setDraft]);

  // Flush a queued ask when the client becomes ready or returns to idle.
  useEffect(() => {
    flushPendingAsk();
  }, [ready, busy, attaching, loadingThread, flushPendingAsk]);
  const containerRef = useRef<HTMLDivElement>(null);
  // One composer input, living in the top bar in both states: you type where you
  // clicked (the bar), and the reply drops into the panel below — a search-bar
  // pattern, not a chat box whose input jumps to the bottom of the panel on open.
  const composerInputRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  function reveal() {
    setActivated(true);
    setOpen(true);
  }

  // Always open the panel before sending. The bar's Send button stays clickable
  // even while the panel is closed (e.g. after Esc with draft text), so without
  // this the reply would stream into a collapsed, inert panel the user can't see.
  function submit() {
    reveal();
    void send();
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        reveal();
        // If already open, focus the bottom composer directly; on first open the
        // open→true effect handles focus once the composer has mounted.
        composerInputRef.current?.focus();
      }
      if (e.key === 'Escape' && open) {
        setOpen(false);
        setHistoryOpen(false);
        composerInputRef.current?.blur();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    if (!open && !historyOpen) return;
    function onClick(e: MouseEvent) {
      const target = e.target as Node;
      // The past-chats menu is portalled onto <body>, so it is NOT inside
      // containerRef — without this check, clicking a chat would be treated as an
      // outside click and close the panel before the item could be selected.
      // Radix owns dismissal for its own content. Scoped to THIS menu by
      // attribute: matching every Radix popper would also swallow clicks in
      // tooltips and the other dropdowns, leaving the panel covering the page.
      if (target instanceof Element && target.closest('[data-pm-mate-history]') !== null) {
        return;
      }
      if (containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
        setHistoryOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open, historyOpen]);

  // When the panel opens, move focus to the bottom composer — the top bar has
  // become a header and the pill input is gone. Runs after commit, so the
  // composer is mounted and no longer `inert`.
  useEffect(() => {
    if (open) composerInputRef.current?.focus();
  }, [open]);

  // Let other surfaces (e.g. the Home "Upload invoice" quick action) open Mate
  // straight into the file picker. Dispatched from a real click, so the
  // synchronous fileRef.click() keeps the user-gesture needed to open the
  // picker. The input is always mounted (see render) so it's clickable even
  // before the panel has expanded.
  useEffect(() => {
    function onAttach() {
      reveal();
      fileRef.current?.click();
    }
    window.addEventListener('pm:mate-attach', onAttach);
    return () => window.removeEventListener('pm:mate-attach', onAttach);
  }, []);

  // Let any surface open Argus pre-loaded with a context question (e.g. the
  // item page's "Ask about this item"). Mirrors pm:mate-attach, but carries a
  // prompt we auto-send. reveal() opens the panel first so the reply is visible.
  // The send itself is deferred until the chat hook is `ready` and idle —
  // sending while the init effect's session-resume (openThread) is still in
  // flight would race it (the resumed thread's messages land after the
  // streaming reply, wiping it from view), and send() silently no-ops while
  // busy/attaching (see flushPendingAsk above).
  useEffect(() => {
    function onAsk(e: Event) {
      const prompt = (e as CustomEvent<MateAskDetail>).detail?.prompt?.trim();
      if (!prompt) return;
      reveal();
      pendingAskRef.current = prompt;
      flushPendingAsk(); // sends now if already ready; otherwise the ready-effect flushes it
    }
    window.addEventListener(MATE_ASK_EVENT, onAsk);
    return () => window.removeEventListener(MATE_ASK_EVENT, onAsk);
  }, [flushPendingAsk]);

  async function newChat() {
    reveal();
    await chat.createThread();
    setHistoryOpen(false);
    composerInputRef.current?.focus();
  }

  async function pickThread(id: string) {
    reveal();
    setHistoryOpen(false);
    await chat.openThread(id);
  }

  // Stage a receipt/invoice/photo into the Mate conversation via the shared
  // chat-attachment path, then open the panel so the user can send it. The
  // review comes back as an inline card in the conversation — it never leaves
  // the Mate panel. attachFile surfaces its own errors through chat.error.
  async function attach(file: File) {
    if (file.size > CHAT_ATTACHMENT_MAX_BYTES) {
      toast.error('File is too large', 'Maximum size is 15 MB.');
      return;
    }
    reveal();
    await chat.attachFile(file);
    composerInputRef.current?.focus();
  }

  const groups = useMemo(() => groupThreads(chat.threads), [chat.threads]);
  // An attachment alone is enough to send (the turn falls back to a default
  // prompt), so don't require typed text when a file is staged.
  const canSend = (draft.trim().length > 0 || Boolean(attachment)) && !busy && !attaching;

  return (
    <div
      ref={containerRef}
      data-tour="mate-bar"
      className={`mate-search is-expanded ${open ? 'is-open' : ''}`}
    >
      {/* Always mounted (not gated by the panel) so the "Upload invoice" quick
          action can trigger the picker before the panel has expanded. */}
      <input
        ref={fileRef}
        type="file"
        accept={CHAT_ATTACHMENT_ACCEPT}
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void attach(f);
          e.target.value = '';
        }}
      />
      <div className="ms-bar">
        <button
          type="button"
          className="ms-mark"
          aria-label="Ask Argus"
          onClick={() => {
            reveal();
            composerInputRef.current?.focus();
          }}
        >
          <Image src="/brand/icon-aqua.png" alt="" width={24} height={24} />
        </button>

        {/* The bar input IS the composer in both states — it stays put when the
            panel opens so the caret never jumps to the bottom of the reply. */}
        <input
          id="mateSearchInput"
          ref={composerInputRef}
          className="ms-input"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={reveal}
          // Paste a screenshot straight into Argus — the same path as the
          // paperclip. Ordinary text pastes fall through untouched (see
          // attachmentFromClipboard).
          onPaste={(e) => {
            const file = attachmentFromClipboard(e.clipboardData);
            if (!file) return;
            e.preventDefault();
            void attach(file);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Ask Argus or search…"
          autoComplete="off"
        />

        <div className="ms-bar-right">
          {/* Attach lives in the bar (open only, to keep the resting pill clean)
              now that there's no bottom composer to host it. */}
          {open && (
            <button
              type="button"
              className="ms-icon-btn"
              title="Attach a receipt, invoice, or photo"
              aria-label="Attach"
              disabled={attaching}
              onClick={() => fileRef.current?.click()}
            >
              {I.paperclip}
            </button>
          )}
          {/* Portalled to <body> by Radix, so the menu can't be trapped behind
              page content or clipped by the scroll container the way the old
              absolutely-positioned panel was. Radix also supplies the arrow-key
              navigation and Escape handling the previous `role="menu"` markup
              claimed but never implemented. */}
          <DropdownMenu
            open={historyOpen}
            onOpenChange={(next) => {
              if (next) setActivated(true);
              setHistoryOpen(next);
            }}
          >
            <DropdownMenuTrigger asChild>
              <button type="button" className="ms-pill">
                <HistoryIcon />
                <span className="ms-pill-label">Past chats</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              data-pm-mate-history
              className="ms-history-pop"
            >
              {chat.threads.length === 0 && (
                <div className="ms-history-empty">
                  {chat.ready ? 'No past chats yet.' : 'Loading…'}
                </div>
              )}
              {groups.map((g) => (
                <div key={g.label}>
                  <div className="ms-history-day-label">{g.label}</div>
                  {g.threads.map((t) => (
                    <DropdownMenuItem
                      key={t.id}
                      className="ms-history-item"
                      // openThread is a no-op mid-turn; a live-looking item that
                      // did nothing would read as broken.
                      disabled={busy}
                      onSelect={() => void pickThread(t.id)}
                    >
                      <div className="ms-history-item-title">{t.title || 'Untitled chat'}</div>
                      <div className="ms-history-item-meta">{historyMeta(t)}</div>
                    </DropdownMenuItem>
                  ))}
                </div>
              ))}
              <DropdownMenuItem
                className="ms-history-pop-foot"
                onSelect={() => {
                  setHistoryOpen(false);
                  router.push('/ai');
                }}
              >
                <span>See all chats</span>
                {I.chevR}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            className="ms-icon-btn"
            title="New chat"
            onClick={() => void newChat()}
          >
            {I.plus}
          </button>
          {open && (
            <button
              type="button"
              className="ms-icon-btn"
              title="Close"
              onClick={() => {
                setOpen(false);
                setHistoryOpen(false);
              }}
            >
              {I.x}
            </button>
          )}
          {/* Send lives in the bar in both states — the bar is the composer. */}
          <button
            type="button"
            className="ms-send"
            title="Send"
            aria-label="Send to Argus"
            disabled={!canSend}
            onClick={submit}
          >
            {I.arrowUp}
          </button>
        </div>
      </div>

      {/* Mounted once activated and kept in the tree so it can animate both open
          AND closed; `inert` keeps the collapsed panel out of the tab order. */}
      {activated && (
        <div className="ms-panel-wrap" aria-hidden={!open} inert={!open}>
          <div className="ms-panel">
            {/* Staged-attachment chip sits at the top of the panel, just under the
                bar composer, when a file is attached or attaching. */}
            {(attachment ?? attaching) && (
              <div className="ms-attach-row">
                <span className={`composer-chip ${attaching ? 'composer-chip--pending' : ''}`}>
                  {attaching ? (
                    'Attaching…'
                  ) : (
                    <>
                      <span className="composer-chip__name">{attachment?.name}</span>
                      <Tooltip label="Remove attachment">
                        <button
                          type="button"
                          className="composer-chip__remove"
                          aria-label="Remove attachment"
                          onClick={() => chat.clearAttachment()}
                        >
                          ✕
                        </button>
                      </Tooltip>
                    </>
                  )}
                </span>
              </div>
            )}
            <div className="ms-conv">
              <MateConversation chat={chat} showHeader={false} showComposer={false} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function historyMeta(t: ThreadSummary): string {
  const stamp = relTime(t.last_message_at ?? t.created_at);
  return t.pinned ? `Pinned · ${stamp}` : stamp;
}

interface ThreadGroup {
  label: string;
  threads: ThreadSummary[];
}

/** Bucket threads into Today / Yesterday / This week / Earlier by last activity. */
function groupThreads(threads: ThreadSummary[]): ThreadGroup[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86_400_000;
  const buckets: Record<string, ThreadSummary[]> = {
    Today: [],
    Yesterday: [],
    'This week': [],
    Earlier: [],
  };

  for (const t of threads) {
    const iso = t.last_message_at ?? t.created_at;
    const ts = iso ? new Date(iso).getTime() : 0;
    if (ts >= startOfToday) buckets.Today!.push(t);
    else if (ts >= startOfToday - dayMs) buckets.Yesterday!.push(t);
    else if (ts >= startOfToday - 7 * dayMs) buckets['This week']!.push(t);
    else buckets.Earlier!.push(t);
  }

  return (['Today', 'Yesterday', 'This week', 'Earlier'] as const)
    .map((label) => ({ label, threads: buckets[label]! }))
    .filter((g) => g.threads.length > 0);
}

function relTime(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

function HistoryIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 4v4h4" />
      <path d="M12 8v4l3 2" />
    </svg>
  );
}
