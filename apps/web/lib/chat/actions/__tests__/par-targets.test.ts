import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type * as SeedParsLoad from '@/lib/par/seed-pars-load';
import type * as VolumeCommand from '@/lib/par/volume-command';
import { planParSeeding } from '@/lib/par/seed-pars';
import { recordUsageVolume, seedRecommendedTargets } from '../par-targets';
import type { ActionContext } from '../index';

// Only the two IO seams are faked. The facility-config resolution
// (loadFacilityParConfig) stays real so the card's question is the one the
// coefficient library actually carries for the org's type.
vi.mock('@/lib/par/seed-pars-load', async (importOriginal) => ({
  ...(await importOriginal<typeof SeedParsLoad>()),
  seedRecommendedPars: vi.fn(),
}));
vi.mock('@/lib/par/volume-command', async (importOriginal) => ({
  ...(await importOriginal<typeof VolumeCommand>()),
  recordUsageVolume: vi.fn(),
}));

import { seedRecommendedPars } from '@/lib/par/seed-pars-load';
import {
  recordUsageVolume as recordVolumeCommand,
  VolumeCommandError,
} from '@/lib/par/volume-command';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

/** A context whose organizations read answers with the given facility type. */
interface FakeOrg {
  vertical: string | null;
  vertical_subtype: string | null;
  /** What loadCurrentVolume reads — the stored DAILY rate, not what was typed. */
  daily_volume?: number | null;
  operation_unit?: string | null;
}

function ctxFor(org: FakeOrg | null) {
  const from = vi.fn(() => {
    const chain: Record<string, unknown> = {
      maybeSingle: () => Promise.resolve({ data: org, error: null }),
    };
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    return chain;
  });
  const ctx: ActionContext = {
    sb: { from } as unknown as SupabaseClient<Database>,
    session,
    origin: 'http://test',
  };
  return ctx;
}

const NURSING = ctxFor({ vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' });

function summary(over: Partial<SeedParsLoad.ParSeedSummary> = {}): SeedParsLoad.ParSeedSummary {
  return {
    needsVolume: false,
    activityPrompt: 'How many residents do you care for?',
    applied: 0,
    planned: 12,
    skippedOperatorRows: 3,
    unmatchedLines: [],
    unmatchedItems: 4,
    lines: [],
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('seed-recommended-targets', () => {
  it('is admin-only, like the route that refuses staff', () => {
    expect(seedRecommendedTargets.tool.adminOnly).toBe(true);
    expect(seedRecommendedTargets.tool.capability).toBeUndefined();
    expect(seedRecommendedTargets.tool.name).toBe('seed-recommended-targets');
    expect(seedRecommendedTargets.kind).toBe('par.seed-recommended');
  });

  it('tells the model it re-sizes earlier recommended targets, because the engine does', () => {
    // The seeder plans a new number for a row an earlier recommendation sized…
    const plan = planParSeeding({
      lines: [{ itemKey: 'gloves', itemName: 'Exam gloves', facilityPar: 500, packSize: 100 }],
      items: [
        {
          id: 'row-1',
          displayName: 'Nitrile Exam Gloves',
          canonicalItemId: 'c-gloves',
          roomId: 'room-1',
          quantityOnHand: 0,
          reorderPoint: 400,
          reorderPointSource: 'recommended',
        },
      ],
    });
    expect(plan.writes).toEqual([{ itemRowId: 'row-1', reorderPoint: 500 }]);
    // …so the tool may not promise the model it only fills items with none.
    const { description } = seedRecommendedTargets.tool;
    expect(description).toMatch(/re-siz\w+ [^.]*earlier recommendation/i);
    expect(description).not.toMatch(/every stocked item that has none/i);
  });

  it('stages the dry run’s real counts and writes nothing', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(summary());
    const result = await seedRecommendedTargets.build(NURSING, {});
    expect(seedRecommendedPars).toHaveBeenCalledWith(NURSING.sb, 'org-1', { dryRun: true });
    expect(result).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.seed-recommended',
        display: {
          title: 'Set recommended targets on 12 items',
          rows: [
            { label: 'Items being sized', value: '12' },
            { label: 'Targets a person set', value: '3' },
            { label: 'Items with no recommendation', value: '4' },
          ],
          consequence:
            'Items that show as untracked start being measured, so some will read as low right away. A target a person set is never touched; an earlier recommended one is re-sized.',
        },
        payload: {},
      },
    });
  });

  it('drops the informational rows that are zero', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(
      summary({ planned: 1, skippedOperatorRows: 0, unmatchedItems: 0 }),
    );
    const result = await seedRecommendedTargets.build(NURSING, {});
    expect(
      result.kind === 'write' && result.proposal.tool === 'action' && result.proposal.display,
    ).toMatchObject({
      title: 'Set recommended targets on 1 item',
      rows: [{ label: 'Items being sized', value: '1' }],
    });
  });

  it('asks for the volume in the facility’s own words instead of staging a doomed card', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(
      summary({ needsVolume: true, planned: 0, skippedOperatorRows: 0, unmatchedItems: 0 }),
    );
    await expect(seedRecommendedTargets.build(NURSING, {})).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'How many residents do you care for? Tell me that number first — recommended targets are sized from it.',
    });
  });

  it('refuses when the plan would write nothing', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(summary({ planned: 0 }));
    await expect(seedRecommendedTargets.build(NURSING, {})).rejects.toMatchObject({
      category: 'invalid input',
      // An earlier recommended target would be re-sized, so only a person's
      // target can leave the plan empty — the same words the confirm uses.
      detail:
        'Nothing to set — every stocked item already has a target a person set, or none matched the recommendation library.',
    });
  });

  it('reports the count the real run applied, not the count the card promised', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(
      summary({ applied: 11, planned: 12, skippedOperatorRows: 3 }),
    );
    await expect(seedRecommendedTargets.confirm(NURSING, {})).resolves.toBe(
      '✓ Set recommended targets on 11 items — 3 already had a target a person set.',
    );
    // The confirm run is the real one: no dryRun option.
    expect(seedRecommendedPars).toHaveBeenCalledWith(NURSING.sb, 'org-1');
  });

  it('says plainly when the run turned out to have nothing to write', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(
      summary({ applied: 0, planned: 0, skippedOperatorRows: 0 }),
    );
    await expect(seedRecommendedTargets.confirm(NURSING, {})).resolves.toBe(
      '✓ Nothing to set — every stocked item already has a target a person set, or none matched the recommendation library.',
    );
  });

  it('refuses at confirm when the volume went away after the card was staged', async () => {
    vi.mocked(seedRecommendedPars).mockResolvedValue(summary({ needsVolume: true, planned: 0 }));
    await expect(seedRecommendedTargets.confirm(NURSING, {})).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'How many residents do you care for? Tell me that number first — recommended targets are sized from it.',
    });
  });

  it('relays the RPC’s own refusal sentence rather than a bare category', async () => {
    vi.mocked(seedRecommendedPars).mockRejectedValue(
      new Error('forbidden: you cannot change targets'),
    );
    await expect(seedRecommendedTargets.confirm(NURSING, {})).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'you cannot change targets',
    });
  });
});

