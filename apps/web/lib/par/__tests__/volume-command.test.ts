import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import {
  loadCurrentVolume,
  loadFacilityParConfig,
  recordUsageVolume,
  VolumeCommandError,
} from '../volume-command';

const ORG = 'org-1';

const serviceUpdate = vi.fn();
const serviceEq = vi.fn<(column: string, value: unknown) => Promise<{ error: unknown }>>();

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => {
        serviceUpdate(table, patch);
        return { eq: serviceEq };
      },
    }),
  }),
}));

interface OrgRow {
  vertical: string | null;
  vertical_subtype: string | null;
  daily_volume?: number | string | null;
  operation_unit?: string | null;
}

/** The RLS-scoped organizations read, recording the columns and filters used. */
function stubSb(org: OrgRow | null, readError?: string) {
  const tables: string[] = [];
  const selected: string[] = [];
  const filters: [string, unknown][] = [];
  const from = vi.fn((table: string) => {
    tables.push(table);
    const chain: Record<string, unknown> = {
      maybeSingle: () =>
        Promise.resolve(
          readError ? { data: null, error: { message: readError } } : { data: org, error: null },
        ),
    };
    chain.select = vi.fn((columns: string) => {
      selected.push(columns);
      return chain;
    });
    chain.eq = vi.fn((column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    });
    return chain;
  });
  return { sb: { from } as unknown as SupabaseClient<Database>, tables, selected, filters };
}

beforeEach(() => {
  serviceUpdate.mockReset();
  serviceEq.mockReset();
  serviceEq.mockResolvedValue({ error: null });
});

describe('loadFacilityParConfig', () => {
  it('resolves the org’s config from the subtype label it stored at onboarding', async () => {
    const { sb, tables, selected, filters } = stubSb({
      vertical: 'nursing_home',
      vertical_subtype: 'Nursing home / LTC',
    });
    const config = await loadFacilityParConfig(sb, ORG);
    expect(config.facilityTypeId).toBe('nursing_home_ltc');
    expect(config.activityPrompt).toBe('How many residents do you care for?');
    expect(config.activityUnit).toBe('residents');
    // Read under the caller's RLS client, scoped to the org it was handed.
    expect(tables).toEqual(['organizations']);
    expect(selected).toEqual(['vertical, vertical_subtype']);
    expect(filters).toEqual([['id', ORG]]);
  });

  it('falls back to the generic config when the subtype is not one we know', async () => {
    const { sb } = stubSb({ vertical: 'food_bank', vertical_subtype: null });
    const config = await loadFacilityParConfig(sb, ORG);
    expect(config.facilityTypeId).toBe('other');
    expect(config.activityUnit).toBe('people served per day');
  });

  it('refuses with a 404 when the org row is not visible to the caller', async () => {
    const { sb } = stubSb(null);
    await expect(loadFacilityParConfig(sb, ORG)).rejects.toMatchObject({
      name: 'VolumeCommandError',
      message: 'Organization not found',
      status: 404,
    });
  });

  it('surfaces a read failure rather than guessing a facility type', async () => {
    const { sb } = stubSb(null, 'boom');
    await expect(loadFacilityParConfig(sb, ORG)).rejects.toThrow('boom');
  });
});

describe('recordUsageVolume', () => {
  it('reduces the operator’s own unit to a daily rate and keeps their phrasing', async () => {
    const { sb } = stubSb({ vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' });
    const normalized = await recordUsageVolume(sb, ORG, {
      value: 1200,
      noun: 'Meals',
      period: 'month',
    });
    expect(normalized.dailyVolume).toBeCloseTo(40, 6);
    expect(normalized.operationUnit).toBe('meals per month');
    // The stored number is the daily rate; the write is scoped to the org id the
    // caller passed in, never anything read off the input.
    expect(serviceUpdate).toHaveBeenCalledWith('organizations', {
      daily_volume: normalized.dailyVolume,
      operation_unit: 'meals per month',
    });
    expect(serviceEq).toHaveBeenCalledWith('id', ORG);
  });

  it('treats a standing count as the daily level it already is', async () => {
    const { sb } = stubSb({ vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' });
    const normalized = await recordUsageVolume(sb, ORG, {
      value: 90,
      noun: 'residents',
      period: 'standing',
    });
    expect(normalized).toEqual({ dailyVolume: 90, operationUnit: 'residents' });
  });

  it('passes a legacy pre-normalized rate through with the facility type’s own unit', async () => {
    const { sb } = stubSb({ vertical: 'food_bank', vertical_subtype: null });
    const normalized = await recordUsageVolume(sb, ORG, { dailyVolume: 40 });
    expect(normalized).toEqual({ dailyVolume: 40, operationUnit: 'people served per day' });
    expect(serviceUpdate).toHaveBeenCalledWith('organizations', {
      daily_volume: 40,
      operation_unit: 'people served per day',
    });
  });

  it('rejects a non-positive volume before anything is written', async () => {
    const { sb } = stubSb({ vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' });
    await expect(
      recordUsageVolume(sb, ORG, { value: 0, noun: 'residents', period: 'day' }),
    ).rejects.toThrow('Volume must be greater than zero');
    expect(serviceUpdate).not.toHaveBeenCalled();
  });

  it('never writes when the org row could not be read', async () => {
    const { sb } = stubSb(null);
    await expect(
      recordUsageVolume(sb, ORG, { value: 10, noun: 'residents', period: 'day' }),
    ).rejects.toBeInstanceOf(VolumeCommandError);
    expect(serviceUpdate).not.toHaveBeenCalled();
  });

  it('surfaces a failed write instead of reporting success', async () => {
    const { sb } = stubSb({ vertical: 'nursing_home', vertical_subtype: 'Nursing home / LTC' });
    serviceEq.mockResolvedValue({ error: { message: 'update failed' } });
    await expect(
      recordUsageVolume(sb, ORG, { value: 10, noun: 'residents', period: 'day' }),
    ).rejects.toThrow('update failed');
  });
});

describe('loadCurrentVolume', () => {
  it('reports the stored daily rate and its unit', async () => {
    const { sb } = stubSb({
      vertical: 'nursing_home',
      vertical_subtype: null,
      daily_volume: 40,
      operation_unit: 'meals',
    });

    await expect(loadCurrentVolume(sb, ORG)).resolves.toEqual({ dailyVolume: 40, unit: 'meals' });
  });

  it('coerces the numeric column, which PostgREST can hand back as a string', async () => {
    const { sb } = stubSb({
      vertical: 'nursing_home',
      vertical_subtype: null,
      daily_volume: '40.5',
      operation_unit: null,
    });

    await expect(loadCurrentVolume(sb, ORG)).resolves.toEqual({ dailyVolume: 40.5, unit: null });
  });

  it('is null when the facility has never recorded one, so no card claims a replacement', async () => {
    const { sb } = stubSb({ vertical: 'nursing_home', vertical_subtype: null });

    await expect(loadCurrentVolume(sb, ORG)).resolves.toBeNull();
  });

  it('surfaces a read failure instead of reporting "never recorded"', async () => {
    const { sb } = stubSb(null, 'permission denied for table organizations');

    await expect(loadCurrentVolume(sb, ORG)).rejects.toThrow(
      'permission denied for table organizations',
    );
  });
});
