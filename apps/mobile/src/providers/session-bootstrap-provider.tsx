import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';

import { authClient } from '../lib/auth/client';
import { loadLegalConsent, type LegalConsentStatus } from '../lib/auth/legal-consent';
import { loadBootstrap, mobileBootstrapSchema } from '../lib/api/bootstrap';
import { isApiProblem } from '../lib/api/envelope';
import type { SnapshotStore } from '../lib/offline/snapshot-store';
import {
  mobileProductQueryRootKey,
  type MobileProductQueryScope,
  type ReadyMobileBootstrap,
} from '../lib/query/query-key';
import { useMobileRuntime } from './app-providers';

type SessionIdentity = Readonly<{ userId: string }> | null;

export type SessionBootstrapState =
  | Readonly<{ status: 'checking' }>
  | Readonly<{ status: 'signed_out' }>
  | Readonly<{ status: 'consent_required'; bootstrap: MobileBootstrap; version: string }>
  | Readonly<{ status: 'onboarding'; bootstrap: MobileBootstrap }>
  | Readonly<{ status: 'ready'; bootstrap: MobileBootstrap }>
  | Readonly<{ status: 'forbidden'; message: string }>
  | Readonly<{
      status: 'offline_cached';
      bootstrap: MobileBootstrap;
      message: string;
      reason: 'offline' | 'timeout' | 'server';
    }>
  | Readonly<{ status: 'retry'; message: string }>
  | Readonly<{ status: 'upgrade_required'; message: string }>;

export type SessionBootstrapDependencies = Readonly<{
  getSession: () => Promise<SessionIdentity>;
  loadBootstrap: () => Promise<MobileBootstrap>;
  loadConsent: (userId: string) => Promise<LegalConsentStatus>;
  subscribe: (listener: (session: SessionIdentity) => void) => () => void;
}>;

type SessionBootstrapValue = Readonly<{
  authorizePasswordReset: () => void;
  passwordResetAuthorized: boolean;
  retry: () => void;
  revokePasswordReset: () => void;
  state: SessionBootstrapState;
}>;

type SessionBootstrapProviderProps = PropsWithChildren<
  Readonly<{
    cachedBootstrap?: MobileBootstrap | null;
    dependencies?: SessionBootstrapDependencies;
    snapshots?: SessionBootstrapSnapshots | null;
  }>
>;

export type SessionBootstrapSnapshots = Readonly<{
  clearPendingUiState: () => Promise<void>;
  clearScope: (scope: MobileProductQueryScope) => Promise<void>;
  readLatest: (userId: string) => Promise<MobileBootstrap | null>;
  save: (bootstrap: ReadyMobileBootstrap) => Promise<void>;
}>;

const SessionBootstrapContext = createContext<SessionBootstrapValue | null>(null);
const accountLoadFailureMessage =
  "We couldn't load your account. Try again. If this continues, close and reopen ProcureMate.";

