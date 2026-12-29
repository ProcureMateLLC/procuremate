import type { MobileTransferReceipt } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';

const INT4_MAX = 2_147_483_647;
const databaseIdSchema = z.string().uuid();
const transferIntentSchema = z
  .object({
    fromItemId: databaseIdSchema,
    quantity: z.number().int().positive().max(INT4_MAX),
    toRoomId: databaseIdSchema,
  })
  .strict();
const requestKeySchema = z.string().trim().min(1).max(200);

export const mobileTransferReceiptSchema: z.ZodType<MobileTransferReceipt> = z
  .object({
    moved: z.number().int().positive().max(INT4_MAX),
    to_location_id: databaseIdSchema,
    dest_item_id: databaseIdSchema.nullable(),
    transfer_id: databaseIdSchema.nullable(),
    // A queued move that got replayed still moved the stock — once. The flag is
    // for the audit trail; the person sees the same "moved" either way.
    replayed: z.boolean(),
  })
  .strict();

type TransferClient = Pick<ApiClient, 'post'>;

export async function transferInventory(
  input: Readonly<{ fromItemId: string; quantity: number; toRoomId: string }>,
  requestKey: string,
  client: TransferClient = defaultTransferClient,
): Promise<MobileTransferReceipt> {
  const intent = transferIntentSchema.parse(input);
  const stableKey = requestKeySchema.parse(requestKey);
  return await client.post(
    `/api/mobile/inventory/${encodeURIComponent(intent.fromItemId)}/transfer`,
    { quantity: intent.quantity, to_location_id: intent.toRoomId },
    mobileTransferReceiptSchema,
    stableKey,
  );
}

const defaultTransferClient: TransferClient = {
  post: (path, body, schema, requestKey) =>
    apiRequest(path, schema, { body, idempotencyKey: requestKey, method: 'POST' }),
};
