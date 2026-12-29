'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CHAT_PRODUCT_PATHS } from '@procuremate/shared-types';
import type {
  ChatThreadSummary,
  FollowUpDestination,
  StoredChatMessage,
} from '@procuremate/shared-types';
import { parseSSE } from '@/lib/chat/sse';
import { AI_CREDIT_EXHAUSTED_CODE } from '@/lib/ai-credit/exhausted';
import type { ProposalEdits } from '@/lib/chat/proposal-edits';
import { uploadForProcessing } from '@/lib/uploads/client';
import type { ChatAttachmentRef, ChatStreamEvent, FileAction } from '@/lib/chat/types';

/**
 * Single source of truth for the Mate chat client — threads, the active
 * conversation, sending turns, and resolving proposals. Consumed by both the
 * full `/ai` page (with a threads sidebar) and the Mate drawer (conversation
 * only). The view layer (`MateConversation`) is purely presentational.
 */

// We remember the active thread for the lifetime of a browser session (so a
// refresh resumes where the user left off) but NOT across sessions —
// sessionStorage clears when the tab/window session ends, which gives us the
// "start a new chat every new session" behavior without server state.
const SESSION_THREAD_KEY = 'mate:active-thread';

function readSessionThreadId(): string | null {
  try {
    return sessionStorage.getItem(SESSION_THREAD_KEY);
  } catch {
    // sessionStorage can be unavailable (SSR, private mode) — resume is best-effort.
    return null;
  }
}

// After Stop, the server writes the user row and the "(stopped)" reply only
// once it notices the dropped connection, so a reload fired straight away can
// answer from before the turn. One more look after this pause catches the
// inserts in the common case without holding the composer for long.
const STOP_SYNC_RETRY_MS = 1000;

export type ThreadSummary = ChatThreadSummary;
export type StoredMessage = StoredChatMessage;

type ThreadDetailBody = {
  data?: { thread: ThreadSummary; messages: StoredMessage[] };
  error?: { message?: string };
} | null;

/** GET one thread with its rows — the thread picker and the post-Stop sync share it. */
async function fetchThreadDetail(id: string): Promise<{ res: Response; body: ThreadDetailBody }> {
  const res = await fetch(`/api/chat/threads/${id}`, { cache: 'no-store' });
  const body = (await res.json().catch(() => null)) as ThreadDetailBody;
  return { res, body };
}

export interface UseMateChat {
  threads: ThreadSummary[];
  activeId: string | null;
  messages: StoredMessage[];
  draft: string;
  setDraft: (v: string) => void;
  busy: boolean;
  loadingThread: boolean;
  ready: boolean;
  error: string | null;
  /** True when the last turn failed because the org's AI credit is exhausted
   *  (the `ai_credit_exhausted` error code — never the 402 status alone, which
   *  the billing lock also returns), so the UI can offer an inline "Add credit"
   *  action rather than a dead-end error line. */
  creditExhausted: boolean;
  activeTitle: string;
  streaming: boolean;
  activity: string | null;
  attachment: ChatAttachmentRef | null;
  attaching: boolean;
  stop: () => void;
  openThread: (id: string) => Promise<void>;
  createThread: () => Promise<string | null>;
  /**
   * `attachmentOverride` exists for the retry path only: `send` closes over
   * `attachment`, so a caller cannot set it and send in the same tick.
   */
  send: (txt?: string, attachmentOverride?: ChatAttachmentRef | null) => Promise<void>;
  /**
   * Replay the turn that just failed. Undefined when there is nothing to
   * replay, so the UI can decide between "Try again" and a plain message rather
   * than offering a button that would do nothing.
   */
  retry?: () => void;
  attachFile: (file: File) => Promise<void>;
  clearAttachment: () => void;
  confirmProposal: (
    messageId: string,
    selected?: FileAction[],
    roomId?: string | null,
    edits?: ProposalEdits,
  ) => Promise<void>;
  cancelProposal: (messageId: string) => Promise<void>;
  togglePin: (id: string, pinned: boolean) => Promise<void>;
  archiveThread: (id: string) => Promise<void>;
  openDestination?: (destination: FollowUpDestination) => void;
}

