'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  askClipConsent,
  CLIP_CONSENT_REQUIRED_CODE,
  resumeCameraMonitoring,
} from '@/lib/cameras/monitoring-request';
import {
  buildCommitLines,
  draftEntryState,
  draftProgress,
  keepRest,
  mergeDraft,
  parseStoredDraft,
  saveHint,
  startingStockRefusalKind,
  startingStockSavedSchema,
  startingStockTicketSchema,
  startingStockUnitLabel,
  STARTING_STOCK_POLL_MS,
  timeLeft,
  toggleKeep,
  type StartingStockDraft,
  type StartingStockPauseStatus,
  type StartingStockPlan,
  type StartingStockSaved,
  type StartingStockTicket,
  type StartingStockWaitingKind,
} from '@/lib/cameras/starting-stock';

const ROUTE = '/api/ui/cameras/starting-stock';
const CONNECTION_LOST = 'The connection was interrupted. Try again.';
const TIME_UP = "Time's up. Your numbers are kept.";

const WAITING_LABEL: Record<StartingStockWaitingKind, string> = {
  in_review_list: 'In your review list',
  older: "Older reading that can't be shown",
  processing: 'Still being processed',
};

class RequestFailure extends Error {
  constructor(
    message: string,
    /** A 4xx answer: the server decided, so nothing it was asked to do happened. */
    readonly definitive: boolean,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function request(url: string, init?: { method: string; body: string }): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: init ? { 'Content-Type': 'application/json' } : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new RequestFailure(CONNECTION_LOST, false);
  }
  return readAnswer(response);
}

async function readAnswer(response: Response): Promise<unknown> {
  let result: { ok?: boolean; data?: unknown; error?: { message?: string; code?: string } } = {};
  try {
    result = (await response.json()) as typeof result;
  } catch {
    // An empty or broken body: the status below still decides.
  }
  if (!response.ok || !result.ok) {
    throw new RequestFailure(
      result.error?.message ?? CONNECTION_LOST,
      response.status >= 400 && response.status < 500,
      result.error?.code,
    );
  }
  return result.data;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : CONNECTION_LOST);

const CONSENT_DECLINED = 'The camera stays paused until its camera notice is confirmed.';

/**
 * Start one paused camera. A camera whose clip OK is missing or out of date is
 * refused; then ask for the notice the Cameras page asks, record it and start it.
 */
