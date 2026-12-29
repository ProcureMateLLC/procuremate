import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { GeminiUnusableReason } from '@/lib/gemini/client';
import {
  CLIP_READ_CONTRACTS,
  CLIP_READ_OUTCOMES,
  CLIP_READ_REASONING_EFFORTS,
  CLIP_READ_UNUSABLE_REASONS,
  buildClipReadRecord,
  type ClipReadExit,
  type ClipReadFacts,
} from '../clip-read-record';

const ORG = '00000000-0000-4000-8000-000000000001';
const CAMERA = '11111111-1111-4111-a111-111111111111';
const STARTED = Date.parse('2026-10-22T14:00:05.000Z');

/** The facts the route has gathered by the time the model call starts. */
function facts(overrides: Partial<ClipReadFacts> = {}): ClipReadFacts {
  return {
    organizationId: ORG,
    cameraId: CAMERA,
    capturedAt: '2026-10-22T14:00:00.000Z',
    frames: 12,
    clipSpanMs: 2750,
    maxFrameGapMs: 250,
    contract: 'room-catalog-v2',
    catalogItems: 7,
    catalogTruncated: false,
    model: 'gemini-3.8-flash',
    reasoningEffort: 'low',
    maxTokens: 8192,
    readStartedAt: STARTED,
    providerMs: 14_250,
    ...overrides,
  };
}

/** The recorded production read WS4-T4 pinned: 37,704 in, 10 out, 816 thinking. */
const BILLED = {
  model: 'gemini-3.8-flash-001',
  usage: { input_tokens: 37_704, output_tokens: 826 },
  thinkingTokens: 816,
  promptTokens: 37_704,
  completionTokens: 10,
  attempts: 1,
};

const READ: ClipReadExit = {
  outcome: 'read',
  movements: 2,
  movementsWithProduct: 1,
  movementsQuantityUnchecked: 1,
  movementsSalvaged: 1,
  choicesDemoted: 0,
};

