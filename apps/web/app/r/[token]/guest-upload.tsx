'use client';

import { useEffect, useState } from 'react';
import { AddItemSheet } from '@/components/inventory/add-item-sheet';
import { createGuestApi } from '@/components/inventory/add-inventory-api';
import { GuestMove } from './guest-move';
import { GuestConsume } from './guest-consume';
import { GuestRequest } from './guest-request';
import { GuestReceive } from './guest-receive';

type Flow = 'choose' | 'add' | 'move' | 'consume' | 'request' | 'receive';

/** The finished job, or null while still working. A move names where it went. */
type Done =
  | null
  | { kind: 'add' }
  | { kind: 'consume' }
  | { kind: 'move'; destination: string }
  | { kind: 'request' }
  | { kind: 'receive' };

const isFlowStep = (v: string | null): v is 'add' | 'move' | 'consume' | 'request' | 'receive' =>
  v === 'add' || v === 'move' || v === 'consume' || v === 'request' || v === 'receive';

/**
 * The room-QR update experience.
 *
 * Step 1: identify the person. A guest types their name once (POST /api/room-qr/start,
 *         which re-resolves the token server-side and sets the scoped guest-grant
 *         cookie). Staff who are signed in to this room's org skip that entirely —
 *         `signedInName` is passed from the server and the grant is minted for them
 *         automatically, so they never retype their name. Step 2: render the add /
 *         move / consume flows in guest mode, room locked, writing through
 *         /api/room-qr/* with that cookie.
 *
 * Add/Move/Consume each get a real browser history entry (`?step=`), so phone Back
 * walks back through the flow. Staff arrive by scanning a code on a wall — the tab
 * has no history behind it, so a Back that leaves the page strands them and they
 * have to walk back and rescan. Add stock is the sharp case: guest mode hides the
 * sheet's own close button, leaving browser Back as the only way out of it.
 *
 * Uses native pushState + popstate rather than the Next router deliberately: this
 * page re-resolves the token against the DB on every request, so router.push would
 * spend a server round-trip on each tap of a warehouse phone. Nothing here reads
 * usePathname/useSearchParams, so the step state is plain browser history and does
 * not depend on the router at all.
 */
