"""Tests for the per-camera watch-state verdict (#614).

Pure input -> output: the run loop's sets in, one word per connected camera out.
No monitor, no runtime, no window.
"""

from __future__ import annotations

from procuremate_agent.inference.watch_state import (
    NO_AREA,
    NO_STREAM,
    NOT_ENABLED,
    STARTING,
    WATCH_STATES,
    WATCHING,
    derive_watch_states,
)


def test_a_recent_real_frame_is_watching() -> None:
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=["cam-1"],
        capture_failing_ids=[],
        cloud_config={"cam-1": True},
    ) == {"cam-1": WATCHING}


def test_a_failing_capture_with_no_recent_frame_is_no_stream() -> None:
    # The #614 case: credentials stored, host answered discovery, and for ten
    # hours "no RTSP path yielded a frame". That is not "Connected".
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=[],
        capture_failing_ids=["cam-1"],
        cloud_config={"cam-1": True},
    ) == {"cam-1": NO_STREAM}


def test_a_listed_camera_without_an_area_is_not_watching() -> None:
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=[],
        capture_failing_ids=[],
        cloud_config={"cam-1": False},
    ) == {"cam-1": NO_AREA}


def test_a_camera_the_cloud_did_not_hand_over_is_not_enabled() -> None:
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=[],
        capture_failing_ids=[],
        cloud_config={},
    ) == {"cam-1": NOT_ENABLED}


def test_an_empty_plan_or_pause_response_does_not_claim_another_owner() -> None:
    # A valid empty camera list also means Starter, excess capacity, Pause,
    # Remove or no room. Even a recent local frame must not override it.
    assert derive_watch_states(
        connected_ids=["saved-camera"],
        active_ids=["saved-camera"],
        capture_failing_ids=[],
        cloud_config={},
    ) == {"saved-camera": "not_enabled"}


def test_a_worker_with_no_verdict_yet_is_starting() -> None:
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=[],
        capture_failing_ids=[],
        cloud_config={"cam-1": True},
    ) == {"cam-1": STARTING}


def test_the_clouds_statement_outranks_a_recent_frame() -> None:
    # The admin cleared the area (or another helper took the camera): the sync
    # stops the worker next, so a frame from a moment ago must not keep the
    # window saying "Watching" for another 90 seconds.
    assert derive_watch_states(
        connected_ids=["cleared", "taken"],
        active_ids=["cleared", "taken"],
        capture_failing_ids=[],
        cloud_config={"cleared": False},
    ) == {"cleared": NO_AREA, "taken": NOT_ENABLED}


def test_a_recent_frame_outranks_a_failed_reconnect() -> None:
    # The heartbeat still reports this camera as active for the same window;
    # the window saying "No stream" while the dashboard says "Watching" would
    # be the same disagreement the other way round.
    assert derive_watch_states(
        connected_ids=["cam-1"],
        active_ids=["cam-1"],
        capture_failing_ids=["cam-1"],
        cloud_config={"cam-1": True},
    ) == {"cam-1": WATCHING}


def test_only_connected_cameras_get_a_verdict_in_a_stable_order() -> None:
    states = derive_watch_states(
        connected_ids=["b", "a", "a"],
        active_ids=["a", "ghost"],
        capture_failing_ids=["ghost"],
        cloud_config={"a": True, "b": True, "ghost": True},
    )
    assert list(states) == ["a", "b"]
    assert states == {"a": WATCHING, "b": STARTING}


def test_every_verdict_is_a_known_state() -> None:
    states = derive_watch_states(
        connected_ids=["w", "s", "f", "n", "o"],
        active_ids=["w"],
        capture_failing_ids=["f"],
        cloud_config={"w": True, "s": True, "f": True, "n": False},
    )
    assert set(states.values()) <= WATCH_STATES
    assert len(WATCH_STATES) == 5
