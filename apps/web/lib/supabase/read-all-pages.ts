/**
 * Every row of a read, keyset-paged by id. PostgREST caps a response at 1000
 * rows and drops the rest without an error, so a read that a decision depends
 * on (usage history, which rooms stock a product) must never stop at the cap.
 */

/** Rows per page; keyset pages stay well under PostgREST's 1000-row cap. */
export const KEYSET_PAGE_SIZE = 500;

export interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
}

/**
 * `page(cursor)` must order by `id` ascending, limit to KEYSET_PAGE_SIZE, and add
 * `id > cursor` once the cursor is set. `label` names the read in the error
 * thrown if the cursor ever stops moving.
 */
export async function readAllPages<T extends { id: string }>(
  label: string,
  page: (cursor: string | null) => PromiseLike<PageResult<T>>,
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const { data, error } = await page(cursor);
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < KEYSET_PAGE_SIZE) return rows;
    const next = batch.at(-1)?.id;
    if (!next || next === cursor) {
      throw new Error(`${label} read pagination did not advance`);
    }
    cursor = next;
  }
}
