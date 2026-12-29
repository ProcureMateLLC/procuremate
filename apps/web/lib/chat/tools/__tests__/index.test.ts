import { describe, it, expect } from 'vitest';
import { TOOLS, TOOLS_BY_NAME, TOOLS_FOR_CLAUDE } from '../index';

describe('tool registry', () => {
  // A deliberate speed bump: changing the tool surface is a product decision, so
  // adding or removing one should require editing this number on purpose.
  it('exports 88 tools (36 read + 52 write)', () => {
    expect(TOOLS).toHaveLength(88);
    expect(TOOLS.filter((t) => t.kind === 'read')).toHaveLength(36);
    expect(TOOLS.filter((t) => t.kind === 'write')).toHaveLength(52);
  });

  // A write is gated either by a capability key or by the admin role line
  // (`adminOnly`, the line the role-gated routes draw); an ungated write would
  // be stageable by anyone. The supply-request writes are the named exception:
  // their routes let staff decide (the RPC checks the request's building).
  const UNGATED_WRITES = new Set([
    'create-request',
    'approve-request',
    'deny-request',
    'mark-request-sent',
    'buy-instead-of-request',
    // The web undo route runs CSRF + session + rate limit + billing and nothing
    // else, and the price-delete route has no role test in the route or in RLS.
    'undo-count-change',
    'remove-vendor-price',
  ]);
  it('every write tool has a capability that matches the gating convention, or is admin-only', () => {
    const allowed = new Set([
      'inventory.create',
      'inventory.adjust',
      'inventory.soft_remove',
      // Seeded for owner and manager by 20260713120100_merge_inventory_skus.sql
      // and enforced inside merge_inventory_skus itself.
      'inventory.merge_skus',
      // Seeded for every role by 0029 and enforced inside the detection RPCs.
      'vision.accept',
      'recommendation.act',
      'recommendation.research',
      'settings.write',
      'invoice.confirm',
      'vendor.manage',
      'chat.memory',
    ]);
    for (const t of TOOLS) {
      if (t.kind === 'write' && !UNGATED_WRITES.has(t.name)) {
        expect(t.capability !== undefined || t.adminOnly === true).toBe(true);
        if (t.capability !== undefined) expect(allowed.has(t.capability)).toBe(true);
      }
    }
  });

  // The action registry is appended to TOOLS, so the loop, the prompt, and the
  // labels test all see the same surface as the confirm route's kind lookup.
  it('includes the action-envelope tools as admin-only writes', () => {
    expect(TOOLS_BY_NAME['invite-teammate']).toMatchObject({ kind: 'write', adminOnly: true });
    expect(TOOLS_BY_NAME['check-in-delivery']).toMatchObject({ kind: 'write', adminOnly: true });
    expect(TOOLS_BY_NAME['list-deliveries']?.kind).toBe('read');
    expect(TOOLS_BY_NAME['item-intelligence']?.kind).toBe('read');
  });

  // Derived from TOOLS, not a repeated literal: the invariant is "no tool was
  // dropped and no two tools share a name", which a hardcoded count states only
  // by coincidence.
  it('TOOLS_BY_NAME has an entry per tool', () => {
    expect(Object.keys(TOOLS_BY_NAME)).toHaveLength(TOOLS.length);
    expect(TOOLS_BY_NAME['move-stock']?.kind).toBe('write');
    expect(TOOLS_BY_NAME['move-stock']?.capability).toBe('inventory.adjust');
    expect(TOOLS_BY_NAME['should-i-buy']).toBeDefined();
    expect(TOOLS_BY_NAME['list-vendors']).toBeDefined();
    expect(TOOLS_BY_NAME['find-savings']).toBeDefined();
    expect(TOOLS_BY_NAME['list-low-stock']).toBeDefined();
    expect(TOOLS_BY_NAME['snooze-rec']).toBeDefined();
    expect(TOOLS_BY_NAME['unsnooze-rec']).toBeDefined();
    expect(TOOLS_BY_NAME['add-vendor']).toBeDefined();
    expect(TOOLS_BY_NAME['remove-vendor']).toBeDefined();
    expect(TOOLS_BY_NAME['edit-inventory']).toBeDefined();
    expect(TOOLS_BY_NAME.remember).toBeDefined();
    expect(TOOLS_BY_NAME.forget).toBeDefined();
    expect(TOOLS_BY_NAME['list-memories']).toBeDefined();
    expect(TOOLS_BY_NAME['find-feature']?.kind).toBe('read');
  });

  // The confirm route resolves a proposal's capability via TOOLS_BY_NAME[proposal.tool].
  // Every write tool's registered name MUST therefore equal the WriteProposal tool
  // string it emits, or confirm returns 400 'Unknown proposal tool'. file-intake
  // regressed here once (registered as 'propose-file-actions'); guard it.
  it('file-intake write tool is registered under its proposal tool name', () => {
    expect(TOOLS_BY_NAME['file-intake']?.kind).toBe('write');
    expect(TOOLS_BY_NAME['file-intake']?.capability).toBe('invoice.confirm');
  });

  it('TOOLS_FOR_CLAUDE is the Anthropic-shape array', () => {
    expect(TOOLS_FOR_CLAUDE).toHaveLength(TOOLS.length);
    const first = TOOLS_FOR_CLAUDE[0]!;
    expect(first).toHaveProperty('name');
    expect(first).toHaveProperty('description');
    expect(first).toHaveProperty('input_schema');
    const schema = first.input_schema as { type: string };
    expect(schema.type).toBe('object');
  });

  it('each tool description is non-trivial (Claude needs context)', () => {
    for (const t of TOOLS) {
      expect(t.description.length).toBeGreaterThan(20);
    }
  });

  it('add-inventory quantity is an integer with a minimum (so Claude never sends decimals)', () => {
    // Decimal quantities were the #1 cause of add-to-inventory "Failed — invalid
    // input": the old shim rendered `z.number().int().min(0)` as a bare
    // { type: 'number' }, so the model had no signal the value must be whole.
    const add = TOOLS_FOR_CLAUDE.find((t) => t.name === 'add-inventory');
    expect(add).toBeDefined();
    const schema = add!.input_schema as {
      properties: {
        items: { items: { properties: Record<string, { type: string; minimum?: number }> } };
      };
    };
    const itemProps = schema.properties.items.items.properties;
    expect(itemProps.quantity!.type).toBe('integer');
    expect(itemProps.quantity!.minimum).toBe(0);
  });

  it('add-inventory unit + category carry per-field guidance descriptions', () => {
    const add = TOOLS_FOR_CLAUDE.find((t) => t.name === 'add-inventory');
    const schema = add!.input_schema as {
      properties: {
        items: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    const itemProps = schema.properties.items.items.properties;
    expect(itemProps.unit!.description).toMatch(/singular/i);
    expect(itemProps.category!.description).toMatch(/category/i);
  });

  it('uuid-shaped fields appear as string with format=uuid in JSON Schema', () => {
    const snooze = TOOLS_FOR_CLAUDE.find((t) => t.name === 'snooze-rec');
    expect(snooze).toBeDefined();
    const schema = snooze!.input_schema as {
      properties: Record<string, { type: string; format?: string }>;
    };
    const recId = schema.properties.recId!;
    expect(recId.type).toBe('string');
    expect(recId.format).toBe('uuid');
  });
});
