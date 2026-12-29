"""The setup check observes existing counters; it never requests a synthetic read."""

import logging

import pytest

from procuremate_agent.bridge.setup_check import (
    CheckStatus,
    ReadRefusal,
    ReadRefusals,
    SetupCheckStore,
    check_status,
)


def verdict(delta=None, first_rise=None, elapsed=100, watch="watching", ready=True, refusal=None):
    return check_status(
        delta=delta or {},
        first_rise=first_rise or {},
        elapsed_s=elapsed,
        started_t=1000,
        watch_state=watch,
        recognition_ready=ready,
        refusal=refusal,
    )


@pytest.mark.parametrize(
    ("delta", "expected"),
    [
        ({"reads_with_movement": 1, "question_read_failed": 1}, ("seen", None)),
        ({"reads": 1}, ("read_empty", None)),
        ({"question_queue_full": 1}, ("read_failed", "busy")),
        ({"reaches_sent": 1, "loss_discarded_on_reset": 1}, ("read_failed", "reset")),
        ({"reaches_sent": 1}, ("reading", None)),
        ({}, ("waiting", None)),
        ({"trigger_windows": 2, "windows_inside_low_palm": 1}, ("hands_unclear", None)),
        ({"trigger_windows": 2, "windows_observed_palm": 1}, ("hands_outside", None)),
        ({"trigger_windows": 3}, ("no_hands", None)),
        ({"trigger_windows": 1, "windows_inside_low_palm": 1}, ("waiting", None)),
        ({"trigger_windows": 2}, ("waiting", None)),
        (
            {"trigger_windows": 3, "windows_inside_palm": 1, "windows_observed_palm": 1},
            ("waiting", None),
        ),
    ],
)
def test_verdict_priority(delta, expected):
    assert verdict(delta) == CheckStatus(*expected)


@pytest.mark.parametrize("reason", ["network", "contract", "cut", "other"])
def test_failure_split(reason):
    assert verdict({"question_read_failed": 1, "question_read_failed_" + reason: 1}) == CheckStatus(
        "read_failed", reason
    )


@pytest.mark.parametrize("split", ["http_4xx", "http_5xx"])
@pytest.mark.parametrize(
    ("refusal", "reason"),
    [
        (None, None),
        (ReadRefusal(999, 403, "plan_required"), None),
        (ReadRefusal(1000, 403, "plan_required"), "plan_required"),
        (ReadRefusal(1001, 503, None), None),
    ],
)
def test_http_failure_uses_only_current_refusal(split, refusal, reason):
    assert verdict(
        {"question_read_failed": 1, "question_read_failed_" + split: 1}, refusal=refusal
    ) == CheckStatus("read_failed", reason or split)


@pytest.mark.parametrize(("elapsed", "expected"), [(199, "reading"), (201, "read_failed")])
def test_read_timeout_starts_when_reach_is_sent(elapsed, expected):
    result = verdict({"reaches_sent": 1}, {"reaches_sent": 20}, elapsed=elapsed)
    assert result == CheckStatus(expected, "timeout" if expected == "read_failed" else None)


@pytest.mark.parametrize(
    ("elapsed", "watch", "ready", "expected"),
    [
        (599, "watching", True, "waiting"),
        (600, "watching", True, "expired"),
        (89, "no_stream", True, "starting"),
        (90, "no_stream", True, "no_stream"),
        (90, "not_enabled", True, "not_enabled"),
        (90, "no_area", True, "not_enabled"),
        (100, None, False, "starting"),
        (100, "watching", False, "not_ready"),
    ],
)
def test_time_and_readiness(elapsed, watch, ready, expected):
    assert verdict(elapsed=elapsed, watch=watch, ready=ready).verdict == expected


def test_seen_wins_over_expiry():
    assert verdict({"reads_with_movement": 1}, elapsed=601).verdict == "seen"


@pytest.mark.parametrize(
    ("key", "expected"),
    [
        ("loss_held_to_lens", "held_to_lens"),
        ("windows_short_candidate", "not_deep_enough"),
        ("windows_shallow_candidate", "not_deep_enough"),
    ],
)
def test_advice_waits_for_recording_and_never_overrides_a_sent_reach(key, expected):
    assert verdict({key: 1}, {key: 91}).verdict == "waiting"
    assert verdict({key: 1}, {key: 90}).verdict == expected
    assert verdict({key: 1, "reaches_sent": 1}, {key: 0}).verdict == "reading"


def test_refusals_are_sanitized_bounded_and_ordered_by_writes():
    now = [1.0]
    store = ReadRefusals(monotonic=lambda: now[0])
    for i in range(200):
        store.record(str(i), status=403, code="plan_required")
    now[0] = 2
    store.record("0", status=None, code="bad secret value")
    store.latest("1")  # Reads cannot keep old entries alive.
    store.record("200", status=503, code="a" * 65)
    assert store.latest("1") is None
    assert store.latest("0") == ReadRefusal(2, None, None)
    assert store.latest("200") == ReadRefusal(2, 503, None)


def status(store, camera, totals):
    return store.status(
        camera, totals, watch_state="watching", recognition_ready=True, refusal=None
    )


def test_store_replaces_and_restarts_after_counter_reset():
    now = [10.0]
    store = SetupCheckStore(monotonic=lambda: now[0])
    assert status(store, "cam", {}) is None
    store.start("cam", {"reads": 3, "ready_queue_depth_max": 12})
    assert status(store, "cam", {"reads": 3}).verdict == "waiting"
    now[0] = 20
    assert status(store, "cam", {"reads": 4}).verdict == "read_empty"
    assert store.elapsed_s("cam") == 10
    now[0] = 30
    assert status(store, "cam", {}).verdict == "waiting"  # Missing key is an eviction/reset.
    assert store.elapsed_s("cam") == 0
    now[0] = 40
    store.start("cam", {"reads": 2})
    assert status(store, "cam", {"reads": 2}).verdict == "waiting"
    assert store.elapsed_s("cam") == 0


def test_store_bounds_ttl_and_ignores_maxima():
    now = [0.0]
    store = SetupCheckStore(monotonic=lambda: now[0])
    for i in range(17):
        store.start(str(i), {"reads": 1})
    assert status(store, "0", {"reads": 2}) is None
    now[0] = 100
    store.start("16", {"ready_queue_depth_max": 10})
    now[0] = 1799
    assert status(store, "1", {"reads": 1}).verdict == "expired"
    assert status(store, "16", {}).verdict == "expired"
    assert store.elapsed_s("16") == 1699
    now[0] = 1800
    assert status(store, "1", {"reads": 1}) is None
    now[0] = 1900
    assert status(store, "16", {}) is None


def test_first_rise_is_recorded_once_and_only_terminal_is_logged(caplog):
    now = [0.0]
    store = SetupCheckStore(monotonic=lambda: now[0])
    store.start("cam", {})
    caplog.set_level(logging.INFO)
    now[0] = 10
    assert status(store, "cam", {"loss_held_to_lens": 1}).verdict == "waiting"
    now[0] = 20
    assert status(store, "cam", {"loss_held_to_lens": 2}).verdict == "held_to_lens"
    assert not caplog.records
    assert status(store, "cam", {"reads": 1}).verdict == "read_empty"
    assert status(store, "cam", {"reads_with_movement": 1}).verdict == "seen"
    assert len(caplog.records) == 1
    assert (
        caplog.records[0].message
        == "camera setup check: camera_id=cam verdict=read_empty reason=None elapsed_s=20"
    )
