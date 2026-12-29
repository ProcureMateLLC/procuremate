/**
 * Target levels (PM-432): the two Argus actions behind the par routes.
 * `record-usage-volume` stores the one number a facility is ever asked for —
 * how much it actually does — and `seed-recommended-targets` turns that number
 * plus the coefficient library into a reorder point on every stocked item the
 * library covers, re-sizing earlier recommendations and never a person's
 * target. They are two cards on purpose: one confirm, one write, one receipt.
 *
 * Both mirror their routes' gate exactly — POST /api/par/volume and
 * POST /api/par/seed-recommended refuse staff by role and check no capability,
 * so both tools are admin-only. Neither route audits, so neither confirm does.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import { pluralizeUnit } from '@/lib/inventory/units';
import { periodLabel, VOLUME_PERIODS, type VolumePeriod } from '@/lib/onboarding/volume';
import { seedRecommendedPars, type ParSeedSummary } from '@/lib/par/seed-pars-load';
import {
  loadCurrentVolume,
  loadFacilityParConfig,
  recordUsageVolume as recordVolumeCommand,
  VolumeCommandError,
} from '@/lib/par/volume-command';
import type { ActionDefinition } from './index';
import { refusalToToolError } from './refusal';

const noInput = z.object({});
type NoInput = z.infer<typeof noInput>;

/**
 * The facility's own question, relayed verbatim — the library phrases it per
 * type ("How many residents…", "How many covers…"), and asking in the
 * operator's vocabulary is the whole point of the one-number ask.
 */
function volumeRefusal(summary: ParSeedSummary): ToolError {
  return new ToolError(
    'invalid input',
    `${summary.activityPrompt} Tell me that number first — recommended targets are sized from it.`,
  );
}

export const seedRecommendedTargets: ActionDefinition<NoInput, NoInput> = {
  kind: 'par.seed-recommended',
  tool: {
    name: 'seed-recommended-targets',
    adminOnly: true,
    description:
      'Size recommended target levels from the facility type and the usage volume on file, for every stocked item the recommendation library covers: it gives a target to each item with none, and re-sizes any target an earlier recommendation set. Only a target a person chose is left alone, and an item the library does not cover is left as it is. Needs that volume first — without it this says which question to ask. Never adds or removes items, and never changes a count. Owners and managers only. Stages a card the user confirms; the card says how many items it sizes.',
    inputSchema: noInput,
  },
  payloadSchema: noInput,

  async build(ctx) {
    // The seeder's own dry run is the honest preview: it plans exactly what the
    // confirm will write and, by contract, writes nothing itself.
    const preview = await seedRecommendedPars(ctx.sb, ctx.session.organizationId, {
      dryRun: true,
    });
    if (preview.needsVolume) throw volumeRefusal(preview);
    if (preview.planned === 0)
      throw new ToolError(
        'invalid input',
        'Nothing to set — every stocked item already has a target a person set, or none matched the recommendation library.',
      );
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.seed-recommended',
        display: {
          title: `Set recommended targets on ${preview.planned} ${pluralizeUnit('item', preview.planned)}`,
          rows: [
            { label: 'Items being sized', value: String(preview.planned) },
            ...(preview.skippedOperatorRows > 0
              ? [{ label: 'Targets a person set', value: String(preview.skippedOperatorRows) }]
              : []),
            ...(preview.unmatchedItems > 0
              ? [{ label: 'Items with no recommendation', value: String(preview.unmatchedItems) }]
              : []),
          ],
          // PM-432: a par-less row is unmeasured, never short. Giving it a
          // target is what makes it start reading as critical or low.
          consequence:
            'Items that show as untracked start being measured, so some will read as low right away. A target a person set is never touched; an earlier recommended one is re-sized.',
        },
        payload: {},
      },
    };
  },

  async confirm(ctx) {
    // Re-planned against the rows as they are now — the preview's counts are a
    // promise, this run is what happened.
    let summary: ParSeedSummary;
    try {
      summary = await seedRecommendedPars(ctx.sb, ctx.session.organizationId);
    } catch (err) {
      throw refusalToToolError(err);
    }
    if (summary.needsVolume) throw volumeRefusal(summary);
    if (summary.applied === 0)
      return '✓ Nothing to set — every stocked item already has a target a person set, or none matched the recommendation library.';
    const left =
      summary.skippedOperatorRows > 0
        ? ` — ${summary.skippedOperatorRows} already had a target a person set`
        : '';
    return `✓ Set recommended targets on ${summary.applied} ${pluralizeUnit('item', summary.applied)}${left}.`;
  },
};

/**
 * Whole units only. The route itself accepts a fraction, but this is the card's
 * one editable number and the confirm route parses an edit with
 * `z.number().int()` — a fractional value would stage a card the phone cannot
 * confirm. The same bound sits on the payload so an edit cannot widen it.
 */
const volumeValue = z.number().int().positive().max(1_000_000);
const volumeNoun = z.string().trim().min(1).max(40);

