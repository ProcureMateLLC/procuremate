import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { POST } from '../turn/route';

vi.mock('@/lib/ai-credit/gate', () => ({
  // These suites exercise route behavior, not billing. The gate has its own
  // tests (lib/ai-credit); here it always allows so a mocked Supabase client
  // without .rpc doesn't fail every case for the wrong reason.
  assertAiCredit: vi.fn().mockResolvedValue(null),
  hasAiCredit: vi.fn().mockResolvedValue(true),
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

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}));

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: serviceClient }));

vi.mock('@/lib/claude/client', () => ({
  getAnthropic: vi.fn().mockReturnValue({}),
  // All three tiers are needed now that model selection routes through the
  // org's tier (lib/ai-credit/tiers.ts), not just PRIMARY_MODEL.
  PRIMARY_MODEL: 'claude-sonnet-4-6',
  ESCALATION_MODEL: 'claude-opus-4-8',
  FAST_MODEL: 'claude-haiku-4-5',
  VISION_MODEL: 'claude-sonnet-4-6',
}));

vi.mock('@/lib/chat/loop', () => ({
  runChatTurn: vi.fn(),
}));

vi.mock('@/lib/chat/anthropic-stream', () => ({
  createStreamingAnthropic: vi.fn().mockReturnValue({}),
  loadScriptedStreamingAnthropic: vi.fn().mockReturnValue({}),
}));

vi.mock('@/lib/buy-agent/engine', () => ({
  runBuyAgent: vi.fn(),
}));

vi.mock('@/lib/receiving/deliveries-load', () => ({
  loadReceivingData: vi.fn().mockResolvedValue({
    deliveries: [
      {
        recId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        inventoryItemId: '11111111-1111-4111-8111-111111111111',
        name: 'Nitrile Gloves',
        expectedQty: 12,
        category: 'PPE',
      },
    ],
    receivingStock: [],
    rooms: [],
    receivingRoom: null,
  }),
}));

import { runChatTurn } from '@/lib/chat/loop';
import { getSession } from '@/lib/auth/session';
import type { SessionContext } from '@/lib/auth/session';
import type { ToolResult } from '@/lib/chat/types';
import { reportsNotIncludedSentence } from '@/lib/chat/actions/reports';

beforeEach(() => vi.clearAllMocks());

const STAFF_SESSION: SessionContext = {
  userId: 'u-1',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'medical_clinic',
  role: 'staff',
  email: 't@t',
};