export function GuestUpload({
  token,
  room,
  signedInName,
}: {
  token: string;
  room: { id: string; name: string };
  /** Display name of a signed-in member of this room's org, or null for a guest. */
  signedInName?: string | null;
}) {
  const [name, setName] = useState(signedInName ?? '');
  const [started, setStarted] = useState(false);
  const [flow, setFlow] = useState<Flow>('choose');
  // What just finished, so the confirmation can describe it. A move OUT of this
  // room was previously confirmed as "Added to {this room}" — the wrong verb and
  // the wrong room, which reads as the system having logged the work backwards.
  const [done, setDone] = useState<Done>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Whether anything is on its way to this room (PM-347). The "Confirm arrival" option
  // only appears when there's actually something to confirm — an empty option is noise.
  const [arrivalCount, setArrivalCount] = useState(0);

  // A refresh restarts at the name step (the name lives in React state, not the
  // grant), so clear any step left in the URL by the previous session — otherwise
  // Back would walk into a step this render knows nothing about.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('step')) {
      url.searchParams.delete('step');
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  useEffect(() => {
    const onPop = () => {
      const step = new URLSearchParams(window.location.search).get('step');
      setDone(null);
      setFlow(isFlowStep(step) ? step : 'choose');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Once the grant exists, ask what's on its way here so the menu can offer "Confirm
  // arrival" only when it's real. Best-effort — a failed count just hides the option,
  // and rescanning is what surfaces it anyway.
  useEffect(() => {
    if (!started) return;
    let active = true;
    void (async () => {
      try {
        const res = await fetch('/api/room-qr/receive', { signal: AbortSignal.timeout(10000) });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: { arrivals?: unknown[] };
        } | null;
        if (active && res.ok && body?.ok) setArrivalCount(body.data?.arrivals?.length ?? 0);
      } catch {
        // Leave the option hidden on failure — never block the menu on this.
      }
    })();
    return () => {
      active = false;
    };
  }, [started]);

  /** Enter a step, leaving a history entry behind so Back can return here. */
  function enterFlow(next: 'add' | 'move' | 'consume' | 'request' | 'receive') {
    setFlow(next);
    const url = new URL(window.location.href);
    url.searchParams.set('step', next);
    window.history.pushState(null, '', url.toString());
  }

  // Mint the guest grant for the given name. Shared by the manual name form and
  // the auto-start below, so a signed-in staffer's grant is minted the same way a
  // guest's is — no separate authenticated write path to keep in sync.
  async function startWithName(rawName: string): Promise<boolean> {
    const trimmed = rawName.trim();
    if (!trimmed) return false;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/room-qr/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, name: trimmed }),
        // Cap the wait so a stalled request (captive portal, dead connection) can't
        // hang the signed-in auto-start on "One sec…" forever — a timeout lands in
        // the catch and drops the user to the manual form, same as any failure.
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(body?.error?.message ?? 'Could not start — please rescan the code.');
      }
      setStarted(true);
      return true;
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      setError(
        timedOut
          ? 'That took too long — check your connection and try again.'
          : err instanceof Error
            ? err.message
            : 'Something went wrong. Please try again.',
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function start(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    await startWithName(name);
  }

  // Signed-in staff skip the name gate: mint the grant from their account name on
  // arrival. If it fails they fall through to the manual form below (name prefilled).
  useEffect(() => {
    // Deferred one microtask: startWithName flips `busy` synchronously (the
    // form's double-submit guard), which an effect body may not do directly
    // (react-hooks/set-state-in-effect).
    if (signedInName && !started && !busy) queueMicrotask(() => void startWithName(signedInName));
    // Run once on mount for the signed-in case.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (done) {
    return (
      <main className="pm-room-qr-shell">
        <div className="pm-home-card pm-room-qr-card">
          <h1 className="ai-sheet-title">
            {done.kind === 'move'
              ? `Moved to ${done.destination} ✓`
              : done.kind === 'request'
                ? 'Request sent ✓'
                : done.kind === 'receive'
                  ? `Arrival confirmed ✓`
                  : done.kind === 'consume'
                    ? `Updated ${room.name} ✓`
                    : `Added to ${room.name} ✓`}
          </h1>
          <p className="ai-sheet-sub">
            {done.kind === 'move'
              ? `Thanks, ${name.trim()}. It's out of ${room.name}. Anything else?`
              : done.kind === 'request'
                ? // NOT "the team's been notified to you" — the asker has no account,
                  // so there is nothing to notify and nowhere to send an answer back.
                  // The ask waits in the hub run until a human opens and decides it.
                  // Don't promise the guest they'll see the reply — they won't.
                  `Thanks, ${name.trim()}. The team will review it.`
                : done.kind === 'receive'
                  ? `Thanks, ${name.trim()}. The counts are updated. Anything else?`
                  : `Thanks, ${name.trim()}. Anything else?`}
          </p>
          <button
            type="button"
            className="pm-btn is-aqua"
            onClick={() => {
              setDone(null);
              setFlow('choose');
              // Drop the finished step from the URL in place: the work is done,
              // so Back should not offer to return to it.
              const url = new URL(window.location.href);
              url.searchParams.delete('step');
              window.history.replaceState(null, '', url.toString());
            }}
          >
            Do something else
          </button>
        </div>
      </main>
    );
  }

  if (!started) {
    // Signed-in staff: the grant is minting from their account name — show a brief
    // hand-off rather than a form. Only if that auto-start errors do we fall through
    // to the manual form (with their name prefilled and the error shown).
    if (signedInName && !error) {
      return (
        <main className="pm-room-qr-shell">
          <div className="pm-home-card pm-room-qr-card">
            <h1 className="ai-sheet-title">You&apos;re in {room.name}</h1>
            <p className="ai-sheet-sub">One sec, {signedInName.split(' ')[0]}…</p>
          </div>
        </main>
      );
    }

    const loginHref = `/login?redirect=${encodeURIComponent(`/r/${token}`)}`;
    return (
      <main className="pm-room-qr-shell">
        <form
          className="pm-home-card pm-room-qr-card"
          onSubmit={(e) => {
            void start(e);
          }}
        >
          <h1 className="ai-sheet-title">You&apos;re in {room.name}</h1>
          <p className="ai-sheet-sub">Enter your name so we can track who did what.</p>
          <label className="ai-mate-label" htmlFor="qr-name">
            Your name
          </label>
          <input
            id="qr-name"
            className="ai-name-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Jamie"
            autoComplete="name"
            autoFocus
          />
          {error && <div className="ai-error">{error}</div>}
          <button className="pm-btn is-aqua" type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Starting…' : 'Continue'}
          </button>
          <p className="ai-sheet-sub" style={{ fontSize: 13, marginTop: 4, textAlign: 'center' }}>
            Work here?{' '}
            <a
              href={loginHref}
              style={{ color: 'var(--pm-aqua-deep)', fontWeight: 600, textDecoration: 'underline' }}
            >
              Sign in
            </a>{' '}
            so you don&apos;t retype your name.
          </p>
        </form>
      </main>
    );
  }

  if (flow === 'consume') {
    return (
      <GuestConsume
        room={room}
        submitterName={name.trim()}
        onDone={() => setDone({ kind: 'consume' })}
        // Walk history rather than setting state, so the in-app Back and the phone's
        // Back button do the same thing and can't get out of step (matches move).
        onBack={() => window.history.back()}
      />
    );
  }

  if (flow === 'move') {
    return (
      <GuestMove
        room={room}
        submitterName={name.trim()}
        onDone={(destination) => setDone({ kind: 'move', destination })}
        // Walk history rather than setting state, so the in-app Back and the
        // phone's Back button do the same thing and can't get out of step.
        onBack={() => window.history.back()}
      />
    );
  }

  if (flow === 'request') {
    return (
      <GuestRequest
        room={room}
        submitterName={name.trim()}
        onDone={() => setDone({ kind: 'request' })}
        // Walk history rather than setting state, so the in-app Back and the
        // phone's Back button agree — same as consume and move.
        onBack={() => window.history.back()}
        // Straight into Add stock, leaving a history entry like any other step so
        // the phone's Back returns to the ask rather than out of the flow.
        onAddStock={() => enterFlow('add')}
      />
    );
  }

  if (flow === 'add') {
    return (
      <AddItemSheet
        guestMode
        lockedRoom={room}
        submitterName={name.trim()}
        // Walk history rather than setting state, so the in-app Back and the phone's
        // Back button agree — same as consume, move and request.
        onBack={() => window.history.back()}
        api={createGuestApi(() => setDone({ kind: 'add' }))}
      />
    );
  }

  if (flow === 'receive') {
    return (
      <GuestReceive
        room={room}
        onDone={() => setDone({ kind: 'receive' })}
        // Walk history, same as every other step, so both Backs agree.
        onBack={() => window.history.back()}
      />
    );
  }

  // flow === 'choose' — one tap to Add, Move or Ask, kept deliberately simple.
  return (
    <main className="pm-room-qr-shell">
      <div className="pm-home-card pm-room-qr-card">
        <h1 className="ai-sheet-title">What are you doing in {room.name}?</h1>
        <p className="ai-sheet-sub">Took something out, added or moved stock, or request more.</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
          {/* Confirming arrival leads when something's on its way — it's the thing the
              asker rescanned to do, and it's what moves the counts (PM-347). */}
          {arrivalCount > 0 && (
            <button
              type="button"
              className="pm-btn is-primary"
              onClick={() => enterFlow('receive')}
            >
              Confirm arrival{arrivalCount > 1 ? ` (${arrivalCount})` : ''}
            </button>
          )}
          <button type="button" className="pm-btn is-aqua" onClick={() => enterFlow('consume')}>
            Took stock out
          </button>
          <button type="button" className="pm-btn" onClick={() => enterFlow('add')}>
            Add new stock
          </button>
          <button type="button" className="pm-btn" onClick={() => enterFlow('move')}>
            Move stock to another room
          </button>
          <button type="button" className="pm-btn" onClick={() => enterFlow('request')}>
            Request stock
          </button>
        </div>
      </div>
    </main>
  );
}