describe('buildClipReadRecord', () => {
  it('records a read: its numbers, the served model and the raw token counts', () => {
    expect(buildClipReadRecord(facts({ billed: BILLED }), READ)).toEqual({
      organization_id: ORG,
      camera_id: CAMERA,
      occurred_at: '2026-10-22T14:00:05.000Z',
      captured_at: '2026-10-22T14:00:00.000Z',
      contract: 'room-catalog-v2',
      model: 'gemini-3.8-flash-001',
      reasoning_effort: 'low',
      max_tokens: 8192,
      outcome: 'read',
      unusable_reason: null,
      finish_reason: 'stop',
      attempts: 1,
      provider_ms: 14_250,
      frames: 12,
      clip_span_ms: 2750,
      max_frame_gap_ms: 250,
      prompt_tokens: 37_704,
      completion_tokens: 10,
      thinking_tokens: 816,
      movements: 2,
      movements_with_product: 1,
      movements_quantity_unchecked: 1,
      movements_salvaged: 1,
      choices_demoted: 0,
      catalog_items: 7,
      catalog_truncated: false,
      quality: null,
    });
  });

  it('takes completion_tokens from the raw count, never from billed output', () => {
    // WS9-T4 bills thinking inside output_tokens (826); the raw completion is 10.
    const row = buildClipReadRecord(facts({ billed: BILLED }), READ);
    expect(row?.completion_tokens).toBe(10);
    expect(row?.thinking_tokens).toBe(816);
  });

  it('records an unusable reply with its reason, finish reason and billed counts', () => {
    const row = buildClipReadRecord(facts({ billed: BILLED }), {
      outcome: 'unusable',
      reason: 'stopped_early',
      finishReason: 'length',
    });
    expect(row).toMatchObject({
      outcome: 'unusable',
      unusable_reason: 'stopped_early',
      finish_reason: 'length',
      prompt_tokens: 37_704,
      completion_tokens: 10,
      thinking_tokens: 816,
      movements: null,
      movements_with_product: null,
      movements_quantity_unchecked: null,
      movements_salvaged: null,
      choices_demoted: null,
    });
  });

  it('records a reply cut off before it was read as unknown counts, not zero', () => {
    const row = buildClipReadRecord(
      facts({
        billed: {
          model: 'gemini-3.8-flash',
          thinkingTokens: null,
          promptTokens: null,
          completionTokens: null,
          attempts: 2,
        },
      }),
      { outcome: 'unusable', reason: 'body_cut_off', finishReason: null },
    );
    expect(row).toMatchObject({
      unusable_reason: 'body_cut_off',
      finish_reason: null,
      attempts: 2,
      prompt_tokens: null,
      completion_tokens: null,
      thinking_tokens: null,
    });
  });

  it('records a malformed reading with the usage metered before it was parsed', () => {
    const row = buildClipReadRecord(facts({ billed: BILLED }), { outcome: 'malformed' });
    expect(row).toMatchObject({
      outcome: 'malformed',
      unusable_reason: null,
      finish_reason: 'stop',
      prompt_tokens: 37_704,
      completion_tokens: 10,
      thinking_tokens: 816,
      movements: null,
    });
  });

  it.each(['unavailable', 'refused'] as const)(
    'records an %s read with the requested model and null tokens',
    (outcome) => {
      const row = buildClipReadRecord(facts(), { outcome });
      expect(row).toMatchObject({
        outcome,
        model: 'gemini-3.8-flash',
        finish_reason: null,
        unusable_reason: null,
        attempts: null,
        prompt_tokens: null,
        completion_tokens: null,
        thinking_tokens: null,
        provider_ms: 14_250,
      });
    },
  );

  it('records the served model by its bare id: no models/ prefix, case or padding', () => {
    for (const served of [
      'models/gemini-3.8-flash',
      ' Models/Gemini-3.8-Flash ',
      'GEMINI-3.8-FLASH',
    ]) {
      const row = buildClipReadRecord(facts({ billed: { ...BILLED, model: served } }), READ);
      expect(row?.model).toBe('gemini-3.8-flash');
    }
    // A dated version is a different model, so the row keeps it whole.
    const dated = buildClipReadRecord(
      facts({ billed: { ...BILLED, model: 'models/gemini-3.8-flash-001' } }),
      READ,
    );
    expect(dated?.model).toBe('gemini-3.8-flash-001');
    expect(
      buildClipReadRecord(facts({ model: 'models/gemini-3.8-flash' }), { outcome: 'refused' })
        ?.model,
    ).toBe('gemini-3.8-flash');
  });

  it('records a served model name outside the allowed form as other, never dropping the row', () => {
    for (const served of ['models/', 'gemini 3.8', 'tunedModels/x', '', 'x'.repeat(65)]) {
      const row = buildClipReadRecord(facts({ billed: { ...BILLED, model: served } }), READ);
      expect(row?.model).toBe('other');
    }
    expect(buildClipReadRecord(facts({ model: 'models/x_y' }), { outcome: 'refused' })?.model).toBe(
      'other',
    );
  });

  it('keeps finish reasons to short lowercase codes', () => {
    const exit = (finishReason: string | null): ClipReadExit => ({
      outcome: 'unusable',
      reason: 'stopped_early',
      finishReason,
    });
    expect(buildClipReadRecord(facts(), exit('Stop!'))?.finish_reason).toBe('other');
    expect(buildClipReadRecord(facts(), exit('a'.repeat(33)))?.finish_reason).toBe('other');
    expect(buildClipReadRecord(facts(), exit('content_filter'))?.finish_reason).toBe(
      'content_filter',
    );
    expect(buildClipReadRecord(facts(), exit(null))?.finish_reason).toBeNull();
  });

  it('clamps every number to the table constraints', () => {
    const row = buildClipReadRecord(
      facts({
        frames: 60,
        clipSpanMs: 99_999_999,
        maxFrameGapMs: -5,
        maxTokens: 5_000_000,
        catalogItems: 250,
        providerMs: 900_000.6,
        billed: {
          ...BILLED,
          promptTokens: 3e12,
          completionTokens: -1,
          thinkingTokens: Number.NaN,
          attempts: 40,
        },
      }),
      { ...READ, movements: 80, movementsWithProduct: -2, movementsSalvaged: 3.6 },
    );
    expect(row).toMatchObject({
      frames: 48,
      clip_span_ms: 28_800_000,
      max_frame_gap_ms: 0,
      max_tokens: 1_000_000,
      catalog_items: 100,
      provider_ms: 600_000,
      prompt_tokens: 2_147_483_647,
      completion_tokens: null,
      thinking_tokens: null,
      attempts: 10,
      movements: 50,
      movements_with_product: 0,
      movements_salvaged: 4,
    });
    expect(
      buildClipReadRecord(facts({ billed: { ...BILLED, attempts: 0 } }), READ)?.attempts,
    ).toBeNull();
  });

  it('writes no catalog numbers for a read without a room list', () => {
    const row = buildClipReadRecord(
      facts({ contract: null, catalogItems: undefined, catalogTruncated: undefined }),
      READ,
    );
    expect(row).toMatchObject({ contract: 'none', catalog_items: null, catalog_truncated: null });
  });

  it('keeps only the numeric frame-quality summary and the measured-frame count', () => {
    const row = buildClipReadRecord(
      facts({
        quality: {
          quality_sampled_frames: 12,
          quality_frames: 11,
          quality_masked_frames: 1,
          quality_ms: 640,
          quality_error: 'timeout',
          luma_p10: 21.25,
          luma_p50: 88.123456,
          luma_p90: 201,
          contrast_p10: 4.5,
          contrast_p50: 9,
          contrast_p90: Number.POSITIVE_INFINITY,
          sharpness_p10: 0.01,
          sharpness_p50: 0.2,
          sharpness_p90: 1.75,
        },
      }),
      READ,
    );
    expect(row?.quality).toEqual({
      quality_frames: 11,
      luma_p10: 21.25,
      luma_p50: 88.1235,
      luma_p90: 201,
      contrast_p10: 4.5,
      contrast_p50: 9,
      sharpness_p10: 0.01,
      sharpness_p50: 0.2,
      sharpness_p90: 1.75,
    });
    expect(buildClipReadRecord(facts({ quality: undefined }), READ)?.quality).toBeNull();
  });

  it('carries no string from the reply, the clip or the model beyond fixed codes', () => {
    const leaky = {
      ...BILLED,
      text: '{"movements":[{"product":{"name":"Secret Label"}}]}',
      message: 'Secret Label stopped',
    };
    const row = buildClipReadRecord(facts({ billed: leaky }), READ);
    expect(JSON.stringify(row)).not.toContain('Secret');
    const strings = Object.entries(row ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    );
    const allowed: Record<string, (value: string) => boolean> = {
      organization_id: (v) => v === ORG,
      camera_id: (v) => v === CAMERA,
      occurred_at: (v) => !Number.isNaN(Date.parse(v)),
      captured_at: (v) => !Number.isNaN(Date.parse(v)),
      contract: (v) => (CLIP_READ_CONTRACTS as readonly string[]).includes(v),
      model: (v) => /^[a-z0-9][a-z0-9.-]{0,63}$/.test(v),
      reasoning_effort: (v) => (CLIP_READ_REASONING_EFFORTS as readonly string[]).includes(v),
      outcome: (v) => (CLIP_READ_OUTCOMES as readonly string[]).includes(v),
      finish_reason: (v) => /^[a-z_]{1,32}$/.test(v),
    };
    for (const [key, value] of strings) {
      expect(allowed[key], `unexpected string column ${key}`).toBeDefined();
      expect(allowed[key]!(value), `${key} = ${value}`).toBe(true);
    }
  });

  it('records nothing unless the model call started with every required fact', () => {
    expect(buildClipReadRecord(facts({ readStartedAt: undefined }), READ)).toBeNull();
    for (const missing of [
      'organizationId',
      'cameraId',
      'capturedAt',
      'frames',
      'clipSpanMs',
      'maxFrameGapMs',
      'model',
      'reasoningEffort',
      'maxTokens',
    ] as const) {
      expect(buildClipReadRecord(facts({ [missing]: undefined }), READ), missing).toBeNull();
    }
    expect(buildClipReadRecord(facts({ capturedAt: 'yesterday' }), READ)).toBeNull();
    expect(buildClipReadRecord(facts({ contract: 'room-catalog-v9' }), READ)).toBeNull();
    expect(buildClipReadRecord(facts({ reasoningEffort: 'extreme' }), READ)).toBeNull();
  });
});

