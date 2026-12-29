import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';
import { Button } from '../../../components/ui/button';
import {
  OnboardingProvider,
  useOnboarding,
  type OnboardingProviderDependencies,
} from '../onboarding-provider';
import { initialOnboardingDraft, type OnboardingDraftStore } from '../state';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    removeItem: jest.fn(),
    setItem: jest.fn(),
  },
}));

const options = {
  facilityTypes: [
    {
      id: 'assisted_living',
      label: 'Assisted living',
      vertical: 'nursing_home' as const,
      locationSuggestions: ['Pantry'],
      activityPrompt: null,
      activityUnit: null,
    },
  ],
};

function Probe() {
  const context = useOnboarding();
  return (
    <>
      <Text>{`name:${context.draft.facilityName}`}</Text>
      <Text>{`step:${context.draft.step}`}</Text>
      <Text>{`load:${context.loadProblem?.message ?? 'none'}`}</Text>
      <Text>{`save:${context.persistenceProblem?.message ?? 'none'}`}</Text>
      <Text>{`loading:${String(context.loading)}`}</Text>
      <Button
        label="Edit draft"
        onPress={() => context.dispatch({ type: 'SET_FACILITY_NAME', name: 'Maple Grove' })}
      />
      <Button
        label="Retry save"
        onPress={() => context.retryPersistence().catch(() => undefined)}
      />
      <Button
        label="Checkpoint buildings"
        onPress={() =>
          context.checkpoint({ type: 'SET_STEP', step: 'buildings' }).then(
            () => undefined,
            () => undefined,
          )
        }
      />
      <Button label="Clear draft" onPress={() => context.clearDraft().catch(() => undefined)} />
    </>
  );
}

function dependencies(store: OnboardingDraftStore): OnboardingProviderDependencies {
  return {
    draftStore: store,
    loadOptions: jest.fn(async () => options),
    reconcileSession: jest.fn(),
  };
}

async function pressButton(name: string): Promise<void> {
  await act(async () => {
    await screen.getByRole('button', { name }).props.onClick();
  });
}

it('retries persistence with the current in-memory draft without rehydrating it', async () => {
  const store: OnboardingDraftStore = {
    clear: jest.fn(async () => undefined),
    load: jest.fn(async () => initialOnboardingDraft),
    save: jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined),
  };
  await render(
    <OnboardingProvider dependencies={dependencies(store)} userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );
  await screen.findByText('loading:false');
  await waitFor(() => expect(store.save).toHaveBeenCalledTimes(1));

  await pressButton('Edit draft');
  expect(
    await screen.findByText('save:Could not save your setup progress. Try again.'),
  ).toBeTruthy();
  expect(screen.getByText('name:Maple Grove')).toBeTruthy();

  await pressButton('Retry save');
  await waitFor(() => expect(screen.getByText('save:none')).toBeTruthy());
  expect(screen.getByText('name:Maple Grove')).toBeTruthy();
  expect(store.load).toHaveBeenCalledTimes(1);
  expect(store.save).toHaveBeenLastCalledWith(
    'user-1',
    expect.objectContaining({ facilityName: 'Maple Grove' }),
  );
});

it('flushes a step checkpoint so a hard remount resumes at the boundary', async () => {
  let persisted = initialOnboardingDraft;
  const store: OnboardingDraftStore = {
    clear: jest.fn(async () => {
      persisted = initialOnboardingDraft;
    }),
    load: jest.fn(async () => persisted),
    save: jest.fn(async (_userId, draft) => {
      persisted = draft;
    }),
  };
  const deps = dependencies(store);
  const view = await render(
    <OnboardingProvider dependencies={deps} key="first" userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );
  await screen.findByText('loading:false');
  await pressButton('Checkpoint buildings');
  await waitFor(() => expect(persisted.step).toBe('buildings'));

  await view.rerender(
    <OnboardingProvider dependencies={deps} key="remounted" userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );
  expect(await screen.findByText('loading:false')).toBeTruthy();
  expect(await screen.findByText('step:buildings')).toBeTruthy();
});

