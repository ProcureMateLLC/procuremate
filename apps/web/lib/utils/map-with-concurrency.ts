/**
 * Run `fn` over items with at most `limit` in flight. `fn` captures its own
 * ordinary per-item failures; the first error it lets escape stops new items
 * from starting and is rethrown once the in-flight ones settle.
 */
export async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let rejected = false;
  let rejection: unknown;
  const workers = Array.from({ length: Math.max(Math.min(limit, items.length), 1) }, async () => {
    for (;;) {
      if (rejected) return;
      const i = next++;
      if (i >= items.length) return;
      try {
        await fn(items[i]!);
      } catch (error) {
        if (!rejected) {
          rejected = true;
          rejection = error;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (rejected) throw rejection;
}
