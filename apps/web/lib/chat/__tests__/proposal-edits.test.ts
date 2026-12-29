import { describe, it, expect } from 'vitest';
import { applyProposalEdits, isEditable } from '../proposal-edits';
import type { WriteProposal } from '../types';

const adjust: Extract<WriteProposal, { tool: 'adjust-quantity' }> = {
  tool: 'adjust-quantity',
  itemId: '11111111-1111-4111-8111-111111111111',
  itemName: 'Nitrile Gloves',
  delta: -5,
  reason: 'used on shift',
};

const move: Extract<WriteProposal, { tool: 'move-stock' }> = {
  tool: 'move-stock',
  itemId: '22222222-2222-4222-8222-222222222222',
  itemName: 'Nitrile Gloves',
  fromRoomName: 'Pantry',
  toRoomId: '33333333-3333-4333-8333-333333333333',
  toRoomName: 'Storage',
  quantity: 12,
};

const add: Extract<WriteProposal, { tool: 'add-inventory' }> = {
  tool: 'add-inventory',
  roomId: '44444444-4444-4444-8444-444444444444',
  roomName: 'Pantry',
  items: [
    { name: 'Bandages', quantity: 50, unit: 'box' },
    { name: 'Gauze', quantity: 20, unit: 'pack' },
  ],
};

const checkIn: Extract<WriteProposal, { tool: 'action' }> = {
  tool: 'action',
  kind: 'receiving.check-in',
  display: {
    title: 'Check in Nitrile Gloves',
    rows: [{ label: 'Item', value: 'Nitrile Gloves' }],
    consequence: 'Lands in the Receiving room to be placed.',
  },
  payload: { inventoryItemId: '55555555-5555-4555-8555-555555555555', quantity: 5 },
  numbers: [{ key: 'quantity', label: 'Quantity received', value: 5, min: 1 }],
};

describe('isEditable', () => {
  it('covers the three proposals with a number a user might get wrong', () => {
    expect(isEditable(adjust)).toBe(true);
    expect(isEditable(move)).toBe(true);
    expect(isEditable(add)).toBe(true);
  });

  it('covers an action envelope exactly when it declares a number', () => {
    expect(isEditable(checkIn)).toBe(true);
    expect(isEditable({ ...checkIn, numbers: [] })).toBe(false);
    expect(
      isEditable({
        tool: 'action',
        kind: 'team.invite',
        display: { title: 'Invite a@b.co', rows: [] },
        payload: { email: 'a@b.co', role: 'staff' },
      }),
    ).toBe(false);
  });

  it('leaves everything else alone', () => {
    expect(
      isEditable({ tool: 'snooze-rec', recId: 'r', humanLabel: 'x', until: '2026-12-01' }),
    ).toBe(false);
    expect(isEditable({ tool: 'set-optimization-mode', newMode: 'cheapest' })).toBe(false);
  });
});

describe('applyProposalEdits — action', () => {
  it('applies a declared number onto both the payload field and the card number', () => {
    const r = applyProposalEdits(checkIn, { tool: 'action', numbers: { quantity: 8 } });
    expect(r.ok && r.proposal).toMatchObject({
      payload: { inventoryItemId: '55555555-5555-4555-8555-555555555555', quantity: 8 },
      numbers: [{ key: 'quantity', label: 'Quantity received', value: 8, min: 1 }],
    });
    expect(r.ok && r.changed).toBe(true);
  });

  // The envelope's payload is opaque to clients; the only fields that may
  // change are the ones the card declared. An undeclared key would retarget
  // the action from the wire.
  it('rejects a key the card did not declare', () => {
    const r = applyProposalEdits(checkIn, {
      tool: 'action',
      numbers: { inventoryItemId: 1 },
    });
    expect(r.ok).toBe(false);
    expect(applyProposalEdits(checkIn, { tool: 'action', numbers: {} }).ok).toBe(false);
  });

  it('rejects a non-integer and a value below the declared minimum, naming the field', () => {
    const fraction = applyProposalEdits(checkIn, { tool: 'action', numbers: { quantity: 2.5 } });
    expect(fraction.ok).toBe(false);
    expect(!fraction.ok && fraction.reason).toContain('Quantity received');
    const zero = applyProposalEdits(checkIn, { tool: 'action', numbers: { quantity: 0 } });
    expect(zero.ok).toBe(false);
    expect(!zero.ok && zero.reason).toContain('at least 1');
  });

  it('reports no change when the number matches what was staged', () => {
    const r = applyProposalEdits(checkIn, { tool: 'action', numbers: { quantity: 5 } });
    expect(r.ok && r.changed).toBe(false);
  });

  it('refuses an edit authored against a bespoke tool', () => {
    expect(applyProposalEdits(checkIn, { tool: 'move-stock', quantity: 3 }).ok).toBe(false);
  });
});

