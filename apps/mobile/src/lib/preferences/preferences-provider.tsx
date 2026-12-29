import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';

import type { MobileProductQueryScope } from '../query/query-key';
import { appPreferencesStore } from './runtime';
import { DEFAULT_APP_PREFERENCES, type AppPreferences } from './store';

type PreferencesStore = Readonly<{
  clear: (scope: MobileProductQueryScope) => Promise<void>;
  load: (scope: MobileProductQueryScope) => Promise<AppPreferences>;
  save: (scope: MobileProductQueryScope, value: AppPreferences) => Promise<void>;
}>;
type PreferencesValue = Readonly<{
  clear: () => Promise<void>;
  preferences: AppPreferences;
  setPreferences: (next: AppPreferences) => Promise<void>;
  update: (patch: Partial<AppPreferences>) => Promise<void>;
}>;

const PreferencesContext = createContext<PreferencesValue | null>(null);

export function PreferencesProvider({
  children,
  scope,
  store = appPreferencesStore,
}: PropsWithChildren<
  Readonly<{ scope: MobileProductQueryScope | null; store?: PreferencesStore }>
>) {
  const [loaded, setLoaded] = useState<Readonly<{ key: string | null; value: AppPreferences }>>({
    key: null,
    value: DEFAULT_APP_PREFERENCES,
  });
  const organizationId = scope?.organizationId ?? null;
  const userId = scope?.userId ?? null;
  const scopeKey =
    userId === null || organizationId === null ? null : `${userId}:${organizationId}`;
  const activeScope = useMemo(
    () => (userId === null || organizationId === null ? null : { organizationId, userId }),
    [organizationId, userId],
  );
  const preferences = loaded.key === scopeKey ? loaded.value : DEFAULT_APP_PREFERENCES;

  useEffect(() => {
    let current = true;
    if (activeScope === null) return () => undefined;
    void store.load(activeScope).then((value) => {
      if (current) setLoaded({ key: scopeKey, value });
    });
    return () => {
      current = false;
    };
  }, [activeScope, scopeKey, store]);

  const setPreferences = useCallback(
    async (next: AppPreferences) => {
      if (activeScope === null) return;
      setLoaded({ key: scopeKey, value: next });
      try {
        await store.save(activeScope, next);
      } catch (error) {
        const value = await store.load(activeScope).catch(() => DEFAULT_APP_PREFERENCES);
        setLoaded({ key: scopeKey, value });
        throw error;
      }
    },
    [activeScope, scopeKey, store],
  );
  const update = useCallback(
    (patch: Partial<AppPreferences>) => setPreferences({ ...preferences, ...patch }),
    [preferences, setPreferences],
  );
  const clear = useCallback(async () => {
    if (activeScope === null) return;
    await store.clear(activeScope);
    setLoaded({ key: scopeKey, value: DEFAULT_APP_PREFERENCES });
  }, [activeScope, scopeKey, store]);
  const value = useMemo(
    () => ({ clear, preferences, setPreferences, update }),
    [clear, preferences, setPreferences, update],
  );

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function useAppPreferences(): PreferencesValue {
  const value = useContext(PreferencesContext);
  if (value === null) throw new Error('useAppPreferences must be used inside PreferencesProvider');
  return value;
}