it('publishes a failed checkpoint after persistence retry so the route can reconcile', async () => {
  const store: OnboardingDraftStore = {
    clear: jest.fn(async () => undefined),
    load: jest.fn(async () => initialOnboardingDraft),
    save: jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined),
  };
  await render(
    <OnboardingProvider dependencies={dependencies(store)} userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );
  await screen.findByText('loading:false');
  await waitFor(() => expect(store.save).toHaveBeenCalledTimes(1));

  await pressButton('Checkpoint buildings');
  expect(
    await screen.findByText('save:Could not save your setup progress. Try again.'),
  ).toBeTruthy();
  expect(screen.getByText('step:facility')).toBeTruthy();

  await pressButton('Retry save');
  await waitFor(() => expect(screen.getByText('save:none')).toBeTruthy());
  expect(screen.getByText('step:buildings')).toBeTruthy();
  expect(store.load).toHaveBeenCalledTimes(1);
});

it('keeps an edit made during hydration instead of replacing it with the restored draft', async () => {
  let releaseLoad: ((draft: typeof initialOnboardingDraft) => void) | undefined;
  const store: OnboardingDraftStore = {
    clear: jest.fn(async () => undefined),
    load: jest.fn(
      () =>
        new Promise<typeof initialOnboardingDraft>((resolve) => {
          releaseLoad = resolve;
        }),
    ),
    save: jest.fn(async () => undefined),
  };
  await render(
    <OnboardingProvider dependencies={dependencies(store)} userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );

  await pressButton('Edit draft');
  await act(async () => {
    releaseLoad?.({ ...initialOnboardingDraft, facilityName: 'Stale name' });
  });

  expect(await screen.findByText('loading:false')).toBeTruthy();
  expect(screen.getByText('name:Maple Grove')).toBeTruthy();
});

it('reconciles auth when loading options reports an unauthorized problem', async () => {
  const reconcileSession = jest.fn();
  const deps: OnboardingProviderDependencies = {
    draftStore: {
      clear: jest.fn(async () => undefined),
      load: jest.fn(async () => initialOnboardingDraft),
      save: jest.fn(async () => undefined),
    },
    loadOptions: jest.fn(async () =>
      Promise.reject({ kind: 'unauthorized', status: 401, message: 'expired' }),
    ),
    reconcileSession,
  };
  await render(
    <OnboardingProvider dependencies={deps} userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );

  expect(await screen.findByText('load:Your session changed. Checking your account…')).toBeTruthy();
  expect(reconcileSession).toHaveBeenCalledTimes(1);
  expect(deps.loadOptions).toHaveBeenCalledTimes(1);
});

it('does not let a pending save race clear', async () => {
  let releaseSave: (() => void) | undefined;
  const events: string[] = [];
  const store: OnboardingDraftStore = {
    clear: jest.fn(async () => {
      events.push('clear');
    }),
    load: jest.fn(async () => initialOnboardingDraft),
    save: jest.fn(async (_userId, draft) => {
      events.push(`save:${draft.facilityName}`);
      if (draft.facilityName === 'Maple Grove') {
        await new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
      }
    }),
  };
  await render(
    <OnboardingProvider dependencies={dependencies(store)} userId="user-1">
      <Probe />
    </OnboardingProvider>,
  );
  await screen.findByText('loading:false');
  await pressButton('Edit draft');
  await waitFor(() => expect(events).toContain('save:Maple Grove'));
  await act(async () => {
    const clear = screen.getByRole('button', { name: 'Clear draft' }).props.onClick();
    await Promise.resolve();
    expect(events).not.toContain('clear');
    releaseSave?.();
    await clear;
  });
  await waitFor(() => expect(events.at(-1)).toBe('clear'));
});