describe('applyProposalEdits — no edit', () => {
  it('passes the proposal through untouched and reports no change', () => {
    const r = applyProposalEdits(adjust, undefined);
    expect(r.ok && r.proposal).toEqual(adjust);
    expect(r.ok && r.changed).toBe(false);
  });

  it('reports no change when the edit matches what was staged', () => {
    const r = applyProposalEdits(move, { tool: 'move-stock', quantity: 12 });
    expect(r.ok && r.changed).toBe(false);
  });
});

describe('applyProposalEdits — adjust-quantity', () => {
  it('applies a corrected delta', () => {
    const r = applyProposalEdits(adjust, { tool: 'adjust-quantity', delta: -8 });
    expect(r.ok && r.proposal).toMatchObject({ delta: -8, reason: 'used on shift' });
    expect(r.ok && r.changed).toBe(true);
  });

  it('rejects a fractional delta — the ledger stores whole units', () => {
    expect(applyProposalEdits(adjust, { tool: 'adjust-quantity', delta: 2.5 }).ok).toBe(false);
  });

  it('rejects a zero delta, which would write a no-op ledger row', () => {
    expect(applyProposalEdits(adjust, { tool: 'adjust-quantity', delta: 0 }).ok).toBe(false);
  });
});

describe('applyProposalEdits — move-stock', () => {
  it('applies a corrected quantity', () => {
    const r = applyProposalEdits(move, { tool: 'move-stock', quantity: 6 });
    expect(r.ok && r.proposal).toMatchObject({ quantity: 6, toRoomName: 'Storage' });
    expect(r.ok && r.changed).toBe(true);
  });

  it('rejects a non-positive move', () => {
    expect(applyProposalEdits(move, { tool: 'move-stock', quantity: 0 }).ok).toBe(false);
    expect(applyProposalEdits(move, { tool: 'move-stock', quantity: -3 }).ok).toBe(false);
  });

  it('rejects a fractional move', () => {
    expect(applyProposalEdits(move, { tool: 'move-stock', quantity: 1.5 }).ok).toBe(false);
  });
});

describe('applyProposalEdits — add-inventory', () => {
  it('applies corrected per-item quantities', () => {
    const r = applyProposalEdits(add, { tool: 'add-inventory', quantities: [48, 20] });
    expect(r.ok && r.proposal).toMatchObject({
      items: [
        { name: 'Bandages', quantity: 48, unit: 'box' },
        { name: 'Gauze', quantity: 20, unit: 'pack' },
      ],
    });
    expect(r.ok && r.changed).toBe(true);
  });

  // A mismatched length means the client is describing a different list than the
  // one that was staged — applying it positionally would silently mis-assign.
  it('rejects a quantity list that does not line up with the staged items', () => {
    expect(applyProposalEdits(add, { tool: 'add-inventory', quantities: [48] }).ok).toBe(false);
    expect(applyProposalEdits(add, { tool: 'add-inventory', quantities: [1, 2, 3] }).ok).toBe(
      false,
    );
  });

  it('rejects a negative or fractional quantity', () => {
    expect(applyProposalEdits(add, { tool: 'add-inventory', quantities: [-1, 20] }).ok).toBe(false);
    expect(applyProposalEdits(add, { tool: 'add-inventory', quantities: [1.5, 20] }).ok).toBe(
      false,
    );
  });

  it('allows zero — stocking a line at nothing is a legitimate correction', () => {
    expect(applyProposalEdits(add, { tool: 'add-inventory', quantities: [0, 20] }).ok).toBe(true);
  });
});

describe('applyProposalEdits — mismatched tool', () => {
  // The edit names the tool it was authored against. If it disagrees with the
  // staged proposal the client is out of sync, and applying it would edit the
  // wrong action.
  it('refuses an edit aimed at a different tool', () => {
    expect(applyProposalEdits(move, { tool: 'adjust-quantity', delta: 3 }).ok).toBe(false);
    expect(applyProposalEdits(adjust, { tool: 'move-stock', quantity: 3 }).ok).toBe(false);
  });

  it('refuses to edit a proposal that has no editable number', () => {
    const snooze: WriteProposal = {
      tool: 'snooze-rec',
      recId: 'r',
      humanLabel: 'x',
      until: '2026-12-01T00:00:00Z',
    };
    expect(applyProposalEdits(snooze, { tool: 'adjust-quantity', delta: 1 }).ok).toBe(false);
  });
});

describe('applyProposalEdits — immutability', () => {
  it('never mutates the staged proposal', () => {
    const before = structuredClone(add);
    applyProposalEdits(add, { tool: 'add-inventory', quantities: [1, 2] });
    expect(add).toEqual(before);
    const beforeAction = structuredClone(checkIn);
    applyProposalEdits(checkIn, { tool: 'action', numbers: { quantity: 9 } });
    expect(checkIn).toEqual(beforeAction);
  });
});
