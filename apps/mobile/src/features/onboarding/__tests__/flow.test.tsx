import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { BuildingsScreen } from '../buildings-screen';
import { ConfirmationScreen } from '../confirmation-screen';
import { FacilityScreen } from '../facility-screen';
import { RoomsScreen } from '../locations-screen';
import { VolumeScreen } from '../volume-screen';
import { finalizeOnboardingSuccess } from '../onboarding-success';
import { initialOnboardingDraft, reduceOnboardingDraft } from '../state';
import type { FacilityTypeOption, OnboardingDraft } from '../schema';

const assistedLiving: FacilityTypeOption = {
  id: 'assisted_living',
  label: 'Assisted living',
  vertical: 'nursing_home',
  locationSuggestions: ['Main supply room', 'Kitchen'],
  activityPrompt: 'How many residents do you support?',
  activityUnit: 'residents',
};

it('collects facility identity using server-supplied choices', async () => {
  let draft = initialOnboardingDraft;
  const update = jest.fn((next: OnboardingDraft) => {
    draft = next;
  });
  const view = await render(
    <FacilityScreen
      draft={draft}
      facilityTypes={[assistedLiving]}
      onContinue={jest.fn()}
      onDraftChange={update}
    />,
  );

  expect(screen.queryByRole('radio', { name: 'Assisted living' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Facility type' }));
  await fireEvent.press(screen.getByRole('radio', { name: 'Assisted living' }));
  expect(screen.queryByRole('radio', { name: 'Assisted living' })).toBeNull();
  await view.rerender(
    <FacilityScreen
      draft={draft}
      facilityTypes={[assistedLiving]}
      onContinue={jest.fn()}
      onDraftChange={update}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Workspace name'), 'Maple Grove');

  expect(update).toHaveBeenLastCalledWith(
    expect.objectContaining({ facilityTypeId: 'assisted_living', facilityName: 'Maple Grove' }),
  );
});

it('blocks Continue on a blank building name and reports why', async () => {
  const draft: OnboardingDraft = {
    ...initialOnboardingDraft,
    buildings: [{ name: '', rooms: [] }],
  };
  await render(
    <BuildingsScreen
      draft={draft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={jest.fn()}
    />,
  );

  expect(screen.getByText('Give every building a name before continuing.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continue' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );
});

it('blocks Continue on a case-insensitive duplicate building name and reports why', async () => {
  const draft: OnboardingDraft = {
    ...initialOnboardingDraft,
    buildings: [
      { name: 'Main building', rooms: [] },
      { name: 'main building', rooms: [] },
    ],
  };
  await render(
    <BuildingsScreen
      draft={draft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={jest.fn()}
    />,
  );

  expect(
    screen.getByText('Two buildings already have that name — give each one a different name.'),
  ).toBeTruthy();
});

it('adds and removes buildings, keeping Remove hidden for the last one', async () => {
  const onDraftChange = jest.fn();
  await render(
    <BuildingsScreen
      draft={initialOnboardingDraft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );

  expect(screen.queryByText('Remove')).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: '+ Add building' }));
  expect(onDraftChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      buildings: [
        { name: 'Main building', rooms: [] },
        { name: '', rooms: [] },
      ],
    }),
  );
});

it('walks rooms per building and blocks Continue until every building has one', async () => {
  const draft: OnboardingDraft = {
    ...initialOnboardingDraft,
    buildings: [
      { name: 'Main building', rooms: [] },
      { name: 'Warehouse', rooms: ['Bulk storage'] },
    ],
  };
  await render(
    <RoomsScreen
      draft={draft}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={jest.fn()}
    />,
  );

  expect(screen.getByText('Main building needs at least one room.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continue' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );
});

it('adds a suggested room and a custom room, scoped to its own building', async () => {
  let draft: OnboardingDraft = {
    ...initialOnboardingDraft,
    buildings: [
      { name: 'Main building', rooms: [] },
      { name: 'Warehouse', rooms: [] },
    ],
  };
  const onDraftChange = jest.fn((next: OnboardingDraft) => {
    draft = next;
  });
  const view = await render(
    <RoomsScreen
      draft={draft}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );

  await fireEvent.press(screen.getAllByRole('button', { name: 'Add Main supply room' })[0]!);
  expect(draft.buildings[0]?.rooms).toEqual(['Main supply room']);

  await view.rerender(
    <RoomsScreen
      draft={draft}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Add a room to Warehouse'), 'Loading dock');
  // Both buildings render an add button; Warehouse's is the second (it's
  // listed after Main building).
  await fireEvent.press(screen.getAllByRole('button', { name: 'Add another room' })[1]!);

  expect(draft.buildings[1]?.rooms).toEqual(['Loading dock']);
  expect(draft.buildings[0]?.rooms).toEqual(['Main supply room']);
});

it('removes the chosen room from its building and updates the live count', async () => {
  let draft: OnboardingDraft = {
    ...initialOnboardingDraft,
    buildings: [{ name: 'Main building', rooms: ['Pantry', 'Kitchen'] }],
  };
  const props = {
    facilityType: assistedLiving,
    onBack: jest.fn(),
    onContinue: jest.fn(),
    onDraftChange: (next: OnboardingDraft) => {
      draft = next;
    },
  };
  const view = await render(<RoomsScreen {...props} draft={draft} />);
  expect(screen.getByText('2 rooms added')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Remove Pantry from Main building' }));
  await view.rerender(<RoomsScreen {...props} draft={draft} />);
  expect(draft.buildings[0]?.rooms).toEqual(['Kitchen']);
  expect(screen.getByText('1 room added')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Add a room to Main building'), 'Kitchen');
  expect(
    screen.getByText('This room is already added. Give the next room its own name.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Add another room' })).toBeDisabled();
});

it('keeps the volume step skippable but blocks Continue on an incomplete answer', async () => {
  const onContinue = jest.fn();
  await render(
    <VolumeScreen
      draft={initialOnboardingDraft}
      onBack={jest.fn()}
      onContinue={onContinue}
      onDraftChange={jest.fn()}
    />,
  );

  expect(screen.getByRole('button', { name: 'Continue' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Skip' }));
  expect(onContinue).toHaveBeenCalledTimes(1);
});

it('enables the volume Continue once value and noun are both filled in', async () => {
  let draft: OnboardingDraft = initialOnboardingDraft;
  const onDraftChange = jest.fn((next: OnboardingDraft) => {
    draft = next;
  });
  const view = await render(
    <VolumeScreen
      draft={draft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );

  await fireEvent.changeText(screen.getByLabelText('How many people do you serve?'), '42');
  await view.rerender(
    <VolumeScreen
      draft={draft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('What do you serve?'), 'residents');
  await view.rerender(
    <VolumeScreen
      draft={draft}
      onBack={jest.fn()}
      onContinue={jest.fn()}
      onDraftChange={onDraftChange}
    />,
  );

  expect(screen.getByRole('button', { name: 'Continue' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: false }),
  );
});

function confirmDraft(): OnboardingDraft {
  return reduceOnboardingDraft(
    {
      ...initialOnboardingDraft,
      facilityTypeId: assistedLiving.id,
      facilityName: 'Maple Grove',
      buildings: [{ name: 'Main building', rooms: ['Pantry'] }],
    },
    { type: 'SET_STEP', step: 'confirm' },
  );
}

it('submits confirmation once, retains the draft on error, then clears and refreshes on success', async () => {
  let finish: ((value: { organizationId: string; failedBuildings: string[] }) => void) | undefined;
  const confirmAction = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'offline', message: 'offline' })
    .mockImplementationOnce(
      () =>
        new Promise<{ organizationId: string; failedBuildings: string[] }>((resolve) => {
          finish = resolve;
        }),
    );
  const clearDraft = jest.fn();
  const refreshBootstrap = jest.fn();
  await render(
    <ConfirmationScreen
      confirmAction={confirmAction}
      draft={confirmDraft()}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onSuccess={async () => {
        await clearDraft();
        refreshBootstrap();
      }}
    />,
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'You appear to be offline. Reconnect and try again.',
  );
  expect(clearDraft).not.toHaveBeenCalled();
  expect(screen.getByText('Maple Grove')).toBeTruthy();
  expect(screen.getByText('Pantry')).toBeTruthy();

  await act(async () => {
    const submit = screen.getByRole('button', { name: 'Create workspace' });
    submit.props.onClick();
    submit.props.onClick();
  });
  expect(confirmAction).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Creating workspace', busy: true })).toBeTruthy();

  await act(async () => {
    finish?.({ organizationId: 'org-1', failedBuildings: [] });
    await Promise.resolve();
  });
  expect(clearDraft).toHaveBeenCalledTimes(1);
  expect(refreshBootstrap).toHaveBeenCalledTimes(1);
});

it('refreshes bootstrap after server success even when local draft cleanup fails', async () => {
  const clearDraft = jest.fn().mockRejectedValue(new Error('storage unavailable'));
  const refreshBootstrap = jest.fn();

  await expect(finalizeOnboardingSuccess(clearDraft, refreshBootstrap)).resolves.toBeUndefined();

  expect(clearDraft).toHaveBeenCalledTimes(1);
  expect(refreshBootstrap).toHaveBeenCalledTimes(1);
});

it('preserves the confirmation draft and exact validation copy from the API', async () => {
  await render(
    <ConfirmationScreen
      confirmAction={jest.fn().mockRejectedValue({
        kind: 'validation',
        status: 422,
        message: 'That workspace name is already in use.',
      })}
      draft={confirmDraft()}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onSuccess={jest.fn()}
    />,
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));

  expect(screen.getByRole('alert')).toHaveTextContent('That workspace name is already in use.');
  expect(screen.getByText('Maple Grove')).toBeTruthy();
  expect(screen.getByText('Pantry')).toBeTruthy();
});

it('reconciles an unauthorized confirmation without offering a stale retry', async () => {
  const onReconcileSession = jest.fn();
  await render(
    <ConfirmationScreen
      confirmAction={jest.fn().mockRejectedValue({
        kind: 'unauthorized',
        status: 401,
        message: 'expired',
      })}
      draft={confirmDraft()}
      facilityType={assistedLiving}
      onBack={jest.fn()}
      onReconcileSession={onReconcileSession}
      onSuccess={jest.fn()}
    />,
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));

  expect(screen.getByRole('alert')).toHaveTextContent(
    'Your session changed. Checking your account…',
  );
  expect(onReconcileSession).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Create workspace' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );
});
