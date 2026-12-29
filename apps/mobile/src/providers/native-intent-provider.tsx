import { useRouter, useSegments } from 'expo-router';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';

import {
  nativeIntentController,
  pendingNativeIntentStore,
  type NativeIntentController,
} from '../lib/navigation/native-intent';
import type { PendingNativeIntentStore } from '../lib/navigation/pending-native-intent';
import { useSessionBootstrap } from './session-bootstrap-provider';

export type NativeIntentState = 'hydrating' | 'held' | 'consuming' | 'idle';

type NativeIntentProviderProps = PropsWithChildren<
  Readonly<{
    controller?: Pick<NativeIntentController, 'setDeliveryMode'>;
    store?: PendingNativeIntentStore;
  }>
>;

const NativeIntentContext = createContext<NativeIntentState | null>(null);
const DELIVERY_RETRY_DELAY_MS = 250;

export function NativeIntentProvider({
  children,
  controller = nativeIntentController,
  store = pendingNativeIntentStore,
}: NativeIntentProviderProps) {
  const { replace } = useRouter();
  const segments = useSegments();
  const { state: sessionState } = useSessionBootstrap();
  const [state, setState] = useState<NativeIntentState>('hydrating');
  const [hydrated, setHydrated] = useState(false);
  const [consumeAttempt, setConsumeAttempt] = useState(0);
  const mounted = useRef(true);
  const consuming = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routeBlocked = isNativeIntentBlocked(segments);
  const eligible = sessionState.status === 'ready' && !routeBlocked;
  const eligibleRef = useRef(eligible);
  const clearRetry = useCallback(() => {
    if (retryTimer.current === null) return;
    clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }, []);
  const scheduleRetry = useCallback(() => {
    if (retryTimer.current !== null) return;
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      if (mounted.current) setConsumeAttempt((attempt) => attempt + 1);
    }, DELIVERY_RETRY_DELAY_MS);
  }, []);

  useEffect(() => {
    controller.setDeliveryMode(eligible && state === 'idle' ? 'direct' : 'hold');
    return () => controller.setDeliveryMode('hold');
  }, [controller, eligible, state]);

  useEffect(() => {
    eligibleRef.current = eligible;
  }, [eligible]);

  useEffect(
    () =>
      store.subscribe(() => {
        clearRetry();
        if (!mounted.current) return;
        setState('held');
        setConsumeAttempt((attempt) => attempt + 1);
      }),
    [clearRetry, store],
  );

  useEffect(() => {
    mounted.current = true;
    let current = true;

    void store.peek().then(
      (pending) => {
        if (!current) return;
        setState(pending === null ? 'idle' : 'held');
        setHydrated(true);
      },
      () => {
        if (!current) return;
        setState('held');
        setHydrated(true);
      },
    );

    return () => {
      current = false;
      mounted.current = false;
      clearRetry();
    };
  }, [clearRetry, store]);

  useEffect(() => {
    if (
      !hydrated ||
      !eligible ||
      state !== 'held' ||
      consuming.current ||
      retryTimer.current !== null
    )
      return;

    consuming.current = true;
    setState('consuming');
    void (async () => {
      try {
        while (mounted.current && eligibleRef.current) {
          const delivery = await store.beginDelivery();
          if (!mounted.current) return;
          if (!eligibleRef.current) {
            setState('held');
            return;
          }
          if (delivery === null) {
            clearRetry();
            setState('idle');
            return;
          }
          if (!delivery.markNavigated()) continue;
          try {
            replace(delivery.intent.target);
          } catch (error) {
            delivery.release();
            throw error;
          }
          await delivery.settle();
        }
        if (mounted.current) setState('held');
      } catch {
        if (mounted.current) {
          setState('held');
          scheduleRetry();
        }
      } finally {
        consuming.current = false;
      }
    })();
  }, [clearRetry, consumeAttempt, eligible, hydrated, replace, scheduleRetry, state, store]);

  return <NativeIntentContext.Provider value={state}>{children}</NativeIntentContext.Provider>;
}

export function useNativeIntentState(): NativeIntentState {
  const state = useContext(NativeIntentContext);
  if (state === null) {
    throw new Error('useNativeIntentState must be used inside NativeIntentProvider');
  }
  return state;
}

function isNativeIntentBlocked(segments: readonly string[]): boolean {
  const first = segments[0];
  return (
    first === 'auth' ||
    first === '(auth)' ||
    first === '(onboarding)' ||
    first === 'account-deletion'
  );
}
