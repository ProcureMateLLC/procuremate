import type { MobileHelperTone, MobileWatchPillTone } from '@procuremate/shared-types';

import {
  cameraSeenLabel,
  coverageLabel,
  helperPillKind,
  helperSeenLabel,
  reviewButtonLabel,
  unrecognizedLabel,
  watchPillKind,
} from '../presentation';

const NOW = Date.parse('2026-09-02T12:00:00.000Z');

describe('watchPillKind', () => {
  it.each<[MobileWatchPillTone, ReturnType<typeof watchPillKind>]>([
    ['is-pos', 'healthy'],
    ['is-aqua', 'healthy'],
    ['is-warn', 'low'],
    ['is-err', 'critical'],
    [null, 'neutral'],
  ])('maps the web tone %s to the phone pill %s', (tone, kind) => {
    expect(watchPillKind(tone)).toBe(kind);
  });
});

describe('helperPillKind', () => {
  // The web card's tone, not the raw state: "2 online" and "Update first" are
  // warnings the card paints over an otherwise healthy or revoked state.
  it.each<[MobileHelperTone, ReturnType<typeof helperPillKind>]>([
    ['is-pos', 'healthy'],
    ['is-warn', 'low'],
    ['is-aqua', 'neutral'],
  ])('maps the runtime tone %s to the phone pill %s', (tone, kind) => {
    expect(helperPillKind(tone)).toBe(kind);
  });
});

describe('seen labels', () => {
  it('says when a camera was last seen, or that it never was', () => {
    expect(cameraSeenLabel('2026-09-02T11:58:00.000Z', NOW)).toBe('Last seen 2m ago');
    expect(cameraSeenLabel('2026-09-02T09:00:00.000Z', NOW)).toBe('Last seen 3h ago');
    expect(cameraSeenLabel(null, NOW)).toBe('Never seen');
  });

  it('says when the runtime last connected, or that it never did', () => {
    expect(helperSeenLabel('2026-09-02T11:59:40.000Z', NOW)).toBe('Last connection just now');
    expect(helperSeenLabel(null, NOW)).toBe('Never connected');
  });
});

describe('counts', () => {
  it('spells the review button, the unrecognized line and the coverage line plainly', () => {
    expect(reviewButtonLabel(1)).toBe('1 to review');
    expect(reviewButtonLabel(4)).toBe('4 to review');
    expect(unrecognizedLabel(1)).toBe('1 change matched nothing in this room');
    expect(unrecognizedLabel(3)).toBe('3 changes matched nothing in this room');
    expect(coverageLabel({ watching: 2, attention: 1, total: 3 })).toBe('Watching 2 of 3');
  });
});
