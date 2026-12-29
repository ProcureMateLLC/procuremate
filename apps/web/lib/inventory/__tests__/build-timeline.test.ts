import { describe, it, expect } from 'vitest';
import { buildItemTimeline, type BuildItemTimelineArgs } from '../build-timeline';

const base: BuildItemTimelineArgs = {
  onHand: 0,
  changes: [],
  lifecycle: [],
  variances: [],
};

describe('buildItemTimeline', () => {
  it('reconstructs running before/after from the on-hand anchor, newest-first', () => {
    const events = buildItemTimeline({
      ...base,
      onHand: 20,
      changes: [
        {
          id: 'c2',
          createdAt: '2026-06-30T10:00:00Z',
          delta: 5,
          source: 'vendor_delivery',
          actorName: 'Maria',
          roomName: 'Pantry',
          note: null,
          transferId: null,
          undoOfChangeId: null,
        },
        {
          id: 'c1',
          createdAt: '2026-06-29T10:00:00Z',
          delta: -3,
          source: 'kitchen_use',
          actorName: 'Sam',
          roomName: 'Pantry',
          note: null,
          transferId: null,
          undoOfChangeId: null,
        },
      ],
    });
    expect(events.map((e) => [e.id, e.delta, e.before, e.after])).toEqual([
      ['c2', 5, 15, 20],
      ['c1', -3, 18, 15],
    ]);
  });

  it('classifies event types from source + delta', () => {
    const mk = (source: string, delta: number, transferId: string | null = null) =>
      buildItemTimeline({
        ...base,
        onHand: 100,
        changes: [
          {
            id: 'x',
            createdAt: '2026-06-30T10:00:00Z',
            delta,
            source,
            actorName: null,
            roomName: null,
            note: null,
            transferId,
            undoOfChangeId: null,
          },
        ],
      })[0]!.type;

    expect(mk('vendor_delivery', 12)).toBe('received');
    expect(mk('purchased', 5)).toBe('received');
    expect(mk('kitchen_use', -4)).toBe('consumed');
    expect(mk('waste', -2)).toBe('waste');
    expect(mk('sample', -1)).toBe('sample');
    expect(mk('manual', -3)).toBe('adjusted');
    expect(mk('manual', 3)).toBe('adjusted');
    expect(mk('transfer', 6, 't1')).toBe('transfer_in');
    expect(mk('transfer', -6, 't1')).toBe('transfer_out');
  });

  it('reads an attributed room-QR pull as consumed, not a flagged manual write-down', () => {
    const [event] = buildItemTimeline({
      ...base,
      onHand: 42,
      changes: [
        {
          id: 'qr',
          createdAt: '2026-07-17T10:00:00Z',
          delta: -1,
          source: 'manual',
          actorName: null,
          roomName: 'Break Room',
          note: JSON.stringify({ kind: 'room_qr', action: 'consume', submitter: 'Vlad' }),
          transferId: null,
          undoOfChangeId: null,
        },
      ],
    });
    // Same shape a mystery manual write-down has (source manual, delta < 0) — but
    // attributed, so it must read as consumption and never flag as shrinkage.
    expect(event!.type).toBe('consumed');
    expect(event!.flagged).toBe(false);
  });

  it('flags waste, negative manual adjustments, and variances', () => {
    const events = buildItemTimeline({
      ...base,
      onHand: 50,
      changes: [
        {
          id: 'w',
          createdAt: '2026-06-30T12:00:00Z',
          delta: -5,
          source: 'waste',
          actorName: 'Sam',
          roomName: 'Pantry',
          note: 'expired',
          transferId: null,
          undoOfChangeId: null,
        },
        {
          id: 'm',
          createdAt: '2026-06-30T11:00:00Z',
          delta: -2,
          source: 'manual',
          actorName: 'Sam',
          roomName: 'Pantry',
          note: null,
          transferId: null,
          undoOfChangeId: null,
        },
        {
          id: 'r',
          createdAt: '2026-06-30T10:00:00Z',
          delta: 9,
          source: 'vendor_delivery',
          actorName: 'Maria',
          roomName: 'Pantry',
          note: null,
          transferId: null,
          undoOfChangeId: null,
        },
      ],
    });
    const flagged = Object.fromEntries(events.map((e) => [e.id, e.flagged]));
    expect(flagged).toEqual({ w: true, m: true, r: false });
  });

  it('merges lifecycle events as quiet zero-delta status rows', () => {
    const events = buildItemTimeline({
      ...base,
      onHand: 10,
      lifecycle: [
        { id: 'l1', at: '2026-06-30T09:00:00Z', note: 'Approved by Casey', actorName: 'Casey' },
      ],
    });
    expect(events[0]).toMatchObject({
      id: 'l1',
      type: 'lifecycle',
      delta: 0,
      before: 0,
      after: 0,
      note: 'Approved by Casey',
      actorName: 'Casey',
      flagged: false,
    });
  });

  it('merges variances as flagged zero-delta rows and sorts everything newest-first', () => {
    const events = buildItemTimeline({
      ...base,
      onHand: 10,
      changes: [
        {
          id: 'c',
          createdAt: '2026-06-30T08:00:00Z',
          delta: 7,
          source: 'vendor_delivery',
          actorName: 'Maria',
          roomName: 'Pantry',
          note: null,
          transferId: null,
          undoOfChangeId: null,
        },
      ],
      variances: [
        {
          id: 'v',
          at: '2026-06-30T08:00:05Z',
          expected: 10,
          observed: 7,
          note: 'Receiving variance',
        },
      ],
    });
    expect(events.map((e) => e.id)).toEqual(['v', 'c']);
    expect(events[0]).toMatchObject({ type: 'variance', delta: 0, flagged: true });
  });

  describe('undoable', () => {
    const base = {
      createdAt: '2026-09-01T10:00:00.000Z',
      delta: -2,
      source: 'manual',
      actorName: 'Alex',
      roomName: 'Supply',
      note: null,
      transferId: null,
      undoOfChangeId: null,
    };

    it('marks a plain count change undoable and everything else not', () => {
      const events = buildItemTimeline({
        changes: [
          { ...base, id: 'plain' },
          { ...base, id: 'leg', transferId: 'transfer-1' },
          { ...base, id: 'correction', source: 'correction', undoOfChangeId: 'plain-older' },
          { ...base, id: 'already-undone', createdAt: '2026-09-01T09:00:00.000Z' },
          {
            ...base,
            id: 'its-correction',
            source: 'correction',
            delta: 2,
            undoOfChangeId: 'already-undone',
          },
        ],
        lifecycle: [
          { id: 'rec:approved', at: '2026-09-01T08:00:00.000Z', note: 'Approved', actorName: null },
        ],
        variances: [],
        onHand: 10,
      });
      const undoable = Object.fromEntries(events.map((e) => [e.id, e.undoable]));
      expect(undoable).toEqual({
        plain: true,
        leg: false,
        correction: false,
        'already-undone': false,
        'its-correction': false,
        'rec:approved': false,
      });
    });

    it('withholds undo on an addition the item can no longer give back', () => {
      const change = { ...base, id: 'added', delta: 12, source: 'vendor_delivery' };
      const undoableAt = (onHand: number) =>
        buildItemTimeline({ changes: [change], lifecycle: [], variances: [], onHand })[0]!.undoable;

      // The RPC refuses with `conflict: removal exceeds quantity on hand`, so
      // offering the button here would only ever error.
      expect(undoableAt(3)).toBe(false);
      expect(undoableAt(12)).toBe(true);
    });

    it('withholds undo on a zero-delta merge marker', () => {
      // Reversing it asks apply_inventory_change for a zero change, which the
      // RPC refuses every time — there is no count to give back.
      const marker = { ...base, id: 'merged', delta: 0, note: 'Merged duplicate SKU (+4)' };
      const [event] = buildItemTimeline({
        changes: [marker],
        lifecycle: [],
        variances: [],
        onHand: 32,
      });

      expect(event?.undoable).toBe(false);
    });
  });
});

describe('automatic camera changes (PM-497)', () => {
  const change = {
    id: 'auto',
    createdAt: '2026-10-22T20:31:00Z',
    delta: -1,
    source: 'camera',
    actorName: null,
    roomName: 'Pantry',
    note: null,
    transferId: null,
    undoOfChangeId: null,
  };

  it('carries the camera that made the change onto its event', () => {
    const [event] = buildItemTimeline({
      ...base,
      onHand: 3,
      changes: [{ ...change, automatic: { camera: 'Pantry' } }],
    });
    expect(event?.automatic).toEqual({ camera: 'Pantry' });
  });

  it('adds nothing to a change a person made or approved', () => {
    const [event] = buildItemTimeline({ ...base, onHand: 3, changes: [change] });
    expect(event).not.toHaveProperty('automatic');
  });
});
