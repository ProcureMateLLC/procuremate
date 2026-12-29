import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../app-shell';

const { route } = vi.hoisted(() => ({ route: { pathname: '/inventory' } }));
vi.mock('next/navigation', () => ({
  usePathname: () => route.pathname,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('../sidebar', () => ({
  AppSidebar: ({ onCloseNav }: { onCloseNav?: () => void }) => (
    <aside id="outside-main">
      Navigation
      <button type="button" onClick={onCloseNav}>
        Replay hints
      </button>
    </aside>
  ),
}));
vi.mock('../pwa-install-prompt', () => ({ PwaInstallPrompt: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/tour/tour-provider', () => ({
  TourProvider: ({ children }: { children: ReactNode }) => children,
}));

const scrollTo = vi.fn(function (this: HTMLElement, options: ScrollToOptions) {
  this.scrollTop = options.top ?? 0;
});
const scrollIntoView = vi.fn(function (this: HTMLElement) {
  const main = this.closest('main');
  if (main) main.scrollTop = 640;
});
const tree = (children: ReactNode) => (
  <AppShell
    orgName="Demo"
    userName="Riley"
    userEmail="riley@example.test"
    userInitials="R"
    homeAttention={0}
    tourSeen
  >
    {children}
  </AppShell>
);

// Next's installed InnerScrollAndFocusHandler calls scrollIntoView in
// componentDidMount/componentDidUpdate, before AppShell's passive effect.
function NextFragmentTarget({ id }: { id: string }) {
  const target = useRef<HTMLElement>(null);
  useLayoutEffect(() => target.current?.scrollIntoView(), []);
  return (
    <section id={id} ref={target}>
      Cameras
    </section>
  );
}

beforeEach(() => {
  route.pathname = '/inventory';
  window.history.replaceState(null, '', '/inventory');
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
  });
  scrollTo.mockClear();
  scrollIntoView.mockClear();
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

describe('AppShell navigation scroll', () => {
  it('preserves Next’s camera-fragment scroll when navigating from another page', () => {
    const view = render(tree(<p>Inventory</p>));
    const main = screen.getByRole('main');
    main.scrollTop = 900;
    scrollTo.mockClear();
    route.pathname = '/dashboard';
    window.history.replaceState(null, '', '/dashboard#cameras');
    view.rerender(tree(<NextFragmentTarget id="cameras" />));
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(main.scrollTop).toBe(640);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('preserves a decoded in-main fragment on direct entry', () => {
    route.pathname = '/dashboard';
    window.history.replaceState(null, '', '/dashboard#camera%20area');
    render(tree(<NextFragmentTarget id="camera area" />));
    expect(screen.getByRole('main').scrollTop).toBe(640);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each(['', '#missing', '#outside-main', '#%E0%A4%A'])(
    'keeps the normal top reset for absent, foreign or invalid targets: %s',
    (hash) => {
      const view = render(tree(<p>Inventory</p>));
      const main = screen.getByRole('main');
      main.scrollTop = 900;
      scrollTo.mockClear();
      route.pathname = '/dashboard';
      window.history.replaceState(null, '', `/dashboard${hash}`);
      view.rerender(tree(<section id="cameras">Cameras</section>));
      expect(scrollTo).toHaveBeenCalledOnce();
      expect(main.scrollTop).toBe(0);
    },
  );

  it('closes the phone drawer for an action that stays on the page and focuses its visible button', () => {
    render(tree(<p>Home</p>));
    const shell = document.querySelector('.pm-shell');
    const burger = screen.getByRole('button', { name: 'Open navigation' });
    fireEvent.click(burger);
    expect(shell).toHaveAttribute('data-nav', 'open');

    const replay = screen.getByRole('button', { name: 'Replay hints' });
    replay.focus();
    fireEvent.click(replay);
    expect(shell).toHaveAttribute('data-nav', 'closed');
    // Not the button left inside the closed drawer, off screen.
    expect(burger).toHaveFocus();
  });

  it('leaves focus where it is when no drawer was open (desktop)', () => {
    render(tree(<p>Home</p>));
    const replay = screen.getByRole('button', { name: 'Replay hints' });
    replay.focus();
    fireEvent.click(replay);
    expect(replay).toHaveFocus();
  });
});
