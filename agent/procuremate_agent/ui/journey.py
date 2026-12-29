"""The camera setup journey, shared with the web app.

Mirror of `apps/web/lib/cameras/setup-journey.ts`. Both are driven by
`fixtures/contracts/camera-setup-journey.fixtures.json`, which is the source of
truth -- change the rule there first, then satisfy it in both languages.

Two implementations exist because the helper must render correctly with no
network, not because the rule is allowed to differ.

Returns STATE ONLY; the window owns its own copy.
"""

from __future__ import annotations

from dataclasses import dataclass

_STEP_IDS = (1, 2, 3)


@dataclass(frozen=True)
class SetupStep:
    id: int
    state: str  # "todo" | "active" | "done"


@dataclass(frozen=True)
class SetupJourney:
    active_step: int
    steps: tuple[SetupStep, ...]
    complete: bool


def derive_setup_step(
    *,
    helper_installed: bool,
    helper_online: bool,
    helper_paired: bool,
    cameras_discovered: int,
    cameras_assigned: int,
) -> SetupJourney:
    # helper_installed is part of the contract's input shape but does not gate a
    # step on its own: a helper that is online is necessarily installed, and the
    # web app must be able to render step 1 for an org that has never installed.
    del helper_installed

    done = {
        1: helper_online and helper_paired,
        2: cameras_discovered > 0,
        3: cameras_assigned > 0,
    }

    # The first unfinished step is the one to act on. An earlier step regressing
    # (the helper dropping offline) reclaims focus even when later steps are
    # done, because reconnecting really is the next action.
    active_step = next((i for i in _STEP_IDS if not done[i]), 3)

    return SetupJourney(
        active_step=active_step,
        steps=tuple(
            SetupStep(
                id=i,
                state="done" if done[i] else ("active" if i == active_step else "todo"),
            )
            for i in _STEP_IDS
        ),
        complete=all(done[i] for i in _STEP_IDS),
    )
