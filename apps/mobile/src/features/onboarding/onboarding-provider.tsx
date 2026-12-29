import AsyncStorage from '@react-native-async-storage/async-storage';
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

import {
  describeOnboardingProblem,
  loadOnboardingOptions,
  type OnboardingProblemPresentation,
} from './api';
import type { FacilityTypeOption, OnboardingDraft } from './schema';
import {
  createOnboardingDraftStore,
  createSerializedDraftWriter,
  initialOnboardingDraft,
  reduceOnboardingDraft,
  type OnboardingDraftAction,
  type OnboardingDraftStore,
} from './state';

export type OnboardingProviderDependencies = Readonly<{
  draftStore: OnboardingDraftStore;
  loadOptions: typeof loadOnboardingOptions;
  reconcileSession: () => void;
}>;

type OnboardingContextValue = Readonly<{
  checkpoint: (action: OnboardingDraftAction) => Promise<OnboardingDraft>;
  clearDraft: () => Promise<void>;
  dispatch: (action: OnboardingDraftAction) => void;
  draft: OnboardingDraft;
  facilityTypes: readonly FacilityTypeOption[];
  loadProblem: OnboardingProblemPresentation | null;
  loading: boolean;
  persistenceProblem: OnboardingProblemPresentation | null;
  retryLoad: () => void;
  retryPersistence: () => Promise<void>;
}>;

const OnboardingContext = createContext<OnboardingContextValue | null>(null);
const defaultDependencies: OnboardingProviderDependencies = {
  draftStore: createOnboardingDraftStore(AsyncStorage),
  loadOptions: loadOnboardingOptions,
  reconcileSession: () => undefined,
};

export function OnboardingProvider({
  children,
  dependencies = defaultDependencies,
  reconcileSession,
  userId,
}: PropsWithChildren<
  Readonly<{
    dependencies?: OnboardingProviderDependencies;
    reconcileSession?: () => void;
    userId: string;
  }>
>) {
  const [draft, setDraft] = useState(initialOnboardingDraft);
  const draftRef = useRef<OnboardingDraft>(initialOnboardingDraft);
  const [facilityTypes, setFacilityTypes] = useState<readonly FacilityTypeOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadProblem, setLoadProblem] = useState<OnboardingProblemPresentation | null>(null);
  const [persistenceProblem, setPersistenceProblem] =
    useState<OnboardingProblemPresentation | null>(null);
  const [revision, setRevision] = useState(0);
  const editedDuringHydration = useRef(false);
  const clearingDraft = useRef(false);
  const suppressNextPersistence = useRef(false);
  const draftWriter = useMemo(
    () => createSerializedDraftWriter(dependencies.draftStore, userId),
    [dependencies.draftStore, userId],
  );

  useEffect(() => {
    let active = true;
    editedDuringHydration.current = false;

    void Promise.all([dependencies.draftStore.load(userId), dependencies.loadOptions()])
      .then(([persistedDraft, options]) => {
        if (!active) return;
        const accepted = options.facilityTypes.some(
          (option) => option.id === persistedDraft.facilityTypeId,
        );
        const restored =
          persistedDraft.facilityTypeId === null || accepted
            ? persistedDraft
            : initialOnboardingDraft;
        if (!editedDuringHydration.current) {
          draftRef.current = restored;
          setDraft(restored);
        }
        setFacilityTypes(options.facilityTypes);
        setLoadProblem(null);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const problem = describeOnboardingProblem(error, 'options');
        setLoadProblem(problem);
        setLoading(false);
        if (problem.reconcileSession) (reconcileSession ?? dependencies.reconcileSession)();
      });

    return () => {
      active = false;
    };
  }, [dependencies, reconcileSession, revision, userId]);

  useEffect(() => {
    if (loading || loadProblem !== null || clearingDraft.current) return;
    if (suppressNextPersistence.current) {
      suppressNextPersistence.current = false;
      return;
    }

    void draftWriter.schedule(draft).catch(() => {
      setPersistenceProblem(persistenceFailure());
    });
  }, [draft, draftWriter, loadProblem, loading]);

  const applyAction = useCallback((action: OnboardingDraftAction): OnboardingDraft => {
    const next = reduceOnboardingDraft(draftRef.current, action);
    draftRef.current = next;
    editedDuringHydration.current = true;
    setDraft(next);
    return next;
  }, []);

  const dispatch = useCallback(
    (action: OnboardingDraftAction) => {
      applyAction(action);
    },
    [applyAction],
  );

  const checkpoint = useCallback(
    async (action: OnboardingDraftAction) => {
      const next = reduceOnboardingDraft(draftRef.current, action);
      draftRef.current = next;
      editedDuringHydration.current = true;
      setPersistenceProblem(null);
      try {
        await draftWriter.schedule(next);
        await draftWriter.flush();
        setDraft(next);
        return next;
      } catch (error) {
        setPersistenceProblem(persistenceFailure());
        throw error;
      }
    },
    [draftWriter],
  );

  const retryPersistence = useCallback(async () => {
    try {
      await draftWriter.schedule(draftRef.current);
      await draftWriter.flush();
      setDraft(draftRef.current);
      setPersistenceProblem(null);
    } catch (error) {
      setPersistenceProblem(persistenceFailure());
      throw error;
    }
  }, [draftWriter]);

  const clearDraft = useCallback(async () => {
    clearingDraft.current = true;
    try {
      await draftWriter.flush();
      await dependencies.draftStore.clear(userId);
      suppressNextPersistence.current = true;
      draftRef.current = initialOnboardingDraft;
      setDraft(initialOnboardingDraft);
    } finally {
      clearingDraft.current = false;
    }
  }, [dependencies.draftStore, draftWriter, userId]);

  const retryLoad = useCallback(() => {
    setLoading(true);
    setLoadProblem(null);
    setRevision((current) => current + 1);
  }, []);

  const value = useMemo<OnboardingContextValue>(
    () => ({
      checkpoint,
      clearDraft,
      dispatch,
      draft,
      facilityTypes,
      loadProblem,
      loading,
      persistenceProblem,
      retryLoad,
      retryPersistence,
    }),
    [
      checkpoint,
      clearDraft,
      dispatch,
      draft,
      facilityTypes,
      loadProblem,
      loading,
      persistenceProblem,
      retryLoad,
      retryPersistence,
    ],
  );

  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>;
}

export function useOnboarding(): OnboardingContextValue {
  const context = useContext(OnboardingContext);
  if (context === null) throw new Error('useOnboarding must be used inside OnboardingProvider');
  return context;
}

function persistenceFailure(): OnboardingProblemPresentation {
  return {
    message: 'Could not save your setup progress. Try again.',
    reconcileSession: false,
    retryable: true,
  };
}
