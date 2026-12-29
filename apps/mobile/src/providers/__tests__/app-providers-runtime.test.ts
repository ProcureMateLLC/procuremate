import { createRuntimeCacheClear } from '../app-providers';

it('clears all in-memory queries before the exact user and organization snapshot scope', async () => {
  const order: string[] = [];
  const scope = { userId: 'user-1', organizationId: 'org-1' } as const;
  const clear = createRuntimeCacheClear({
    clearQueries: () => order.push('queries'),
    clearSnapshots: (received) => {
      expect(received).toEqual(scope);
      order.push('snapshots');
      return Promise.resolve();
    },
  });

  await clear(scope);
  expect(order).toEqual(['queries', 'snapshots']);
});

it('reports snapshot clearing failures instead of claiming local data was cleared', async () => {
  const failure = new Error('snapshot clear failed');
  const clear = createRuntimeCacheClear({
    clearQueries: jest.fn(),
    clearSnapshots: () => Promise.reject(failure),
  });
  await expect(clear({ userId: 'user-1', organizationId: 'org-1' })).rejects.toBe(failure);
});
