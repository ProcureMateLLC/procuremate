'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { TOUR_SEEN_KEY, TOUR_STEPS } from '@/lib/tour/steps';
import { TOUR_COMPLETED_KEY } from '@/lib/tour/completion';
import { createClient } from '@/lib/supabase/client';
import { track } from '@/lib/analytics/track';
import { isTextField } from './text-field';
import { TourOverlay } from './tour-overlay';

/** The hints live on Home: every anchor renders there. */
const HOME = '/dashboard';

interface TourContextValue {
  /** Show the hints from the first one, opening Home first (account menu → Replay hints). */
  start: () => void;
  active: boolean;
}

const TourContext = createContext<TourContextValue | null>(null);

/** Imperative handle to start the hints from anywhere inside the app shell. */
export function useTour(): TourContextValue {
  const ctx = useContext(TourContext);
  if (!ctx) throw new Error('useTour must be used within <TourProvider>');
  return ctx;
}

/**
 * The account is the source of truth for "has this person seen the hints"
 * (`initialSeen`, read server-side from auth user_metadata). localStorage is
 * only a same-browser cache that bridges the moment between finishing them
 * and the next server render — never the reason a user is or isn't shown them.
 */

function hasSeenTourLocally(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return true;
  }
}

function markTourSeen(key: string): void {
  try {
    window.localStorage.setItem(key, '1');
  } catch {
    /* ignore — the account-level stamp below is what actually persists */
  }
  // Persist on the auth user so no other device, origin, or cache-key bump can
  // resurrect the hints. Fire-and-forget: a failed write only risks one more
  // auto-show, and updateUser merges user_metadata so nothing else is touched.
  void createClient()
    .auth.updateUser({ data: { [TOUR_COMPLETED_KEY]: new Date().toISOString() } })
    .then(({ error }) => {
      if (error) console.warn('[tour] could not record completion on account', error.message);
    })
    .catch((err: unknown) => {
      console.warn('[tour] could not record completion on account', err);
    });
}

/**
 * A dialog or sheet is open over the page: a Radix dialog (which also sets
 * `pointer-events: none` on <body>), any other modal dialog, or one of the app's
 * sheets (`.ai-sheet-backdrop`). The hints never start, and never sit on top, while
 * one is open; the hint card itself is `aria-modal="false"`, so it does not count.
 */
function isDialogOpen(): boolean {
  try {
    if (
      document.querySelector(
        '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"], .ai-sheet-backdrop',
      )
    ) {
      return true;
    }
    return getComputedStyle(document.body).pointerEvents === 'none';
  } catch {
    return false;
  }
}

/** Re-checks isDialogOpen whenever a dialog or sheet could have opened or closed. */
function subscribeToDialogs(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state', 'aria-modal', 'style'],
  });
  return () => observer.disconnect();
}

function subscribeToNothing(): () => void {
  return () => undefined;
}

/** An open menu or option list (the account menu, a select) keeps Escape for itself. */
function isMenuOpen(): boolean {
  return document.querySelector('[role="menu"], [role="listbox"]') !== null;
}

/**
 * Poll until Home can show a hint: no blocking dialog is open and the first anchor
 * has rendered (a replay can arrive before Home has painted). The first tick (~600ms)
 * also lets the page paint. A dialog still open after ~20s wins (`giveUp`); an anchor
 * that never appears gets the overlay's centered fallback card. Returns the cleanup.
 */
function whenHomeIsReady(
  firstAnchor: string | undefined,
  show: () => void,
  giveUp: () => void,
): () => void {
  let tries = 0;
  const MAX_TRIES = 40;
  const id = setInterval(() => {
    tries += 1;
    const ready = !isDialogOpen() && (!firstAnchor || document.querySelector(firstAnchor) !== null);
    if (!ready && tries < MAX_TRIES) return;
    clearInterval(id);
    if (isDialogOpen()) giveUp();
    else show();
  }, 600);
  return () => clearInterval(id);
}

interface TourProviderProps {
  children: React.ReactNode;
  /** Server-side answer: the signed-in account has already finished/skipped the hints. */
  initialSeen: boolean;
  cacheKey?: string;
}