// Helper for building a mock supabase client with table-aware responses
function buildMockClient(
  opts: {
    threadExists?: boolean;
    threadError?: { message: string } | null;
    insertResult?: unknown;
    insertError?: { message: string } | null;
    priorMessages?: { role: string; content: string; payload: unknown }[];
    priorMessagesError?: { message: string } | null;
    modelTier?: string | null;
  } = {},
) {
  const threadExists = opts.threadExists ?? true;
  const insertResult = opts.insertResult ?? {
    id: 'm-1',
    role: 'assistant',
    content: 'Hello!',
    payload: null,
    created_at: '2026-05-23T00:00:00Z',
  };
  // Every `.eq()` spy used on a chat_threads lookup, so a test can assert which
  // filters the route applied.
  const threadFilters: ReturnType<typeof vi.fn>[] = [];
  // The history read's `.order()` and every chat_messages `.insert()` row, so a
  // test can assert the read direction and which rows a turn persisted.
  const messagesOrder = vi.fn().mockReturnValue({
    limit: vi.fn().mockResolvedValue({
      data: opts.priorMessages ?? [],
      error: opts.priorMessagesError ?? null,
    }),
  });
  const messageInserts: { role: string; content: string }[] = [];
  const sb = {
    _threadFilters: threadFilters,
    _messagesOrder: messagesOrder,
    _messageInserts: messageInserts,
    from: vi.fn((table: string) => {
      if (table === 'chat_threads') {
        // Self-returning `eq` so the chain doesn't have to be re-nested every
        // time a filter is added. It previously hardcoded exactly two `.eq()`
        // links, so adding the author scope (20260728012940) turned a legitimate
        // 404 into a 500 — a mock-shape failure masquerading as a route bug.
        const chain: {
          eq: ReturnType<typeof vi.fn>;
          maybeSingle: ReturnType<typeof vi.fn>;
        } = {
          eq: vi.fn(() => chain),
          maybeSingle: vi.fn().mockResolvedValue({
            data: threadExists ? { id: 't-1' } : null,
            error: opts.threadError ?? null,
          }),
        };
        threadFilters.push(chain.eq);
        return { select: vi.fn(() => chain) };
      }
      if (table === 'chat_messages') {
        return {
          // History read (statefulness): select → eq → eq → order → limit.
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({ order: messagesOrder }),
            }),
          }),
          // User-message insert (awaited, no select) + assistant insert
          // (.select().single()). Both are recorded in order.
          insert: vi.fn((row: { role: string; content: string }) => {
            messageInserts.push(row);
            return {
              error: null,
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: insertResult,
                  error: opts.insertError ?? null,
                }),
              }),
            };
          }),
        };
      }
      if (table === 'recommendations') {
        // A rec lookup that never matches, so a rec-grounded builder throws its
        // own "not found" guidance.
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'organizations') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { ai_model_tier: opts.modelTier ?? 'balanced' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'users') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              // The capability read: select('role').eq(id).maybeSingle().
              maybeSingle: vi.fn().mockResolvedValue({
                data: { role: 'owner' },
                error: null,
              }),
              // invite-teammate's membership pre-check: nobody has this email yet.
              ilike: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        };
      }
      if (table === 'role_capabilities') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: [{ capability: 'inventory.create' }, { capability: 'recommendation.act' }],
                error: null,
              }),
            }),
          }),
        };
      }
      // inventory_items, vendors, invoices count chains
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            is: vi.fn().mockResolvedValue({ data: [], error: null, count: 0 }),
            gte: vi.fn().mockResolvedValue({ data: [], error: null, count: 0 }),
            count: 0,
          }),
        }),
      };
    }),
  };
  serviceClient.mockReturnValue(sb);
  return sb;
}

