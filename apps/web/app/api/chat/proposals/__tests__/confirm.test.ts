import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { z } from 'zod';
import { ACTIONS_BY_KIND, type ActionDefinition } from '@/lib/chat/actions';
import { markRecPurchased } from '@/lib/chat/actions/purchasing';
import type { NextRequest } from 'next/server';
import { POST } from '../[messageId]/confirm/route';
import type { WriteProposal } from '@/lib/chat/types';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn().mockResolvedValue({
    userId: 'u-1',
    organizationId: 'org-1',
    organizationName: 'Acme',
    vertical: 'medical_clinic',
    role: 'owner',
    email: 't@t',
  }),
}));

vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: vi.fn().mockResolvedValue(null) }));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}));

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: serviceClient }));

// The engines behind the two action-envelope proof actions. Confirm must reach
// them through the registry with the (possibly edited) payload — nothing else.
vi.mock('@/lib/team/invite', () => ({ inviteTeammate: vi.fn() }));
vi.mock('@/lib/receiving/stock-delivery-load', () => ({ stockDelivery: vi.fn() }));
vi.mock('@/lib/notifications/low-stock-alert', () => ({ scheduleLowStockRefresh: vi.fn() }));

// Nothing here asserts on Sentry — the mock exists so the first test's dynamic
// import of the route doesn't evaluate the real @sentry/nextjs graph (~0.6s
// warm, several seconds under full-suite CPU load) inside its 5s timeout budget.
// Same fix as embedded-checkout-panel.test.tsx (#682). Every member the route's
// import graph touches (lib/api/respond.ts, lib/logger.ts, lib/observability/*)
// is provided, because vitest throws on access to an export a mock omits.
vi.mock('@sentry/nextjs', () => ({
  captureCheckIn: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  flush: vi.fn(),
  getTraceData: vi.fn(() => ({})),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  setTag: vi.fn(),
  setUser: vi.fn(),
}));

import { getSession } from '@/lib/auth/session';
import { inviteTeammate } from '@/lib/team/invite';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

beforeEach(() => vi.clearAllMocks());

const MSG_ID = '11111111-1111-4111-8111-111111111111';

interface MockOpts {
  message?: { id: string; thread_id: string; payload: unknown } | null;
  existingReceipts?: { id: string }[];
  capabilities?: string[];
  rpcThrows?: boolean;
  // Simulate the unique-receipt index rejecting a concurrent claim (SQLSTATE
  // 23505) — the route must 409 without dispatching the write.
  claimConflict?: boolean;
  // Simulate the failure-downgrade UPDATE matching 0 rows (e.g. RLS with no
  // chat_messages UPDATE policy) — `.select().single()` returns no data.
  updateDenied?: boolean;
}

