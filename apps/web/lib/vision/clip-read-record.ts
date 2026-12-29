import type { Database, Json } from '@procuremate/shared-types/database.types';
import type { GeminiBilledCall, GeminiUnusableReason } from '@/lib/gemini/client';
import type { ClipQualityLog } from '@/lib/vision/clip-quality-measure';
import type { ClipQualitySummary } from '@/lib/vision/clip-quality';

/**
 * One `camera_clip_reads` row per cloud clip read (WS4-T5), built from what the
 * recognize route already knows. Pure: no Supabase, no clock. Every number is
 * clamped to the table's constraints and every text column is a fixed code, so
 * the insert can only fail on infrastructure, never on a value. Nothing the
 * model wrote, no label, product name or frame, can reach a row.
 */

export type ClipReadRecord = Database['public']['Tables']['camera_clip_reads']['Insert'];

/** The table's check constraints, one for one (the test reads the migration). */
export const CLIP_READ_CONTRACTS = ['none', 'room-catalog-v1', 'room-catalog-v2'] as const;
export const CLIP_READ_OUTCOMES = [
  'read',
  'unusable',
  'malformed',
  'unavailable',
  'refused',
] as const;
export const CLIP_READ_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;
export const CLIP_READ_UNUSABLE_REASONS = [
  'stopped_early',
  'no_text',
  'too_large',
  'unreadable',
  'body_cut_off',
  'late',
] as const satisfies readonly GeminiUnusableReason[];

/** What a 200 reply said it spent; read from the same object the meter was given. */
export type ClipReadBilled = Pick<
  GeminiBilledCall,
  'model' | 'thinkingTokens' | 'promptTokens' | 'completionTokens' | 'attempts'
>;

/**
 * Filled in by the route as it goes. A field stays undefined until its step
 * ran, so an exit before the model call carries too little to record.
 */
export interface ClipReadFacts {
  organizationId?: string;
  cameraId?: string;
  capturedAt?: string;
  frames?: number;
  clipSpanMs?: number;
  maxFrameGapMs?: number;
  /** The negotiated contract header; null when the Helper asked for none. */
  contract?: string | null;
  catalogItems?: number;
  catalogTruncated?: boolean;
  /** The configured model, until a billed reply names the one that answered. */
  model?: string;
  reasoningEffort?: string;
  maxTokens?: number;
  /** Set just before the model call; nothing is recorded without it. */
  readStartedAt?: number;
  providerMs?: number;
  billed?: ClipReadBilled;
  quality?: ClipQualityLog;
}

/** How the read ended, as the route's exits name it. */
export type ClipReadExit =
  | {
      outcome: 'read';
      movements: number;
      movementsWithProduct: number;
      movementsQuantityUnchecked: number;
      movementsSalvaged: number;
      choicesDemoted: number;
    }
  | { outcome: 'unusable'; reason: GeminiUnusableReason; finishReason: string | null }
  | { outcome: 'malformed' }
  | { outcome: 'unavailable' }
  | { outcome: 'refused' };

const INT4_MAX = 2_147_483_647;
const MODEL_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const FINISH_PATTERN = /^[a-z_]{1,32}$/;
const QUALITY_KEYS = [
  'luma_p10',
  'luma_p50',
  'luma_p90',
  'contrast_p10',
  'contrast_p50',
  'contrast_p90',
  'sharpness_p10',
  'sharpness_p50',
  'sharpness_p90',
] as const satisfies readonly (keyof ClipQualitySummary)[];