export function useMateChat({
  enabled = true,
  resume = 'latest',
}: {
  enabled?: boolean;
  /**
   * How to pick the conversation shown on first load:
   * - `'latest'` (default): reopen the most recent thread — the `/ai` full page.
   * - `'session'`: resume only the thread used earlier in this browser session
   *   (remembered in sessionStorage); a brand-new session starts blank. Used by
   *   the always-mounted Mate search bar so each session begins on a fresh chat.
   */
  resume?: 'latest' | 'session';
} = {}): UseMateChat {
  const router = useRouter();
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creditExhausted, setCreditExhausted] = useState(false);
  // Synchronous lock that serializes mutating actions (send / confirm / cancel).
  // The `busy` state lags by a render, so two clicks fired in the same frame
  // would both read busy===false and each issue a request — and since the
  // confirm route runs the write before its idempotency check can see the
  // sibling, that double-applies the inventory change. The ref flips
  // immediately, so the second call bails before it starts.
  const inFlightRef = useRef(false);
  const [streaming, setStreaming] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [attachment, setAttachment] = useState<ChatAttachmentRef | null>(null);
  const [attaching, setAttaching] = useState(false);
  // The last turn we tried to send, kept so a failure can be replayed rather
  // than retyped. Cleared on success — a stale replay would re-ask a question
  // that has already been answered.
  const lastTurnRef = useRef<{ text: string; attachment: ChatAttachmentRef | null } | null>(null);
  const [canRetry, setCanRetry] = useState(false);

  const refreshThreads = useCallback(async (): Promise<ThreadSummary[]> => {
    const res = await fetch('/api/chat/threads', { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as { data?: ThreadSummary[] } | null;
    const list = body?.data ?? [];
    setThreads(list);
    return list;
  }, []);

  // Sequence token for thread loads. Two quick sidebar clicks race two GETs,
  // and whichever response landed LAST used to win — so the panel could settle
  // on a thread other than the one the user picked. Last click wins instead.
  const loadSeqRef = useRef(0);

  const loadThread = useCallback(async (id: string) => {
    const seq = ++loadSeqRef.current;
    setLoadingThread(true);
    setError(null);
    try {
      const { res, body } = await fetchThreadDetail(id);
      // A newer load started while this one was in flight — its result is stale.
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(body?.error?.message ?? 'Could not load conversation');
        return;
      }
      const data = body?.data;
      setActiveId(id);
      setMessages(data?.messages ?? []);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      if (seq === loadSeqRef.current) setLoadingThread(false);
    }
  }, []);

  // `messages` mirrored for the post-Stop sync, which compares server rows with
  // what is on screen from inside an async callback. Synced after commit rather
  // than during render (react-hooks/refs); Stop is a click, and React flushes
  // pending effects before handling one, so the mirror is current when the
  // abort lands.
  const messagesRef = useRef<StoredMessage[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Replace the local placeholders with the persisted turn after Stop. A reload
  // that beat the server's inserts comes back from BEFORE the turn (or between
  // its user row and its reply), and swapping that in would wipe the user's
  // message and any proposal card off the screen with nothing said — so the
  // server rows go in only once they hold this turn. Otherwise wait once and
  // look again; failing that the placeholders stay (a card whose Confirm 422s
  // beats a vanished turn).
  const syncStoppedTurn = useCallback(async (id: string, text: string) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await new Promise<void>((r) => setTimeout(r, STOP_SYNC_RETRY_MS));
      let rows: StoredMessage[] | undefined;
      try {
        rows = (await fetchThreadDetail(id)).body?.data?.messages;
      } catch {
        // A reload that fails after a deliberate Stop is not worth an error line.
        return;
      }
      if (!rows) return;
      if (holdsStoppedTurn(rows, messagesRef.current, text)) {
        setMessages(rows);
        return;
      }
    }
  }, []);

  // Switching threads mid-turn would let the streaming reply land in the wrong
  // conversation, so the user-facing entry is a no-op while a turn is in flight
  // (the sidebar rows and history menu are disabled to say why). Internal
  // reloads — to sync a card with server truth — use loadThread.
  const openThread = useCallback(
    async (id: string) => {
      if (inFlightRef.current) return;
      await loadThread(id);
    },
    [loadThread],
  );

  // Initial load: list threads (for the menu/sidebar), then pick what to open.
  // `'latest'` reopens the most recent thread (the `/ai` page). `'session'`
  // resumes only the thread used earlier in this browser session, so a brand-new
  // session opens blank (the Mate search bar). Gated by `enabled` so the
  // always-mounted top bar doesn't fetch until Argus is first opened. Runs once
  // (a ref guard keeps it from re-firing if `enabled` toggles again).
  const initedRef = useRef(false);
  useEffect(() => {
    if (!enabled || initedRef.current) return;
    initedRef.current = true;
    const initialSequence = loadSeqRef.current;
    const sessionId = resume === 'session' ? readSessionThreadId() : null;
    void (async () => {
      try {
        const list = await refreshThreads();
        // A send, new conversation or explicit selection supersedes startup.
        if (initialSequence !== loadSeqRef.current) return;
        if (resume === 'session') {
          if (sessionId && list.some((t) => t.id === sessionId)) await openThread(sessionId);
        } else {
          // The list arrives pinned-first, so list[0] is whatever the user pinned
          // longest ago — not where they left off.
          const latest = latestThread(list);
          if (latest) await openThread(latest.id);
        }
      } finally {
        setReady(true);
      }
    })();
  }, [enabled, resume, refreshThreads, openThread]);

  // In session mode, mirror the active thread to sessionStorage so a refresh
  // resumes it but a new session starts fresh. Clearing on null also drops the
  // key when the active thread is archived, so resume never points at a dead id.
  useEffect(() => {
    if (resume !== 'session') return;
    try {
      if (activeId) sessionStorage.setItem(SESSION_THREAD_KEY, activeId);
      else sessionStorage.removeItem(SESSION_THREAD_KEY);
    } catch {
      // Storage unavailable (private mode) — resume is best-effort.
    }
  }, [resume, activeId]);

  const createThread = useCallback(async (): Promise<string | null> => {
    loadSeqRef.current += 1;
    setLoadingThread(false);
    const res = await fetch('/api/chat/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = (await res.json().catch(() => null)) as {
      data?: ThreadSummary;
      error?: { message?: string };
    } | null;
    if (!res.ok || !body?.data) {
      setError(body?.error?.message ?? 'Could not create conversation');
      return null;
    }
    await refreshThreads();
    setActiveId(body.data.id);
    setMessages([]);
    return body.data.id;
  }, [refreshThreads]);

  const send = useCallback(
    async (txt?: string, attachmentOverride?: ChatAttachmentRef | null) => {
      const rawText = (txt ?? draft).trim();
      // A retry passes its attachment explicitly: `send` closes over `attachment`,
      // so a caller that does setAttachment(...) then send() synchronously would
      // still read the PREVIOUS render's value (null, cleared by the failed turn)
      // and silently downgrade a file-bearing question to a bare text one.
      const outgoing = attachmentOverride !== undefined ? attachmentOverride : attachment;
      // Block sending while an upload is still in flight — otherwise the turn
      // would fire with attachment===null and silently drop the file.
      if ((!rawText && !outgoing) || inFlightRef.current || attaching) return;
      // A pending read must not replace this turn when its older snapshot lands.
      loadSeqRef.current += 1;
      setLoadingThread(false);
      const text = rawText || 'Here is a file — please take a look.';
      inFlightRef.current = true;
      setBusy(true);
      setError(null);
      setCreditExhausted(false);
      setDraft('');
      // Remember the turn before it leaves, so any failure below can replay it.
      lastTurnRef.current = { text, attachment: outgoing };
      setCanRetry(false);

      // Tracked so a failed turn can roll back the optimistic bubble instead of
      // leaving a ghost user message with no reply.
      let optimisticId: string | null = null;
      // Set by the SSE `error` event, which resolves the stream normally rather
      // than throwing — so it is the only way the code after the loop can tell a
      // failed turn from a successful one.
      let failed = false;
      // Hoisted so the abort path below can reload the thread the turn ran in.
      let threadId = activeId;
      try {
        if (!threadId) {
          threadId = await createThread();
          if (!threadId) return;
        }

        // Optimistic user-message render. The /turn route persists both
        // user + assistant messages durably; we'll refresh from the server
        // shortly when refreshThreads runs.
        optimisticId = `local-${Date.now()}`;
        const optimistic: StoredMessage = {
          id: optimisticId,
          role: 'user',
          content: text,
          payload: null,
          created_at: new Date().toISOString(),
        };
        setMessages((m) => [...m, optimistic]);

        const controller = new AbortController();
        abortRef.current = controller;
        setStreaming(true);
        setActivity(null);

        const res = await fetch('/api/chat/turn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            threadId,
            message: text,
            ...(outgoing ? { attachment: outgoing } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          const errBody = (await res.json().catch(() => null)) as {
            error?: { message?: string; code?: string };
          } | null;
          setError(errBody?.error?.message ?? `Request failed (${res.status})`);
          // Credit exhaustion is not a generic failure — flag it so the UI
          // offers an inline "Add credit" action instead of a dead-end error.
          // Keyed on the code, not the status: the billing lock is ALSO a 402,
          // and "Add credit" is the wrong action for a locked workspace.
          if (errBody?.error?.code === AI_CREDIT_EXHAUSTED_CODE) {
            setCreditExhausted(true);
          }
          setMessages((m) => m.filter((x) => x.id !== optimisticId));
          // Restore what the user typed — `text` may be the synthetic
          // attachment prompt, which they never wrote.
          setDraft(rawText);
          return;
        }

        const streamingId = `streaming-${Date.now()}`;
        setMessages((m) => [
          ...m,
          {
            id: streamingId,
            role: 'assistant',
            content: '',
            payload: null,
            created_at: new Date().toISOString(),
          },
        ]);

        for await (const raw of parseSSE(res.body)) {
          const ev = raw as ChatStreamEvent;
          if (ev.type === 'activity') setActivity(ev.tool);
          else if (ev.type === 'text') {
            setActivity(null);
            setMessages((m) =>
              m.map((x) => (x.id === streamingId ? { ...x, content: x.content + ev.delta } : x)),
            );
          } else if (ev.type === 'proposal') {
            setMessages((m) =>
              m.map((x) =>
                x.id === streamingId
                  ? { ...x, payload: { kind: 'turn', proposal: ev.proposal } }
                  : x,
              ),
            );
          } else if (ev.type === 'done') {
            setMessages((m) =>
              m.map((x) => (x.id === streamingId ? (ev.message as StoredMessage) : x)),
            );
          } else if (ev.type === 'error') {
            setError(ev.message);
            // The message comes down with the reply, as on every other failure:
            // Try again puts it back, and a leftover copy showed it twice and
            // left the post-Stop sync waiting on a server copy that never comes.
            setMessages((m) => m.filter((x) => x.id !== streamingId && x.id !== optimisticId));
            // The server writes no rows on a failed turn, so a replay is a clean
            // retry — not a duplicate. The composer was cleared on send; offer
            // the replay rather than restoring the draft, which was the one
            // failure path with no way forward.
            failed = true;
            setCanRetry(true);
          }
        }
        await refreshThreads();
        // An SSE `error` event does NOT throw, so without this flag the success
        // cleanup below ran on the failure path too — it nulled lastTurnRef, and
        // since `retry` is only exposed when canRetry AND lastTurnRef are both
        // set, the Try again button could never render. The feature was inert.
        if (!failed) {
          setAttachment(null);
          // Succeeded — drop the replay so a later, unrelated error can't offer
          // to re-send a turn that already landed.
          lastTurnRef.current = null;
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          // Stop mid-stream. The server persists the partial turn, but locally
          // the reply — and any proposal card that arrived before Stop — still
          // sits on the transient `streaming-…` bubble, an id the server never
          // issued, so its Confirm would 422. Sync so the persisted rows
          // replace the placeholders.
          if (threadId) await syncStoppedTurn(threadId, text);
        } else {
          // The raw exception text ("Unexpected token '<'") means nothing to
          // the user; anything thrown here is a transport failure.
          setError('Connection interrupted — please try again.');
          if (optimisticId) {
            const ghostId = optimisticId;
            setMessages((m) => m.filter((x) => x.id !== ghostId));
          }
          setDraft(rawText);
        }
      } finally {
        inFlightRef.current = false;
        setBusy(false);
        setStreaming(false);
        setActivity(null);
        abortRef.current = null;
      }
    },
    [draft, attachment, attaching, activeId, createThread, refreshThreads, syncStoppedTurn],
  );

  const confirmProposal = useCallback(
    async (
      messageId: string,
      selected?: FileAction[],
      roomId?: string | null,
      edits?: ProposalEdits,
    ) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const res = await fetch(`/api/chat/proposals/${messageId}/confirm`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ selectedActions: selected, roomId: roomId ?? null, edits }),
        });
        const body = (await res.json().catch(() => null)) as {
          data?: StoredMessage;
          error?: { message?: string };
        } | null;
        if (!res.ok) {
          // The server's 403 text is a capability slug ('forbidden: capability');
          // other statuses carry a message written for the user.
          setError(
            res.status === 403
              ? "You don't have permission to do that."
              : (body?.error?.message ?? `Request failed (${res.status})`),
          );
          // Sync with server truth so the card reflects the real outcome — a 403
          // wrote a failed receipt; a 409 means it's already resolved — instead
          // of leaving the Confirm/Cancel buttons live.
          if (activeId) await loadThread(activeId);
          return;
        }
        if (body?.data) setMessages((m) => [...m, body.data!]);
        router.refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Network error');
      } finally {
        inFlightRef.current = false;
        setBusy(false);
      }
    },
    [router, activeId, loadThread],
  );

  const cancelProposal = useCallback(
    async (messageId: string) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const res = await fetch(`/api/chat/proposals/${messageId}/cancel`, { method: 'POST' });
        const body = (await res.json().catch(() => null)) as {
          data?: StoredMessage;
          error?: { message?: string };
        } | null;
        if (!res.ok) {
          setError(body?.error?.message ?? `Request failed (${res.status})`);
          if (activeId) await loadThread(activeId);
          return;
        }
        if (body?.data) setMessages((m) => [...m, body.data!]);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Network error');
      } finally {
        inFlightRef.current = false;
        setBusy(false);
      }
    },
    [activeId, loadThread],
  );

  // A failed pin/archive used to be swallowed: the click simply did nothing,
  // with no word on why. Surface it through the same error line as a turn —
  // including a request that never got an answer (offline), which the callers'
  // `void` would otherwise drop as an unhandled rejection.
  const patchThread = useCallback(
    async (id: string, patch: { pinned?: boolean; archived?: boolean }): Promise<boolean> => {
      try {
        const res = await fetch(`/api/chat/threads/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (res.ok) return true;
        const body = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(body?.error?.message ?? 'Could not update the conversation.');
      } catch {
        setError('Could not update the conversation.');
      }
      return false;
    },
    [],
  );

  const togglePin = useCallback(
    async (id: string, pinned: boolean) => {
      if (await patchThread(id, { pinned: !pinned })) void refreshThreads();
    },
    [patchThread, refreshThreads],
  );

  const archiveThread = useCallback(
    async (id: string) => {
      if (!(await patchThread(id, { archived: true }))) return;
      if (activeId === id) {
        setActiveId(null);
        setMessages([]);
      }
      void refreshThreads();
    },
    [activeId, patchThread, refreshThreads],
  );

  const activeTitle = threads.find((t) => t.id === activeId)?.title ?? 'Argus assistant';

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // Replay the failed turn, restoring its attachment first so a file-bearing
  // question retries as the same question rather than a bare text one.
  const doRetry = useCallback(() => {
    const last = lastTurnRef.current;
    if (!last || inFlightRef.current) return;
    setCanRetry(false);
    setError(null);
    setAttachment(last.attachment);
    // Passed explicitly — see the attachmentOverride note in send().
    void send(last.text, last.attachment);
  }, [send]);

  const attachFile = useCallback(async (file: File) => {
    setAttaching(true);
    setError(null);
    try {
      // Inline when small, direct-to-Storage when the function body limit would
      // otherwise destroy it at the edge (lib/uploads/limits.ts).
      const res = await uploadForProcessing({
        file,
        resource: 'chat-attachment',
        endpoint: '/api/chat/attachments',
      });
      const body = (await res.json().catch(() => null)) as {
        data?: { attachment: ChatAttachmentRef };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.data) {
        setError(body?.error?.message ?? `Upload failed (${res.status})`);
        return;
      }
      setAttachment(body.data.attachment);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setAttaching(false);
    }
  }, []);

  const clearAttachment = useCallback(() => {
    setAttachment(null);
  }, []);

  const openDestination = useCallback(
    (destination: FollowUpDestination) => {
      const href = followUpHref(destination);
      if (href !== null) router.push(href);
    },
    [router],
  );

  return {
    threads,
    activeId,
    messages,
    draft,
    setDraft,
    busy,
    loadingThread,
    ready,
    error,
    creditExhausted,
    activeTitle,
    streaming,
    activity,
    attachment,
    attaching,
    stop,
    openThread,
    createThread,
    send,
    // Undefined unless there is genuinely a turn to replay, so the UI never
    // renders a Try again that would silently do nothing. `canRetry` alone
    // carries that fact (set only on the SSE-error path, cleared on every
    // send/retry) — reading lastTurnRef here would be a ref read in render,
    // and doRetry still no-ops defensively if the ref is somehow gone.
    retry: canRetry ? doRetry : undefined,
    attachFile,
    clearAttachment,
    confirmProposal,
    cancelProposal,
    togglePin,
    archiveThread,
    openDestination,
  };
}

/**
 * Whether a thread reload already holds the turn that was just stopped. A row
 * the screen lacks proves nothing: a finished turn swaps only its reply for the
 * saved row, so every earlier user bubble keeps its `local-` id and its server
 * copy always looks new. So only rows past the last one the screen shares with
 * the server count, and they must carry the sent message — once for each bubble
 * of it still waiting on screen, this turn's included (a failed turn's bubble
 * is taken down, so it never counts) — with a reply saved after it (the server
 * writes the user row first).
 */
function holdsStoppedTurn(rows: StoredMessage[], shown: StoredMessage[], text: string): boolean {
  const serverIds = new Set(rows.map((r) => r.id));
  let lastShared = shown.length - 1;
  while (lastShared >= 0 && !serverIds.has(shown[lastShared]!.id)) lastShared -= 1;
  const sharedId = shown[lastShared]?.id;
  const unseen = rows.slice(rows.findIndex((r) => r.id === sharedId) + 1);
  const isSent = (m: StoredMessage) => m.role === 'user' && m.content === text;
  const waiting = shown.slice(lastShared + 1).filter(isSent).length;
  const sentAt = unseen.flatMap((r, i) => (isSent(r) ? [i] : []));
  const turnAt = sentAt[waiting - 1];
  return turnAt !== undefined && unseen.slice(turnAt + 1).some((r) => r.role === 'assistant');
}

/** The thread the user was most recently in: newest message, else newest thread. */
function latestThread(list: ThreadSummary[]): ThreadSummary | undefined {
  let best: ThreadSummary | undefined;
  let bestAt = -Infinity;
  for (const t of list) {
    const at = new Date(t.last_message_at ?? t.created_at).getTime();
    if (at > bestAt) {
      best = t;
      bestAt = at;
    }
  }
  return best;
}

const trustedProductPaths = new Set<string>(CHAT_PRODUCT_PATHS);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Resolve persisted chat data without ever accepting an arbitrary URL. */
export function followUpHref(destination: FollowUpDestination): string | null {
  if (destination.kind === 'item') {
    return uuidPattern.test(destination.itemId) ? `/inventory/${destination.itemId}` : null;
  }
  return trustedProductPaths.has(destination.path) ? destination.path : null;
}