export function SessionBootstrapProvider({
  cachedBootstrap = null,
  children,
  dependencies = defaultDependencies,
  snapshots,
}: SessionBootstrapProviderProps) {
  const queryClient = useQueryClient();
  const runtime = useMobileRuntime();
  const activeSnapshots = useMemo(
    () =>
      snapshots === undefined
        ? runtime === null
          ? null
          : createSessionBootstrapSnapshots(runtime.snapshots)
        : snapshots,
    [runtime, snapshots],
  );
  const [state, setState] = useState<SessionBootstrapState>({ status: 'checking' });
  const [passwordResetAuthorized, setPasswordResetAuthorized] = useState(false);
  const generation = useRef(0);
  const sessionUserId = useRef<string | null | undefined>(undefined);
  const productScope = useRef<MobileProductQueryScope | null>(null);
  const activeBootstrap = useRef<MobileBootstrap | null>(null);
  const authorizePasswordReset = useCallback(() => setPasswordResetAuthorized(true), []);
  const revokePasswordReset = useCallback(() => setPasswordResetAuthorized(false), []);
  const purgeProductQueries = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
    queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });
  }, [queryClient]);
  const purgeScope = useCallback(
    async (
      scope: MobileProductQueryScope | null,
      clearPendingUiState: boolean,
      currentGeneration: number,
    ): Promise<boolean> => {
      if (currentGeneration !== generation.current) return false;
      // Revoked access must stay revoked even if persisted-cache cleanup fails.
      activeBootstrap.current = null;
      purgeProductQueries();
      if (scope !== null) {
        await activeSnapshots?.clearScope(scope);
        if (currentGeneration !== generation.current) return false;
      }
      if (clearPendingUiState) {
        if (currentGeneration !== generation.current) return false;
        await activeSnapshots?.clearPendingUiState();
        if (currentGeneration !== generation.current) return false;
      }
      return currentGeneration === generation.current;
    },
    [activeSnapshots, purgeProductQueries],
  );
  const transitionSession = useCallback(
    async (session: SessionIdentity, currentGeneration: number): Promise<boolean> => {
      const nextUserId = session?.userId ?? null;
      if (sessionUserId.current === nextUserId) return currentGeneration === generation.current;

      const previousScope = productScope.current;
      const hadPriorIdentity = sessionUserId.current !== undefined;
      // A different identity must lose access immediately; a token refresh for
      // the same user must not remove Stack.Protected screens and their drafts.
      setState({ status: 'checking' });
      if (!(await purgeScope(previousScope, hadPriorIdentity, currentGeneration))) return false;
      sessionUserId.current = nextUserId;
      productScope.current = null;
      activeBootstrap.current = null;
      return true;
    },
    [purgeScope],
  );
  const reconcileProductScope = useCallback(
    async (bootstrap: MobileBootstrap | null, currentGeneration: number): Promise<boolean> => {
      const nextScope =
        bootstrap?.organization === null || bootstrap === null
          ? null
          : {
              organizationId: bootstrap.organization.id,
              userId: bootstrap.user.id,
            };
      const previousScope = productScope.current;
      const changed =
        previousScope !== null &&
        (nextScope === null ||
          previousScope.userId !== nextScope.userId ||
          previousScope.organizationId !== nextScope.organizationId);
      if (changed && !(await purgeScope(previousScope, true, currentGeneration))) return false;
      if (currentGeneration !== generation.current) return false;
      productScope.current = nextScope;
      activeBootstrap.current = bootstrap;
      return true;
    },
    [purgeScope],
  );

  const resolve = useCallback(
    async (knownSession?: SessionIdentity) => {
      const currentGeneration = ++generation.current;

      try {
        const session = knownSession === undefined ? await dependencies.getSession() : knownSession;
        if (currentGeneration !== generation.current) return;
        if (!(await transitionSession(session, currentGeneration))) return;
        if (session === null) {
          setPasswordResetAuthorized(false);
          setState({ status: 'signed_out' });
          return;
        }

        let consentVerified = false;
        try {
          const consent = await dependencies.loadConsent(session.userId);
          if (currentGeneration !== generation.current) return;
          if (consent.userId !== session.userId) {
            if (!(await reconcileProductScope(null, currentGeneration))) return;
            setState({ status: 'forbidden', message: 'Workspace access is unavailable' });
            return;
          }
          consentVerified = consent.accepted;
          if (!consent.accepted) {
            setState({ status: 'checking' });
            if (!(await reconcileProductScope(null, currentGeneration))) return;
          }
          const bootstrap = mobileBootstrapSchema.parse(await dependencies.loadBootstrap());
          if (currentGeneration !== generation.current) return;
          if (bootstrap.user.id !== session.userId) {
            if (!(await reconcileProductScope(null, currentGeneration))) return;
            setState({ status: 'forbidden', message: 'Workspace access is unavailable' });
            return;
          }
          if (!consent.accepted) {
            setState({ status: 'consent_required', bootstrap, version: consent.version });
            return;
          }
          if (!(await reconcileProductScope(bootstrap, currentGeneration))) return;
          if (bootstrap.organization !== null)
            void activeSnapshots?.save(bootstrap).catch(() => undefined);
          setState(
            bootstrap.onboarding.state === 'needs_onboarding'
              ? { status: 'onboarding', bootstrap }
              : { status: 'ready', bootstrap },
          );
        } catch (error) {
          if (currentGeneration !== generation.current) return;
          const nextState = await problemState(
            error,
            session.userId,
            consentVerified ? cachedBootstrap : null,
            consentVerified ? activeSnapshots : null,
            activeBootstrap.current,
          );
          if (currentGeneration !== generation.current) return;
          if (
            !(await reconcileProductScope(
              nextState.status === 'offline_cached' ? nextState.bootstrap : null,
              currentGeneration,
            ))
          ) {
            return;
          }
          if (currentGeneration !== generation.current) return;
          setState(nextState);
        }
      } catch {
        if (currentGeneration !== generation.current) return;
        setState({ status: 'retry', message: accountLoadFailureMessage });
      }
    },
    [activeSnapshots, cachedBootstrap, dependencies, reconcileProductScope, transitionSession],
  );

  useEffect(() => {
    void Promise.resolve().then(() => resolve());
    const unsubscribe = dependencies.subscribe((session) => {
      if (session === null) setPasswordResetAuthorized(false);
      if ((session?.userId ?? null) !== sessionUserId.current) {
        setState({ status: 'checking' });
      }
      void resolve(session);
    });

    return () => {
      generation.current += 1;
      unsubscribe();
    };
  }, [dependencies, resolve, transitionSession]);

  const retry = useCallback(() => {
    setState((current) =>
      current.status === 'ready' ||
      current.status === 'onboarding' ||
      current.status === 'offline_cached'
        ? current
        : { status: 'checking' },
    );
    void resolve();
  }, [resolve]);

  const value = useMemo<SessionBootstrapValue>(
    () => ({
      authorizePasswordReset,
      passwordResetAuthorized,
      retry,
      revokePasswordReset,
      state,
    }),
    [authorizePasswordReset, passwordResetAuthorized, retry, revokePasswordReset, state],
  );

  return (
    <SessionBootstrapContext.Provider value={value}>{children}</SessionBootstrapContext.Provider>
  );
}

