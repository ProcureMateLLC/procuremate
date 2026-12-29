/**
 * Pure popup-placement math for the spotlight tour. Given the spotlit target's
 * viewport rect, the popup's measured size, and the viewport, decide where the
 * explainer card should sit — preferring a side, flipping when it doesn't fit,
 * and always clamping fully on-screen (the card is `position: fixed`, so an
 * off-screen card would be unreachable). Mirrors the flip/clamp logic in
 * Kept pure so the anchored-panel math is unit-testable.
 */

export interface TourRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface TourSize {
  width: number;
  height: number;
}

export interface TourViewport {
  width: number;
  height: number;
}

/** Where the card sits relative to the target (`center` = no anchor). */
type TourSide = 'top' | 'bottom' | 'left' | 'right' | 'center';

/** Caller's preferred side; `auto` lets the placer choose. */
export type TourPreferred = 'auto' | 'top' | 'bottom' | 'left' | 'right';

export interface TourPlacement {
  top: number;
  left: number;
  side: TourSide;
}

/** Gap between the target's edge and the card. */
const GAP = 14;
/** Minimum breathing room between the card and the viewport edge. */
const MARGIN = 12;

/** Sides tried, in order, when the preferred side doesn't fit (auto order). */
const AUTO_ORDER: TourSide[] = ['bottom', 'top', 'right', 'left'];

function clamp(value: number, min: number, max: number): number {
  // max can fall below min when the card is larger than the viewport; keep min
  // authoritative so the card's top-left stays on-screen.
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/** Free space (px) on a given side of the target within the viewport. */
function spaceOn(side: TourSide, target: TourRect, vp: TourViewport): number {
  switch (side) {
    case 'bottom':
      return vp.height - (target.top + target.height) - GAP - MARGIN;
    case 'top':
      return target.top - GAP - MARGIN;
    case 'right':
      return vp.width - (target.left + target.width) - GAP - MARGIN;
    case 'left':
      return target.left - GAP - MARGIN;
    default:
      return 0;
  }
}

/** Does the card fit in the free space on `side`? */
function fitsOn(side: TourSide, target: TourRect, popup: TourSize, vp: TourViewport): boolean {
  const need = side === 'top' || side === 'bottom' ? popup.height : popup.width;
  return spaceOn(side, target, vp) >= need;
}

/** Unclamped top-left for placing the card on `side` of the target. */
function coordsFor(
  side: TourSide,
  target: TourRect,
  popup: TourSize,
): { top: number; left: number } {
  const centerX = target.left + target.width / 2 - popup.width / 2;
  const centerY = target.top + target.height / 2 - popup.height / 2;
  switch (side) {
    case 'bottom':
      return { top: target.top + target.height + GAP, left: centerX };
    case 'top':
      return { top: target.top - GAP - popup.height, left: centerX };
    case 'right':
      return { top: centerY, left: target.left + target.width + GAP };
    case 'left':
      return { top: centerY, left: target.left - GAP - popup.width };
    default:
      return { top: centerY, left: centerX };
  }
}

/** The smallest top part of a tall target worth outlining. */
const MIN_VISIBLE = 48;

/**
 * A target too tall for the card to sit beside it (a camera grid on a phone, or
 * many cameras) would leave the card covering it. Outline only its top part instead,
 * ending where the card still fits below; that is where the first camera's status
 * shows. Null when the target starts too low for even that: scroll it up first.
 */
export function fitTarget(
  target: TourRect,
  popup: TourSize,
  viewport: TourViewport,
): TourRect | null {
  if (AUTO_ORDER.some((side) => fitsOn(side, target, popup, viewport))) return target;
  const bottom = viewport.height - MARGIN - popup.height - GAP;
  if (bottom - Math.max(target.top, 0) < MIN_VISIBLE) return null;
  return { ...target, height: Math.min(target.height, bottom - target.top) };
}

/**
 * Place the tour popup. With no target (centered welcome/finish, or a missing
 * anchor) the card is centered in the viewport. Otherwise the preferred side is
 * tried first, then the auto order; if nothing fits, the side with the most
 * room wins. The result is always clamped fully on-screen.
 */
export function placePopup(
  target: TourRect | null,
  popup: TourSize,
  viewport: TourViewport,
  preferred: TourPreferred = 'auto',
): TourPlacement {
  if (!target) {
    return {
      top: clamp(
        (viewport.height - popup.height) / 2,
        MARGIN,
        viewport.height - popup.height - MARGIN,
      ),
      left: clamp(
        (viewport.width - popup.width) / 2,
        MARGIN,
        viewport.width - popup.width - MARGIN,
      ),
      side: 'center',
    };
  }

  const order: TourSide[] =
    preferred === 'auto' ? AUTO_ORDER : [preferred, ...AUTO_ORDER.filter((s) => s !== preferred)];

  const side =
    order.find((s) => fitsOn(s, target, popup, viewport)) ??
    // Nothing fits cleanly — fall back to whichever side has the most space.
    order.reduce((best, s) =>
      spaceOn(s, target, viewport) > spaceOn(best, target, viewport) ? s : best,
    );

  const { top, left } = coordsFor(side, target, popup);
  return {
    top: clamp(top, MARGIN, viewport.height - popup.height - MARGIN),
    left: clamp(left, MARGIN, viewport.width - popup.width - MARGIN),
    side,
  };
}
