import type {
  ChatMessagePayload,
  ChatProposalEdits,
  ChatStreamEvent,
  ChatThreadDetail,
  StoredChatMessage,
  StreamedMessage,
  WriteProposal,
} from './chat';

const item = { name: 'Gloves', quantity: 2, unit: 'box' };
const attachment = { path: 'org/org-1/chat/file.pdf', mime: 'application/pdf', name: 'file.pdf' };
const invoiceLine = {
  inventoryItemId: 'item-1',
  displayName: 'Gloves',
  quantity: 2,
  unitPrice: 3.5,
};

const proposals = [
  { tool: 'add-inventory', items: [item], roomId: null, roomName: null },
  { tool: 'remember', content: 'Use powder-free gloves' },
  { tool: 'forget', memoryId: 'memory-1', content: 'Old note' },
  { tool: 'adjust-quantity', itemId: 'item-1', itemName: 'Gloves', delta: 2, reason: 'Count' },
  { tool: 'soft-remove-item', itemId: 'item-1', itemName: 'Gloves', reason: 'Duplicate' },
  {
    tool: 'move-stock',
    itemId: 'item-1',
    itemName: 'Gloves',
    fromRoomName: 'Storage',
    toRoomId: 'room-2',
    toRoomName: 'Clinic',
    quantity: 2,
  },
  { tool: 'snooze-rec', recId: 'rec-1', humanLabel: 'Gloves', until: '2026-08-02' },
  { tool: 'unsnooze-rec', recId: 'rec-1', humanLabel: 'Gloves' },
  { tool: 'dismiss-rec', recId: 'rec-1', humanLabel: 'Gloves', note: 'Not needed' },
  {
    tool: 'accept-rec',
    recId: 'rec-1',
    humanLabel: 'Gloves',
    suggestedVendor: 'Supply Co',
    currentVendor: null,
    itemId: 'item-1',
  },
  { tool: 'set-optimization-mode', newMode: 'smart' },
  {
    tool: 'confirm-invoice',
    invoiceId: 'invoice-1',
    vendorName: 'Supply Co',
    lines: [invoiceLine],
  },
  { tool: 'add-vendor', name: 'Supply Co', website: 'https://supply.example', tier: 1 },
  { tool: 'remove-vendor', vendorId: 'vendor-1', vendorName: 'Supply Co' },
  {
    tool: 'edit-inventory',
    itemId: 'item-1',
    itemName: 'Gloves',
    diff: { category: { from: null, to: 'PPE' } },
  },
  { tool: 'find-savings', scope: 'item', itemId: 'item-1', itemName: 'Gloves' },
  { tool: 'find-savings', scope: 'bulk', eligibleCount: 4 },
  {
    tool: 'file-intake',
    attachment,
    detected: 'invoice',
    summary: { vendorName: 'Supply Co', lineItemCount: 1 },
    lines: [invoiceLine],
    available: ['create-invoice'],
    suggested: ['create-invoice'],
  },
] as const satisfies readonly WriteProposal[];

const turnPayload: ChatMessagePayload = {
  kind: 'turn',
  readSummary: [{ tool: 'search-inventory', resultCount: 1 }],
  proposal: proposals[0],
  attachment,
  suggestions: [{ label: 'Move 2', prompt: 'Move two boxes', tone: 'move' }],
};
const receiptPayload: ChatMessagePayload = {
  kind: 'receipt',
  proposalRef: 'message-1',
  status: 'confirmed',
  edited: true,
};
const assistant: StreamedMessage = {
  id: 'message-2',
  role: 'assistant',
  content: 'You have two boxes.',
  payload: turnPayload,
  created_at: '2026-08-01T12:00:00.000Z',
};
const stored: StoredChatMessage = { ...assistant, role: 'system' };
const events = [
  { type: 'activity', tool: 'search-inventory' },
  { type: 'text', delta: 'You have ' },
  { type: 'proposal', proposal: proposals[1] },
  { type: 'done', message: assistant },
  { type: 'error', message: 'Could not finish the reply.' },
] as const satisfies readonly ChatStreamEvent[];
const detail: ChatThreadDetail = {
  thread: {
    id: 'thread-1',
    title: 'Gloves',
    pinned: false,
    archived: false,
    last_message_preview: null,
    last_message_at: null,
    created_at: '2026-08-01T12:00:00.000Z',
  },
  messages: [stored],
};
const edits: ChatProposalEdits[] = [
  { tool: 'adjust-quantity', delta: -1 },
  { tool: 'move-stock', quantity: 2 },
  { tool: 'add-inventory', quantities: [2] },
];

// @ts-expect-error assistant SSE messages cannot claim the user role
const invalidStreamRole: StreamedMessage = { ...assistant, role: 'user' };
// @ts-expect-error proposal variants require their identifying fields
const invalidProposal: WriteProposal = { tool: 'move-stock', quantity: 2 };
const invalidReceipt: ChatMessagePayload = {
  kind: 'receipt',
  proposalRef: 'm1',
  // @ts-expect-error receipt states are a closed union
  status: 'pending',
};
// @ts-expect-error stream event variants reject unknown event names
const invalidEvent: ChatStreamEvent = { type: 'complete', message: assistant };

void proposals;
void receiptPayload;
void events;
void detail;
void edits;
void invalidStreamRole;
void invalidProposal;
void invalidReceipt;
void invalidEvent;
