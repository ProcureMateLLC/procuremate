'use client';

import { createContext, useContext } from 'react';
import { RESTOCK_READY } from '@/lib/buy/restock-availability';

/**
 * Whether the signed-in session gets the live Restock board.
 *
 * The (app) layout resolves the answer once on the server via
 * `restockAccessForSession()` and publishes the resulting boolean here, so a
 * client surface (today the sidebar's Restock row) reads the SAME verdict as the
 * server instead of re-deriving it. Only the boolean crosses to the browser;
 * `RESTOCK_PREVIEW_EMAILS` stays server-side.
 *
 * A context rather than a prop so a client surface at any depth of AppShell can
 * read it without the layout threading the boolean down each branch, which is
 * how copies drift apart.
 *
 * Outside the (app) layout the build-time switch is the default. The server
 * provider can additionally admit an allowlisted tester during an explicit
 * rollout pause.
 */
const RestockAccessContext = createContext<boolean>(RESTOCK_READY);

export function RestockAccessProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  return <RestockAccessContext.Provider value={enabled}>{children}</RestockAccessContext.Provider>;
}

/** True when this session gets the live Restock board rather than "coming soon". */
export function useRestockEnabled(): boolean {
  return useContext(RestockAccessContext);
}
