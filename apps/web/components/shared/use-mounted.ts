'use client';

import { useSyncExternalStore } from 'react';

const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/**
 * True after hydration, false during SSR and the hydration render — the
 * mount gate that components rendering client-only values (relative times,
 * portals) used to build from `useState(false)` + a mount effect. This form
 * says the same thing without a synchronous setState in an effect
 * (react-hooks/set-state-in-effect, PM-463): the server snapshot is false,
 * the client snapshot is true, and React re-renders once after hydration.
 */
export function useMounted(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}