const volumeInput = z.object({
  value: volumeValue.describe('How many, in the operator’s own count: 90, 250, 1200.'),
  noun: volumeNoun.describe('What is counted, plural: residents, patients, meals, covers.'),
  period: z
    .enum([...VOLUME_PERIODS])
    .describe(
      '“standing” for a count on hand (90 residents); otherwise the span the count covers.',
    ),
});
type VolumeActionInput = z.infer<typeof volumeInput>;

/**
 * The command's own 404 carries a sentence worth relaying; anything else keeps
 * the prefix map. Without this a raw `VolumeCommandError` reaches the model as
 * a bare category and the user is told nothing.
 */
function volumeCommandToolError(err: unknown): unknown {
  if (err instanceof VolumeCommandError) return new ToolError('not found', err.message);
  return refusalToToolError(err);
}

/** "meals per month", "residents on hand" — the operator's phrasing, not the daily rate. */
function scopePhrase(noun: string, period: VolumePeriod): string {
  return period === 'standing' ? `${noun} on hand` : `${noun} ${periodLabel(period)}`;
}

/** A stored daily rate for display: whole numbers as they are, fractions to one place. */
function formatRate(dailyVolume: number): string {
  return Number.isInteger(dailyVolume) ? String(dailyVolume) : dailyVolume.toFixed(1);
}

/** " per day", " per week"… — the tail normalizeVolume puts on a rate's unit. */
const RATE_SUFFIXES = VOLUME_PERIODS.filter((p) => p !== 'standing').map(
  (p) => ` ${periodLabel(p)}`,
);

/**
 * The volume on file, in the terms it is stored in. `daily_volume` is always
 * the per-day rate, but `operation_unit` keeps the period it was given in:
 * "meals per month" beside 40 for 1200 a month, the facility defaults'
 * "patients per day", and a bare noun only for a standing count. So a stored
 * period gives way to "a day" instead of labelling a number it does not
 * describe, and a count reads as a count.
 */
function onFilePhrase(dailyVolume: number, unit: string | null): string {
  const rate = formatRate(dailyVolume);
  if (unit === null) return `${rate} a day`;
  const suffix = RATE_SUFFIXES.find((s) => unit.endsWith(s));
  return suffix ? `${rate} ${unit.slice(0, -suffix.length)} a day` : `${rate} ${unit}`;
}

export const recordUsageVolume: ActionDefinition<VolumeActionInput, VolumeActionInput> = {
  kind: 'par.record-volume',
  tool: {
    name: 'record-usage-volume',
    adminOnly: true,
    description:
      'Record how much the facility actually does — the one number recommended target levels are sized from (90 residents, 250 patients a day, 1200 meals a month). Take the user’s own noun and period; “standing” means a count on hand rather than a rate. Replaces the number on file and changes no target by itself. Owners and managers only. Stages a card the user confirms.',
    inputSchema: volumeInput,
  },
  payloadSchema: volumeInput,

  async build(ctx, { value, noun: typed, period }) {
    // The config is what the coefficients are keyed to, so the card shows its
    // question next to the answer: a nursing home answered in meals a month
    // would seed nonsense, and this is where a person can see that.
    let config;
    let current;
    try {
      [config, current] = await Promise.all([
        loadFacilityParConfig(ctx.sb, ctx.session.organizationId),
        loadCurrentVolume(ctx.sb, ctx.session.organizationId),
      ]);
    } catch (err) {
      throw volumeCommandToolError(err);
    }
    // Cleaned the same way normalizeVolume will clean it, so the card shows the
    // phrasing that actually gets stored.
    const noun = typed.trim().toLowerCase();
    const scope = scopePhrase(noun, period);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.record-volume',
        display: {
          title: `Record ${scope}`,
          rows: [
            // The value is the card's editable number, so it is not repeated here.
            { label: 'Counting', value: scope },
            { label: 'Facility question', value: config.activityPrompt },
            // What the number replaces, so nobody overwrites a figure they
            // cannot see.
            ...(current
              ? [
                  {
                    label: 'Currently on file',
                    value: onFilePhrase(current.dailyVolume, current.unit),
                  },
                ]
              : []),
          ],
          consequence:
            'Replaces the volume on file and is what recommended targets are sized from. Recording it does not change any target on its own.',
        },
        // The operator's raw number, never the derived daily rate: 1200 meals a
        // month is stored as 40 a day, and showing 40 back would read as if
        // their answer had been rewritten.
        payload: { value, noun, period },
        numbers: [{ key: 'value', label: `How many ${noun}`, value, min: 1 }],
      },
    };
  },

  async confirm(ctx, { value, noun, period }) {
    let stored;
    try {
      stored = await recordVolumeCommand(ctx.sb, ctx.session.organizationId, {
        value,
        noun,
        period,
      });
    } catch (err) {
      throw volumeCommandToolError(err);
    }
    // The stored number is the daily rate. When it differs from what the
    // operator said, name both — theirs so it reads back as given, ours so the
    // receipt states what was actually written.
    if (stored.dailyVolume === value)
      return `✓ Recorded ${stored.dailyVolume} ${stored.operationUnit}.`;
    return `✓ Recorded ${value} ${stored.operationUnit} — targets are sized from about ${formatRate(stored.dailyVolume)} a day.`;
  },
};
