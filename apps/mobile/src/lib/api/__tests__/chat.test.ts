import type { WriteProposal } from '@procuremate/shared-types';

import {
  cancelChatProposal,
  chatMessagePayloadSchema,
  chatStreamEventSchema,
  confirmChatProposal,
  createChatThread,
  loadChatThread,
  loadChatThreads,
  writeProposalSchema,
} from '../chat';

const THREAD = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-08-01T12:00:00.000Z';
const summary = {
  id: THREAD,
  title: 'Glove inventory',
  pinned: false,
  archived: false,
  last_message_preview: null,
  last_message_at: null,
  created_at: NOW,
};
const assistant = {
  id: MESSAGE,
  role: 'assistant' as const,
  content: 'You have two boxes.',
  payload: null,
  created_at: NOW,
};

const actionProposal = {
  tool: 'action',
  kind: 'receiving.check-in',
  display: {
    title: 'Check in Gloves',
    rows: [{ label: 'Item', value: 'Gloves' }],
    consequence: 'Lands in the Receiving room to be placed',
  },
  payload: { inventoryItemId: 'item-1', quantity: 12, nested: { tags: ['a', 1, null] } },
  numbers: [{ key: 'quantity', label: 'Quantity', value: 12, min: 1 }],
} as const satisfies WriteProposal;

const proposals = [
  actionProposal,
  {
    tool: 'add-inventory',
    items: [{ name: 'Gloves', quantity: 2, unit: 'box' }],
    roomId: null,
    roomName: null,
  },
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
    suggestedVendor: null,
    currentVendor: 'Supply Co',
    itemId: 'item-1',
  },
  { tool: 'set-optimization-mode', newMode: 'smart' },
  {
    tool: 'confirm-invoice',
    invoiceId: 'invoice-1',
    vendorName: 'Supply Co',
    lines: [{ inventoryItemId: 'item-1', displayName: 'Gloves', quantity: 2, unitPrice: 3.5 }],
  },
  { tool: 'add-vendor', name: 'Supply Co', website: 'https://supply.example', tier: 1 },
  { tool: 'remove-vendor', vendorId: 'vendor-1', vendorName: 'Supply Co' },
  {
    tool: 'edit-inventory',
    itemId: 'item-1',
    itemName: 'Gloves',
    diff: { reorderPoint: { from: null, to: 4 } },
  },
  { tool: 'find-savings', scope: 'item', itemId: 'item-1', itemName: 'Gloves' },
  { tool: 'find-savings', scope: 'bulk', eligibleCount: 3 },
  {
    tool: 'file-intake',
    attachment: { path: 'org/org-1/chat/file.pdf', mime: 'application/pdf', name: 'file.pdf' },
    detected: 'invoice',
    summary: {
      vendorName: 'Supply Co',
      lineItemCount: 1,
      items: [{ name: '', quantity: 1, unit: '' }],
    },
    lines: [{ inventoryItemId: '', displayName: '', quantity: 2, unitPrice: 3.5 }],
    available: ['create-invoice'],
    suggested: ['create-invoice'],
  },
] as const satisfies readonly WriteProposal[];

