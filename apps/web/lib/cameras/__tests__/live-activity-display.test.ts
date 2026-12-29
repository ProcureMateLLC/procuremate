import { describe, expect, it } from 'vitest';
import {
  LIVE_ACTIVITY_DISPLAY_MS,
  LIVE_ACTIVITY_IDLE_POLL_MS,
  LIVE_ACTIVITY_WATCHING_POLL_MS,
  liveActivityPollMs,
  nextLiveActivityDisplay,
  reviewNoticeSignature,
  type CameraLiveActivity,
  type LiveActivityDisplay,
  type LiveActivityEvent,
} from '../live-activity';

const now = Date.parse('2026-10-23T12:00:00Z');
const ago = (seconds: number) => new Date(now - seconds * 1_000).toISOString();
const shown = (id: string, at: string): LiveActivityEvent => ({
  id,
  resultId: id,
  capturedAt: at,
  at,
  productName: 'Listerine',
  quantity: -1,
  state: 'pending',
});

describe('which camera event the pill shows', () => {
  const blank: LiveActivityDisplay = { scope: 'camera-1', seen: [], ids: [], until: 0 };

  it('shows the newest event at once and never queues the older ones behind it', () => {
    const events = [shown('old', ago(90)), shown('earlier-take', ago(40)), shown('new', ago(2))];
    expect(nextLiveActivityDisplay(blank, 'camera-1', events, now)).toEqual({
      scope: 'camera-1',
      seen: ['old', 'earlier-take', 'new'],
      ids: ['new'],
      until: now + LIVE_ACTIVITY_DISPLAY_MS,
    });
  });

  it('switches to a newer event straight away instead of waiting out the one on screen', () => {
    const first = nextLiveActivityDisplay(blank, 'camera-1', [shown('a', ago(4))], now);
    const next = nextLiveActivityDisplay(
      first,
      'camera-1',
      [shown('a', ago(4)), shown('b', ago(1))],
      now + 2_000,
    );
    expect(next.ids).toEqual(['b']);
    expect(next.until).toBe(now + 2_000 + LIVE_ACTIVITY_DISPLAY_MS);
  });

  it('shows every product one reading named together, and only a newer reading replaces them', () => {
    const at = ago(2);
    const soap = { ...shown('r1:pending:0', at), resultId: 'r1', productName: 'Soap' };
    const listerine = { ...shown('r1:pending:1', at), resultId: 'r1', quantity: -2 };
    const first = nextLiveActivityDisplay(
      blank,
      'camera-1',
      [shown('older', ago(30)), soap, listerine],
      now,
    );
    expect(first.ids).toEqual(['r1:pending:0', 'r1:pending:1']);
    // The same reading on the next poll changes nothing.
    expect(nextLiveActivityDisplay(first, 'camera-1', [soap, listerine], now + 3_000)).toBe(first);
    // Its confirmation is a newer fact about it, so it shows.
    const confirmed = {
      ...shown('c1:confirmed', ago(0)),
      resultId: 'r1',
      state: 'confirmed' as const,
    };
    expect(
      nextLiveActivityDisplay(first, 'camera-1', [soap, listerine, confirmed], now + 4_000).ids,
    ).toEqual(['c1:confirmed']);
  });

  it('keeps the event on screen through repeated polls, then clears it once', () => {
    const first = nextLiveActivityDisplay(blank, 'camera-1', [shown('a', ago(1))], now);
    expect(nextLiveActivityDisplay(first, 'camera-1', [shown('a', ago(1))], now + 5_000)).toBe(
      first,
    );
    const cleared = nextLiveActivityDisplay(
      first,
      'camera-1',
      [shown('a', ago(1))],
      now + LIVE_ACTIVITY_DISPLAY_MS,
    );
    expect(cleared).toEqual({ ...first, ids: [], until: 0 });
    expect(nextLiveActivityDisplay(cleared, 'camera-1', [shown('a', ago(1))], now + 20_000)).toBe(
      cleared,
    );
  });

  it('starts over for another camera', () => {
    const first = nextLiveActivityDisplay(blank, 'camera-1', [shown('a', ago(1))], now);
    expect(nextLiveActivityDisplay(first, 'camera-2', [shown('a', ago(1))], now).ids).toEqual([
      'a',
    ]);
  });
});

describe('how often the live feed is read', () => {
  const feed = (state: 'watching' | 'paused' | 'not_processing'): CameraLiveActivity => ({
    organizationId: '00000000-0000-4000-8000-000000000001',
    observedAt: new Date(now).toISOString(),
    cameras: [
      { cameraId: '00000000-0000-4000-8000-000000000011', state, events: [] },
      { cameraId: '00000000-0000-4000-8000-000000000012', state: 'paused', events: [] },
    ],
  });

  it('reads every 3 s while the window has focus and a camera is watching, and 5 s otherwise', () => {
    expect(LIVE_ACTIVITY_WATCHING_POLL_MS).toBe(3_000);
    expect(LIVE_ACTIVITY_IDLE_POLL_MS).toBe(5_000);
    expect(liveActivityPollMs(feed('watching'), 1, true)).toBe(LIVE_ACTIVITY_WATCHING_POLL_MS);
    for (const state of ['paused', 'not_processing'] as const)
      expect(liveActivityPollMs(feed(state), 1, true)).toBe(LIVE_ACTIVITY_IDLE_POLL_MS);
    expect(liveActivityPollMs(undefined, 1, true)).toBe(LIVE_ACTIVITY_IDLE_POLL_MS);
  });

  it('keeps the old pace while the window is unfocused: Desktop reads on in the tray', () => {
    expect(liveActivityPollMs(feed('watching'), 1, false)).toBe(LIVE_ACTIVITY_IDLE_POLL_MS);
  });

  it('spaces the reads out per request batch, so a large site stays inside its request budget', () => {
    expect(liveActivityPollMs(feed('watching'), 2, true)).toBe(2 * LIVE_ACTIVITY_WATCHING_POLL_MS);
    expect(liveActivityPollMs(feed('watching'), 0, true)).toBe(LIVE_ACTIVITY_WATCHING_POLL_MS);
    expect(liveActivityPollMs(feed('watching'), 2, false)).toBe(2 * LIVE_ACTIVITY_IDLE_POLL_MS);
  });
});

describe('when the bell says the camera review changed', () => {
  const row = (id: string, kind: string, title = 'One camera change waiting') => ({
    id,
    kind,
    title,
    href: '/inventory/review',
    createdAt: ago(10),
    readAt: null,
  });

  it('changes when the review notice is new or reworded, and ignores every other row', () => {
    const before = reviewNoticeSignature([[row('n1', 'needs_review'), row('l1', 'low_stock')]]);
    expect(reviewNoticeSignature([[row('n1', 'needs_review'), row('l2', 'low_stock')]])).toBe(
      before,
    );
    expect(reviewNoticeSignature([[row('n2', 'needs_review')]])).not.toBe(before);
    expect(
      reviewNoticeSignature([[row('n1', 'needs_review', '2 camera changes waiting')]]),
    ).not.toBe(before);
    expect(reviewNoticeSignature([[]])).not.toBe(before);
  });

  it('reads nothing it does not recognise', () => {
    expect(reviewNoticeSignature([undefined, null, 'x', [null, 1, { kind: 'needs_review' }]])).toBe(
      reviewNoticeSignature([]),
    );
  });
});
