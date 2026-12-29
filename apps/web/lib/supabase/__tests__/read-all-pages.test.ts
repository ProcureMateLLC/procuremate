import { describe, expect, it, vi } from 'vitest';
import { KEYSET_PAGE_SIZE, readAllPages, type PageResult } from '../read-all-pages';

const rows = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) => ({ id: `r${String(from + n).padStart(4, '0')}` }));

/** Serves the given pages in order and records the cursor each one was asked with. */
function pager(pages: PageResult<{ id: string }>[]) {
  const cursors: (string | null)[] = [];
  const page = vi.fn((cursor: string | null) => {
    cursors.push(cursor);
    return Promise.resolve(pages[cursors.length - 1] ?? { data: [], error: null });
  });
  return { page, cursors };
}

describe('readAllPages', () => {
  it('stays well under the 1000-row cap PostgREST truncates at', () => {
    expect(KEYSET_PAGE_SIZE).toBe(500);
  });

  it('reads one short page once', async () => {
    const { page, cursors } = pager([{ data: rows(0, 3), error: null }]);

    expect(await readAllPages('Test', page)).toEqual(rows(0, 3));
    expect(cursors).toEqual([null]);
  });

  it('keeps reading after a full page, from the last id, until a short page', async () => {
    const { page, cursors } = pager([
      { data: rows(0, KEYSET_PAGE_SIZE), error: null },
      { data: rows(KEYSET_PAGE_SIZE, KEYSET_PAGE_SIZE), error: null },
      { data: rows(2 * KEYSET_PAGE_SIZE, 1), error: null },
    ]);

    const out = await readAllPages('Test', page);

    expect(out).toHaveLength(2 * KEYSET_PAGE_SIZE + 1);
    expect(cursors).toEqual([null, 'r0499', 'r0999']);
  });

  it('asks once more after an exactly-full page and stops on the empty one', async () => {
    const { page, cursors } = pager([{ data: rows(0, KEYSET_PAGE_SIZE), error: null }]);

    expect(await readAllPages('Test', page)).toHaveLength(KEYSET_PAGE_SIZE);
    expect(cursors).toEqual([null, 'r0499']);
  });

  it('treats a null page as empty', async () => {
    const { page } = pager([{ data: null, error: null }]);

    expect(await readAllPages('Test', page)).toEqual([]);
  });

  it('rethrows a failed page', async () => {
    const { page } = pager([{ data: null, error: { message: 'read down' } }]);

    await expect(readAllPages('Test', page)).rejects.toThrow('read down');
  });

  it('throws, naming the read, when a page does not move the cursor forward', async () => {
    const stuck = Array.from({ length: KEYSET_PAGE_SIZE }, () => ({ id: 'same' }));
    const { page } = pager([
      { data: stuck, error: null },
      { data: stuck, error: null },
    ]);

    await expect(readAllPages('Watched stock', page)).rejects.toThrow(
      'Watched stock read pagination did not advance',
    );
  });
});