describe('POST /api/chat/turn', () => {
  it('rejects an incompatible mobile bundle before entering the chat turn', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      headers: { 'X-ProcureMate-Mobile-Version': '0' },
      body: JSON.stringify({
        threadId: '11111111-1111-4111-8111-111111111111',
        message: 'how much rice do we have?',
      }),
    }) as unknown as NextRequest;

    const res = await POST(req);

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'mobile_version' },
    });
    expect(createClient).not.toHaveBeenCalled();
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it('streams events and persists the assistant message on done', async () => {
    vi.mocked(runChatTurn).mockImplementation((_deps, _input, onEvent) => {
      onEvent?.({ type: 'activity', tool: 'search-inventory' });
      onEvent?.({ type: 'text', delta: 'You have 5 rice.' });
      return Promise.resolve({
        finalText: 'You have 5 rice.',
        readSummary: [{ tool: 'search-inventory', resultCount: 1 }],
        proposal: undefined,
        suggestions: [],
      });
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient());

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '11111111-1111-4111-8111-111111111111',
        message: 'how much rice do we have?',
      }),
    }) as unknown as NextRequest;
    const res = await POST(req);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('"type":"activity"');
    expect(text).toContain('"type":"text"');
    expect(text).toContain('"type":"done"');
  });

  it('dispatches find-feature through the deterministic product guide', async () => {
    vi.mocked(runChatTurn).mockImplementation(async (deps, _input, onEvent) => {
      await expect(
        deps.dispatchTool({ name: 'find-feature', input: { query: 'give someone access' } }),
      ).resolves.toMatchObject({
        kind: 'read',
        resultCount: 1,
        data: {
          matched: true,
          feature: {
            id: 'team-invites',
            destination: { kind: 'product', path: '/settings?tab=members' },
          },
        },
      });
      onEvent?.({ type: 'activity', tool: 'find-feature' });
      return {
        finalText: 'Open Team settings to invite them.',
        readSummary: [{ tool: 'find-feature', resultCount: 1 }],
        proposal: undefined,
        suggestions: [],
      };
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient());

    const response = await POST(
      new Request('http://test/api/chat/turn', {
        method: 'POST',
        body: JSON.stringify({
          threadId: '11111111-1111-4111-8111-111111111111',
          message: 'Where can I give someone access?',
        }),
      }) as unknown as NextRequest,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"tool":"find-feature"');
  });

  it.each(['item-intelligence', 'should-i-buy'])(
    'dispatches %s through the same validated read and rollout gate',
    async (name) => {
      const { itemIntelligenceRead } = await import('@/lib/chat/actions/item-intelligence');
      const { requireRestockAccess } = await import('@/lib/buy/restock-preview-access');
      const { createClient } = await import('@/lib/supabase/server');
      const run = vi.spyOn(itemIntelligenceRead, 'run').mockResolvedValue({
        data: { scope: 'fixture', orderBy: null, stock: null },
        resultCount: 1,
      });
      try {
        const ask = async () => {
          let result: ToolResult | undefined;
          vi.mocked(runChatTurn).mockImplementationOnce(async (deps) => {
            result = await deps.dispatchTool({
              name,
              input: { itemId: '11111111-1111-4111-8111-111111111111' },
            });
            return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
          });
          vi.mocked(createClient).mockResolvedValueOnce(buildMockClient() as never);
          const response = await POST(
            new Request('http://test/api/chat/turn', {
              method: 'POST',
              body: JSON.stringify({
                threadId: '11111111-1111-4111-8111-111111111111',
                message: 'What should I do about this cable?',
              }),
            }) as NextRequest,
          );
          await response.text();
          return result;
        };
        vi.mocked(requireRestockAccess).mockResolvedValueOnce(null);
        expect(await ask()).toMatchObject({
          kind: 'read',
          data: { scope: 'fixture', orderBy: null, stock: null },
        });
        expect(run).toHaveBeenCalledTimes(1);
        const [readContext, readInput] = run.mock.calls[0]!;
        expect(readContext.session.organizationId).toBe('org-1');
        expect(readInput).toEqual({ itemId: '11111111-1111-4111-8111-111111111111' });
        run.mockClear();
        vi.mocked(requireRestockAccess).mockResolvedValueOnce(
          Response.json(
            {
              ok: false,
              error: { message: 'Restock is coming soon.', code: 'restock_unavailable' },
            },
            { status: 403 },
          ),
        );
        expect(await ask()).toMatchObject({ kind: 'error' });
        expect(run).not.toHaveBeenCalled();
      } finally {
        run.mockRestore();
      }
    },
  );

  // The Buy board sits behind the Restock rollout allowlist, and the
  // product guide fails CLOSED when it is not told the answer. So the route must
  // pass the real one each way: a session the gate admits keeps the Open-page
  // button, and a withheld session gets the gate's own sentence instead of a
  // link to a page that will refuse it. The route runs the loop inside the
  // response stream and turns anything thrown there into an error event, so
  // each dispatch result is captured and asserted after the body is read.
  it('hands find-feature the real Restock answer, open and withheld', async () => {
    const { requireRestockAccess } = await import('@/lib/buy/restock-preview-access');
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const ask = async () => {
      let result: ToolResult | undefined;
      vi.mocked(runChatTurn).mockImplementationOnce(async (deps) => {
        result = await deps.dispatchTool({
          name: 'find-feature',
          input: { query: 'place an order' },
        });
        return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
      });
      createClient.mockResolvedValueOnce(buildMockClient());
      const response = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body: JSON.stringify({
            threadId: '11111111-1111-4111-8111-111111111111',
            message: 'Where do I place an order?',
          }),
        }) as unknown as NextRequest,
      );
      expect(await response.text()).not.toContain('"type":"error"');
      return result;
    };

    // Admitted: the Buy board is offered as a page to open.
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(null);
    expect(await ask()).toMatchObject({
      kind: 'read',
      data: {
        matched: true,
        feature: { id: 'place-order', available: true, unavailableReason: null },
      },
    });
    // The gate judges the session the turn authenticated, never a fresh lookup.
    expect(requireRestockAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-1' }));

    // Withheld: no destination, and the refusal is the gate's own sentence.
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(
      Response.json(
        { ok: false, error: { message: 'Restock is coming soon.', code: 'restock_unavailable' } },
        { status: 403 },
      ),
    );
    expect(await ask()).toMatchObject({
      kind: 'read',
      data: {
        matched: true,
        feature: {
          id: 'place-order',
          available: false,
          unavailableReason: 'Restock is coming soon.',
          destination: null,
        },
      },
    });
  });

  // The Savings report is Pro only, so savings-realized must not hand a
  // Starter workspace the figure the page withholds. It relays the same
  // not-included sentence the reports read uses, worded for who is asking,
  // and never runs the loader.
  it('withholds realized savings below Pro and returns the figure on Pro', async () => {
    const { loadBillingPlan } = await import('@/lib/billing/plans-load');
    const reads = await import('@/lib/chat/tools/reads');
    const realized = vi.spyOn(reads, 'savingsRealized').mockResolvedValue({
      total: 1234,
      monthly: [],
      byItem: [{ itemName: 'Gloves', amount: 1234 }],
      truncated: false,
    } as unknown as Awaited<ReturnType<typeof reads.savingsRealized>>);
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const ask = async (plan: 'starter' | 'pro') => {
      let result: ToolResult | undefined;
      vi.mocked(loadBillingPlan).mockResolvedValueOnce({ plan } as Awaited<
        ReturnType<typeof loadBillingPlan>
      >);
      vi.mocked(runChatTurn).mockImplementationOnce(async (deps) => {
        result = await deps.dispatchTool({ name: 'savings-realized', input: {} });
        return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
      });
      createClient.mockResolvedValueOnce(buildMockClient());
      const response = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body: JSON.stringify({
            threadId: '11111111-1111-4111-8111-111111111111',
            message: 'How much have we saved?',
          }),
        }) as unknown as NextRequest,
      );
      expect(await response.text()).not.toContain('"type":"error"');
      return result;
    };

    try {
      const owner = await ask('starter');
      expect(owner).toEqual({
        kind: 'read',
        data: { notIncluded: reportsNotIncludedSentence('owner') },
        resultCount: 0,
      });
      expect(JSON.stringify(owner)).toContain('Settings → Billing');

      vi.mocked(getSession).mockResolvedValueOnce(STAFF_SESSION);
      const staff = await ask('starter');
      expect(staff).toEqual({
        kind: 'read',
        data: { notIncluded: reportsNotIncludedSentence('staff') },
        resultCount: 0,
      });
      expect(JSON.stringify(staff)).not.toContain('Settings → Billing');
      expect(realized).not.toHaveBeenCalled();

      expect(await ask('pro')).toMatchObject({
        kind: 'read',
        resultCount: 1,
        data: { total: 1234 },
      });
      expect(realized).toHaveBeenCalledTimes(1);
    } finally {
      realized.mockRestore();
    }
  });

  // A builder's own guidance ("no recommendation with that id — ground it with
  // list-active-recs") used to be thrown as a plain Error and collapse to the
  // bare category, so the model relayed "not found" with nothing to act on.
  it('forwards a builder ToolError to the model as category + detail', async () => {
    vi.mocked(runChatTurn).mockImplementation(async (deps) => {
      await expect(
        deps.dispatchTool({
          name: 'snooze-rec',
          input: {
            recId: '33333333-3333-4333-8333-333333333333',
            until: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          },
        }),
      ).resolves.toEqual({
        kind: 'error',
        error: 'not found',
        detail: expect.stringContaining('list-active-recs'),
      });
      return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient());

    const res = await POST(
      new Request('http://test/api/chat/turn', {
        method: 'POST',
        body: JSON.stringify({
          threadId: '11111111-1111-4111-8111-111111111111',
          message: 'snooze the bandages rec for a week',
        }),
      }) as unknown as NextRequest,
    );
    expect(res.status).toBe(200);
    // The inner expect runs inside the stream, whose catch turns a failed
    // assertion into an SSE 'error' event — so the turn must have reached
    // 'done' for that assertion to have been load-bearing.
    expect(await res.text()).toContain('"type":"done"');
    expect(runChatTurn).toHaveBeenCalledTimes(1);
  });

  // audit_log RLS is owner/manager-only, so a staff read came back empty and
  // Argus reported "no recent activity" as a fact.
  it('refuses list-recent-activity for staff with a pointer to timeline-activity', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(STAFF_SESSION);
    vi.mocked(runChatTurn).mockImplementation(async (deps) => {
      await expect(deps.dispatchTool({ name: 'list-recent-activity', input: {} })).resolves.toEqual(
        {
          kind: 'error',
          error: 'permission denied',
          detail: expect.stringContaining('timeline-activity'),
        },
      );
      return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient();
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(
      new Request('http://test/api/chat/turn', {
        method: 'POST',
        body: JSON.stringify({
          threadId: '11111111-1111-4111-8111-111111111111',
          message: 'what happened recently?',
        }),
      }) as unknown as NextRequest,
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    // Refused before the read, not after an empty one.
    expect(sb.from).not.toHaveBeenCalledWith('audit_log');
  });

  // Action-envelope tools (lib/chat/actions) reach the loop through the same
  // dispatcher as the bespoke ones: role-gated before anything runs, then built
  // through buildAction into the generic `action` proposal.
  describe('action registry', () => {
    const threadBody = (message: string) =>
      JSON.stringify({ threadId: '11111111-1111-4111-8111-111111111111', message });

    it('refuses an admin-only tool for staff before building anything', async () => {
      vi.mocked(getSession).mockResolvedValueOnce(STAFF_SESSION);
      vi.mocked(runChatTurn).mockImplementation(async (deps) => {
        await expect(
          deps.dispatchTool({
            name: 'invite-teammate',
            input: { email: 'new@acme.test', role: 'staff' },
          }),
        ).resolves.toEqual({
          kind: 'error',
          error: 'permission denied',
          detail: 'Only owners and managers can do that.',
        });
        return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
      });
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient();
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body: threadBody('invite new@acme.test as staff'),
        }) as unknown as NextRequest,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"type":"done"');
      expect(runChatTurn).toHaveBeenCalledTimes(1);
    });

    it('builds an action tool into the generic action proposal', async () => {
      vi.mocked(runChatTurn).mockImplementation(async (deps) => {
        await expect(
          deps.dispatchTool({
            name: 'invite-teammate',
            input: { email: 'new@acme.test', role: 'staff' },
          }),
        ).resolves.toMatchObject({
          kind: 'write',
          proposal: {
            tool: 'action',
            kind: 'team.invite',
            display: { title: 'Invite new@acme.test' },
            payload: { email: 'new@acme.test', role: 'staff' },
          },
        });
        return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
      });
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      createClient.mockResolvedValueOnce(buildMockClient());

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body: threadBody('invite new@acme.test as staff'),
        }) as unknown as NextRequest,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"type":"done"');
      expect(runChatTurn).toHaveBeenCalledTimes(1);
    });

    it('answers list-deliveries with the awaiting-receipt deliveries', async () => {
      vi.mocked(runChatTurn).mockImplementation(async (deps) => {
        await expect(deps.dispatchTool({ name: 'list-deliveries', input: {} })).resolves.toEqual({
          kind: 'read',
          resultCount: 1,
          data: {
            deliveries: [
              {
                recId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                inventoryItemId: '11111111-1111-4111-8111-111111111111',
                name: 'Nitrile Gloves',
                expectedQty: 12,
              },
            ],
          },
        });
        return { finalText: 'ok', readSummary: [], proposal: undefined, suggestions: [] };
      });
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      createClient.mockResolvedValueOnce(buildMockClient());

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body: threadBody('what is waiting to be checked in?'),
        }) as unknown as NextRequest,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"type":"done"');
      expect(runChatTurn).toHaveBeenCalledTimes(1);
    });
  });

  // Ascending + limit(200) read the thread's OPENING 200 rows, so a long thread
  // never replayed its recent context. The read is newest-first and reversed so
  // the history the model sees is still oldest-first.
  it('replays the newest rows, handed to the model oldest-first', async () => {
    vi.mocked(runChatTurn).mockResolvedValue({
      finalText: 'ok',
      readSummary: [],
      proposal: undefined,
      suggestions: [],
    });
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient({
      // As the database returns them: newest first.
      priorMessages: [
        { role: 'assistant', content: 'second reply', payload: null },
        { role: 'user', content: 'second', payload: null },
        { role: 'assistant', content: 'first reply', payload: null },
        { role: 'user', content: 'first', payload: null },
      ],
    });
    createClient.mockResolvedValueOnce(sb);

    const res = await POST(
      new Request('http://test/api/chat/turn', {
        method: 'POST',
        body: JSON.stringify({
          threadId: '11111111-1111-4111-8111-111111111111',
          message: 'third',
        }),
      }) as unknown as NextRequest,
    );
    await res.text();

    expect(sb._messagesOrder).toHaveBeenCalledWith('created_at', { ascending: false });
    expect(vi.mocked(runChatTurn).mock.calls[0]?.[1].history).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'second reply' },
    ]);
  });

  // The user row used to be inserted BEFORE the model ran, so a failed turn +
  // "Try again" left two identical user rows and billed the prompt twice.
  describe('user-row persistence', () => {
    const body = JSON.stringify({
      threadId: '11111111-1111-4111-8111-111111111111',
      message: 'how much rice do we have?',
    });

    it('writes the user row right before the reply on success', async () => {
      vi.mocked(runChatTurn).mockResolvedValue({
        finalText: 'You have 5 rice.',
        readSummary: [],
        proposal: undefined,
        suggestions: [],
      });
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient();
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body,
        }) as unknown as NextRequest,
      );
      // Nothing is persisted until the model has answered.
      await res.text();
      expect(sb._messageInserts.map((r) => r.role)).toEqual(['user', 'assistant']);
      expect(sb._messageInserts[0]?.content).toBe('how much rice do we have?');
    });

    it('writes the user row with the "(stopped)" reply when the client aborts', async () => {
      const controller = new AbortController();
      vi.mocked(runChatTurn).mockImplementation(() => {
        controller.abort();
        return Promise.reject(new Error('aborted'));
      });
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient();
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body,
          signal: controller.signal,
        }) as unknown as NextRequest,
      );
      const text = await res.text();
      expect(text).toContain('"type":"done"');
      expect(sb._messageInserts.map((r) => [r.role, r.content])).toEqual([
        ['user', 'how much rice do we have?'],
        ['assistant', '(stopped)'],
      ]);
    });

    it('persists nothing when the turn fails, so a retry cannot duplicate the prompt', async () => {
      vi.mocked(runChatTurn).mockRejectedValue(new Error('model is overloaded'));
      const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
        createClient: ReturnType<typeof vi.fn>;
      };
      const sb = buildMockClient();
      createClient.mockResolvedValueOnce(sb);

      const res = await POST(
        new Request('http://test/api/chat/turn', {
          method: 'POST',
          body,
        }) as unknown as NextRequest,
      );
      const text = await res.text();
      expect(text).toContain('"type":"error"');
      expect(sb._messageInserts).toEqual([]);
    });
  });

  it('returns 404 when the thread does not exist in this org', async () => {
    vi.mocked(runChatTurn).mockResolvedValue({
      finalText: 'ok',
      readSummary: [],
      proposal: undefined,
      suggestions: [],
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient({ threadExists: false }));

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '22222222-2222-4222-8222-222222222222',
        message: 'hi',
      }),
    }) as unknown as NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(404);
  });

  it('returns a safe 500 instead of disguising a thread read failure as not found', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(
      buildMockClient({ threadExists: false, threadError: { message: 'thread read failed' } }),
    );

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '22222222-2222-4222-8222-222222222222',
        message: 'hi',
      }),
    }) as unknown as NextRequest;
    const res = await POST(req);

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it('returns a safe 500 instead of silently dropping failed history', async () => {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(
      buildMockClient({ priorMessagesError: { message: 'message history failed' } }),
    );

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '22222222-2222-4222-8222-222222222222',
        message: 'hi',
      }),
    }) as unknown as NextRequest;
    const res = await POST(req);

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  // Conversations are private to their author (20260728012940). RLS is the real
  // boundary, but the route states it too so the two can never drift — and so a
  // relaxed policy can't silently re-widen the read.
  it('scopes the thread lookup to the calling author, not just the org', async () => {
    vi.mocked(runChatTurn).mockResolvedValue({
      finalText: 'ok',
      readSummary: [],
      proposal: undefined,
      suggestions: [],
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    const sb = buildMockClient();
    createClient.mockResolvedValueOnce(sb);

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '22222222-2222-4222-8222-222222222222',
        message: 'hi',
      }),
    }) as unknown as NextRequest;
    await POST(req);

    const filterCalls = sb._threadFilters.flatMap((spy) => spy.mock.calls);
    expect(filterCalls).toContainEqual(['created_by', 'u-1']);
    expect(filterCalls).toContainEqual(['organization_id', 'org-1']);
  });

  it('returns 422 on invalid body (missing message)', async () => {
    vi.mocked(runChatTurn).mockResolvedValue({
      finalText: 'ok',
      readSummary: [],
      proposal: undefined,
      suggestions: [],
    });

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient());

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({ threadId: '11111111-1111-4111-8111-111111111111' }),
    }) as unknown as NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(422);
  });
});