export function useSessionBootstrap(): SessionBootstrapValue {
  const value = useContext(SessionBootstrapContext);
  if (value === null) {
    throw new Error('useSessionBootstrap must be used inside SessionBootstrapProvider');
  }
  return value;
}

async function problemState(
  error: unknown,
  userId: string,
  cachedBootstrap: MobileBootstrap | null,
  snapshots: SessionBootstrapSnapshots | null,
  activeBootstrap: MobileBootstrap | null,
): Promise<SessionBootstrapState> {
  if (isApiProblem(error)) {
    if (error.kind === 'unauthorized') return { status: 'signed_out' };
    if (error.kind === 'forbidden') return { status: 'forbidden', message: error.message };
    if (error.kind === 'incompatible') {
      return { status: 'upgrade_required', message: error.message };
    }
    // A transient refresh failure must not discard the current room/form or
    // erase its scoped cache. Preserve only this session's established workspace,
    // in read-only mode; a cold server failure cannot authorize a stored snapshot.
    if (
      (error.kind === 'offline' ||
        error.kind === 'timeout' ||
        (error.kind === 'server' && error.status >= 500)) &&
      activeBootstrap?.user.id === userId &&
      activeBootstrap.organization !== null &&
      activeBootstrap.onboarding.state === 'ready'
    ) {
      return {
        status: 'offline_cached',
        bootstrap: activeBootstrap,
        message: error.message,
        reason: error.kind,
      };
    }
    if (error.kind === 'offline' || error.kind === 'timeout') {
      const storedBootstrap =
        (await snapshots?.readLatest(userId).catch(() => null)) ?? cachedBootstrap;
      if (
        storedBootstrap?.user.id === userId &&
        storedBootstrap.organization !== null &&
        storedBootstrap.onboarding.state === 'ready'
      ) {
        return {
          status: 'offline_cached',
          bootstrap: storedBootstrap,
          message: error.message,
          reason: error.kind,
        };
      }
    }
    return { status: 'retry', message: error.message };
  }

  return { status: 'retry', message: accountLoadFailureMessage };
}

const defaultDependencies: SessionBootstrapDependencies = {
  getSession: async () => {
    const { data, error } = await authClient.auth.getSession();
    if (error !== null) throw error;
    return data.session === null ? null : { userId: data.session.user.id };
  },
  loadBootstrap,
  loadConsent: loadLegalConsent,
  subscribe: (listener) => {
    const { data } = authClient.auth.onAuthStateChange((event, session) => {
      // getSession above owns restoration and its error state. auth-js also emits
      // INITIAL_SESSION with null when a temporary refresh fails, not just logout.
      if (event === 'INITIAL_SESSION') return;
      listener(session === null ? null : { userId: session.user.id });
    });
    return () => data.subscription.unsubscribe();
  },
};

function createSessionBootstrapSnapshots(store: SnapshotStore): SessionBootstrapSnapshots {
  return {
    clearPendingUiState: async () => {
      const { pendingNativeIntentStore } = await import('../lib/navigation/native-intent');
      await pendingNativeIntentStore.take();
    },
    clearScope: (scope) => store.clearScope(scope),
    readLatest: async (userId) => {
      const result = await store.readLatestBootstrap({
        contractVersion: MOBILE_API_VERSION,
        schema: mobileBootstrapSchema,
        staleAfterMs: Number.MAX_SAFE_INTEGER,
        userId,
      });
      if (result === null) return null;
      const bootstrap = result.snapshot.data;
      if (
        bootstrap.organization === null ||
        bootstrap.user.id !== result.scope.userId ||
        bootstrap.organization.id !== result.scope.organizationId
      ) {
        return null;
      }
      return bootstrap;
    },
    save: async (bootstrap) => {
      await store.save({
        contractVersion: MOBILE_API_VERSION,
        data: bootstrap,
        endpoint: 'bootstrap',
        scope: {
          organizationId: bootstrap.organization.id,
          userId: bootstrap.user.id,
        },
      });
    },
  };
}
