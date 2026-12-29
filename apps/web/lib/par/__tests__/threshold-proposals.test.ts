import { describe, it, expect, vi } from 'vitest';
import {
  acceptThresholdProposal,
  describeThresholdBasis,
  listPendingThresholdProposals,
  parseThresholdBasis,
  rejectThresholdProposal,
  ThresholdProposalError,
} from '../threshold-proposals';
import { DEFAULT_TUNE_CONFIG } from '../tuning-sweep';

// ── basis: two producers, two shapes ────────────────────────────────────────

describe('parseThresholdBasis', () => {
  it('reads the buy engine’s burn-rate × lead-time shape', () => {
    const basis = parseThresholdBasis({ burnRatePerDay: 2, leadDays: 3, source: 'engine v1' });
    expect(basis).toEqual({
      kind: 'burn-rate',
      burnRatePerDay: 2,
      leadDays: 3,
      source: 'engine v1',
    });
  });

  it('keeps a burn-rate basis whose rate the engine could not compute', () => {
    const basis = parseThresholdBasis({ burnRatePerDay: null, leadDays: 5, source: 'engine v1' });
    expect(basis).toEqual({
      kind: 'burn-rate',
      burnRatePerDay: null,
      leadDays: 5,
      source: 'engine v1',
    });
  });

  it('reads the self-tuning sweep’s observed-burn shape', () => {
    const basis = parseThresholdBasis({
      observedBurnPerDay: 4.25,
      sampleDays: 60,
      confidence: 'high',
      daysOfSupply: 14,
      source: 'self-tuning',
    });
    expect(basis).toEqual({
      kind: 'self-tuning',
      observedBurnPerDay: 4.25,
      sampleDays: 60,
      confidence: 'high',
      daysOfSupply: 14,
      source: 'self-tuning',
    });
  });

  it('says unknown rather than asserting a shape it does not have', () => {
    expect(parseThresholdBasis({ source: 'something new' })).toEqual({
      kind: 'unknown',
      source: 'something new',
    });
    expect(parseThresholdBasis(null)).toEqual({ kind: 'unknown', source: null });
    expect(parseThresholdBasis('not an object')).toEqual({ kind: 'unknown', source: null });
    // A half-written burn-rate basis is not a burn-rate basis.
    expect(parseThresholdBasis({ burnRatePerDay: 2 })).toEqual({ kind: 'unknown', source: null });
  });
});

describe('describeThresholdBasis', () => {
  it('says what the modal says for a burn-rate basis', () => {
    expect(
      describeThresholdBasis({
        kind: 'burn-rate',
        burnRatePerDay: 2,
        leadDays: 3,
        source: 'engine v1',
      }),
    ).toBe('Based on 2.00 units/day × 3-day lead time + 50% safety buffer');
  });

  it('says so when there was not enough usage history', () => {
    expect(
      describeThresholdBasis({
        kind: 'burn-rate',
        burnRatePerDay: null,
        leadDays: 5,
        source: 'engine v1',
      }),
    ).toBe('Based on 5-day lead time (not enough usage history for burn rate)');
  });

  it('names the window the self-tuning average was taken over, and says the move is partial', () => {
    expect(
      describeThresholdBasis({
        kind: 'self-tuning',
        observedBurnPerDay: 4.25,
        sampleDays: 60,
        confidence: 'high',
        daysOfSupply: 14,
        source: 'self-tuning',
      }),
    ).toBe(
      'About 4.25 used a day (the last 90 days’ usage averaged per day, all of it recorded in the last 60 days), so the target moves part of the way from where it is toward 14 days of supply at that rate (high confidence)',
    );
  });

  it('never reads a 90-day average against a 7-day sample', () => {
    // The sweep's own numbers: 45 used in 3 events over the last 7 days is
    // 45 / 90 = 0.5 a day, and a current target of 30 blends toward usage by
    // 7 / (7 + 14), landing on 23. "0.5 a day over 7 days, kept at 14 days of
    // supply" described neither the rate nor the 23.
    const reason = describeThresholdBasis({
      kind: 'self-tuning',
      observedBurnPerDay: 0.5,
      sampleDays: 7,
      confidence: 'low',
      daysOfSupply: 14,
      source: 'self-tuning',
    });
    expect(reason).toBe(
      'About 0.5 used a day (the last 90 days’ usage averaged per day, all of it recorded in the last 7 days), so the target moves part of the way from where it is toward 14 days of supply at that rate (low confidence)',
    );
    expect(reason).not.toMatch(/over 7 days|kept at/);
  });

  it('drops the recorded-in clause when the usage spans the whole window', () => {
    expect(
      describeThresholdBasis({
        kind: 'self-tuning',
        observedBurnPerDay: 2,
        sampleDays: DEFAULT_TUNE_CONFIG.windowDays,
        confidence: 'high',
        daysOfSupply: 14,
        source: 'self-tuning',
      }),
    ).toBe(
      'About 2 used a day (the last 90 days’ usage averaged per day), so the target moves part of the way from where it is toward 14 days of supply at that rate (high confidence)',
    );
  });

  it('admits it when no reason was recorded', () => {
    expect(describeThresholdBasis({ kind: 'unknown', source: null })).toBe(
      'No reason was recorded with this suggestion',
    );
  });
});