describe('Argus wire schemas', () => {
  it.each(proposals)('accepts the exact $tool proposal variant', (proposal) => {
    expect(writeProposalSchema.parse(proposal)).toEqual(proposal);
  });

  it('accepts an action envelope with only its required display', () => {
    const minimal = {
      tool: 'action',
      kind: 'team.invite',
      display: { title: 'Invite alex@example.com', rows: [] },
      payload: {},
    } satisfies WriteProposal;
    expect(writeProposalSchema.parse(minimal)).toEqual(minimal);
  });

  it.each([
    ['top-level', { ...actionProposal, capability: 'team' }],
    ['display', { ...actionProposal, display: { ...actionProposal.display, icon: 'x' } }],
    [
      'row',
      {
        ...actionProposal,
        display: {
          ...actionProposal.display,
          rows: [{ label: 'Item', value: 'Gloves', tone: 'x' }],
        },
      },
    ],
    ['number', { ...actionProposal, numbers: [{ ...actionProposal.numbers[0], max: 99 }] }],
    ['empty kind', { ...actionProposal, kind: ' ' }],
    ['empty title', { ...actionProposal, display: { ...actionProposal.display, title: '' } }],
    [
      'empty number key',
      { ...actionProposal, numbers: [{ ...actionProposal.numbers[0], key: '' }] },
    ],
    [
      'non-finite value',
      { ...actionProposal, numbers: [{ ...actionProposal.numbers[0], value: NaN }] },
    ],
    ['missing payload', { ...actionProposal, payload: undefined }],
  ])('rejects an action envelope with a bad %s', (_label, proposal) => {
    expect(writeProposalSchema.safeParse(proposal).success).toBe(false);
  });

  it('parses null, turn, and receipt payloads without accepting extra fields', () => {
    expect(chatMessagePayloadSchema.parse(null)).toBeNull();
    expect(
      chatMessagePayloadSchema.parse({
        kind: 'turn',
        readSummary: [{ tool: 'search-inventory', resultCount: 1 }],
        proposal: proposals[0],
        suggestions: [{ label: 'Move two', prompt: 'Move two boxes', tone: 'move' }],
      }),
    ).toMatchObject({ kind: 'turn' });
    expect(
      chatMessagePayloadSchema.parse({
        kind: 'receipt',
        proposalRef: MESSAGE,
        status: 'failed',
        error: 'permission denied',
      }),
    ).toMatchObject({ kind: 'receipt', status: 'failed' });
    expect(
      chatMessagePayloadSchema.safeParse({ kind: 'receipt', proposalRef: MESSAGE, status: 'done' })
        .success,
    ).toBe(false);
    expect(writeProposalSchema.safeParse({ ...proposals[4], unexpected: true }).success).toBe(
      false,
    );
  });

  it('parses typed native and signed-handoff follow-ups and rejects arbitrary routes', () => {
    const base = { kind: 'turn', readSummary: [{ tool: 'find-feature', resultCount: 1 }] };
    expect(
      chatMessagePayloadSchema.parse({
        ...base,
        suggestions: [
          {
            label: 'Open requests',
            prompt: 'Open requests',
            destination: {
              kind: 'product',
              path: '/requests',
              mobile: { kind: 'native', destination: { screen: 'requests' } },
            },
          },
          {
            label: 'Open camera setup',
            prompt: 'Open camera setup',
            destination: {
              kind: 'product',
              path: '/camera',
              mobile: { kind: 'web_handoff', destination: 'camera' },
            },
          },
        ],
      }),
    ).toMatchObject({ kind: 'turn', suggestions: expect.any(Array) });

    expect(
      chatMessagePayloadSchema.safeParse({
        ...base,
        suggestions: [
          {
            label: 'Leave ProcureMate',
            prompt: 'Leave',
            destination: {
              kind: 'product',
              path: 'https://evil.example',
              mobile: { kind: 'native', destination: { screen: 'home' } },
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it.each([
    { type: 'activity', tool: 'search-inventory' },
    { type: 'text', delta: 'You have ' },
    { type: 'proposal', proposal: proposals[1] },
    { type: 'done', message: assistant },
    { type: 'error', message: 'Could not finish the reply.' },
  ])('accepts the exact $type stream event', (event) => {
    expect(chatStreamEventSchema.parse(event)).toEqual(event);
  });

  it('rejects unknown and cross-variant stream fields', () => {
    expect(chatStreamEventSchema.safeParse({ type: 'complete', message: assistant }).success).toBe(
      false,
    );
    expect(
      chatStreamEventSchema.safeParse({ type: 'text', delta: 'ok', tool: 'wrong branch' }).success,
    ).toBe(false);
  });
});

describe('Argus JSON API', () => {
  const get = jest.fn();
  const request = jest.fn();
  const client = { get, request };

  beforeEach(() => jest.clearAllMocks());

  it('loads source-backed threads and exact transcript routes with cancellation', async () => {
    const signal = new AbortController().signal;
    get.mockResolvedValueOnce([summary]).mockResolvedValueOnce({
      thread: summary,
      messages: [{ ...assistant, role: 'user', content: 'How many gloves?', payload: null }],
    });

    await expect(loadChatThreads({ client, signal })).resolves.toEqual([summary]);
    await expect(loadChatThread(THREAD, { client, signal })).resolves.toMatchObject({
      thread: summary,
    });
    expect(get).toHaveBeenNthCalledWith(1, '/api/chat/threads', expect.anything(), { signal });
    expect(get).toHaveBeenNthCalledWith(2, `/api/chat/threads/${THREAD}`, expect.anything(), {
      signal,
    });
  });

  it('creates a thread and resolves proposals through exact UUID-qualified routes', async () => {
    request
      .mockResolvedValueOnce(summary)
      .mockResolvedValueOnce({
        ...assistant,
        payload: { kind: 'receipt', proposalRef: MESSAGE, status: 'confirmed' },
      })
      .mockResolvedValueOnce({
        ...assistant,
        payload: { kind: 'receipt', proposalRef: MESSAGE, status: 'cancelled' },
      });

    await createChatThread({ title: 'Gloves', client });
    await confirmChatProposal(
      MESSAGE,
      { edits: { tool: 'move-stock', quantity: 2 }, roomId: null },
      { client },
    );
    await cancelChatProposal(MESSAGE, { client });

    expect(request).toHaveBeenNthCalledWith(1, '/api/chat/threads', expect.anything(), {
      body: { title: 'Gloves' },
      method: 'POST',
    });
    expect(request).toHaveBeenNthCalledWith(
      2,
      `/api/chat/proposals/${MESSAGE}/confirm`,
      expect.anything(),
      {
        body: { edits: { tool: 'move-stock', quantity: 2 }, roomId: null },
        method: 'POST',
      },
    );
    expect(request).toHaveBeenNthCalledWith(
      3,
      `/api/chat/proposals/${MESSAGE}/cancel`,
      expect.anything(),
      { body: {}, method: 'POST' },
    );
  });

  it('rejects malformed route IDs before any authenticated IO', async () => {
    expect(() => loadChatThread('../foreign', { client })).toThrow();
    expect(() => confirmChatProposal('not-a-uuid', {}, { client })).toThrow();
    expect(() => cancelChatProposal('not-a-uuid', { client })).toThrow();
    expect(get).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('sends whole-number action corrections keyed by the envelope and refuses anything else', async () => {
    request.mockResolvedValueOnce({
      ...assistant,
      payload: { kind: 'receipt', proposalRef: MESSAGE, status: 'confirmed', edited: true },
    });

    await confirmChatProposal(
      MESSAGE,
      { edits: { tool: 'action', numbers: { quantity: 9 } } },
      { client },
    );
    expect(request).toHaveBeenCalledWith(
      `/api/chat/proposals/${MESSAGE}/confirm`,
      expect.anything(),
      { body: { edits: { tool: 'action', numbers: { quantity: 9 } } }, method: 'POST' },
    );

    expect(() =>
      confirmChatProposal(
        MESSAGE,
        { edits: { tool: 'action', numbers: { quantity: 1.5 } } },
        { client },
      ),
    ).toThrow();
    expect(() =>
      confirmChatProposal(
        MESSAGE,
        // The wire shape is exact: a stray field is a client bug, not a hint.
        { edits: { tool: 'action', numbers: { quantity: 9 }, kind: 'x' } as never },
        { client },
      ),
    ).toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
