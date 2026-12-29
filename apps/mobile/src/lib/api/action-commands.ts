import type {
  MobileRecommendationApprovalReceipt,
  MobileRecommendationDismissalReceipt,
  MobileRecommendationPurchaseReceipt,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';

const recommendationIdSchema = z.string().uuid();

const approvalReceiptSchema: z.ZodType<MobileRecommendationApprovalReceipt> = z
  .object({ accepted: z.literal(true) })
  .strict();
const dismissalReceiptSchema: z.ZodType<MobileRecommendationDismissalReceipt> = z
  .object({ dismissed: z.literal(true) })
  .strict();
const purchaseReceiptSchema: z.ZodType<MobileRecommendationPurchaseReceipt> = z
  .object({ purchased: z.literal(true) })
  .strict();

type CommandClient = Pick<ApiClient, 'post'>;

export async function approveRecommendation(
  recommendationId: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRecommendationApprovalReceipt> {
  return await client.post(
    commandPath(recommendationId, 'accept'),
    {},
    approvalReceiptSchema,
    idempotencyKey,
  );
}

export async function dismissRecommendation(
  recommendationId: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRecommendationDismissalReceipt> {
  return await client.post(
    commandPath(recommendationId, 'dismiss'),
    {},
    dismissalReceiptSchema,
    idempotencyKey,
  );
}

export async function markRecommendationPurchased(
  recommendationId: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRecommendationPurchaseReceipt> {
  return await client.post(
    commandPath(recommendationId, 'mark-purchased'),
    {},
    purchaseReceiptSchema,
    idempotencyKey,
  );
}

function commandPath(
  recommendationId: string,
  action: 'accept' | 'dismiss' | 'mark-purchased',
): string {
  const id = recommendationIdSchema.parse(recommendationId);
  return `/api/mobile/actions/recommendations/${encodeURIComponent(id)}/${action}`;
}

const defaultCommandClient: CommandClient = {
  post: (path, body, schema, idempotencyKey) =>
    apiRequest(path, schema, { body, idempotencyKey, method: 'POST' }),
};
