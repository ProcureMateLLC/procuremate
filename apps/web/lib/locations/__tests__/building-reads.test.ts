import { describe, expect, it, vi } from 'vitest';
import { listBuildings } from '../building-reads';

interface QueryState {
  table: string;
  cursor: string | null;
}

function makeClient(buildings: Record<string, unknown>[], rooms: Record<string, unknown>[]) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const from = vi.fn((table: string) => {
    const state: QueryState = { table, cursor: null };
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit'] as const) {
      builder[method] = vi.fn((...args: unknown[]) => {
        calls.push({ table, method, args });
        return builder;
      });
    }
    builder.gt = vi.fn((column: string, value: string) => {
      state.cursor = value;
      calls.push({ table, method: 'gt', args: [column, value] });
      return builder;
    });
    builder.then = (onFulfilled: (value: unknown) => unknown) => {
      const rows = state.table === 'locations' ? buildings : rooms;
      const start = state.cursor
        ? rows.findIndex((candidate) => candidate.id === state.cursor) + 1
        : 0;
      return Promise.resolve({ data: rows.slice(start, start + 500), error: null }).then(
        onFulfilled,
      );
    };
    return builder;
  });
  return { sb: { from } as never, calls };
}

describe('listBuildings', () => {
  it('exhausts building and room pages with org predicates and complete room counts', async () => {
    const buildings = Array.from({ length: 501 }, (_, index) => ({
      id: `building-${String(index).padStart(4, '0')}`,
      name: index === 500 ? 'A final building' : `Building ${index}`,
      address: null,
      sort_order: 0,
    }));
    const rooms = Array.from({ length: 501 }, (_, index) => ({
      id: `room-${String(index).padStart(4, '0')}`,
      location_id: index === 500 ? 'building-0500' : 'building-0000',
    }));
    const { sb, calls } = makeClient(buildings, rooms);

    const result = await listBuildings(sb, 'org-1');

    expect(result).toHaveLength(501);
    expect(result[0]).toMatchObject({
      id: 'building-0500',
      roomCount: 1,
    });
    expect(result.find((building) => building.id === 'building-0000')?.roomCount).toBe(500);
    expect(calls).toContainEqual({
      table: 'locations',
      method: 'gt',
      args: ['id', 'building-0499'],
    });
    expect(calls).toContainEqual({
      table: 'rooms',
      method: 'gt',
      args: ['id', 'room-0499'],
    });
    for (const table of ['locations', 'rooms']) {
      expect(
        calls.filter(
          (call) =>
            call.table === table &&
            call.method === 'eq' &&
            call.args[0] === 'organization_id' &&
            call.args[1] === 'org-1',
        ),
      ).toHaveLength(2);
    }
  });
});
