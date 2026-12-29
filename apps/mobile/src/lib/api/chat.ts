import type {
  ActionEditableNumber,
  ActionRow,
  ChatAttachmentRef,
  ChatMessagePayload,
  ChatProposalEdits,
  ChatStreamEvent,
  ChatThreadDetail,
  ChatThreadSummary,
  ConfirmInvoiceLine,
  EditInventoryDiff,
  FileAction,
  FileIntakeSummary,
  FollowUp,
  FollowUpDestination,
  ParsedItem,
  ReadSummary,
  StoredChatMessage,
  StreamedMessage,
  WriteProposal,
} from '@procuremate/shared-types';
import { CHAT_PRODUCT_PATHS, MOBILE_WEB_DESTINATION_KEYS } from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { mobileDestinationSchema } from './mobile-destination-schema';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const nonEmpty = z.string().trim().min(1);
const timestamp = z.string().datetime({ offset: true });

const readSummarySchema: z.ZodType<ReadSummary> = z
  .object({ tool: nonEmpty, resultCount: z.number().int().nonnegative() })
  .strict();
const identifierSchema = z
  .object({ kind: z.enum(['ndc', 'upc', 'gtin', 'ean', 'mpn']), value: nonEmpty })
  .strict();
const parsedItemBaseSchema = z
  .object({
    name: z.string(),
    quantity: z.number().finite(),
    unit: z.string(),
    category: z.string().optional(),
    identifier: identifierSchema.optional(),
  })
  .strict();
const parsedItemSchema: z.ZodType<ParsedItem> = parsedItemBaseSchema.extend({ name: nonEmpty });
const fileIntakeParsedItemSchema: z.ZodType<ParsedItem> = parsedItemBaseSchema;
const invoiceLineSchema: z.ZodType<ConfirmInvoiceLine> = z
  .object({
    inventoryItemId: z.string(),
    displayName: z.string(),
    quantity: z.number().finite(),
    unitPrice: z.number().finite().nullable(),
  })
  .strict();
const fileActionSchema: z.ZodType<FileAction> = z.enum([
  'create-invoice',
  'save-receipt',
  'add-inventory',
  'ignore',
]);
const attachmentSchema: z.ZodType<ChatAttachmentRef> = z
  .object({ path: nonEmpty, mime: nonEmpty, name: nonEmpty })
  .strict();
const fileIntakeSummarySchema: z.ZodType<FileIntakeSummary> = z
  .object({
    vendorName: z.string().optional(),
    date: z.string().optional(),
    total: z.number().finite().nullable().optional(),
    lineItemCount: z.number().int().nonnegative().optional(),
    items: z.array(fileIntakeParsedItemSchema).optional(),
  })
  .strict();

const stringChange = z.object({ from: z.string(), to: z.string() }).strict();
const nullableStringChange = z.object({ from: z.string().nullable(), to: z.string() }).strict();
const editInventoryDiffSchema: z.ZodType<EditInventoryDiff> = z
  .object({
    displayName: stringChange.optional(),
    category: nullableStringChange.optional(),
    unit: nullableStringChange.optional(),
    reorderPoint: z
      .object({ from: z.number().finite().nullable(), to: z.number().finite() })
      .strict()
      .optional(),
    primaryVendor: nullableStringChange.optional(),
  })
  .strict();

// The generic action envelope: `display` is all the phone renders and `payload`
// is opaque (kept as-is for the confirm route to re-validate), so a new server
// action needs no phone release — the strictness lives on the shape, not the kind.
const actionRowSchema: z.ZodType<ActionRow> = z
  .object({ label: z.string(), value: z.string() })
  .strict();
const actionEditableNumberSchema: z.ZodType<ActionEditableNumber> = z
  .object({
    key: nonEmpty,
    label: z.string(),
    value: z.number().finite(),
    min: z.number().finite().optional(),
  })
  .strict();