// Build a supabase client whose behavior depends on which `from(table)` chain
// is invoked. Only the chains the route actually uses are mocked.
function buildMockClient(opts: MockOpts = {}) {
  const message =
    opts.message === undefined
      ? {
          id: MSG_ID,
          thread_id: 'thread-1',
          payload: {
            kind: 'turn',
            proposal: {
              tool: 'snooze-rec',
              recId: 'r-1',
              humanLabel: 'Bandages',
              until: '2026-12-01T00:00:00Z',
            } satisfies WriteProposal,
          },
        }
      : opts.message;
  const existingReceipts = opts.existingReceipts ?? [];
  const capabilities = opts.capabilities ?? ['recommendation.act', 'inventory.create'];

  const insertedReceipts: unknown[] = [];

  const sb = {
    from: vi.fn((table: string) => {
      if (table === 'chat_messages') {
        return {
          // Two distinct select chains: the proposal lookup (.eq.eq.maybeSingle)
          // and the idempotency scan (.eq.eq.contains). Both share an entry
          // point, so route through `select` and return a chain whose terminal
          // method matches what the route calls next.
          select: vi.fn(() => {
            const proposalChain = {
              maybeSingle: vi.fn().mockResolvedValue({ data: message, error: null }),
            };
            const idempotencyChain = Promise.resolve({ data: existingReceipts, error: null });
            return {
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  // Returned object exposes both terminals; whichever the route
                  // calls is the one that resolves.
                  maybeSingle: proposalChain.maybeSingle,
                  contains: vi.fn().mockReturnValue(idempotencyChain),
                }),
              }),
            };
          }),
          insert: vi.fn((row: unknown) => {
            insertedReceipts.push(row);
            return {
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue(
                  opts.claimConflict
                    ? { data: null, error: { code: '23505', message: 'duplicate key' } }
                    : {
                        data: {
                          id: 'm-receipt',
                          role: 'assistant',
                          content: (row as { content: string }).content,
                          payload: (row as { payload: unknown }).payload,
                          created_at: '2026-05-23T00:00:00Z',
                        },
                        error: null,
                      },
                ),
              }),
              // Allow `insert(...)` without `.select()` (used by the 403 path
              // which doesn't need the inserted row back).
              then: undefined,
            };
          }),
          // The failed-dispatch path downgrades the claim in place, and the
          // find-savings path patches its dynamic text — both via update().
          update: vi.fn((row: unknown) => ({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue(
                    opts.updateDenied
                      ? { data: null, error: { code: 'PGRST116', message: 'no rows updated' } }
                      : {
                          data: {
                            id: 'm-receipt',
                            role: 'assistant',
                            content: (row as { content: string }).content,
                            payload: (row as { payload?: unknown }).payload ?? {
                              kind: 'receipt',
                              proposalRef: MSG_ID,
                              status: 'confirmed',
                            },
                            created_at: '2026-05-23T00:00:00Z',
                          },
                          error: null,
                        },
                  ),
                }),
              }),
            }),
          })),
        };
      }
      if (table === 'users') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { role: 'owner' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'role_capabilities') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: capabilities.map((c) => ({ capability: c })),
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'inventory_items') {
        // check-in-delivery's confirm reads the item's current name, org-scoped.
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { display_name: 'Nitrile Gloves' },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {};
    }),
    rpc: vi.fn(() => {
      if (opts.rpcThrows) {
        return Promise.resolve({ data: null, error: { message: 'temporary failure: boom' } });
      }
      return Promise.resolve({ data: null, error: null });
    }),
    _insertedReceipts: insertedReceipts,
  };
  serviceClient.mockReturnValue(sb);
  return sb;
}

function makeReq(): NextRequest {
  return new Request('http://test/api/chat/proposals/' + MSG_ID + '/confirm', {
    method: 'POST',
  }) as unknown as NextRequest;
}

