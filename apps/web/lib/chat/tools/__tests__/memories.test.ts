import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildRememberProposal,
  buildForgetProposal,
  listMemoriesTool,
  confirmRemember,
  confirmForget,
} from '../memories';

const lib = vi.hoisted(() => ({
  listChatMemories: vi.fn(),
  insertChatMemory: vi.fn(),
  forgetChatMemory: vi.fn(),
}));
vi.mock('@/lib/chat/memories', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listChatMemories: lib.listChatMemories,
  insertChatMemory: lib.insertChatMemory,
  forgetChatMemory: lib.forgetChatMemory,
}));

const SB = {} as never;

beforeEach(() => {
  lib.listChatMemories.mockReset().mockResolvedValue([]);
  lib.insertChatMemory.mockReset().mockResolvedValue({ id: 'm-1' });
  lib.forgetChatMemory.mockReset().mockResolvedValue(undefined);
});

describe('buildRememberProposal', () => {
  it('stages a remember proposal with the trimmed note', async () => {
    const r = await buildRememberProposal(SB, 'o', 'u', { content: '  Pantry is the default  ' });
    expect(r).toEqual({
      kind: 'write',
      proposal: { tool: 'remember', content: 'Pantry is the default' },
    });
  });

  it('relays memory-full at build time so Confirm cannot dead-end', async () => {
    lib.listChatMemories.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => ({ id: `m-${i}`, content: 'x', createdAt: 't' })),
    );
    await expect(buildRememberProposal(SB, 'o', 'u', { content: 'more' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringMatching(/memory is full.*forget/i),
    });
  });
});

describe('buildForgetProposal', () => {
  it('grounds the note content for the card', async () => {
    lib.listChatMemories.mockResolvedValue([
      { id: 'm-1', content: 'Pantry is the default', createdAt: 't' },
    ]);
    const r = await buildForgetProposal(SB, 'o', 'u', { memoryId: 'm-1' });
    expect(r.proposal).toEqual({
      tool: 'forget',
      memoryId: 'm-1',
      content: 'Pantry is the default',
    });
  });

  it('rejects an ungrounded memoryId and points at list-memories', async () => {
    await expect(buildForgetProposal(SB, 'o', 'u', { memoryId: 'm-x' })).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('list-memories'),
    });
  });
});

describe('confirm dispatchers', () => {
  it('confirmRemember inserts through the lib', async () => {
    await confirmRemember(SB, 'o', 'u', { tool: 'remember', content: 'note' });
    expect(lib.insertChatMemory).toHaveBeenCalledWith(SB, 'o', 'u', 'note');
  });

  it('confirmForget soft-deletes through the lib', async () => {
    await confirmForget(SB, 'o', 'u', { tool: 'forget', memoryId: 'm-1', content: 'note' });
    expect(lib.forgetChatMemory).toHaveBeenCalledWith(SB, 'o', 'u', 'm-1');
  });

  it('listMemoriesTool wraps the lib result as items', async () => {
    lib.listChatMemories.mockResolvedValue([{ id: 'm-1', content: 'note', createdAt: 't' }]);
    const r = await listMemoriesTool(SB, 'o', 'u');
    expect(r.items).toHaveLength(1);
  });
});
