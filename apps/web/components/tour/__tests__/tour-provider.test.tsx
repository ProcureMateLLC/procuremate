import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { TourProvider, useTour } from '@/components/tour/tour-provider';
import { TOUR_SEEN_KEY } from '@/lib/tour/steps';
import { TOUR_COMPLETED_KEY } from '@/lib/tour/completion';

const nav = vi.hoisted(() => ({ pathname: '/dashboard', push: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push }),
}));

vi.mock('@/lib/analytics/track', () => ({ track: vi.fn() }));

const updateUser = vi.fn<(attrs: { data: Record<string, unknown> }) => Promise<{ error: null }>>(
  () => Promise.resolve({ error: null }),
);
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { updateUser } }),
}));

// The real card is tested in tour-overlay.test.tsx; this stand-in keeps the
// card's class so focus inside it counts as "in the hints".
vi.mock('@/components/tour/tour-overlay', () => ({
  TourOverlay: ({
    index,
    hidden,
    onSkip,
    onNext,
  }: {
    index: number;
    hidden?: boolean;
    onSkip: () => void;
    onNext: () => void;
  }) => (
    <div role="dialog" aria-label="Product tour" className="pm-tour-card" hidden={hidden}>
      <span>Hint {index + 1}</span>
      <button type="button" onClick={onSkip}>
        Skip
      </button>
      <button type="button" onClick={onNext}>
        Next
      </button>
    </div>
  ),
}));

function ReplayButton() {
  const { start } = useTour();
  return (
    <button type="button" onClick={start}>
      Replay hints
    </button>
  );
}

/** Home's anchor and Argus bar, as the page renders them. */
function Page() {
  return (
    <main>
      {nav.pathname === '/dashboard' ? <section data-tour="home-cameras" /> : null}
      <input aria-label="Ask Argus" />
      <ReplayButton />
    </main>
  );
}

function renderProvider(initialSeen: boolean) {
  const view = render(
    <TourProvider initialSeen={initialSeen}>
      <Page />
    </TourProvider>,
  );
  return {
    ...view,
    navigate(path: string) {
      nav.pathname = path;
      view.rerender(
        <TourProvider initialSeen={initialSeen}>
          <Page />
        </TourProvider>,
      );
    },
  };
}

async function letPollTick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(700);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  updateUser.mockClear();
  nav.pathname = '/dashboard';
  nav.push.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('TourProvider auto-start persistence', () => {
  it('never auto-starts when the account already completed the hints, even with a fresh browser', async () => {
    renderProvider(true);
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });

  it('auto-starts once on Home for an account that has not seen them', async () => {
    renderProvider(false);
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
  });

  it('respects the local cache so just-finished hints do not reappear before the server catches up', async () => {
    window.localStorage.setItem(TOUR_SEEN_KEY, '1');
    renderProvider(false);
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });

  it('records completion on the account (and locally) when the hints are skipped', async () => {
    renderProvider(false);
    await letPollTick();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBe('1');
    expect(updateUser).toHaveBeenCalledTimes(1);
    const stamp = updateUser.mock.calls[0]?.[0].data[TOUR_COMPLETED_KEY];
    expect(typeof stamp).toBe('string');
    expect(Number.isNaN(Date.parse(stamp as string))).toBe(false);
  });

  it('waits for the Home anchor before showing anything', async () => {
    nav.pathname = '/dashboard';
    const view = render(
      <TourProvider initialSeen={false}>
        <main />
      </TourProvider>,
    );
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();

    view.rerender(
      <TourProvider initialSeen={false}>
        <section data-tour="home-cameras" />
      </TourProvider>,
    );
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
  });
});