/** A confirm carrying a selection body — the shape the file-intake card posts. */
function makeReqWithBody(body: unknown): NextRequest {
  return new Request('http://test/api/chat/proposals/' + MSG_ID + '/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

/** A staged file-intake proposal offering both the invoice and inventory paths. */
function fileIntakeMessage() {
  return {
    id: MSG_ID,
    thread_id: 'thread-1',
    payload: {
      kind: 'turn',
      proposal: {
        tool: 'file-intake',
        attachment: { path: 'org/o-1/x.pdf', mime: 'application/pdf', name: 'x.pdf' },
        detected: 'invoice',
        summary: { vendorName: 'Acme', lineItemCount: 1 },
        lines: null,
        available: ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'],
        suggested: ['create-invoice'],
      } satisfies WriteProposal,
    },
  };
}

describe('POST /api/chat/proposals/[messageId]/confirm', () => {
  it('refuses savings research without AI credit before claiming a receipt or dispatching work', async () => {
    const { createClient } = await import('@/lib/supabase/server');
    const { assertAiCredit } = await import('@/lib/ai-credit/gate');
    const sb = buildMockClient({
      message: {
        id: MSG_ID,
        thread_id: 'thread-1',
        payload: {
          kind: 'turn',
          proposal: {
            tool: 'find-savings',
            scope: 'item',
            itemId: '11111111-1111-4111-8111-111111111112',
            itemName: 'Beans',
          } satisfies WriteProposal,
        },
      },
    });
    vi.mocked(createClient).mockResolvedValueOnce(sb as never);
    vi.mocked(assertAiCredit).mockResolvedValueOnce(new Response(null, { status: 402 }));
    const response = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(response.status).toBe(402);
    expect(sb._insertedReceipts).toEqual([]);
    expect(sb.rpc).not.toHaveBeenCalled();
  });
  it('refuses procurement before claiming or executing a persisted proposal', async () => {
    const { createClient } = await import('@/lib/supabase/server');
    const sb = buildMockClient();
    vi.mocked(createClient).mockResolvedValue(sb as never);
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(new Response(null, { status: 403 }));
    const response = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(response.status).toBe(403);
    expect(sb.rpc).not.toHaveBeenCalled();
    expect(sb._insertedReceipts).toEqual([]);
  });
  it('rejects an incompatible mobile bundle before loading a proposal', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const req = new Request('http://test/api/chat/proposals/' + MSG_ID + '/confirm', {
      method: 'POST',
      headers: { 'X-ProcureMate-Mobile-Version': '0' },
    }) as unknown as NextRequest;

    const res = await POST(req, { params: Promise.resolve({ messageId: MSG_ID }) });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'mobile_version' },
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('returns 404 when the proposal message does not exist in this org', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient({ message: null }));

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(404);
  });

  it('returns 409 when the proposal already has a receipt in the thread', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(
      buildMockClient({ existingReceipts: [{ id: 'r-existing' }] }),
    );

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(409);
  });

  it('returns 403 and writes a failed receipt when capability is denied', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({ capabilities: [] }); // no recommendation.act
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(403);
    // A failed receipt must have been persisted alongside the 403.
    const inserts = sb._insertedReceipts as { payload: { status: string; error: string } }[];
    expect(inserts.length).toBe(1);
    expect(inserts[0]?.payload.status).toBe('failed');
    expect(inserts[0]?.payload.error).toBe('permission denied');
  });

  it('refreshes the low-stock alert after Argus removes an item', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(
      buildMockClient({
        message: {
          id: MSG_ID,
          thread_id: 'thread-1',
          payload: {
            kind: 'turn',
            proposal: {
              tool: 'soft-remove-item',
              itemId: '99999999-9999-4999-8999-999999999999',
              itemName: 'Nitrile Gloves',
              reason: 'duplicate',
            } satisfies WriteProposal,
          },
        },
        capabilities: ['inventory.soft_remove'],
      }),
    );

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(200);
    // A removal writes no count, so the minute sweep cannot see it.
    expect(scheduleLowStockRefresh).toHaveBeenCalledWith('org-1');
  });

  // file-intake declares only `invoice.confirm`, but confirming it with
  // add-inventory selected reaches confirmAddInventory. Gating on the declared
  // capability alone let a user without `inventory.create` stock items through
  // an attachment.
  it('denies a file-intake that stocks items when inventory.create is missing', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({
      message: fileIntakeMessage(),
      capabilities: ['invoice.confirm'], // deliberately without inventory.create
    });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(
      makeReqWithBody({ selectedActions: ['create-invoice', 'add-inventory'] }),
      { params: Promise.resolve({ messageId: MSG_ID }) },
    );
    expect(res.status).toBe(403);
    const inserts = sb._insertedReceipts as { payload: { status: string; error: string } }[];
    expect(inserts[0]?.payload.status).toBe('failed');
    expect(inserts[0]?.payload.error).toBe('permission denied');
  });

  // save-receipt applies inventory implicitly (executableActions), and
  // normalizeSelection strips a sibling add-inventory — so a gate keyed off the
  // raw selection would wave this through.
  it('denies a save-receipt file-intake without inventory.create', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({
      message: fileIntakeMessage(),
      capabilities: ['invoice.confirm'],
    });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReqWithBody({ selectedActions: ['save-receipt'] }), {
      params: Promise.resolve({ messageId: MSG_ID }),
    });
    expect(res.status).toBe(403);
  });

  // Positive control: the gate must not over-block. An invoice-only confirm
  // writes no inventory, so invoice.confirm alone is sufficient.
  it('allows an invoice-only file-intake with just invoice.confirm', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({
      message: fileIntakeMessage(),
      capabilities: ['invoice.confirm'],
    });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReqWithBody({ selectedActions: ['create-invoice'] }), {
      params: Promise.resolve({ messageId: MSG_ID }),
    });
    expect(res.status).not.toBe(403);
  });

  // Editable proposals: the client sends only the numbers, and they are
  // re-applied to the SERVER's stored proposal. These pin that the applied
  // values — and the receipt built from them — follow the edit, and that a
  // mismatched edit is refused rather than applied to the wrong action.
  describe('edited proposals', () => {
    function adjustMessage() {
      return {
        id: MSG_ID,
        thread_id: 'thread-1',
        payload: {
          kind: 'turn',
          proposal: {
            tool: 'adjust-quantity',
            itemId: '99999999-9999-4999-8999-999999999999',
            itemName: 'Nitrile Gloves',
            delta: -5,
            reason: 'used on shift',
          } satisfies WriteProposal,
        },
      };
    }

    it('writes a receipt describing the edited number, not the staged one', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: adjustMessage(),
        capabilities: ['inventory.adjust'],
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReqWithBody({ edits: { tool: 'adjust-quantity', delta: -8 } }), {
        params: Promise.resolve({ messageId: MSG_ID }),
      });
      expect(res.status).toBe(200);
      const inserts = sb._insertedReceipts as {
        content: string;
        payload: { edited?: boolean };
      }[];
      expect(inserts[0]?.content).toContain('-8');
      expect(inserts[0]?.content).not.toContain('-5');
      expect(inserts[0]?.payload.edited).toBe(true);

      // The receipt agreeing with the edit is not enough — the DISPATCH has to
      // use the edited proposal too. Asserting only the receipt let a mutation
      // that dispatched the STALE proposal pass the whole suite, which would
      // write -5 to the ledger under a receipt reading -8.
      const rpc = sb.rpc as unknown as ReturnType<typeof vi.fn>;
      const deltas = rpc.mock.calls.map((c) => (c[1] as { p_delta?: number } | undefined)?.p_delta);
      expect(deltas).toContain(-8);
      expect(deltas).not.toContain(-5);
    });

    // Zod's `.safeParse(...).data` is undefined when ANY field fails, so a
    // rejected edit used to collapse to "no edit" and confirm the ORIGINAL
    // number under a success receipt. Reachable from the UI: NumberField
    // accepts 1e21 because Number.isInteger(1e21) is true, while Zod's .int()
    // (Number.isSafeInteger) rejects it.
    it.each([
      ['a fractional delta', { tool: 'adjust-quantity', delta: 2.5 }],
      ['an unsafe integer', { tool: 'adjust-quantity', delta: 1e21 }],
      ['a zero-unit move', { tool: 'move-stock', quantity: 0 }],
    ])('rejects %s instead of confirming the staged number', async (_label, edits) => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      // Deliberately NO mockResolvedValueOnce here: the route rejects the body
      // before it ever builds a client. Queuing one would leave it unconsumed
      // and leak into the next test.
      const res = await POST(makeReqWithBody({ edits }), {
        params: Promise.resolve({ messageId: MSG_ID }),
      });
      expect(res.status).toBe(422);
      // The rejection happens before any client is created, so nothing could
      // have been claimed or dispatched.
      expect(createClient).not.toHaveBeenCalled();
    });

    it('does not mark an edit that changed nothing', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: adjustMessage(),
        capabilities: ['inventory.adjust'],
      });
      createClient.mockResolvedValueOnce(sb);

      await POST(makeReqWithBody({ edits: { tool: 'adjust-quantity', delta: -5 } }), {
        params: Promise.resolve({ messageId: MSG_ID }),
      });
      const inserts = sb._insertedReceipts as { payload: { edited?: boolean } }[];
      expect(inserts[0]?.payload.edited).toBeUndefined();
    });

    it('refuses an edit aimed at a different tool than the staged one', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: adjustMessage(),
        capabilities: ['inventory.adjust'],
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReqWithBody({ edits: { tool: 'move-stock', quantity: 3 } }), {
        params: Promise.resolve({ messageId: MSG_ID }),
      });
      expect(res.status).toBe(422);
      // Nothing was claimed or dispatched.
      expect(sb._insertedReceipts.length).toBe(0);
    });

    it('refuses a zero delta, which would write a no-op ledger row', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: adjustMessage(),
        capabilities: ['inventory.adjust'],
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReqWithBody({ edits: { tool: 'adjust-quantity', delta: 0 } }), {
        params: Promise.resolve({ messageId: MSG_ID }),
      });
      expect(res.status).toBe(422);
    });
  });

  // Action envelopes: one `tool: 'action'` proposal shape for every registry
  // entry, gated by the entry's own declaration and dispatched through
  // confirmAction, whose sentence becomes the receipt.
  describe('action proposals', () => {
    const ITEM = '99999999-9999-4999-8999-999999999999';
    const REC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    function actionMessage(proposal: Extract<WriteProposal, { tool: 'action' }>) {
      return { id: MSG_ID, thread_id: 'thread-1', payload: { kind: 'turn', proposal } };
    }
    const inviteProposal = (payload: Record<string, unknown>) =>
      actionMessage({
        tool: 'action',
        kind: 'team.invite',
        display: { title: 'Invite new@acme.test', rows: [] },
        payload,
      });
    const checkInProposal = () =>
      actionMessage({
        tool: 'action',
        kind: 'receiving.check-in',
        display: { title: 'Check in Nitrile Gloves', rows: [] },
        payload: { inventoryItemId: ITEM, recommendationId: REC, quantity: 5 },
        numbers: [{ key: 'quantity', label: 'Quantity received', value: 5, min: 1 }],
      });
    // A confirm as the browser sends it, host header included, so the origin
    // an action hands its engine is the deployed one rather than the fallback.
    const makeHostedReq = (body?: unknown) =>
      new Request('http://test/api/chat/proposals/' + MSG_ID + '/confirm', {
        method: 'POST',
        headers: { host: 'app.test', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }) as unknown as NextRequest;

    it('dispatches through the registry and patches the receipt with the confirm sentence', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      vi.mocked(inviteTeammate).mockResolvedValueOnce({
        emailSent: true,
        suppressed: false,
        acceptUrl: 'http://test/invite/accept?token=tok-1',
      });
      const sb = buildMockClient({
        message: inviteProposal({ email: 'new@acme.test', role: 'staff' }),
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeHostedReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { content: string; payload: { status: string } };
      };
      expect(body.data.payload.status).toBe('confirmed');
      expect(body.data.content).toBe('✓ Invited new@acme.test as staff.');
      // The engine ran with the persisted payload and the request's origin.
      expect(inviteTeammate).toHaveBeenCalledWith(
        sb,
        expect.objectContaining({ organizationId: 'org-1' }),
        { email: 'new@acme.test', role: 'staff', origin: 'https://app.test' },
      );
      // The claim was placed BEFORE the write, with a placeholder the sentence replaced.
      const inserts = sb._insertedReceipts as { content: string }[];
      expect(inserts[0]?.content).toBe('✓ Processing…');
    });

    it('returns 403 and a failed receipt for staff, never reaching the engine', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      vi.mocked(getSession).mockResolvedValueOnce({
        userId: 'u-2',
        organizationId: 'org-1',
        organizationName: 'Acme',
        vertical: 'medical_clinic',
        role: 'staff',
        email: 's@t',
      });
      const sb = buildMockClient({
        message: inviteProposal({ email: 'new@acme.test', role: 'staff' }),
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
      expect(res.status).toBe(403);
      const inserts = sb._insertedReceipts as { payload: { status: string; error: string } }[];
      expect(inserts).toHaveLength(1);
      expect(inserts[0]?.payload).toMatchObject({ status: 'failed', error: 'permission denied' });
      expect(inviteTeammate).not.toHaveBeenCalled();
    });

    it('returns 400 for a kind the registry does not know', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: actionMessage({
          tool: 'action',
          kind: 'org.delete',
          display: { title: 'Delete the org', rows: [] },
          payload: {},
        }),
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
      expect(res.status).toBe(400);
      expect(sb._insertedReceipts).toHaveLength(0);
    });

    it('applies an edited number to the payload the engine receives and to the receipt', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      vi.mocked(stockDelivery).mockResolvedValueOnce({
        unmatched: [],
        linesApplied: 1,
        receivedMatched: 1,
        pricedLines: [],
      });
      const sb = buildMockClient({ message: checkInProposal() });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        makeHostedReq({ edits: { tool: 'action', numbers: { quantity: 7 } } }),
        {
          params: Promise.resolve({ messageId: MSG_ID }),
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { content: string } };
      expect(body.data.content).toBe('✓ Checked in 7 × Nitrile Gloves into Receiving.');
      // The claim persisted the edit flag; the later patch touches only `content`.
      const inserts = sb._insertedReceipts as { payload: { edited?: boolean } }[];
      expect(inserts[0]?.payload.edited).toBe(true);
      const line = vi.mocked(stockDelivery).mock.calls[0]?.[1].lines[0];
      expect(line).toMatchObject({ inventory_item_id: ITEM, recommendation_id: REC, quantity: 7 });
    });

    it('rejects an edit to a number the card did not declare', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({ message: checkInProposal() });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        makeReqWithBody({ edits: { tool: 'action', numbers: { inventoryItemId: 1 } } }),
        { params: Promise.resolve({ messageId: MSG_ID }) },
      );
      expect(res.status).toBe(422);
      expect(stockDelivery).not.toHaveBeenCalled();
      expect(sb._insertedReceipts).toHaveLength(0);
    });

    // A row staged before the action's schema changed (or edited outside the
    // declared numbers) must fail at confirm with a sentence, not run.
    it('downgrades to a failed receipt when the stored payload no longer parses', async () => {
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient({
        message: inviteProposal({ email: 'not-an-email', role: 'staff' }),
      });
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { content: string; payload: { status: string; error?: string } };
      };
      expect(body.data.payload).toMatchObject({ status: 'failed', error: 'invalid input' });
      expect(body.data.content).toBe(
        "Couldn't complete that — That card no longer matches its action — ask for it again.",
      );
      expect(inviteTeammate).not.toHaveBeenCalled();
    });
  });

  it('returns 200 and dispatches the RPC on the happy path', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient();
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(200);
    // snooze-rec proposal → snooze_recommendation RPC.
    expect(sb.rpc).toHaveBeenCalledWith(
      'snooze_recommendation',
      expect.objectContaining({ p_rec: 'r-1' }),
    );
    const body = (await res.json()) as {
      ok: boolean;
      data: { content: string; payload: { status: string; proposalRef: string } };
    };
    expect(body.ok).toBe(true);
    expect(body.data.payload.status).toBe('confirmed');
    expect(body.data.payload.proposalRef).toBe(MSG_ID);
    // The snooze date is the ISO day, never a server-locale render (which, in
    // UTC on Vercel, was off by one for US evenings).
    expect(body.data.content).toBe('✓ Snoozed Bandages until 2026-12-01.');
  });

  it('reports FAILURE (not false success) when the dispatch throws and the downgrade UPDATE is denied by RLS', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    // The write dispatch throws (rpc error) AND the in-place downgrade UPDATE
    // matches 0 rows — exactly the chat_messages-missing-UPDATE-policy bug.
    // The route must still return a `failed` receipt, never the optimistic
    // "confirmed" claim text.
    const sb = buildMockClient({ rpcThrows: true, updateDenied: true });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { content: string; payload: { status: string; error?: string } };
    };
    expect(body.data.payload.status).toBe('failed');
    expect(body.data.content).toMatch(/couldn't complete/i);
  });

  it('returns 409 and does NOT dispatch the write when a concurrent claim wins the race', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    // Idempotency scan finds nothing (the sibling hasn't committed when we
    // read), but the claim INSERT loses to the unique receipt index.
    const sb = buildMockClient({ claimConflict: true });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(409);
    // The write must never run — this is the whole point of claim-before-write.
    expect(sb.rpc).not.toHaveBeenCalled();
  });
});

