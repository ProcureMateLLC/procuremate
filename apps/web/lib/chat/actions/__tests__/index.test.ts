import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  ACTIONS,
  ACTIONS_BY_KIND,
  actionTools,
  buildAction,
  confirmAction,
  type ActionContext,
  type ActionDefinition,
} from '../index';
import { ToolError } from '@/lib/chat/sanitize';

const ctx = {
  sb: {},
  session: {
    userId: 'u-1',
    email: 't@t',
    organizationId: 'org-1',
    organizationName: 'Acme',
    vertical: 'nursing_home',
    role: 'owner',
  },
  origin: 'http://test',
} as unknown as ActionContext;

/** A minimal action whose build/confirm are spies, to test the seams themselves. */
function fakeAction() {
  const build = vi.fn().mockResolvedValue({ kind: 'write', proposal: {} });
  const confirm = vi.fn().mockResolvedValue('✓ Did it.');
  const def: ActionDefinition<{ n: number }, { id: string; n: number }> = {
    kind: 'test.thing',
    tool: { name: 'do-thing', description: 'x', inputSchema: z.object({ n: z.number().int() }) },
    payloadSchema: z.object({ id: z.string().uuid(), n: z.number().int().positive() }),
    build,
    confirm,
  };
  return { def, build, confirm };
}

describe('action registry', () => {
  it('registers every action under a unique kind and tool name', () => {
    expect(ACTIONS.map((a) => a.tool.name)).toEqual([
      'invite-teammate',
      'check-in-delivery',
      'add-building',
      'rename-building',
      'remove-building',
      'set-building-address',
      'add-room',
      'rename-room',
      'remove-room',
      'change-member-role',
      'remove-member',
      'revoke-invitation',
      'create-request',
      'approve-request',
      'deny-request',
      'mark-request-sent',
      'buy-instead-of-request',
      'restore-item',
      'undo-count-change',
      'merge-duplicate-items',
      'relocate-items',
      'set-item-targets',
      'seed-recommended-targets',
      'record-usage-volume',
      'edit-vendor',
      'remove-vendor-price',
      'pause-camera',
      'resume-camera',
      'remove-camera',
      'dismiss-camera-review',
      'dismiss-all-camera-reviews',
      'mark-rec-purchased',
      'accept-reorder-threshold',
      'reject-reorder-threshold',
      'place-order',
    ]);
    expect(new Set(ACTIONS.map((a) => a.kind)).size).toBe(ACTIONS.length);
    expect(new Set(ACTIONS.map((a) => a.tool.name)).size).toBe(ACTIONS.length);
  });

  it('ACTIONS_BY_KIND is the registry keyed by kind', () => {
    expect(Object.keys(ACTIONS_BY_KIND)).toHaveLength(ACTIONS.length);
    expect(ACTIONS_BY_KIND['team.invite']?.tool.name).toBe('invite-teammate');
    expect(ACTIONS_BY_KIND['receiving.check-in']?.tool.name).toBe('check-in-delivery');
    expect(ACTIONS_BY_KIND['not.a.kind']).toBeUndefined();
  });

  // The confirm route gates an action by the SAME declaration the loop read, so
  // each declaration must equal what the action's own route enforces — an
  // over-declared gate refuses people the button admits, an under-declared one
  // admits people the button refuses. Every action is therefore pinned here on
  // purpose: changing a gate is a permission decision, not a refactor.
  //
  // Capability-gated, because the route (or the RPC behind it) tests that key
  // and draws no role line of its own.
  const CAPABILITY_GATED: Record<string, string> = {
    'restore-item': 'inventory.soft_remove',
    'merge-duplicate-items': 'inventory.merge_skus',
    'relocate-items': 'inventory.adjust',
    'set-item-targets': 'inventory.adjust',
    'edit-vendor': 'vendor.manage',
    // Seeded for owner, manager AND staff by 0029 and tested inside the
    // detection RPCs: whoever may decide a detection may discard one.
    'dismiss-camera-review': 'vision.accept',
    'dismiss-all-camera-reviews': 'vision.accept',
    // The par-tuning RPCs test settings.write themselves and the routes draw no
    // role line of their own; changing a target is a settings decision.
    'accept-reorder-threshold': 'settings.write',
    'reject-reorder-threshold': 'settings.write',
  };
  // Ungated on purpose. Supply-request writes: their routes let staff decide
  // (the RPC checks the request's building). `undo-count-change`: the web route
  // runs CSRF + session + rate limit + billing and nothing else, and staff undo
  // their own miscounts from the Activity dialog today. `remove-vendor-price`:
  // its route has no role test and neither does the RLS policy behind it.
  const UNGATED = new Set([
    'create-request',
    'approve-request',
    'deny-request',
    'mark-request-sent',
    'buy-instead-of-request',
    'undo-count-change',
    'remove-vendor-price',
  ]);

  it('actionTools() exposes each action as a write descriptor gated like its route', () => {
    const tools = actionTools();
    expect(tools.map((t) => t.name)).toEqual(ACTIONS.map((a) => a.tool.name));
    for (const t of tools) {
      expect(t.kind).toBe('write');
      const capability = CAPABILITY_GATED[t.name];
      // Exactly one gate per action, and never both: the confirm route reads
      // `adminOnly` and `capability` independently, so a double gate would
      // refuse anyone who satisfies only one of them.
      expect(t.capability).toBe(capability);
      expect(t.adminOnly).toBe(capability === undefined && !UNGATED.has(t.name) ? true : undefined);
      expect(t.description.length).toBeGreaterThan(20);
    }
  });
});

describe('buildAction', () => {
  it('hands the builder the parsed input', async () => {
    const { def, build } = fakeAction();
    await buildAction(def, ctx, { n: 3 });
    expect(build).toHaveBeenCalledWith(ctx, { n: 3 });
  });

  it('refuses an input the tool schema rejects, naming the field, without building', async () => {
    const { def, build } = fakeAction();
    await expect(buildAction(def, ctx, { n: 'three' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('n:'),
    });
    expect(build).not.toHaveBeenCalled();
  });
});

describe('confirmAction', () => {
  const proposal = {
    tool: 'action' as const,
    kind: 'test.thing',
    display: { title: 'Do thing', rows: [] },
    payload: { id: '11111111-1111-4111-8111-111111111111', n: 2 },
  };

  it('returns the receipt sentence the action produced from the validated payload', async () => {
    const { def, confirm } = fakeAction();
    await expect(confirmAction(def, ctx, proposal)).resolves.toBe('✓ Did it.');
    expect(confirm).toHaveBeenCalledWith(ctx, proposal.payload);
  });

  // A row staged before the schema changed, or one edited outside the declared
  // numbers, must never reach the engine.
  it('refuses a stale or tampered payload before any write', async () => {
    const { def, confirm } = fakeAction();
    const stale = { ...proposal, payload: { id: 'not-a-uuid', n: 0 } };
    await expect(confirmAction(def, ctx, stale)).rejects.toBeInstanceOf(ToolError);
    await expect(confirmAction(def, ctx, stale)).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('no longer matches'),
    });
    expect(confirm).not.toHaveBeenCalled();
  });
});
