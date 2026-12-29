import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TourOverlay } from '@/components/tour/tour-overlay';
import { TOUR_STEPS, type TourStep } from '@/lib/tour/steps';

const step: TourStep = TOUR_STEPS[0]!;

function rect(left: number, top: number, width = 200, height = 120): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

/** An element carrying the hint's anchor, laid out at `box`. */
function anchorAt(box: DOMRect): HTMLElement {
  const el = document.createElement('section');
  el.setAttribute('data-tour', 'home-cameras');
  el.getBoundingClientRect = () => box;
  document.body.append(el);
  return el;
}

function showHint(overrides: Partial<Parameters<typeof TourOverlay>[0]> = {}) {
  const handlers = { onNext: vi.fn(), onBack: vi.fn(), onSkip: vi.fn() };
  const view = render(<TourOverlay step={step} index={0} total={3} {...handlers} {...overrides} />);
  return { ...view, ...handlers };
}

afterEach(() => {
  // Unmount first so React removes its own portal, then drop the test's anchors.
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('TourOverlay', () => {
  it('is a non-modal hint: labelled, described, counted, and no click-catcher over the page', () => {
    anchorAt(rect(100, 100));
    showHint();

    const card = screen.getByRole('dialog', { name: step.title });
    expect(card).toHaveAttribute('aria-modal', 'false');
    expect(card).toHaveAccessibleDescription(step.body);
    expect(card).toHaveTextContent('Hint 1 of 3');
    // Nothing covers the page: no catcher, no veil.
    expect(document.querySelector('.pm-tour-catch')).toBeNull();
    expect(document.querySelector('.is-veil')).toBeNull();
  });

  it('leaves the page usable underneath', () => {
    anchorAt(rect(100, 100));
    const clicked = vi.fn();
    const page = document.createElement('button');
    page.textContent = 'Page action';
    page.addEventListener('click', clicked);
    document.body.append(page);
    showHint();

    page.focus();
    fireEvent.click(page);
    expect(clicked).toHaveBeenCalledOnce();
    expect(page).toHaveFocus();
  });

  it('moves focus to the primary button and returns it when the hint closes', () => {
    anchorAt(rect(100, 100));
    const before = document.createElement('button');
    before.textContent = 'Replay hints';
    document.body.append(before);
    before.focus();

    const { unmount } = showHint();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();

    unmount();
    expect(before).toHaveFocus();
  });

  it('leaves focus in a field someone is typing in, so Space or Enter cannot press Next', () => {
    anchorAt(rect(100, 100));
    const argus = document.createElement('input');
    argus.setAttribute('aria-label', 'Ask Argus');
    document.body.append(argus);
    argus.focus();

    showHint();
    expect(argus).toHaveFocus();
    expect(screen.getByRole('dialog', { name: step.title })).toBeInTheDocument();
  });

  it('highlights an anchor that is on screen', () => {
    anchorAt(rect(100, 100));
    showHint();
    expect(document.querySelector('.pm-tour-spotlight')).not.toBeNull();
    expect(screen.getByRole('dialog')).not.toHaveAttribute('data-placement', 'center');
  });

  it('falls back to a centered card when the anchor sits off screen to the side (closed phone menu)', () => {
    // The ≤900px drawer is translated -100%: a real size, but nowhere on screen.
    anchorAt(rect(-300, 80, 280, 40));
    showHint();
    expect(document.querySelector('.pm-tour-spotlight')).toBeNull();
    expect(screen.getByRole('dialog')).toHaveAttribute('data-placement', 'center');
  });

  it('scrolls an anchor below the fold into view once', () => {
    const el = anchorAt(rect(100, window.innerHeight + 400));
    const scrollIntoView = vi.fn();
    el.scrollIntoView = scrollIntoView;
    const { rerender, onNext, onBack, onSkip } = showHint();

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });

    // A re-render of the same hint does not scroll the page again.
    rerender(
      <TourOverlay
        step={step}
        index={0}
        total={3}
        onNext={onNext}
        onBack={onBack}
        onSkip={onSkip}
      />,
    );
    fireEvent.scroll(window);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('says where to replay the hints on every card', () => {
    anchorAt(rect(100, 100));
    const { rerender, onNext, onBack, onSkip } = showHint();
    for (const [i, s] of TOUR_STEPS.entries()) {
      rerender(
        <TourOverlay
          step={s}
          index={i}
          total={3}
          onNext={onNext}
          onBack={onBack}
          onSkip={onSkip}
        />,
      );
      expect(screen.getByRole('dialog')).toHaveTextContent('account menu → Replay hints');
    }
  });

  it('announces hints 2 and 3 to screen readers, where focus does not move', () => {
    anchorAt(rect(100, 100));
    const { rerender, onNext, onBack, onSkip } = showHint();
    const live = document.querySelector('[aria-live="polite"]');
    // Hint 1 is read as the dialog takes focus; the live region stays quiet.
    expect(live).toHaveTextContent('');

    const second = TOUR_STEPS[1]!;
    rerender(
      <TourOverlay
        step={second}
        index={1}
        total={3}
        onNext={onNext}
        onBack={onBack}
        onSkip={onSkip}
      />,
    );
    expect(live).toHaveTextContent(`Hint 2 of 3. ${second.title}. ${second.body}`);

    // Back to hint 1 is announced too.
    rerender(
      <TourOverlay
        step={step}
        index={0}
        total={3}
        onNext={onNext}
        onBack={onBack}
        onSkip={onSkip}
      />,
    );
    expect(live).toHaveTextContent(`Hint 1 of 3. ${step.title}`);
  });

  it('steps aside while hidden, without losing its place', () => {
    anchorAt(rect(100, 100));
    showHint({ hidden: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.pm-tour')).toHaveAttribute('hidden');
    expect(document.querySelector('.pm-tour-card')).toHaveTextContent('Hint 1 of 3');
  });

  it('offers Skip on the first hint and Back afterwards, with Done on the last', () => {
    anchorAt(rect(100, 100));
    const { rerender, onNext, onBack, onSkip } = showHint();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onSkip).toHaveBeenCalledOnce();

    rerender(
      <TourOverlay
        step={TOUR_STEPS[2]!}
        index={2}
        total={3}
        onNext={onNext}
        onBack={onBack}
        onSkip={onSkip}
      />,
    );
    expect(screen.getByRole('dialog')).toHaveTextContent('Hint 3 of 3');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onBack).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onNext).toHaveBeenCalledOnce();
  });
});
