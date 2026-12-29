import { describe, expect, it } from 'vitest';
import {
  PLACEMENT_COPY,
  placementIssue,
  placementSince,
  sceneSince,
  type PlacementSummary,
} from '../placement-health';

function summary(over: Partial<PlacementSummary> = {}): PlacementSummary {
  return {
    cameraId: 'camera-1',
    monitoredSeconds: 0,
    windowsInsidePalm: 0,
    windowsRejected: 0,
    reachesSent: 0,
    sceneChecksMoved: 0,
    sceneChecksSteady: 0,
    ...over,
  };
}

describe('placementIssue', () => {
  it('says nothing without counters, which older Helpers never send', () => {
    expect(placementIssue(null)).toBeNull();
    expect(placementIssue(undefined)).toBeNull();
    expect(placementIssue(summary())).toBeNull();
  });

  it('flags a moved view only when moved checks outnumber steady ones', () => {
    expect(placementIssue(summary({ sceneChecksMoved: 0, sceneChecksSteady: 0 }))).toBeNull();
    expect(placementIssue(summary({ sceneChecksMoved: 1 }))).toBe('view_moved');
    expect(placementIssue(summary({ sceneChecksMoved: 2, sceneChecksSteady: 2 }))).toBeNull();
    expect(placementIssue(summary({ sceneChecksMoved: 3, sceneChecksSteady: 2 }))).toBe(
      'view_moved',
    );
  });

  it('flags hands that never count at exactly 4 hours, 20 rejected windows and no reach', () => {
    const base = { windowsInsidePalm: 30, windowsRejected: 20, reachesSent: 0 };
    expect(placementIssue(summary({ ...base, monitoredSeconds: 14_399 }))).toBeNull();
    expect(placementIssue(summary({ ...base, monitoredSeconds: 14_400 }))).toBe(
      'hands_not_counted',
    );
    expect(
      placementIssue(summary({ ...base, monitoredSeconds: 14_400, windowsRejected: 19 })),
    ).toBeNull();
    expect(
      placementIssue(summary({ ...base, monitoredSeconds: 14_400, reachesSent: 1 })),
    ).toBeNull();
  });

  it('flags a camera that saw no palm in a full watched day', () => {
    expect(placementIssue(summary({ monitoredSeconds: 86_399 }))).toBeNull();
    expect(placementIssue(summary({ monitoredSeconds: 86_400 }))).toBe('no_hands');
    expect(placementIssue(summary({ monitoredSeconds: 86_400, windowsInsidePalm: 1 }))).toBeNull();
  });

  it('puts a moved view first, then hands not counted, then no hands', () => {
    const everything = summary({
      monitoredSeconds: 90_000,
      windowsInsidePalm: 0,
      windowsRejected: 25,
      reachesSent: 0,
      sceneChecksMoved: 2,
    });
    expect(placementIssue(everything)).toBe('view_moved');
    expect(placementIssue({ ...everything, sceneChecksMoved: 0 })).toBe('hands_not_counted');
    expect(placementIssue({ ...everything, sceneChecksMoved: 0, windowsRejected: 0 })).toBe(
      'no_hands',
    );
  });

  it('looks back 7 days for counts and 2 hours for the view', () => {
    const now = new Date('2026-10-21T12:00:00Z');
    expect(placementSince(now).toISOString()).toBe('2026-10-14T12:00:00.000Z');
    expect(sceneSince(now).toISOString()).toBe('2026-10-21T10:00:00.000Z');
  });

  it('says who acts and where in every sentence', () => {
    for (const sentence of Object.values(PLACEMENT_COPY)) {
      expect(sentence).toMatch(/an owner or manager/i);
      expect(sentence).toContain('Camera settings → Manage → Edit watched area');
    }
  });
});