// ── the list read ───────────────────────────────────────────────────────────

interface ListCall {
  table: string;
  columns: string;
  /** Every filter in call order, tagged with its operator. */
  filters: [op: 'eq' | 'is', column: string, value: unknown][];
  limit: number | null;
}

function sbListing(rows: unknown[], error: { message: string } | null = null) {
  const call: ListCall = { table: '', columns: '', filters: [], limit: null };
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn((cols: string) => {
    call.columns = cols;
    return chain;
  });
  chain.eq = vi.fn((col: string, value: unknown) => {
    call.filters.push(['eq', col, value]);
    return chain;
  });
  chain.is = vi.fn((col: string, value: unknown) => {
    call.filters.push(['is', col, value]);
    return chain;
  });
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn((n: number) => {
    call.limit = n;
    return Promise.resolve({ data: rows, error });
  });
  const sb = {
    from: vi.fn((table: string) => {
      call.table = table;
      return chain;
    }),
  };
  return { sb, call };
}

const ROW = {
  id: 'p-1',
  inventory_item_id: 'i-1',
  suggested_value: 40,
  basis: { burnRatePerDay: 2, leadDays: 3, source: 'engine v1' },
  proposed_at: '2026-09-01T00:00:00.000Z',
  inventory_items: {
    display_name: 'Nitrile Gloves',
    reorder_point: 12,
    rooms: { name: 'Stock Room' },
  },
};