/**
 * The confirm-time procurement gate, asked about an ACTION ENVELOPE.
 *
 * Every envelope proposal persists `tool: 'action'`, so a gate that reads
 * `proposal.tool` answers "not procurement" for all of them however they are
 * declared — while the turn loop's build-time gate, which reads the tool name,
 * refuses. That split would make the chat confirm the one seam looser than the
 * HTTP route behind it. These tests hold the two gates to the same name.
 */
describe('POST /api/chat/proposals/[messageId]/confirm — procurement gate on registry actions', () => {
  const PROCUREMENT_KIND = 'fixture.procurement';
  const confirmFixture = vi.fn(() => Promise.resolve('✓ Fixture ran.'));

  // A definition carrying the real `mark-rec-purchased` tool, registered under a
  // fixture kind for this block and removed again afterwards, so the route's
  // behaviour is proved independently of when that action reaches `ACTIONS` —
  // and so no other suite sees a mutated registry. The tool NAME is read off the
  // real definition rather than typed as a literal, because that is what the
  // gate keys off: renaming the tool in purchasing.ts without moving the gate
  // list with it fails this test instead of passing against a stale string.
  const fixture: ActionDefinition = {
    kind: PROCUREMENT_KIND,
    tool: {
      name: markRecPurchased.tool.name,
      description: 'a procurement-gated action',
      inputSchema: z.object({}),
    },
    payloadSchema: z.object({}),
    build: () => Promise.reject(new Error('build must never run at confirm')),
    confirm: confirmFixture,
  };
  // The real definition under its own kind, too — added only if the registry
  // does not already carry it, and removed only if this block added it, so the
  // test holds before AND after purchasing.ts is registered without leaving the
  // registry changed for anything else in this file.
  let addedRealDefinition = false;
  beforeAll(() => {
    ACTIONS_BY_KIND[PROCUREMENT_KIND] = fixture;
    if (!ACTIONS_BY_KIND[markRecPurchased.kind]) {
      ACTIONS_BY_KIND[markRecPurchased.kind] = markRecPurchased;
      addedRealDefinition = true;
    }
  });
  afterAll(() => {
    delete ACTIONS_BY_KIND[PROCUREMENT_KIND];
    if (addedRealDefinition) delete ACTIONS_BY_KIND[markRecPurchased.kind];
  });

  const actionMsg = (kind: string, payload: Record<string, unknown> = {}) => ({
    id: MSG_ID,
    thread_id: 'thread-1',
    payload: {
      kind: 'turn',
      proposal: {
        tool: 'action',
        kind,
        display: { title: 'Fixture', rows: [] },
        payload,
      } satisfies WriteProposal,
    },
  });

  it('refuses a procurement-gated registry action for a user outside the Restock allowlist', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({ message: actionMsg(PROCUREMENT_KIND) });
    createClient.mockResolvedValueOnce(sb);
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(new Response(null, { status: 403 }));

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });

    expect(res.status).toBe(403);
    // Refused before the claim and before the engine, exactly as a bespoke
    // procurement proposal is.
    expect(sb._insertedReceipts).toEqual([]);
    expect(confirmFixture).not.toHaveBeenCalled();
  });

  // End to end with no fixture in the chain: the stored kind resolves to the
  // real purchasing definition, whose real tool name must be one the gate list
  // carries. A rename on either side — or dropping the entry from the list —
  // turns this 403 into a confirmed purchase, and this test red.
  it('refuses the real mark-rec-purchased action, resolved through its own kind', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const confirmSpy = vi
      .spyOn(markRecPurchased, 'confirm')
      .mockRejectedValue(new Error('confirm must never run for a refused session'));
    const sb = buildMockClient({
      message: actionMsg(markRecPurchased.kind, {
        recommendationId: '22222222-2222-4222-8222-222222222222',
        expectedQty: 12,
      }),
    });
    createClient.mockResolvedValueOnce(sb);
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(new Response(null, { status: 403 }));

    try {
      const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });

      expect(res.status).toBe(403);
      expect(requireRestockAccess).toHaveBeenCalledTimes(1);
      expect(sb._insertedReceipts).toEqual([]);
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  // The other half: gating every action because envelopes are hard to tell
  // apart would refuse people the buttons admit.
  it('does not ask for Restock access for an action whose route has no procurement gate', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    vi.mocked(inviteTeammate).mockResolvedValueOnce({
      emailSent: true,
      suppressed: false,
      acceptUrl: 'http://test/invite/accept?token=tok-1',
    });
    const sb = buildMockClient({
      message: actionMsg('team.invite', { email: 'new@acme.test', role: 'staff' }),
    });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });

    expect(res.status).toBe(200);
    expect(requireRestockAccess).not.toHaveBeenCalled();
    expect(inviteTeammate).toHaveBeenCalled();
  });
});