describe('camera_clip_reads constraints', () => {
  const migrations = resolve(process.cwd(), '../../supabase/migrations');
  const file = readdirSync(migrations).find((name) => name.endsWith('_camera_clip_reads.sql'));
  const sql = readFileSync(resolve(migrations, file ?? 'missing'), 'utf8');

  function listed(column: string): string[] {
    const match = new RegExp(
      `${column} text[^,]*?check \\(${column} in\\s*\\(([^)]*)\\)`,
      's',
    ).exec(sql);
    expect(match, `${column} check constraint`).not.toBeNull();
    return [...match![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  }

  it('allows exactly the codes the builder writes', () => {
    expect(listed('unusable_reason')).toEqual([...CLIP_READ_UNUSABLE_REASONS]);
    expect(listed('outcome')).toEqual([...CLIP_READ_OUTCOMES]);
    expect(listed('contract')).toEqual([...CLIP_READ_CONTRACTS]);
    expect(listed('reasoning_effort')).toEqual([...CLIP_READ_REASONING_EFFORTS]);
  });

  it('lists every reason the Gemini client can give', () => {
    expectTypeOf<
      (typeof CLIP_READ_UNUSABLE_REASONS)[number]
    >().toEqualTypeOf<GeminiUnusableReason>();
  });
});
