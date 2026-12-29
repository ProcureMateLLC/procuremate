'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fitTarget, placePopup, type TourRect, type TourPlacement } from '@/lib/tour/placement';
import type { TourStep } from '@/lib/tour/steps';
import { isTextField } from './text-field';

/** Padding (px) between the highlighted element and its ring. */
const PAD = 6;
/** Fallback popup size used before the card is measured. */
const FALLBACK_SIZE = { width: 340, height: 210 };

/**
 * One first-run hint: an outline ring around the anchored element and a small card
 * beside it. Not modal (PM-642): nothing covers or dims the page, so it stays usable
 * while a hint shows. The card is a non-modal dialog that takes focus when it opens
 * and gives it back when it closes, unless the person has moved on to something else.
 * The ring follows its element on scroll and resize (capture phase, rAF-throttled).
 * An anchor that is missing, not laid out, or off screen to the side (Inventory inside
 * the closed phone menu) gets a centered card instead; one above or below the fold is
 * scrolled into view once per hint; one too tall for the card to sit beside it (a
 * camera grid on a phone) is outlined only at its top, so the card never covers it.
 *
 * `hidden` steps the hint aside while a dialog or sheet is open (TourProvider), so it
 * never sits on top of one; it stays mounted so focus is not pulled out of the dialog.
 */
export function TourOverlay({
  step,
  index,
  total,
  hidden = false,
  onNext,
  onBack,
  onSkip,
}: {
  step: TourStep;
  index: number;
  total: number;
  hidden?: boolean;
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const scrolledFor = useRef<string | null>(null);
  const titleId = useId();
  const bodyId = useId();
  const [rect, setRect] = useState<TourRect | null>(null);
  const [placement, setPlacement] = useState<TourPlacement | null>(null);
  // Focus stays on Next as the hints change, so a screen reader would not hear
  // hints 2 and 3: once the step has changed, the live region below reads each one.
  const [shownStep, setShownStep] = useState(step.id);
  const [stepChanged, setStepChanged] = useState(false);
  if (shownStep !== step.id) {
    setShownStep(step.id);
    setStepChanged(true);
  }

  const measure = useCallback(() => {
    const el = document.querySelector(step.anchor);
    const card = cardRef.current;
    const popup = card ? { width: card.offsetWidth, height: card.offsetHeight } : FALLBACK_SIZE;
    const vp = { width: window.innerWidth, height: window.innerHeight };

    const r = el?.getBoundingClientRect();
    // Not laid out (a zero rect), or somewhere the person cannot see it at all: the
    // phone menu is translated off the left edge with its full size intact.
    if (!el || !r || (r.width === 0 && r.height === 0) || r.right <= 0 || r.left >= vp.width) {
      setRect(null);
      setPlacement(placePopup(null, popup, vp, step.placement));
      return;
    }
    const padded: TourRect = {
      top: r.top - PAD,
      left: r.left - PAD,
      width: r.width + PAD * 2,
      height: r.height + PAD * 2,
    };
    // A tall anchor is outlined only as far as the card can still sit below it.
    const fitted = fitTarget(padded, popup, vp);
    const offScreen = r.bottom <= 0 || r.top >= vp.height;
    if ((offScreen || !fitted) && scrolledFor.current !== step.id) {
      // Once per hint, so a person scrolling away is never pulled back. The scroll
      // event that follows re-measures.
      scrolledFor.current = step.id;
      el.scrollIntoView({ block: r.height > vp.height / 2 ? 'start' : 'center' });
    }
    const target = fitted ?? padded;
    setRect(target);
    setPlacement(placePopup(target, popup, vp, step.placement));
  }, [step.anchor, step.id, step.placement]);

  useLayoutEffect(() => {
    // Synchronous measure -> setState before paint is the entire point of a
    // LAYOUT effect (the measured-overlay pattern): deferring the first
    // measure a task would paint one frame of an unpositioned ring. The
    // follow-up measures already go through requestAnimationFrame.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    measure();
    let raf = 0;
    const onShift = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    window.addEventListener('scroll', onShift, true);
    window.addEventListener('resize', onShift);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onShift, true);
      window.removeEventListener('resize', onShift);
    };
  }, [measure]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const card = cardRef.current;
    return () => {
      // Give focus back only if it was still with the hint; someone who clicked
      // into the page (say the Argus bar) keeps their place.
      const active = document.activeElement;
      if (!active || active === document.body || card?.contains(active)) previous?.focus();
    };
  }, []);

  // The card stays hidden until it has been placed, and a hidden button cannot take
  // focus, so focus moves to the primary button once the card first shows. Someone
  // already typing (hints that started on their own over the Argus bar) keeps the
  // field, or Space and Enter would press Next.
  const shown = placement !== null;
  useEffect(() => {
    if (shown && !isTextField(document.activeElement)) primaryRef.current?.focus();
  }, [shown]);

  const isFirst = index === 0;
  const isLast = index === total - 1;
  const nextLabel = step.cta ?? (isLast ? 'Done' : 'Next');

  return createPortal(
    <div className="pm-tour" hidden={hidden}>
      {/* The ring around the highlighted element. Decorative and click-through. */}
      {rect && (
        <div
          className="pm-tour-spotlight"
          aria-hidden
          style={{
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }}
        />
      )}

      <div
        ref={cardRef}
        className="pm-tour-card"
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-accent={step.accent ?? undefined}
        data-placement={placement?.side}
        style={{
          top: placement?.top ?? 0,
          left: placement?.left ?? 0,
          visibility: placement ? 'visible' : 'hidden',
        }}
      >
        <button type="button" className="pm-tour-x" aria-label="Close hints" onClick={onSkip}>
          <XGlyph />
        </button>

        {step.badge && (
          <span className={`pm-pill ${step.accent === 'violet' ? 'is-violet' : 'is-aqua'}`}>
            {step.badge}
          </span>
        )}
        <h3 id={titleId} className="pm-tour-title">
          {step.title}
        </h3>
        <p id={bodyId} className="pm-tour-body">
          {step.body}
        </p>

        <div className="pm-tour-foot">
          <div className="pm-tour-meta">
            <span className="pm-tour-progress">
              Hint {index + 1} of {total}
            </span>
            <div className="pm-tour-dots" aria-hidden>
              {Array.from({ length: total }, (_, i) => (
                <span key={i} className={i === index ? 'is-on' : undefined} />
              ))}
            </div>
          </div>
          <div className="pm-tour-actions">
            {isFirst ? (
              <button type="button" className="pm-btn is-ghost is-sm" onClick={onSkip}>
                Skip
              </button>
            ) : (
              <button type="button" className="pm-btn is-ghost is-sm" onClick={onBack}>
                Back
              </button>
            )}
            <button
              ref={primaryRef}
              type="button"
              className="pm-btn is-primary is-sm"
              onClick={onNext}
            >
              {nextLabel}
            </button>
          </div>
        </div>
        {/* On every card: following a hint away from Home ends them, so the way
            back cannot wait for the last one. */}
        <p className="pm-tour-replay">Replay these any time: account menu → Replay hints.</p>
      </div>
      <p className="sr-only" aria-live="polite">
        {stepChanged ? `Hint ${index + 1} of ${total}. ${step.title}. ${step.body}` : ''}
      </p>
    </div>,
    document.body,
  );
}

function XGlyph() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}
