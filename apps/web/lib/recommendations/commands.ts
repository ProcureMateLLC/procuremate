import type {
  MobileRecommendationApprovalReceipt,
  MobileRecommendationDismissalReceipt,
  MobileRecommendationPurchaseReceipt,
} from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { recordAcceptedRecSpend } from '@/lib/reports/spend-events';

type CommandClient = SupabaseClient<Database>;
type RecommendationStatus =
  | 'active'
  | 'snoozed'
  | 'accepted'
  | 'purchased'
  | 'awaiting_receipt'
  | 'received'
  | 'reconciled'
  | 'dismissed'
  | 'cancelled';

export const recommendationIdSchema = z.string().uuid();
export const recommendationNoteBodySchema = z
  .object({ note: z.string().max(280).optional() })
  .strict();
export const recommendationPurchaseBodySchema = z
  .object({ expectedQty: z.number().int().positive().optional() })
  .strict();

export type RecommendationCommandErrorKind = 'conflict' | 'not_found' | 'rpc';

export class RecommendationCommandError extends Error {
  readonly kind: RecommendationCommandErrorKind;

  constructor(kind: RecommendationCommandErrorKind, message: string) {
    super(message);
    this.name = 'RecommendationCommandError';
    this.kind = kind;
  }
}

interface RecommendationCommandInput {
  recommendationId: string;
  organizationId: string;
  note?: string;
}

interface RecommendationPurchaseInput {
  recommendationId: string;
  organizationId: string;
  expectedQty?: number;
}

interface TransitionInput {
  client: CommandClient;
  recommendationId: string;
  organizationId: string;
  initial: readonly RecommendationStatus[];
  replay: readonly RecommendationStatus[];
  rpcName: 'accept_recommendation' | 'dismiss_recommendation' | 'rec_lifecycle_mark_purchased';
  rpcArgs: Record<string, unknown>;
}

/** Accept a source-backed active recommendation. Replays return the same receipt. */
export async function acceptRecommendation(
  client: CommandClient,
  input: RecommendationCommandInput,
): Promise<MobileRecommendationApprovalReceipt> {
  const parsed = parseNoteInput(input);
  const result = await transition({
    client,
    recommendationId: parsed.recommendationId,
    organizationId: parsed.organizationId,
    initial: ['active'],
    replay: ['accepted', 'purchased', 'awaiting_receipt', 'received', 'reconciled'],
    rpcName: 'accept_recommendation',
    rpcArgs: { p_rec: parsed.recommendationId, p_note: parsed.note },
  });

  if (result.fresh) {
    await recordAcceptedRecSpend(client, {
      recId: parsed.recommendationId,
      organizationId: parsed.organizationId,
    });
  }
  return { accepted: true };
}

/** Dismiss an active/snoozed recommendation without inventing a new lifecycle. */
export async function dismissRecommendation(
  client: CommandClient,
  input: RecommendationCommandInput,
): Promise<MobileRecommendationDismissalReceipt> {
  const parsed = parseNoteInput(input);
  await transition({
    client,
    recommendationId: parsed.recommendationId,
    organizationId: parsed.organizationId,
    initial: ['active', 'snoozed'],
    replay: ['dismissed', 'cancelled'],
    rpcName: 'dismiss_recommendation',
    rpcArgs: { p_rec: parsed.recommendationId, p_note: parsed.note },
  });
  return { dismissed: true };
}

/** Record a human purchase of an accepted recommendation. Replays are idempotent. */
export async function markRecommendationPurchased(
  client: CommandClient,
  input: RecommendationPurchaseInput,
): Promise<MobileRecommendationPurchaseReceipt> {
  const parsed = {
    recommendationId: recommendationIdSchema.parse(input.recommendationId),
    organizationId: recommendationIdSchema.parse(input.organizationId),
    ...recommendationPurchaseBodySchema.parse({ expectedQty: input.expectedQty }),
  };
  await transition({
    client,
    recommendationId: parsed.recommendationId,
    organizationId: parsed.organizationId,
    initial: ['accepted'],
    replay: ['purchased', 'awaiting_receipt', 'received', 'reconciled'],
    rpcName: 'rec_lifecycle_mark_purchased',
    rpcArgs: {
      p_rec: parsed.recommendationId,
      p_expected_qty: parsed.expectedQty,
    },
  });
  return { purchased: true };
}

async function transition(input: TransitionInput): Promise<{ fresh: boolean }> {
  const before = await requireRecommendation(
    input.client,
    input.organizationId,
    input.recommendationId,
  );
  if (input.replay.includes(before)) return { fresh: false };
  if (!input.initial.includes(before)) throw stale();

  const { error } = await input.client.rpc(input.rpcName, input.rpcArgs as never);
  if (!error) return { fresh: true };
  if (!isCapabilityError(error.message)) {
    const after = await requireRecommendation(
      input.client,
      input.organizationId,
      input.recommendationId,
    );
    if (input.replay.includes(after)) return { fresh: false };
    if (!input.initial.includes(after)) throw stale();
  }
  throw rpcFailure(error.message);
}

async function requireRecommendation(
  client: CommandClient,
  organizationId: string,
  recommendationId: string,
): Promise<RecommendationStatus> {
  const { data, error } = await client
    .from('recommendations')
    .select('status')
    .eq('id', recommendationId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    throw new RecommendationCommandError('not_found', 'not found: Recommendation');
  }
  return data.status as RecommendationStatus;
}

function parseNoteInput(input: RecommendationCommandInput) {
  return {
    recommendationId: recommendationIdSchema.parse(input.recommendationId),
    organizationId: recommendationIdSchema.parse(input.organizationId),
    ...recommendationNoteBodySchema.parse({ note: input.note }),
  };
}

function stale(): RecommendationCommandError {
  return conflict('Recommendation changed. Refresh and try again');
}

function conflict(message: string): RecommendationCommandError {
  return new RecommendationCommandError('conflict', `conflict: ${message}`);
}

function rpcFailure(message: string): RecommendationCommandError {
  return new RecommendationCommandError('rpc', message);
}

function isCapabilityError(message: string): boolean {
  return message.trim().toLowerCase().startsWith('forbidden: capability');
}
