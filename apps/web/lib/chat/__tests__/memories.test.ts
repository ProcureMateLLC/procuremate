import { describe, it, expect, vi } from 'vitest';
import {
  listChatMemories,
  insertChatMemory,
  forgetChatMemory,
  MEMORY_CAP,
  MEMORY_FULL_MESSAGE,
  MEMORY_LENGTH_MESSAGE,
} from '../memories';

// Chainable supabase mock for chat_memories: select path resolves `rows`,
// insert path resolves `inserted`, update path resolves `updated`.
function fakeSb({
  rows = [] as { id: string; content: string; created_at: string }[],
  inserted = { id: 'm-new', content: 'x', created_at: '2026-07-17T00:00:00Z' },
  updated = [{ id: 'm-1' }] as { id: string }[],
} = {}) {
  const insert = vi.fn().mockReturnValue({
    select: vi.fn().mockReturnValue({
      single: vi.fn().mockResolvedValue({ data: inserted, error: null }),
    }),
  });
  const select = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        is: vi.fn().mockReturnValue({
          order: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue({ data: rows, error: null }),
          }),
        }),
      }),
    }),
  });
  const update = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          is: vi.fn().mockReturnValue({
            select: vi.fn().mockResolvedValue({ data: updated, error: null }),
          }),
        }),
      }),
    }),
  });
  return {
    from: vi.fn().mockReturnValue({ select, insert, update }),
    _insert: insert,
    _update: update,
  };
}

const mem = (i: number) => ({
  id: `m-${i}`,
  content: `note ${i}`,
  created_at: `2026-07-0${(i % 9) + 1}T00:00:00Z`,
});

describe('listChatMemories', () => {
  it('maps rows to {id, content, createdAt}', async () => {
    const sb = fakeSb({ rows: [mem(1), mem(2)] });
    const r = await listChatMemories(sb as never, 'o', 'u');
    expect(r).toEqual([
      { id: 'm-1', content: 'note 1', createdAt: '2026-07-02T00:00:00Z' },
      { id: 'm-2', content: 'note 2', createdAt: '2026-07-03T00:00:00Z' },
    ]);
  });
});

describe('insertChatMemory', () => {
  it('trims and inserts a note', async () => {
    const sb = fakeSb();
    const r = await insertChatMemory(sb as never, 'o', 'u', '  keep snacks in Pantry  ');
    expect(sb._insert).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: 'o',
        user_id: 'u',
        content: 'keep snacks in Pantry',
      }),
    );
    expect(r.id).toBe('m-new');
  });

  it('rejects an empty note without touching the DB', async () => {
    const sb = fakeSb();
    await expect(insertChatMemory(sb as never, 'o', 'u', '   ')).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/1–500/),
    });
    expect(sb._insert).not.toHaveBeenCalled();
  });

  it('refuses past the cap with a reason both the model and the receipt can show', async () => {
    const sb = fakeSb({ rows: Array.from({ length: MEMORY_CAP }, (_, i) => mem(i)) });
    await expect(insertChatMemory(sb as never, 'o', 'u', 'one more')).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/memory is full.*forget/i),
    });
    expect(sb._insert).not.toHaveBeenCalled();
  });
});

describe('forgetChatMemory', () => {
  it('soft-deletes an owned note', async () => {
    const sb = fakeSb();
    await forgetChatMemory(sb as never, 'o', 'u', 'm-1');
    expect(sb._update).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_at: expect.any(String) }),
    );
  });

  it('throws "not found" when no live row matched (not yours / already forgotten)', async () => {
    const sb = fakeSb({ updated: [] });
    await expect(forgetChatMemory(sb as never, 'o', 'u', 'm-x')).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringMatching(/already be forgotten/i),
    });
  });
});

// The confirm route renders a failed receipt as "Couldn't complete that —
// <detail>." — a detail with its own period doubled it.
describe('confirm-time failure details', () => {
  it('carry no trailing period, since the receipt adds one', async () => {
    expect(MEMORY_LENGTH_MESSAGE).not.toMatch(/\.$/);
    expect(MEMORY_FULL_MESSAGE).not.toMatch(/\.$/);
    const sb = fakeSb({ updated: [] });
    await expect(forgetChatMemory(sb as never, 'o', 'u', 'm-x')).rejects.toMatchObject({
      detail: expect.not.stringMatching(/\.$/),
    });
  });
});