describe('record-usage-volume', () => {
  it('is admin-only, like the route that refuses staff, and has no billing gate', () => {
    expect(recordUsageVolume.tool.adminOnly).toBe(true);
    expect(recordUsageVolume.tool.capability).toBeUndefined();
    expect(recordUsageVolume.tool.name).toBe('record-usage-volume');
    expect(recordUsageVolume.kind).toBe('par.record-volume');
  });

  it('stages the operator’s own number as the one editable field, beside the facility’s question', async () => {
    const result = await recordUsageVolume.build(NURSING, {
      value: 1200,
      noun: 'Meals',
      period: 'month',
    });
    expect(result).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.record-volume',
        display: {
          title: 'Record meals per month',
          rows: [
            { label: 'Counting', value: 'meals per month' },
            { label: 'Facility question', value: 'How many residents do you care for?' },
          ],
          consequence:
            'Replaces the volume on file and is what recommended targets are sized from. Recording it does not change any target on its own.',
        },
        // The raw value the operator gave, NOT the derived daily rate: the
        // period divisor would make their own number look rewritten.
        payload: { value: 1200, noun: 'meals', period: 'month' },
        numbers: [{ key: 'value', label: 'How many meals', value: 1200, min: 1 }],
      },
    });
    expect(recordVolumeCommand).not.toHaveBeenCalled();
  });

  // The stored number is always the daily rate, but the stored unit keeps the
  // period it was given in: normalizeVolume writes "meals per month" beside 40
  // for 1200 a month, the facility defaults carry "patients per day", and only a
  // standing count is a bare noun. Fixtures are those real shapes.
  it.each([
    ['a monthly answer', 40, 'meals per month', '40 meals a day'],
    ['a facility default that names its period', 250, 'patients per day', '250 patients a day'],
    ['a weekly answer, rounded', 90 / 7, 'residents per week', '12.9 residents a day'],
    ['a standing count', 90, 'residents', '90 residents'],
    ['a rate stored without a unit', 40, null, '40 a day'],
  ])(
    'shows the volume it would overwrite for %s, never repeating a period',
    async (_case, dailyVolume, unit, shown) => {
      const ctx = ctxFor({
        vertical: 'nursing_home',
        vertical_subtype: 'Nursing home / LTC',
        daily_volume: dailyVolume,
        operation_unit: unit,
      });

      const result = await recordUsageVolume.build(ctx, {
        value: 90,
        noun: 'meals',
        period: 'day',
      });

      expect(
        result.kind === 'write' &&
          result.proposal.tool === 'action' &&
          result.proposal.display.rows,
      ).toContainEqual({ label: 'Currently on file', value: shown });
    },
  );

  it('leaves the row out when the facility has never recorded one', async () => {
    const result = await recordUsageVolume.build(NURSING, {
      value: 90,
      noun: 'residents',
      period: 'standing',
    });

    const rows =
      result.kind === 'write' && result.proposal.tool === 'action'
        ? result.proposal.display.rows
        : [];
    expect(rows.map((r) => r.label)).not.toContain('Currently on file');
  });

  it('reads a standing count as a level on hand', async () => {
    const result = await recordUsageVolume.build(NURSING, {
      value: 90,
      noun: 'residents',
      period: 'standing',
    });
    expect(
      result.kind === 'write' && result.proposal.tool === 'action' && result.proposal.display,
    ).toMatchObject({
      title: 'Record residents on hand',
      rows: [
        { label: 'Counting', value: 'residents on hand' },
        { label: 'Facility question', value: 'How many residents do you care for?' },
      ],
    });
  });

  it('asks the generic question when the facility type is not one we know', async () => {
    const ctx = ctxFor({ vertical: 'food_bank', vertical_subtype: null });
    const result = await recordUsageVolume.build(ctx, {
      value: 40,
      noun: 'households',
      period: 'day',
    });
    expect(
      result.kind === 'write' && result.proposal.tool === 'action' && result.proposal.display.rows,
    ).toContainEqual({
      label: 'Facility question',
      value: 'How many people do you serve on a typical day?',
    });
  });

  it('refuses when the workspace row is not visible', async () => {
    await expect(
      recordUsageVolume.build(ctxFor(null), { value: 40, noun: 'residents', period: 'day' }),
    ).rejects.toMatchObject({ category: 'not found', detail: 'Organization not found' });
    expect(recordVolumeCommand).not.toHaveBeenCalled();
  });

  it('stores through the shared command and names the rate that was stored', async () => {
    vi.mocked(recordVolumeCommand).mockResolvedValue({
      dailyVolume: 40,
      operationUnit: 'meals per month',
    });
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 1200, noun: 'meals', period: 'month' }),
    ).resolves.toBe('✓ Recorded 1200 meals per month — targets are sized from about 40 a day.');
    expect(recordVolumeCommand).toHaveBeenCalledWith(NURSING.sb, 'org-1', {
      value: 1200,
      noun: 'meals',
      period: 'month',
    });
  });

  it('names one number when the operator’s own unit already is the daily rate', async () => {
    vi.mocked(recordVolumeCommand).mockResolvedValue({
      dailyVolume: 90,
      operationUnit: 'residents',
    });
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 90, noun: 'residents', period: 'standing' }),
    ).resolves.toBe('✓ Recorded 90 residents.');
  });

  it('carries an edited number through to the write and the receipt', async () => {
    vi.mocked(recordVolumeCommand).mockResolvedValue({
      dailyVolume: 4,
      operationUnit: 'meals per week',
    });
    // What the confirm route hands back after applyProposalEdits merged the edit.
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 28, noun: 'meals', period: 'week' }),
    ).resolves.toBe('✓ Recorded 28 meals per week — targets are sized from about 4 a day.');
    expect(recordVolumeCommand).toHaveBeenCalledWith(
      NURSING.sb,
      'org-1',
      expect.objectContaining({ value: 28 }),
    );
  });

  it('rounds a fractional daily rate for display rather than printing it raw', async () => {
    vi.mocked(recordVolumeCommand).mockResolvedValue({
      dailyVolume: 100 / 7,
      operationUnit: 'covers per week',
    });
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 100, noun: 'covers', period: 'week' }),
    ).resolves.toBe('✓ Recorded 100 covers per week — targets are sized from about 14.3 a day.');
  });

  it('relays the command’s own refusal when the workspace vanished mid-confirm', async () => {
    vi.mocked(recordVolumeCommand).mockRejectedValue(
      new VolumeCommandError('Organization not found', 404),
    );
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 90, noun: 'residents', period: 'day' }),
    ).rejects.toMatchObject({ category: 'not found', detail: 'Organization not found' });
  });

  it('relays a prefixed engine refusal as its own sentence', async () => {
    vi.mocked(recordVolumeCommand).mockRejectedValue(new Error('invalid: volume is out of range'));
    await expect(
      recordUsageVolume.confirm(NURSING, { value: 90, noun: 'residents', period: 'day' }),
    ).rejects.toMatchObject({ category: 'invalid input', detail: 'volume is out of range' });
  });

  it('keeps the editable value a whole number on both schemas, so an edit cannot slip a decimal past', () => {
    expect(
      recordUsageVolume.tool.inputSchema.safeParse({
        value: 2.5,
        noun: 'residents',
        period: 'day',
      }).success,
    ).toBe(false);
    expect(
      recordUsageVolume.payloadSchema.safeParse({
        value: 2.5,
        noun: 'residents',
        period: 'day',
      }).success,
    ).toBe(false);
    expect(
      recordUsageVolume.payloadSchema.safeParse({
        value: 0,
        noun: 'residents',
        period: 'day',
      }).success,
    ).toBe(false);
    expect(
      recordUsageVolume.payloadSchema.safeParse({
        value: 90,
        noun: 'residents',
        period: 'day',
      }).success,
    ).toBe(true);
  });

  it('takes only the operator’s own unit — the legacy pre-normalized shape is not a model input', () => {
    expect(recordUsageVolume.tool.inputSchema.safeParse({ dailyVolume: 90 }).success).toBe(false);
  });
});
