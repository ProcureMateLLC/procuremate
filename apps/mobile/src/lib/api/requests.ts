import type {
  MobileRequest,
  MobileRequestBatchReceipt,
  MobileRequestCreateInput,
  MobileRequestCreateReceipt,
  MobileRequestDeclineReceipt,
  MobileRequestDetail,
  MobileRequestReceiveReceipt,
  MobileRequestsPage,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const requestStatusSchema = z.enum([
  'requested',
  'approved',
  'in_transit',
  'received',
  'denied',
  'cancelled',
]);
const requestActionSchema = z.enum(['approve', 'decline', 'send', 'receive']);
const coverageSchema = z
  .object({
    available: z.number().finite().nonnegative(),
    shortfall: z.number().finite().nonnegative(),
  })
  .strict();

const mobileRequestSchema: z.ZodType<MobileRequest> = z
  .object({
    id: z.string().uuid(),
    productName: z.string().trim().min(1),
    destination: z.string().trim().min(1),
    requestedQuantity: z.number().finite().positive(),
    requestedBy: z.string().trim().min(1),
    requestedAt: z.string().datetime({ offset: true }),
    status: requestStatusSchema,
    coverage: coverageSchema.nullable(),
    allowedActions: z.array(requestActionSchema),
    denialReason: z.string().nullable(),
    receivedQuantity: z.number().finite().nonnegative().nullable(),
  })
  .strict();

const composeItemSchema = z
  .object({
    productKey: z.string().min(1),
    productName: z.string().trim().min(1),
    suggestedQuantity: z.number().finite().positive().nullable(),
  })
  .strict();

const mobileRequestsPageSchema: z.ZodType<MobileRequestsPage> = z
  .object({
    waiting: z.number().int().nonnegative(),
    items: z.array(mobileRequestSchema),
    compose: z
      .object({
        sources: z.array(
          z.object({ id: z.string().uuid(), name: z.string().trim().min(1) }).strict(),
        ),
        defaultSourceId: z.string().uuid().nullable(),
        usuals: z.array(composeItemSchema),
        catalog: z.array(composeItemSchema),
      })
      .strict(),
  })
  .strict();

const mobileRequestDetailSchema: z.ZodType<MobileRequestDetail> = z
  .object({
    request: mobileRequestSchema,
    note: z.string().nullable(),
    isFreeform: z.boolean(),
    destination: z
      .object({
        roomId: z.string().uuid(),
        roomName: z.string().trim().min(1),
        buildingId: z.string().uuid().nullable(),
        buildingName: z.string().trim().min(1).nullable(),
      })
      .strict(),
    lifecycle: z
      .object({
        decidedAt: z.string().datetime({ offset: true }).nullable(),
        sentAt: z.string().datetime({ offset: true }).nullable(),
        receivedAt: z.string().datetime({ offset: true }).nullable(),
      })
      .strict(),
  })
  .strict();

export function loadRequests({
  client = defaultRequestsClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileRequestsPage> {
  return client.get('/api/mobile/requests', mobileRequestsPageSchema, { signal });
}

export function loadRequestDetail(
  requestId: string,
  { client = defaultRequestsClient, signal }: MobileReadOptions = {},
): Promise<MobileRequestDetail> {
  return client.get(
    `/api/mobile/requests/${encodeRouteUuid(requestId)}`,
    mobileRequestDetailSchema,
    { signal },
  );
}

const requestBatchReceiptSchema: z.ZodType<MobileRequestBatchReceipt> = z
  .object({
    action: z.enum(['approve', 'send']),
    requestId: z.string().uuid(),
    applied: z.number().int().nonnegative(),
    requested: z.number().int().positive(),
    failed: z.number().int().nonnegative(),
  })
  .strict();
const requestDeclineReceiptSchema: z.ZodType<MobileRequestDeclineReceipt> = z
  .object({ action: z.literal('decline'), requestId: z.string().uuid(), denied: z.literal(true) })
  .strict();
const requestReceiveReceiptSchema: z.ZodType<MobileRequestReceiveReceipt> = z
  .object({
    requestId: z.string().uuid(),
    receivedQuantity: z.number().int().nonnegative(),
    transferId: z.string().uuid().nullable(),
  })
  .strict();
const requestCreateInputSchema: z.ZodType<MobileRequestCreateInput> = z
  .object({
    fromLocationId: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            productKey: z.string().uuid().nullable().optional(),
            productName: z.string().trim().min(1).max(200).optional(),
            quantity: z.number().int().min(1).max(100_000),
          })
          .strict()
          .refine((line) => Boolean(line.productKey) || Boolean(line.productName), {
            message: 'a request line needs a catalog product or a name',
          }),
      )
      .min(1)
      .max(50),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const seen = new Set<string>();
    input.items.forEach((line, index) => {
      const key = line.productKey ?? `name:${line.productName?.trim().toLocaleLowerCase() ?? ''}`;
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          message: 'duplicate request line',
          path: ['items', index],
        });
      }
      seen.add(key);
    });
  });
const requestCreateReceiptSchema: z.ZodType<MobileRequestCreateReceipt> = z
  .object({
    requested: z.number().int().positive(),
    skipped: z.array(
      z
        .object({
          productKey: z.string().uuid().nullable(),
          productName: z.string().optional(),
          reason: z.string().min(1),
        })
        .strict(),
    ),
    noteSaved: z.boolean().optional(),
  })
  .strict();

type CommandClient = Pick<ApiClient, 'post'>;

export function createRequest(
  input: MobileRequestCreateInput,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRequestCreateReceipt> {
  return client.post(
    '/api/mobile/requests',
    requestCreateInputSchema.parse(input),
    requestCreateReceiptSchema,
    idempotencyKey,
  );
}

export function approveRequest(
  requestId: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRequestBatchReceipt> {
  return requestCommand(
    client,
    requestId,
    'approve',
    {},
    requestBatchReceiptSchema,
    idempotencyKey,
  );
}

export function declineRequest(
  requestId: string,
  reason: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRequestDeclineReceipt> {
  return requestCommand(
    client,
    requestId,
    'decline',
    { reason },
    requestDeclineReceiptSchema,
    idempotencyKey,
  );
}

export function sendRequest(
  requestId: string,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRequestBatchReceipt> {
  return requestCommand(client, requestId, 'send', {}, requestBatchReceiptSchema, idempotencyKey);
}

export function receiveRequest(
  requestId: string,
  receivedQuantity: number,
  idempotencyKey: string,
  client: CommandClient = defaultCommandClient,
): Promise<MobileRequestReceiveReceipt> {
  return requestCommand(
    client,
    requestId,
    'receive',
    { receivedQuantity },
    requestReceiveReceiptSchema,
    idempotencyKey,
  );
}

function requestCommand<T>(
  client: CommandClient,
  requestId: string,
  action: 'approve' | 'decline' | 'send' | 'receive',
  body: unknown,
  schema: z.ZodType<T>,
  idempotencyKey: string,
): Promise<T> {
  return client.post(
    `/api/mobile/requests/${encodeRouteUuid(requestId)}/${action}`,
    body,
    schema,
    idempotencyKey,
  );
}

const defaultRequestsClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultCommandClient: CommandClient = {
  post: (path, body, schema, idempotencyKey) =>
    apiRequest(path, schema, { body, idempotencyKey, method: 'POST' }),
};
