import type { TestInstance } from 'test-renderer';

export function eventHandler(instance: TestInstance, eventName: string): () => unknown {
  // RNTL 14 renders host nodes only; walk the fiber exactly as fireEvent does so
  // repeated events can be issued in one act while the first promise remains pending.
  let fiber = instance.unstable_fiber;
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps;
    if (typeof props === 'object' && props !== null && eventName in props) {
      const handler = (props as Record<string, unknown>)[eventName];
      if (typeof handler === 'function') return handler as () => unknown;
    }
    fiber = fiber.return;
  }
  throw new Error(`Accessible control did not expose ${eventName}`);
}