describe('POST /api/chat/turn — org model tier', () => {
  async function runWithTier(tier: string | null, message: string) {
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    // reset, not clear: clearAllMocks leaves queued mockResolvedValueOnce
    // values behind, so an earlier test's client would be handed to this one.
    vi.mocked(runChatTurn).mockReset();
    createClient.mockReset();
    vi.mocked(runChatTurn).mockResolvedValue({
      finalText: 'ok',
      readSummary: [],
      proposal: undefined,
      suggestions: [],
    });
    createClient.mockResolvedValue(buildMockClient({ modelTier: tier }));
    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({ threadId: '11111111-1111-4111-8111-111111111111', message }),
    }) as unknown as NextRequest;
    await (await POST(req)).text();
    return vi.mocked(runChatTurn).mock.calls.at(-1)?.[0].model;
  }

  it('runs the fast tier on the cheap model even for an analytical ask', async () => {
    // Regression: the route used to call chooseChatModel WITHOUT the tier, so
    // every org silently ran 'balanced'. An org that picked "Fast & cheap" to
    // cap its burn was billed at Sonnet/Opus rates anyway.
    expect(await runWithTier('fast', 'why is the buy board recommending a purchase')).toBe(
      'claude-haiku-4-5',
    );
  });

  it('runs the capable tier on the strongest model even for a routine ask', async () => {
    expect(await runWithTier('capable', 'how many gloves do we have')).toBe('claude-opus-4-8');
  });

  it('keeps per-message escalation on the balanced tier', async () => {
    expect(await runWithTier('balanced', 'compare Costco versus Medline')).toBe('claude-opus-4-8');
    expect(await runWithTier('balanced', 'how many gloves do we have')).toBe('claude-sonnet-4-6');
  });

  it('falls back to balanced when the column is null', async () => {
    expect(await runWithTier(null, 'how many gloves do we have')).toBe('claude-sonnet-4-6');
  });
});

describe('POST /api/chat/turn — AI credit gate', () => {
  it('refuses with 402 and never runs the turn when credit is exhausted', async () => {
    const { assertAiCredit } = await import('@/lib/ai-credit/gate');
    vi.mocked(assertAiCredit).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.mocked(runChatTurn).mockClear();

    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValue(buildMockClient());

    const req = new Request('http://test/api/chat/turn', {
      method: 'POST',
      body: JSON.stringify({
        threadId: '11111111-1111-4111-8111-111111111111',
        message: 'how much rice do we have?',
      }),
    }) as unknown as NextRequest;
    const res = await POST(req);

    expect(res.status).toBe(402);
    // The gate must sit ABOVE the model call, not merely somewhere in the route.
    expect(runChatTurn).not.toHaveBeenCalled();
  });
});
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/billing/plans-load', () => ({
  loadBillingPlan: vi.fn().mockResolvedValue({ plan: 'pro' }),
}));