export function TourProvider({ children, initialSeen, cacheKey }: TourProviderProps) {
  const pathname = usePathname();
  const router = useRouter();
  const seenKey = cacheKey ? `${TOUR_SEEN_KEY}:${cacheKey}` : TOUR_SEEN_KEY;
  const steps = TOUR_STEPS;
  const [active, setActive] = useState(false);
  // While hints show, a dialog or sheet opened from the page hides them until it
  // closes; watched only while they show.
  const dialogOpen = useSyncExternalStore(
    active ? subscribeToDialogs : subscribeToNothing,
    isDialogOpen,
    () => false,
  );
  const [index, setIndex] = useState(0);
  // A replay asked for from the account menu, shown once Home has rendered.
  const [replayRequested, setReplayRequested] = useState(false);
  // Auto-start is a once-per-session decision; a ref keeps route changes from
  // re-triggering it after the user has dismissed or finished the hints.
  const autoStartTried = useRef(false);
  // The page a replay was asked from, so the trip to Home does not cancel it.
  // Null once the person has gone somewhere else instead.
  const requestedFrom = useRef<string | null>(null);

  const start = useCallback(() => {
    setActive(false);
    setIndex(0);
    setReplayRequested(true);
    requestedFrom.current = pathname;
    if (pathname !== HOME) router.push(HOME);
  }, [pathname, router]);

  const finish = useCallback(
    (reason: 'completed' | 'skipped', atIndex: number) => {
      setActive(false);
      markTourSeen(seenKey);
      track(reason === 'completed' ? 'tour_completed' : 'tour_skipped', {
        step: steps[atIndex]?.id ?? null,
        index: atIndex,
      });
    },
    [steps, seenKey],
  );

  const next = useCallback(() => {
    if (index >= steps.length - 1) {
      finish('completed', index);
      return;
    }
    const ni = index + 1;
    setIndex(ni);
    track('tour_step', { step: steps[ni]?.id ?? null, index: ni });
  }, [index, finish, steps]);

  const back = useCallback(() => {
    setIndex((i) => Math.max(0, i - 1));
  }, []);

  const skip = useCallback(() => {
    finish('skipped', index);
  }, [index, finish]);

  // Auto-start once on Home for an account that hasn't seen the hints — but never
  // over another open dialog (see whenHomeIsReady).
  useEffect(() => {
    if (autoStartTried.current) return;
    if (pathname !== HOME) return;
    if (initialSeen || hasSeenTourLocally(seenKey)) {
      autoStartTried.current = true;
      return;
    }
    return whenHomeIsReady(
      steps[0]?.anchor,
      () => {
        autoStartTried.current = true;
        setIndex(0);
        setActive(true);
        track('tour_started', { source: 'auto' });
      },
      () => {
        autoStartTried.current = true;
      },
    );
  }, [pathname, initialSeen, seenKey, steps]);

  // A replay shows once Home is up, unless the person went somewhere else first.
  useEffect(() => {
    if (!replayRequested || pathname !== HOME) return;
    return whenHomeIsReady(
      steps[0]?.anchor,
      () => {
        setReplayRequested(false);
        if (requestedFrom.current === null) return;
        setIndex(0);
        setActive(true);
        track('tour_started', { source: 'manual' });
      },
      () => setReplayRequested(false),
    );
  }, [replayRequested, pathname, steps]);

  // Leaving Home closes the hints and records them as seen, so the person is not
  // interrupted again. A replay on its way to Home is kept; going anywhere else
  // first cancels it.
  useEffect(() => {
    if (pathname === HOME) return;
    if (pathname !== requestedFrom.current) requestedFrom.current = null;
    // The account stamp and analytics are side effects of the route change itself.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (active) finish('skipped', index);
  }, [pathname, active, index, finish]);

  // Keyboard: Esc closes the hints from anywhere except a text field, which uses
  // Escape itself (the Argus bar closes its panel); the next Esc closes the hints.
  // The arrows only steer the hints while focus is inside the card, so they keep
  // working as usual in the page. An open dialog, sheet or menu owns every key.
  // Listening in the capture phase on window runs before anything else, while that
  // dialog is still open: Radix closes a dialog in its own capture listener, so a
  // later check would find it gone and close the hints with the same Escape. The
  // Escape is never marked handled, so the layer under it still gets it.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (isDialogOpen() || isMenuOpen()) return;
      if (e.key === 'Escape') {
        if (!isTextField(e.target)) skip();
        return;
      }
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const focus = document.activeElement;
      if (!(focus instanceof Element) || !focus.closest('.pm-tour-card')) return;
      e.preventDefault();
      if (e.key === 'ArrowRight') next();
      else back();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, skip, next, back]);

  const value = useMemo<TourContextValue>(() => ({ start, active }), [start, active]);

  const step = steps[index] ?? null;

  return (
    <TourContext.Provider value={value}>
      {children}
      {active && step && (
        <TourOverlay
          step={step}
          index={index}
          total={steps.length}
          hidden={dialogOpen}
          onNext={next}
          onBack={back}
          onSkip={skip}
        />
      )}
    </TourContext.Provider>
  );
}
