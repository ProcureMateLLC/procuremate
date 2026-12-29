/**
 * The camera setup journey, shared with the desktop helper.
 *
 * This rule is mirrored in `agent/procuremate_agent/ui/journey.py`. Both are
 * driven by `fixtures/contracts/camera-setup-journey.fixtures.json`, which is the
 * source of truth — change the rule there first, then satisfy it in both
 * languages. They exist separately because the helper is tkinter and must render
 * correctly with no network, not because the rule is allowed to differ.
 *
 * Returns STATE ONLY. Copy belongs to each surface, so a wording change on one
 * can never desynchronise the two.
 */

export interface SetupJourneyInput {
  helperInstalled: boolean;
  helperOnline: boolean;
  helperPaired: boolean;
  camerasDiscovered: number;
  camerasAssigned: number;
}

export type SetupStepId = 1 | 2 | 3;
type SetupStepState = 'todo' | 'active' | 'done';

export interface SetupJourney {
  activeStep: SetupStepId;
  steps: { id: SetupStepId; state: SetupStepState }[];
  complete: boolean;
}

const STEP_IDS: SetupStepId[] = [1, 2, 3];

export function deriveSetupStep(input: SetupJourneyInput): SetupJourney {
  const done: Record<SetupStepId, boolean> = {
    1: input.helperOnline && input.helperPaired,
    2: input.camerasDiscovered > 0,
    3: input.camerasAssigned > 0,
  };

  // The first unfinished step is the one to act on. An earlier step regressing
  // (the helper dropping offline) reclaims focus even when later steps are done,
  // because reconnecting really is the next action.
  const activeStep: SetupStepId = STEP_IDS.find((id) => !done[id]) ?? 3;

  return {
    activeStep,
    steps: STEP_IDS.map((id) => ({
      id,
      state: done[id] ? 'done' : id === activeStep ? 'active' : 'todo',
    })),
    complete: STEP_IDS.every((id) => done[id]),
  };
}