export const writeProposalSchema: z.ZodType<WriteProposal> = z.union([
  z
    .object({
      tool: z.literal('action'),
      kind: nonEmpty,
      display: z
        .object({
          title: nonEmpty,
          rows: z.array(actionRowSchema),
          consequence: z.string().optional(),
        })
        .strict(),
      payload: z.record(z.string(), z.unknown()),
      numbers: z.array(actionEditableNumberSchema).optional(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('add-inventory'),
      items: z.array(parsedItemSchema),
      roomId: z.string().nullable(),
      roomName: z.string().nullable(),
    })
    .strict(),
  z.object({ tool: z.literal('remember'), content: z.string() }).strict(),
  z.object({ tool: z.literal('forget'), memoryId: nonEmpty, content: z.string() }).strict(),
  z
    .object({
      tool: z.literal('adjust-quantity'),
      itemId: nonEmpty,
      itemName: nonEmpty,
      delta: z.number().int(),
      reason: z.string(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('soft-remove-item'),
      itemId: nonEmpty,
      itemName: nonEmpty,
      reason: z.string(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('move-stock'),
      itemId: nonEmpty,
      itemName: nonEmpty,
      fromRoomName: nonEmpty,
      toRoomId: nonEmpty,
      toRoomName: nonEmpty,
      quantity: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('snooze-rec'),
      recId: nonEmpty,
      humanLabel: nonEmpty,
      until: nonEmpty,
    })
    .strict(),
  z.object({ tool: z.literal('unsnooze-rec'), recId: nonEmpty, humanLabel: nonEmpty }).strict(),
  z
    .object({
      tool: z.literal('dismiss-rec'),
      recId: nonEmpty,
      humanLabel: nonEmpty,
      note: z.string().optional(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('accept-rec'),
      recId: nonEmpty,
      humanLabel: nonEmpty,
      note: z.string().optional(),
      suggestedVendor: z.string().nullable(),
      currentVendor: z.string().nullable(),
      itemId: nonEmpty,
    })
    .strict(),
  z
    .object({
      tool: z.literal('set-optimization-mode'),
      newMode: z.enum(['smart', 'cheapest', 'consolidated']),
    })
    .strict(),
  z
    .object({
      tool: z.literal('confirm-invoice'),
      invoiceId: nonEmpty,
      vendorName: nonEmpty,
      lines: z.array(invoiceLineSchema),
    })
    .strict(),
  z
    .object({
      tool: z.literal('add-vendor'),
      name: nonEmpty,
      website: z.string().optional(),
      tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      notes: z.string().optional(),
    })
    .strict(),
  z.object({ tool: z.literal('remove-vendor'), vendorId: nonEmpty, vendorName: nonEmpty }).strict(),
  z
    .object({
      tool: z.literal('edit-inventory'),
      itemId: nonEmpty,
      itemName: nonEmpty,
      diff: editInventoryDiffSchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal('find-savings'),
      scope: z.literal('item'),
      itemId: nonEmpty,
      itemName: nonEmpty,
    })
    .strict(),
  z
    .object({
      tool: z.literal('find-savings'),
      scope: z.literal('bulk'),
      eligibleCount: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      tool: z.literal('file-intake'),
      attachment: attachmentSchema,
      detected: z.enum(['invoice', 'receipt', 'inventory', 'unknown']),
      summary: fileIntakeSummarySchema,
      lines: z.array(invoiceLineSchema).nullable(),
      available: z.array(fileActionSchema),
      suggested: z.array(fileActionSchema),
    })
    .strict(),
]);

const mobileWebDestinationSchema = z.enum(MOBILE_WEB_DESTINATION_KEYS);

const followUpDestinationSchema: z.ZodType<FollowUpDestination> = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('product'),
      path: z.enum(CHAT_PRODUCT_PATHS),
      mobile: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('native'), destination: mobileDestinationSchema }).strict(),
        z
          .object({ kind: z.literal('web_handoff'), destination: mobileWebDestinationSchema })
          .strict(),
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('item'), itemId: z.string().uuid() }).strict(),
]);

const followUpSchema: z.ZodType<FollowUp> = z
  .object({
    label: nonEmpty,
    prompt: nonEmpty,
    tone: z.literal('move').optional(),
    destination: followUpDestinationSchema.optional(),
  })
  .strict();

export const chatMessagePayloadSchema: z.ZodType<ChatMessagePayload> = z.union([
  z.null(),
  z
    .object({
      kind: z.literal('turn'),
      readSummary: z.array(readSummarySchema).optional(),
      proposal: writeProposalSchema.optional(),
      attachment: attachmentSchema.optional(),
      suggestions: z.array(followUpSchema).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('receipt'),
      proposalRef: nonEmpty,
      status: z.enum(['confirmed', 'failed', 'cancelled']),
      error: z.string().optional(),
      edited: z.boolean().optional(),
    })
    .strict(),
]);

const streamedMessageSchema: z.ZodType<StreamedMessage> = z
  .object({
    id: z.string().uuid(),
    role: z.literal('assistant'),
    content: z.string(),
    payload: chatMessagePayloadSchema,
    created_at: timestamp,
  })
  .strict();

