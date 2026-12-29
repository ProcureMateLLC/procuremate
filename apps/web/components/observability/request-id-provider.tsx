'use client';

import { createContext, useContext } from 'react';

/**
 * Carries this request's `x-request-id` from the server shell to the client
 * error boundary.
 *
 * The boundary is a client component and cannot read a request header, so the
 * id has to be handed down. `app/(app)/layout.tsx` reads it once and wraps
 * `{children}` — which is the slot `app/(app)/error.tsx` renders into — so the
 * boundary can quote the same id the response header carried and the server log
 * lines are stamped with.
 *
 * **Honest limit:** this is the id of the request that rendered the shell. A
 * crash during that render — the common case, and the one users report — is
 * correlated exactly. A crash after several client-side navigations quotes the
 * id of the last server render, which narrows the search to a session rather
 * than pinpointing a request. The Sentry event carries the same id as a tag, so
 * the exact error is still reachable from it either way.
 */
const RequestIdContext = createContext<string | null>(null);

export function RequestIdProvider({
  value,
  children,
}: {
  value: string | null;
  children: React.ReactNode;
}) {
  return <RequestIdContext.Provider value={value}>{children}</RequestIdContext.Provider>;
}

export function useRequestId(): string | null {
  return useContext(RequestIdContext);
}