describe('listPendingThresholdProposals', () => {
  it('returns only this org’s pending proposals, shaped for a card', async () => {
    const { sb, call } = sbListing([ROW]);
    const rows = await listPendingThresholdProposals(sb as never, 'org-1');
    expect(call.table).toBe('reorder_threshold_proposals');
    expect(call.filters).toEqual([
      ['eq', 'organization_id', 'org-1'],
      ['eq', 'status', 'pending'],
      ['is', 'inventory_items.removed_at', null],
    ]);
    expect(rows).toEqual([
      {
        id: 'p-1',
        inventoryItemId: 'i-1',
        itemName: 'Nitrile Gloves',
        roomName: 'Stock Room',
        suggestedValue: 40,
        currentTarget: 12,
        basis: { kind: 'burn-rate', burnRatePerDay: 2, leadDays: 3, source: 'engine v1' },
        reason: 'Based on 2.00 units/day × 3-day lead time + 50% safety buffer',
        proposedAt: '2026-09-01T00:00:00.000Z',
      },
    ]);
  });

  it('narrows to one proposal by id, still org-, status- and removal-scoped', async () => {
    const { sb, call } = sbListing([ROW]);
    await listPendingThresholdProposals(sb as never, 'org-1', { proposalId: 'p-1' });
    expect(call.filters).toEqual([
      ['eq', 'organization_id', 'org-1'],
      ['eq', 'status', 'pending'],
      ['is', 'inventory_items.removed_at', null],
      ['eq', 'id', 'p-1'],
    ]);
  });

  it('leaves out a suggestion whose stock row was removed, as the Inventory tab does', async () => {
    // The tab builds its rows from live stock only, so a proposal on a removed
    // row never shows there. The embed is `!inner` so the removed_at filter
    // drops the proposal itself instead of nulling its item — which would
    // otherwise come back as a "—" card Argus could still stage and accept.
    const { sb, call } = sbListing([]);
    await listPendingThresholdProposals(sb as never, 'org-1', { proposalId: 'p-1' });
    expect(call.columns).toContain('inventory_items!inner(');
    expect(call.columns).toContain('removed_at');
    expect(call.filters).toContainEqual(['is', 'inventory_items.removed_at', null]);
  });

  it('caps the page and honours a smaller explicit limit', async () => {
    const { sb: a, call: capped } = sbListing([]);
    await listPendingThresholdProposals(a as never, 'org-1');
    expect(capped.limit).toBe(50);
    const { sb: b, call: smaller } = sbListing([]);
    await listPendingThresholdProposals(b as never, 'org-1', { limit: 5 });
    expect(smaller.limit).toBe(5);
  });

  it('survives an embed that arrives as an array and a missing room', async () => {
    const { sb } = sbListing([
      {
        ...ROW,
        inventory_items: [{ display_name: null, reorder_point: null, rooms: [] }],
      },
    ]);
    const rows = await listPendingThresholdProposals(sb as never, 'org-1');
    expect(rows[0]).toMatchObject({ itemName: '—', roomName: null, currentTarget: null });
  });

  it('throws the read error rather than returning an empty list', async () => {
    const { sb } = sbListing([], { message: 'boom' });
    await expect(listPendingThresholdProposals(sb as never, 'org-1')).rejects.toThrow('boom');
  });
});

// ── the two writes ──────────────────────────────────────────────────────────

function sbRpc(error: { message: string } | null = null) {
  const rpc = vi.fn().mockResolvedValue({ error });
  return { sb: { rpc } as never, rpc };
}

describe('acceptThresholdProposal', () => {
  it('calls confirm_reorder_threshold with the final value', async () => {
    const { sb, rpc } = sbRpc();
    await acceptThresholdProposal(sb, { proposalId: 'p-1', finalValue: 40 });
    expect(rpc).toHaveBeenCalledWith('confirm_reorder_threshold', {
      p_proposal: 'p-1',
      p_final: 40,
    });
  });

  it('throws the RPC’s own prefixed sentence so both callers can map it', async () => {
    const { sb } = sbRpc({ message: 'forbidden: capability' });
    await expect(
      acceptThresholdProposal(sb, { proposalId: 'p-1', finalValue: 40 }),
    ).rejects.toBeInstanceOf(ThresholdProposalError);
    const { sb: other } = sbRpc({ message: 'forbidden: proposal not in org or not pending' });
    await expect(
      acceptThresholdProposal(other, { proposalId: 'p-1', finalValue: 40 }),
    ).rejects.toThrow('forbidden: proposal not in org or not pending');
  });
});

describe('rejectThresholdProposal', () => {
  it('calls reject_reorder_threshold', async () => {
    const { sb, rpc } = sbRpc();
    await rejectThresholdProposal(sb, { proposalId: 'p-1' });
    expect(rpc).toHaveBeenCalledWith('reject_reorder_threshold', { p_proposal: 'p-1' });
  });

  it('throws the RPC’s own prefixed sentence', async () => {
    const { sb } = sbRpc({ message: 'forbidden: capability' });
    await expect(rejectThresholdProposal(sb, { proposalId: 'p-1' })).rejects.toThrow(
      'forbidden: capability',
    );
  });
});
