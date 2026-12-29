"""What each connected camera is actually doing, in one word the window can show.

The status window used to label a camera "Connected" from local facts alone — a
saved login plus a discovery hit — while the cloud said "Nothing is being watched
right now" about the same camera, whose stream had been failing for hours
(#614). Both were true; only one was useful. This module turns the runtime's
real signals into one per-camera verdict so the two surfaces use the same words.

Pure: the run loop supplies the sets, the window renders the result.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping

#: A worker decoded a real frame recently — the same proof the heartbeat reports.
WATCHING = "watching"
#: The worker's last capture attempt failed (offline camera, wrong login, dead stream).
NO_STREAM = "no_stream"
#: The cloud lists the camera for this helper but no monitoring area is chosen.
NO_AREA = "no_area"
#: The cloud did not enable this camera here; absence does not establish ownership.
NOT_ENABLED = "not_enabled"
#: Connected with an area, worker running, no verdict yet.
STARTING = "starting"

WATCH_STATES: frozenset[str] = frozenset({WATCHING, NO_STREAM, NO_AREA, NOT_ENABLED, STARTING})


def derive_watch_states(
    *,
    connected_ids: Iterable[str],
    active_ids: Iterable[str],
    capture_failing_ids: Iterable[str],
    cloud_config: Mapping[str, bool],
) -> dict[str, str]:
    """Map every connected camera (by cloud camera id) to one watch state.

    ``active_ids`` are cameras whose worker decoded a real frame recently;
    ``capture_failing_ids`` are cameras whose last capture attempt raised.
    ``cloud_config`` is camera id -> "has a monitoring area" for every camera
    the cloud handed this helper. An omitted camera is not enabled here: the
    list alone cannot distinguish Pause, missing room, plan allowance, removal
    or another helper's ownership.

    The cloud's statement outranks liveness: an area the admin cleared stops
    the worker on the next sync, so a still-recent frame must not keep saying
    "watching". A recent frame outranks a failed reconnect: the heartbeat
    counts that camera as active for the same window, and the window must not
    contradict the dashboard in either direction.
    """
    active = set(active_ids)
    failing = set(capture_failing_ids)
    states: dict[str, str] = {}
    for camera_id in sorted(set(connected_ids)):
        if camera_id not in cloud_config:
            states[camera_id] = NOT_ENABLED
        elif not cloud_config[camera_id]:
            states[camera_id] = NO_AREA
        elif camera_id in active:
            states[camera_id] = WATCHING
        elif camera_id in failing:
            states[camera_id] = NO_STREAM
        else:
            states[camera_id] = STARTING
    return states