export const chatStreamEventSchema: z.ZodType<ChatStreamEvent> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('activity'), tool: nonEmpty }).strict(),
  z.object({ type: z.literal('text'), delta: z.string() }).strict(),
  z.object({ type: z.literal('proposal'), proposal: writeProposalSchema }).strict(),
  z.object({ type: z.literal('done'), message: streamedMessageSchema }).strict(),
  z.object({ type: z.literal('error'), message: nonEmpty }).strict(),
]);

const chatThreadSummarySchema: z.ZodType<ChatThreadSummary> = z
  .object({
    id: z.string().uuid(),
    title: nonEmpty,
    pinned: z.boolean(),
    archived: z.boolean(),
    last_message_preview: z.string().nullable(),
    last_message_at: timestamp.nullable(),
    created_at: timestamp,
  })
  .strict();

const storedChatMessageSchema: z.ZodType<StoredChatMessage> = z
  .object({
    id: z.string().uuid(),
    role: z.enum(['user', 'assistant', 'system']),
    content: z.string(),
    payload: chatMessagePayloadSchema,
    created_at: timestamp,
  })
  .strict();

const chatThreadDetailSchema: z.ZodType<ChatThreadDetail> = z
  .object({ thread: chatThreadSummarySchema, messages: z.array(storedChatMessageSchema) })
  .strict();

const chatProposalEditsSchema: z.ZodType<ChatProposalEdits> = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('adjust-quantity'), delta: z.number().int() }).strict(),
  z.object({ tool: z.literal('move-stock'), quantity: z.number().int().positive() }).strict(),
  z
    .object({
      tool: z.literal('add-inventory'),
      quantities: z.array(z.number().int().nonnegative()).min(1),
    })
    .strict(),
  // Keyed by `ActionEditableNumber.key`; the per-number `min` is only known to
  // the card, so the server's re-application is what enforces it.
  z.object({ tool: z.literal('action'), numbers: z.record(z.string(), z.number().int()) }).strict(),
]);

const confirmInputSchema = z
  .object({
    selectedActions: z.array(fileActionSchema).optional(),
    roomId: z.string().uuid().nullable().optional(),
    edits: chatProposalEditsSchema.optional(),
  })
  .strict();

type ChatClient = Pick<ApiClient, 'get' | 'request'>;
type ChatOptions = Readonly<{ client?: ChatClient; signal?: AbortSignal }>;
type ConfirmInput = z.input<typeof confirmInputSchema>;

export function loadChatThreads({
  client = defaultChatClient,
  signal,
}: MobileReadOptions = {}): Promise<ChatThreadSummary[]> {
  return client.get('/api/chat/threads', z.array(chatThreadSummarySchema), { signal });
}

export function loadChatThread(
  threadId: string,
  { client = defaultChatClient, signal }: MobileReadOptions = {},
): Promise<ChatThreadDetail> {
  return client.get(`/api/chat/threads/${encodeRouteUuid(threadId)}`, chatThreadDetailSchema, {
    signal,
  });
}

export function createChatThread(
  input: Readonly<{ title?: string; client?: ChatClient; signal?: AbortSignal }> = {},
): Promise<ChatThreadSummary> {
  const body = z
    .object({ title: nonEmpty.max(200).optional() })
    .strict()
    .parse(input.title === undefined ? {} : { title: input.title });
  return (input.client ?? defaultChatClient).request('/api/chat/threads', chatThreadSummarySchema, {
    body,
    method: 'POST',
    signal: input.signal,
  });
}

export function confirmChatProposal(
  messageId: string,
  input: ConfirmInput,
  { client = defaultChatClient, signal }: ChatOptions = {},
): Promise<StoredChatMessage> {
  const body = confirmInputSchema.parse(input);
  return client.request(
    `/api/chat/proposals/${encodeRouteUuid(messageId)}/confirm`,
    storedChatMessageSchema,
    { body, method: 'POST', signal },
  );
}

export function cancelChatProposal(
  messageId: string,
  { client = defaultChatClient, signal }: ChatOptions = {},
): Promise<StoredChatMessage> {
  return client.request(
    `/api/chat/proposals/${encodeRouteUuid(messageId)}/cancel`,
    storedChatMessageSchema,
    { body: {}, method: 'POST', signal },
  );
}

const defaultChatClient: ChatClient = {
  get: (path, schema, options) => apiRequest(path, schema, options),
  request: (path, schema, options) => apiRequest(path, schema, options),
};
