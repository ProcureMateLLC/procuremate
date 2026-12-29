import { describe, it, expect } from 'vitest';
import { TOOLS } from '../index';

describe('tool registry', () => {
  it('registers items-in-location as a read tool with a required location string', () => {
    const tool = TOOLS.find((t) => t.name === 'items-in-location');
    expect(tool).toBeDefined();
    expect(tool?.kind).toBe('read');
    // location is required and non-empty.
    expect(tool?.inputSchema.safeParse({ location: 'bedroom' }).success).toBe(true);
    expect(tool?.inputSchema.safeParse({ location: '' }).success).toBe(false);
    expect(tool?.inputSchema.safeParse({}).success).toBe(false);
  });

  it('search-inventory advertises location in its description', () => {
    const tool = TOOLS.find((t) => t.name === 'search-inventory');
    expect(tool?.description.toLowerCase()).toContain('location');
  });

  it('registers item-prices (read) with a required itemId uuid', () => {
    const tool = TOOLS.find((t) => t.name === 'item-prices');
    expect(tool?.kind).toBe('read');
    expect(
      tool?.inputSchema.safeParse({ itemId: '00000000-0000-4000-8000-000000000001' }).success,
    ).toBe(true);
    expect(tool?.inputSchema.safeParse({}).success).toBe(false);
    expect(tool?.inputSchema.safeParse({ itemId: 'not-a-uuid' }).success).toBe(false);
  });

  it('registers should-i-buy (read) with a required itemId uuid', () => {
    const tool = TOOLS.find((t) => t.name === 'should-i-buy');
    expect(tool?.kind).toBe('read');
    expect(
      tool?.inputSchema.safeParse({ itemId: '00000000-0000-4000-8000-000000000001' }).success,
    ).toBe(true);
    expect(tool?.inputSchema.safeParse({}).success).toBe(false);
    expect(tool?.inputSchema.safeParse({ itemId: 'not-a-uuid' }).success).toBe(false);
  });

  it('registers savings-realized (read) with no required input', () => {
    const tool = TOOLS.find((t) => t.name === 'savings-realized');
    expect(tool?.kind).toBe('read');
    expect(tool?.inputSchema.safeParse({}).success).toBe(true);
  });

  it('registers savings-trend (read) with no required input', () => {
    const tool = TOOLS.find((t) => t.name === 'savings-trend');
    expect(tool?.kind).toBe('read');
    expect(tool?.inputSchema.safeParse({}).success).toBe(true);
  });

  it('registers list-deliveries (read) with no required input, pointing at check-in-delivery', () => {
    const tool = TOOLS.find((t) => t.name === 'list-deliveries');
    expect(tool?.kind).toBe('read');
    expect(tool?.inputSchema.safeParse({}).success).toBe(true);
    expect(tool?.description).toContain('check-in-delivery');
  });

  it('check-in-delivery requires a named item and a positive whole quantity', () => {
    const tool = TOOLS.find((t) => t.name === 'check-in-delivery');
    expect(tool?.inputSchema.safeParse({ item: 'gloves', quantity: 3 }).success).toBe(true);
    expect(tool?.inputSchema.safeParse({ item: '', quantity: 3 }).success).toBe(false);
    expect(tool?.inputSchema.safeParse({ item: 'gloves', quantity: 0 }).success).toBe(false);
    expect(tool?.inputSchema.safeParse({ item: 'gloves', quantity: 2.5 }).success).toBe(false);
  });

  it('invite-teammate accepts only an email and an invitable role', () => {
    const tool = TOOLS.find((t) => t.name === 'invite-teammate');
    expect(tool?.inputSchema.safeParse({ email: 'a@b.co', role: 'staff' }).success).toBe(true);
    expect(tool?.inputSchema.safeParse({ email: 'not-an-email', role: 'staff' }).success).toBe(
      false,
    );
    // 'owner' is not invitable (PM-316) — the route schema draws the same line.
    expect(tool?.inputSchema.safeParse({ email: 'a@b.co', role: 'owner' }).success).toBe(false);
  });
});