describe('TourProvider keyboard', () => {
  it('leaves the arrow keys to the page while someone types outside the card', async () => {
    renderProvider(false);
    await letPollTick();
    const argus = screen.getByRole('textbox', { name: 'Ask Argus' });
    argus.focus();
    fireEvent.keyDown(argus, { key: 'ArrowRight' });
    expect(screen.getByText('Hint 1')).toBeInTheDocument();

    const next = screen.getByRole('button', { name: 'Next' });
    next.focus();
    fireEvent.keyDown(next, { key: 'ArrowRight' });
    expect(screen.getByText('Hint 2')).toBeInTheDocument();
  });

  it('closes the hints with Escape from the page and records them as seen', async () => {
    renderProvider(false);
    await letPollTick();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBe('1');
  });

  it('closes the hints with Escape from inside the card', async () => {
    renderProvider(false);
    await letPollTick();
    const next = screen.getByRole('button', { name: 'Next' });
    next.focus();
    fireEvent.keyDown(next, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });

  it('leaves an Escape typed in a text field to that field', async () => {
    renderProvider(false);
    await letPollTick();
    const argus = screen.getByRole('textbox', { name: 'Ask Argus' });
    argus.focus();
    fireEvent.keyDown(argus, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBeNull();
  });
});

describe('TourProvider and dialogs', () => {
  afterEach(() => {
    for (const dialog of document.querySelectorAll('[data-test-dialog]')) dialog.remove();
  });

  async function openDialog(attrs: Record<string, string>) {
    const dialog = document.createElement('div');
    dialog.setAttribute('data-test-dialog', '');
    for (const [name, value] of Object.entries(attrs)) dialog.setAttribute(name, value);
    await act(async () => {
      document.body.append(dialog);
      await Promise.resolve();
    });
    return dialog;
  }

  it.each([
    ['a Radix dialog', { role: 'dialog', 'data-state': 'open' }],
    ['a modal dialog', { role: 'dialog', 'aria-modal': 'true' }],
    ['a sheet', { class: 'ai-sheet-backdrop' }],
  ])('steps aside while %s is open and comes back when it closes', async (_, attrs) => {
    renderProvider(false);
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();

    const dialog = await openDialog(attrs);
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
    // Escape and the arrows belong to the dialog meanwhile.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBeNull();

    await act(async () => {
      dialog.remove();
      await Promise.resolve();
    });
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
    expect(screen.getByText('Hint 1')).toBeInTheDocument();
  });

  it('leaves the Escape that closes a dialog to the dialog, even one that closes itself first', async () => {
    renderProvider(false);
    await letPollTick();
    const dialog = await openDialog({ role: 'dialog', 'data-state': 'open' });
    // Like Radix: the dialog closes in its own capture listener on document, so by
    // the time a bubbling listener runs it is already gone.
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dialog.remove();
    };
    document.addEventListener('keydown', closeOnEscape, true);
    try {
      await act(async () => {
        fireEvent.keyDown(document.body, { key: 'Escape' });
        await Promise.resolve();
      });
    } finally {
      document.removeEventListener('keydown', closeOnEscape, true);
    }
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBeNull();
  });

  it('leaves Escape to an open menu', async () => {
    renderProvider(false);
    await letPollTick();
    await openDialog({ role: 'menu' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
  });

  it('does not start over an open dialog', async () => {
    await openDialog({ role: 'dialog', 'data-state': 'open' });
    renderProvider(false);
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });
});

describe('TourProvider route changes and replay', () => {
  it('closes the hints and records them as seen when the person leaves Home', async () => {
    const view = renderProvider(false);
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();

    act(() => view.navigate('/inventory'));
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
    expect(window.localStorage.getItem(TOUR_SEEN_KEY)).toBe('1');
    expect(updateUser).toHaveBeenCalledTimes(1);

    // Coming back does not interrupt them again.
    act(() => view.navigate('/dashboard'));
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });

  it('replays from another page by opening Home first', async () => {
    nav.pathname = '/inventory';
    const view = renderProvider(true);
    fireEvent.click(screen.getByRole('button', { name: 'Replay hints' }));
    expect(nav.push).toHaveBeenCalledWith('/dashboard');
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();

    act(() => view.navigate('/dashboard'));
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
    expect(screen.getByText('Hint 1')).toBeInTheDocument();
  });

  it('replays in place on Home without navigating', async () => {
    renderProvider(true);
    fireEvent.click(screen.getByRole('button', { name: 'Replay hints' }));
    expect(nav.push).not.toHaveBeenCalled();
    await letPollTick();
    expect(screen.getByRole('dialog', { name: 'Product tour' })).toBeInTheDocument();
  });

  it('drops a replay when the person goes somewhere else before Home opens', async () => {
    nav.pathname = '/inventory';
    const view = renderProvider(true);
    fireEvent.click(screen.getByRole('button', { name: 'Replay hints' }));
    act(() => view.navigate('/settings'));
    act(() => view.navigate('/dashboard'));
    await letPollTick();
    expect(screen.queryByRole('dialog', { name: 'Product tour' })).toBeNull();
  });
});