/** A whole number inside [min, max], or null when there is no finite number. */
function clampInt(value: number | null | undefined, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** A token count: unknown (null) when missing or negative, never a guessed zero. */
function tokenCount(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(INT4_MAX, Math.round(value));
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

/**
 * The served model by its bare id. Google's OpenAI-compatible endpoint can name
 * it by its `models/` resource name, and case or padding never makes another
 * model: the same steps `normalizeModelId` (`lib/ai-credit/pricing.ts`) takes,
 * without its date-suffix folding, since the row keeps the exact version.
 */
function servedModelId(model: string | undefined): string | undefined {
  return model
    ?.trim()
    .toLowerCase()
    .replace(/^models\//, '');
}

function finishCode(value: string | null): string | null {
  if (value === null) return null;
  return FINISH_PATTERN.test(value) ? value : 'other';
}

function qualityNumbers(quality: ClipQualityLog | undefined): Json | null {
  if (!quality) return null;
  const kept: Record<string, number> = {};
  const frames = clampInt(quality.quality_frames, 0, 48);
  if (frames !== null) kept.quality_frames = frames;
  for (const key of QUALITY_KEYS) {
    const value = quality[key];
    if (typeof value === 'number' && Number.isFinite(value))
      kept[key] = Math.round(value * 10_000) / 10_000;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

/**
 * The row for one finished read, or null when the facts do not describe a read
 * that reached the model (a refusal before reading, or a missing fact).
 */
export function buildClipReadRecord(
  facts: ClipReadFacts,
  exit: ClipReadExit,
): ClipReadRecord | null {
  const contract = oneOf(CLIP_READ_CONTRACTS, facts.contract ?? 'none');
  const reasoningEffort = oneOf(CLIP_READ_REASONING_EFFORTS, facts.reasoningEffort);
  const frames = clampInt(facts.frames, 2, 48);
  const clipSpanMs = clampInt(facts.clipSpanMs, 0, 28_800_000);
  const maxFrameGapMs = clampInt(facts.maxFrameGapMs, 0, 28_800_000);
  const maxTokens = clampInt(facts.maxTokens, 1, 1_000_000);
  const capturedMs = facts.capturedAt === undefined ? Number.NaN : Date.parse(facts.capturedAt);
  const servedModel = servedModelId(facts.billed?.model ?? facts.model);
  if (
    facts.readStartedAt === undefined ||
    !facts.organizationId ||
    !facts.cameraId ||
    !facts.capturedAt ||
    Number.isNaN(capturedMs) ||
    contract === null ||
    reasoningEffort === null ||
    frames === null ||
    clipSpanMs === null ||
    maxFrameGapMs === null ||
    maxTokens === null ||
    servedModel === undefined
  ) {
    return null;
  }

  // A reply only becomes a reading, or a malformed one, after it stopped normally.
  const answered = exit.outcome === 'read' || exit.outcome === 'malformed';
  const billed =
    exit.outcome === 'unavailable' || exit.outcome === 'refused' ? undefined : facts.billed;
  const attempts = billed?.attempts;
  const read = exit.outcome === 'read' ? exit : null;
  const movement = (value: number | undefined) => (read ? clampInt(value, 0, 50) : null);

  return {
    organization_id: facts.organizationId,
    camera_id: facts.cameraId,
    occurred_at: new Date(facts.readStartedAt).toISOString(),
    captured_at: facts.capturedAt,
    contract,
    model: MODEL_PATTERN.test(servedModel) ? servedModel : 'other',
    reasoning_effort: reasoningEffort,
    max_tokens: maxTokens,
    outcome: exit.outcome,
    unusable_reason: exit.outcome === 'unusable' ? exit.reason : null,
    finish_reason:
      exit.outcome === 'unusable' ? finishCode(exit.finishReason) : answered ? 'stop' : null,
    attempts: typeof attempts === 'number' && attempts >= 1 ? clampInt(attempts, 1, 10) : null,
    provider_ms: clampInt(facts.providerMs, 0, 600_000),
    frames,
    clip_span_ms: clipSpanMs,
    max_frame_gap_ms: maxFrameGapMs,
    prompt_tokens: tokenCount(billed?.promptTokens),
    completion_tokens: tokenCount(billed?.completionTokens),
    thinking_tokens: tokenCount(billed?.thinkingTokens),
    movements: movement(read?.movements),
    movements_with_product: movement(read?.movementsWithProduct),
    movements_quantity_unchecked: movement(read?.movementsQuantityUnchecked),
    movements_salvaged: movement(read?.movementsSalvaged),
    choices_demoted: movement(read?.choicesDemoted),
    catalog_items: clampInt(facts.catalogItems, 0, 100),
    catalog_truncated: typeof facts.catalogTruncated === 'boolean' ? facts.catalogTruncated : null,
    quality: qualityNumbers(facts.quality),
  };
}