async function startCamera(id: string, askConsent: () => Promise<boolean>) {
  try {
    return await request(`/api/cameras/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'active' }),
    });
  } catch (cause) {
    if (!(cause instanceof RequestFailure) || cause.code !== CLIP_CONSENT_REQUIRED_CODE)
      throw cause;
  }
  if (!(await askConsent())) throw new RequestFailure(CONSENT_DECLINED, true);
  let response: Response;
  try {
    response = await resumeCameraMonitoring(id, true);
  } catch {
    throw new RequestFailure(CONNECTION_LOST, false);
  }
  return readAnswer(response);
}

type Phase =
  | { kind: 'plan' }
  | { kind: 'counting' }
  /** Time ran out or the room changed: the numbers stay, a new count picks them up. */
  | { kind: 'interrupted'; message: string }
  | { kind: 'saved'; saved: StartingStockSaved };

function plural(n: number, one: string, many: string) {
  return n === 1 ? one : many;
}

function readDraft(key: string): StartingStockDraft {
  try {
    return parseStoredDraft(window.sessionStorage.getItem(key));
  } catch {
    return {};
  }
}

export function StartingStockForm({
  cameraId,
  initialPlan,
}: {
  cameraId: string;
  initialPlan: StartingStockPlan;
}) {
  const confirm = useConfirm();
  const router = useRouter();
  const storageKey = `pm:starting-stock:${cameraId}`;
  const [plan, setPlan] = useState(initialPlan);
  const [phase, setPhase] = useState<Phase>({ kind: 'plan' });
  const [ticket, setTicket] = useState<StartingStockTicket | null>(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [clock, setClock] = useState(0);
  const [pause, setPause] = useState<StartingStockPauseStatus>(initialPlan.pause);
  // The draft is never shown before a count starts, so reading it here cannot
  // make the first client render differ from the server's.
  const [draft, setDraft] = useState<StartingStockDraft>(() =>
    typeof window === 'undefined' ? {} : readDraft(storageKey),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A save whose answer was lost may still have landed: retry the same request.
  const [pendingSave, setPendingSave] = useState<string | null>(null);
  const [restarted, setRestarted] = useState(false);
  // The page could not ask whether the camera stopped: let the save ask instead.
  const [pauseCheckFailed, setPauseCheckFailed] = useState(false);

  useEffect(() => {
    try {
      if (Object.keys(draft).length === 0) window.sessionStorage.removeItem(storageKey);
      else window.sessionStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      // Private windows and blocked storage: the draft simply is not kept.
    }
  }, [draft, storageKey]);

  const loadPlan = useCallback(async () => {
    const next = (await request(
      `${ROUTE}?camera_id=${encodeURIComponent(cameraId)}`,
    )) as StartingStockPlan;
    setPlan(next);
    setPause(next.pause);
    return next;
  }, [cameraId]);

  const checkPause = useCallback(() => {
    loadPlan().then(
      () => setPauseCheckFailed(false),
      () => setPauseCheckFailed(true),
    );
  }, [loadPlan]);

  const left = ticket ? timeLeft(ticket.expires_at, ticket.server_now, receivedAt, clock) : null;
  // A count whose time ran out on this screen reads as interrupted at once; the
  // timers below stop with it. Not while a save's answer is missing: that save
  // may have landed, and only retrying the same request can tell (the server
  // answers a saved count with its receipt even after the time is up).
  const expiredHere = phase.kind === 'counting' && left?.expired === true && pendingSave === null;
  const counting = phase.kind === 'counting' && !expiredHere;
  const view: Phase = expiredHere ? { kind: 'interrupted', message: TIME_UP } : phase;

  // Ask until the camera computer confirms it stopped, or is known to be off.
  useEffect(() => {
    if (!counting || pause === 'confirmed' || pause === 'offline') return;
    const timer = window.setInterval(checkPause, STARTING_STOCK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [counting, pause, checkPause]);

  useEffect(() => {
    if (!counting) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [counting]);

  async function start(discardWaiting: boolean) {
    setBusy(true);
    setError(null);
    try {
      const data = await request(ROUTE, {
        method: 'POST',
        body: JSON.stringify({
          action: 'start',
          camera_id: cameraId,
          discard_waiting: discardWaiting,
        }),
      });
      const next = startingStockTicketSchema.parse(data);
      const now = Date.now();
      setTicket(next);
      setReceivedAt(now);
      setClock(now);
      setDraft((previous) => mergeDraft(previous, next.items));
      // A retry body belongs to the ticket it was built for.
      setPendingSave(null);
      setPause('waiting');
      setPauseCheckFailed(false);
      setPhase({ kind: 'counting' });
      checkPause();
    } catch (cause) {
      const message = messageOf(cause);
      const kind = startingStockRefusalKind(message);
      if (kind === 'waiting' || kind === 'blocked') {
        // Something changed since the page loaded: show what is in the way now.
        await loadPlan().catch(() => undefined);
        setPhase({ kind: 'plan' });
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function discardAndStart() {
    const total = plan.waiting.total;
    const ok = await confirm({
      title: `Discard ${total} camera ${plural(total, 'reading', 'readings')}?`,
      description: "They won't change any counts. Your count sets the numbers instead.",
      confirmLabel: 'Discard and count',
      destructive: true,
    });
    if (ok) await start(true);
  }

  async function save(acceptUnconfirmed: boolean) {
    if (!ticket) return;
    const lines = buildCommitLines(ticket.items, draft);
    if (!lines) return;
    const body =
      pendingSave ??
      JSON.stringify({
        action: 'confirm',
        ticket_id: ticket.ticket_id,
        lines,
        resume: true,
        accept_unconfirmed: acceptUnconfirmed,
      });
    setBusy(true);
    setError(null);
    try {
      const saved = startingStockSavedSchema.parse(await request(ROUTE, { method: 'POST', body }));
      setPendingSave(null);
      setDraft({});
      setPhase({ kind: 'saved', saved });
      // The page header says when the room was last counted.
      router.refresh();
    } catch (cause) {
      const message = messageOf(cause);
      if (!(cause instanceof RequestFailure) || !cause.definitive) {
        setPendingSave(body);
        setError(message);
        return;
      }
      setPendingSave(null);
      const kind = startingStockRefusalKind(message);
      if (kind === 'expired' || kind === 'changed') {
        setPhase({ kind: 'interrupted', message });
      } else {
        if (kind === 'pause_unconfirmed') setPause('waiting');
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveAnyway() {
    const ok = await confirm({
      title: 'Save without the camera confirming?',
      description:
        'The camera may still be watching. Anything it saw in the last few minutes may be missed.',
      confirmLabel: 'Save anyway',
    });
    if (ok) await save(true);
  }

  async function keepTheRest() {
    if (!ticket) return;
    const { blank } = draftProgress(ticket.items, draft);
    const ok = await confirm({
      title: `Keep the recorded count for ${blank} ${plural(blank, 'product', 'products')}?`,
      description:
        "Use this for products that are not on the camera's shelf. Their numbers stay as they are.",
      confirmLabel: 'Keep them',
    });
    if (ok) setDraft((previous) => keepRest(ticket.items, previous));
  }

  const askToStart = () => askClipConsent(confirm, 'Start the camera');

  /** Starts paused cameras again without saving a count, and shows the page as it now stands. */
  async function startPaused(ids: readonly string[]) {
    setBusy(true);
    setError(null);
    try {
      for (const id of ids) await startCamera(id, askToStart);
      setTicket(null);
      setPhase({ kind: 'plan' });
      await loadPlan().catch(() => undefined);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function restartCameras(ids: readonly string[]) {
    setBusy(true);
    setError(null);
    try {
      for (const id of ids) await startCamera(id, askToStart);
      setRestarted(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  const room = ticket?.room_name ?? plan.roomName ?? 'this room';
  const alert = error ? <p role="alert">{error}</p> : null;

  if (view.kind === 'saved') {
    const { receipt, resumeFailures } = view.saved;
    const paused = receipt.paused_camera_ids.length;
    // The count resumes only the cameras it paused: this one may have been
    // paused before the count and stays that way.
    const stayedPaused = !receipt.paused_camera_ids.includes(cameraId);
    const toRestart =
      resumeFailures.length > 0 ? resumeFailures.map((failure) => failure.cameraId) : [cameraId];
    const needsRestart = !restarted && (stayedPaused || resumeFailures.length > 0);
    return (
      <section className="pm-home-card">
        <h2 className="pm-type-title-2">Starting stock saved</h2>
        {restarted ? (
          <p>The camera is watching again.</p>
        ) : resumeFailures.length > 0 ? (
          <p>
            Counts are saved, but the camera could not start again:{' '}
            {/* Two cameras refused for the same reason say it once. */}
            {[...new Set(resumeFailures.map((failure) => failure.message))].join(' ')}
          </p>
        ) : stayedPaused ? (
          <p>
            This camera was already paused, so it stays paused.
            {paused > 0
              ? ` The other ${plural(paused, 'camera', 'cameras')} in ${room} ${plural(paused, 'is', 'are')} watching again.`
              : ''}
          </p>
        ) : paused === 1 ? (
          <p>The camera is watching again.</p>
        ) : (
          <p>
            All {paused} cameras in {room} are watching again.
          </p>
        )}
        {needsRestart ? (
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={busy}
            onClick={() => void restartCameras(toRestart)}
          >
            Start the camera
          </button>
        ) : null}
        {receipt.pause_unconfirmed ? (
          <p>
            Saved before the camera confirmed it stopped, so it may have missed the last few
            minutes.
          </p>
        ) : null}
        {receipt.kept_count > 0 ? (
          <p>
            {receipt.kept_count}{' '}
            {plural(
              receipt.kept_count,
              'product kept its recorded count.',
              'products kept their recorded count.',
            )}
          </p>
        ) : null}
        {receipt.closed_readings > 0 ? (
          <p>
            {receipt.closed_readings}{' '}
            {plural(
              receipt.closed_readings,
              'camera reading from while you counted was closed.',
              'camera readings from while you counted were closed.',
            )}
          </p>
        ) : null}
        <Link href="/timeline" className="pm-teal-link">
          See or undo changes in Activity
        </Link>
        {alert}
      </section>
    );
  }

  if (view.kind === 'interrupted') {
    return (
      <section className="pm-home-card">
        <div className="pm-home-row">
          <p>{view.message}</p>
        </div>
        <div className="cam-page-actions">
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={busy}
            onClick={() => void start(false)}
          >
            {busy ? 'Opening count…' : 'Continue counting'}
          </button>
          {ticket && ticket.paused_camera_ids.length > 0 ? (
            <button
              type="button"
              className="pm-btn is-ghost"
              disabled={busy}
              onClick={() => void startPaused(ticket.paused_camera_ids)}
            >
              Stop without saving
            </button>
          ) : null}
        </div>
        {alert}
      </section>
    );
  }

  // A count that was not saved, or one left behind by a reload, can leave the
  // room's cameras paused: whatever this screen shows next, it offers to start
  // them again.
  const fromThisCount = (ticket?.paused_camera_ids.length ?? 0) > 0;
  const pausedIds = fromThisCount ? (ticket?.paused_camera_ids ?? []) : plan.cameras.pausedIds;
  const leftPaused =
    pausedIds.length > 0 ? (
      <div className="pm-home-row flex-wrap">
        <p className="min-w-0 flex-1">
          {fromThisCount
            ? plural(
                pausedIds.length,
                'The camera is still paused from your count.',
                'The cameras are still paused from your count.',
              )
            : plural(pausedIds.length, 'The camera is paused.', 'The cameras are paused.')}
        </p>
        <button
          type="button"
          className="pm-btn"
          disabled={busy}
          onClick={() => void startPaused(pausedIds)}
        >
          {fromThisCount
            ? plural(pausedIds.length, 'Start the camera again', 'Start them again')
            : plural(pausedIds.length, 'Start the camera', 'Start them')}
        </button>
      </div>
    ) : null;

  // What starting the count does, said before every way into it.
  const startNotice = (
    <>
      <p>
        {plan.cameras.activeCount === 0
          ? plural(
              plan.cameras.count,
              'The camera is already paused.',
              `The cameras in ${room} are already paused.`,
            )
          : plan.cameras.count > 1
            ? `All ${plan.cameras.count} cameras in ${room} stop watching while you count.`
            : 'The camera stops watching while you count and starts again when you save.'}
      </p>
      {plan.policyWarning ? (
        <span className="pm-pill is-warn">
          Saving a new count turns automatic counting off for this room until it is approved again.
        </span>
      ) : null}
    </>
  );

  if (view.kind === 'counting' && ticket) {
    const progress = draftProgress(ticket.items, draft);
    const lines = buildCommitLines(ticket.items, draft);
    // When the page cannot tell, the save asks: the server holds the same barrier.
    const pauseAllowsSave = pause === 'confirmed' || pause === 'offline' || pauseCheckFailed;
    const canSave = lines !== null && progress.counted > 0 && pauseAllowsSave;
    const locked = busy || pendingSave !== null;
    const hint = pendingSave === null ? saveHint(progress) : null;
    return (
      <section className="pm-home-card">
        <div className="cam-page-actions">
          {left ? (
            <span className={`pm-pill ${left.warn ? 'is-warn' : 'is-aqua'}`}>
              {left.label} left
            </span>
          ) : null}
          {pause === 'confirmed' ? (
            <span className="pm-pill is-pos">Camera stopped watching</span>
          ) : pause === 'offline' ? (
            <span className="pm-pill is-warn">Camera computer offline — you can still save</span>
          ) : (
            <span className="pm-pill is-warn">
              Waiting for the camera to stop (up to two minutes)
            </span>
          )}
        </div>
        {pause === 'stuck' ? (
          <div className="pm-home-row">
            <p>
              The camera computer hasn&apos;t stopped watching yet. Restart ProcureMate on that
              computer, or save anyway.
            </p>
          </div>
        ) : null}
        {pauseCheckFailed && pause !== 'confirmed' && pause !== 'offline' ? (
          <div className="pm-home-row">
            <p>
              ProcureMate couldn&apos;t check whether the camera stopped watching. It keeps trying,
              and checks again when you save.
            </p>
          </div>
        ) : null}
        <p className="pm-type-callout mt-1 text-ink-2">
          Count every product below in {room}, including any behind the front row. Enter 0 only when
          you checked that none are left.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave || pendingSave) void save(false);
          }}
        >
          {ticket.items.map((item) => {
            const entry = draft[item.inventory_item_id];
            const kept = entry?.kind === 'keep';
            const quantity = item.quantity_on_hand.toLocaleString('en-US');
            return (
              <div className="pm-home-row flex-wrap" key={item.inventory_item_id}>
                <div className="min-w-0 flex-1">
                  <Label htmlFor={`stock-${item.inventory_item_id}`}>{item.display_name}</Label>
                  <p className="pm-type-callout mt-1 text-ink-2">
                    {startingStockUnitLabel(item.unit, item.canonical_unit)}
                  </p>
                  {draftEntryState(entry) === 'invalid' ? (
                    <p className="pm-type-callout mt-1 text-ink-2">
                      Enter a whole number, 0 or more.
                    </p>
                  ) : null}
                </div>
                <div className="cam-page-actions">
                  <Input
                    id={`stock-${item.inventory_item_id}`}
                    type="number"
                    min="0"
                    max="2147483647"
                    step="1"
                    inputMode="numeric"
                    disabled={locked || kept}
                    placeholder={kept ? `Keeping ${quantity}` : undefined}
                    value={entry?.kind === 'count' ? entry.value : ''}
                    onChange={(event) => {
                      const value = event.target.value;
                      setDraft((previous) => ({
                        ...previous,
                        [item.inventory_item_id]: { kind: 'count', value },
                      }));
                    }}
                  />
                  <button
                    type="button"
                    className="pm-btn is-sm"
                    disabled={locked}
                    onClick={() =>
                      setDraft((previous) => toggleKeep(previous, item.inventory_item_id))
                    }
                  >
                    {kept ? 'Count it instead' : `Not on the camera's shelf — keep ${quantity}`}
                  </button>
                </div>
              </div>
            );
          })}
          <div className="cam-page-actions">
            <button
              type="submit"
              className="pm-btn is-primary"
              disabled={busy || (!canSave && pendingSave === null)}
            >
              {busy
                ? 'Saving…'
                : pendingSave !== null
                  ? 'Retry save confirmation'
                  : pauseAllowsSave
                    ? 'Save counts'
                    : 'Waiting for the camera to stop…'}
            </button>
            {pause === 'stuck' && lines !== null && progress.counted > 0 && pendingSave === null ? (
              <button
                type="button"
                className="pm-btn"
                disabled={busy}
                onClick={() => void saveAnyway()}
              >
                Save anyway
              </button>
            ) : null}
            {progress.counted > 0 && progress.blank > 0 ? (
              <button
                type="button"
                className="pm-btn"
                disabled={locked}
                onClick={() => void keepTheRest()}
              >
                Keep recorded counts for the rest
              </button>
            ) : null}
            <button
              type="button"
              className="pm-btn is-ghost"
              disabled={locked}
              onClick={() => void startPaused(ticket.paused_camera_ids)}
            >
              Stop without saving
            </button>
          </div>
          {hint ? <p className="pm-type-callout mt-1 text-ink-2">{hint}</p> : null}
        </form>
        {alert}
        {pendingSave !== null ? (
          <p>The save was not confirmed. Retry to check it before changing any counts.</p>
        ) : null}
      </section>
    );
  }

  if (plan.state === 'blocked') {
    return (
      <section className="pm-home-card">
        {plan.blockers.map((blocker) => (
          <div className="pm-home-row flex-wrap" key={blocker.code}>
            <p className="min-w-0 flex-1">{blocker.message}</p>
            {blocker.action ? (
              <Link href={blocker.action.href} className="pm-teal-link">
                {blocker.action.label}
              </Link>
            ) : null}
          </div>
        ))}
        {leftPaused}
        {alert}
      </section>
    );
  }

  if (plan.state === 'needs_discard') {
    const total = plan.waiting.total;
    return (
      <section className="pm-home-card">
        <h2 className="font-semibold">
          {total} camera {plural(total, 'reading', 'readings')} for {room}{' '}
          {plural(total, 'is', 'are')} still open. Your count will replace{' '}
          {plural(total, 'it', 'them')}.
        </h2>
        {plan.waiting.rows.map((row) => (
          <div className="pm-home-row" key={row.id}>
            <p>
              {row.when} · {WAITING_LABEL[row.kind]}
            </p>
          </div>
        ))}
        {startNotice}
        <div className="cam-page-actions">
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={busy}
            onClick={() => void discardAndStart()}
          >
            {busy ? 'Opening count…' : 'Discard them and start counting'}
          </button>
          {plan.waiting.inReviewList > 0 ? (
            <Link href={plan.waiting.reviewHref} className="pm-teal-link">
              Review them first
            </Link>
          ) : null}
        </div>
        {leftPaused}
        {alert}
      </section>
    );
  }

  return (
    <section className="pm-home-card">
      {startNotice}
      <div className="cam-page-actions">
        <button
          type="button"
          className="pm-btn is-primary"
          disabled={busy}
          onClick={() => void start(false)}
        >
          {busy
            ? 'Opening count…'
            : plan.cameras.activeCount > 0
              ? 'Pause camera and start counting'
              : 'Start counting'}
        </button>
      </div>
      {leftPaused}
      {alert}
    </section>
  );
}
