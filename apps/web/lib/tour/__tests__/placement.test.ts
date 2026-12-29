import { describe, expect, it } from 'vitest';
import { fitTarget, placePopup, type TourRect, type TourViewport } from '../placement';

const VP: TourViewport = { width: 1280, height: 800 };
const POPUP = { width: 320, height: 200 };

describe('placePopup', () => {
  it('centers the card when there is no target (welcome/finish)', () => {
    const p = placePopup(null, POPUP, VP);
    expect(p.side).toBe('center');
    expect(p.left).toBe((1280 - 320) / 2);
    expect(p.top).toBe((800 - 200) / 2);
  });

  it('places to the right of a left-edge target (sidebar item)', () => {
    // A sidebar nav row near the left edge with lots of room to its right.
    const target: TourRect = { top: 200, left: 16, width: 200, height: 40 };
    const p = placePopup(target, POPUP, VP, 'right');
    expect(p.side).toBe('right');
    // Just past the target's right edge (216 + 14 gap).
    expect(p.left).toBe(230);
    // Vertically centered on the target, clamped on-screen.
    expect(p.top).toBeGreaterThanOrEqual(12);
  });

  it('falls back off the preferred side when it does not fit', () => {
    // Target hugs the right edge: a right-preferred popup can't fit, so it flips.
    const target: TourRect = { top: 300, left: 1180, width: 90, height: 40 };
    const p = placePopup(target, POPUP, VP, 'right');
    expect(p.side).not.toBe('right');
    // Whatever side wins, the card stays fully on-screen.
    expect(p.left).toBeGreaterThanOrEqual(12);
    expect(p.left + POPUP.width).toBeLessThanOrEqual(1280 - 12);
  });

  it('places below a target with room beneath it (auto)', () => {
    const target: TourRect = { top: 100, left: 500, width: 300, height: 120 };
    const p = placePopup(target, POPUP, VP, 'auto');
    expect(p.side).toBe('bottom');
    expect(p.top).toBe(100 + 120 + 14);
  });

  it('always clamps the card fully within the viewport', () => {
    // Target in the far bottom-right corner.
    const target: TourRect = { top: 760, left: 1240, width: 30, height: 30 };
    const p = placePopup(target, POPUP, VP, 'auto');
    expect(p.top).toBeGreaterThanOrEqual(12);
    expect(p.left).toBeGreaterThanOrEqual(12);
    expect(p.top + POPUP.height).toBeLessThanOrEqual(800 - 12);
    expect(p.left + POPUP.width).toBeLessThanOrEqual(1280 - 12);
  });

  it('keeps the top-left on-screen even when the popup is larger than the viewport', () => {
    const tiny: TourViewport = { width: 300, height: 180 };
    const target: TourRect = { top: 50, left: 50, width: 40, height: 40 };
    const p = placePopup(target, POPUP, tiny, 'auto');
    expect(p.top).toBe(12);
    expect(p.left).toBe(12);
  });
});

describe('fitTarget', () => {
  const overlaps = (a: TourRect, b: { top: number; left: number }, size = POPUP) =>
    a.left < b.left + size.width &&
    b.left < a.left + a.width &&
    a.top < b.top + size.height &&
    b.top < a.top + a.height;

  it('leaves a target the card can sit beside unchanged', () => {
    const target: TourRect = { top: 120, left: 300, width: 600, height: 220 };
    expect(fitTarget(target, POPUP, VP)).toEqual(target);
  });

  it('rings only the top of a target too tall for the card to sit beside it', () => {
    // A camera grid on a phone: taller than the screen, as wide as it.
    const phone: TourViewport = { width: 375, height: 812 };
    const card = { width: 340, height: 192 };
    const target: TourRect = { top: 156, left: 12, width: 351, height: 553 };
    const fitted = fitTarget(target, card, phone);
    expect(fitted).not.toBeNull();
    expect(fitted!.top).toBe(156);
    expect(fitted!.height).toBeLessThan(553);
    const p = placePopup(fitted, card, phone, 'bottom');
    expect(p.side).toBe('bottom');
    expect(overlaps(fitted!, p, card)).toBe(false);
    expect(p.top + card.height).toBeLessThanOrEqual(phone.height - 12);
  });

  it('keeps a tall target that starts low: the card fits above it', () => {
    const target: TourRect = { top: 700, left: 100, width: 1080, height: 900 };
    expect(fitTarget(target, POPUP, VP)).toEqual(target);
  });

  it('asks for a scroll when no part of a tall target can show beside the card', () => {
    // A phone held sideways: too short for the card above, and the target starts
    // too low for any of it to show above a card placed below.
    const landscape: TourViewport = { width: 812, height: 375 };
    const card = { width: 340, height: 192 };
    const target: TourRect = { top: 150, left: 12, width: 788, height: 600 };
    expect(fitTarget(target, card, landscape)).toBeNull();
  });
});
