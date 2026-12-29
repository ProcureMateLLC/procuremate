"""Pure, bounded per-camera heartbeat accounting; no camera or cloud IO."""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID

import pytest

from procuremate_agent.inference.diagnostics import (
    CAMERA_ACTIVITY_COUNTERS,
    CAMERA_COUNTER_KEYS,
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    CameraCounters,
    LossCounters,
)


def camera(number: int) -> str:
    return str(UUID(int=number))


def test_catalog_matches_the_current_process_causes_and_server_bounds() -> None:
    assert CAMERA_ACTIVITY_COUNTERS == (
        "frames",
        "frames_failed",
        "monitored_seconds",
        "max_frame_gap_ms_max",
        "trigger_windows",
        "windows_observed_palm",
        "windows_confident_palm",
        "windows_inside_palm",
        "windows_inside_low_palm",
        "windows_short_candidate",
        "windows_shallow_candidate",
        "windows_eligible_candidate",
        "reaches_closed",
        "reaches_sent",
        "reads",
        "reads_with_movement",
        "results",
        "scene_moves",
        "scene_checks_moved",
        "scene_checks_steady",
        "static_palms",
    )
    assert CAMERA_COUNTER_KEYS == (
        *CAMERA_ACTIVITY_COUNTERS,
        *(f"loss_{cause}" for cause in SILENT_LOSS_CAUSES),
        *(f"question_{cause}" for cause in QUESTION_CAUSES),
    )
    assert len(set(CAMERA_COUNTER_KEYS)) == len(CAMERA_COUNTER_KEYS) == 51
    assert len(CAMERA_COUNTER_KEYS) <= 64
    assert all(re.fullmatch(r"[a-z0-9_]{1,64}", key) for key in CAMERA_COUNTER_KEYS)


def test_round_trip_contains_only_nonzero_camera_deltas() -> None:
    counters = CameraCounters()
    counters.add(camera(1), "frames", 3)
    counters.add(camera(1), "reads")
    counters.add(camera(2), "results", 2)
    counters.add(camera(3), "frames", 0)
    sent = counters.report()
    assert sent.payload == {
        camera(1): {"frames": 3, "reads": 1},
        camera(2): {"results": 2},
    }
    counters.acknowledge(sent)
    assert counters.report().payload == {}
    counters.add(camera(1), "frames", 2)
    assert counters.report().payload == {camera(1): {"frames": 2}}


def test_failed_send_repeats_and_late_ack_preserves_new_increments() -> None:
    counters = CameraCounters()
    counters.add(camera(1), "frames", 4)
    sent = counters.report()
    assert counters.report().payload == sent.payload
    counters.add(camera(1), "frames", 3)
    counters.acknowledge(sent)
    assert counters.report().payload == {camera(1): {"frames": 3}}
    counters.acknowledge(sent)
    assert counters.report().payload == {camera(1): {"frames": 3}}


@pytest.mark.parametrize("newest_first", [False, True])
def test_overlapping_acknowledgements_never_subtract_twice(newest_first: bool) -> None:
    counters = CameraCounters()
    counters.add(camera(1), "frames", 4)
    first = counters.report()
    counters.add(camera(1), "frames", 3)
    second = counters.report()
    counters.add(camera(1), "frames", 2)
    for report in [second, first] if newest_first else [first, second]:
        counters.acknowledge(report)
    assert counters.report().payload == {camera(1): {"frames": 2}}


def test_large_count_is_sent_in_bounded_chunks_without_losing_remainder() -> None:
    counters = CameraCounters()
    counters.add(camera(1), "frames", 20_000_005)
    first = counters.report()
    duplicate = counters.report()
    assert first.payload == {camera(1): {"frames": 10_000_000}}
    counters.acknowledge(first)
    counters.acknowledge(duplicate)
    second = counters.report()
    assert second.payload == {camera(1): {"frames": 10_000_000}}
    counters.acknowledge(second)
    assert counters.report().payload == {camera(1): {"frames": 5}}


def test_max_reports_the_largest_observation_and_clears_after_ack() -> None:
    counters = CameraCounters()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 200)
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 100)
    report = counters.report()
    assert report.payload == {camera(1): {"max_frame_gap_ms_max": 200}}
    counters.acknowledge(report)
    assert counters.report().payload == {}


@pytest.mark.parametrize("fresh", [100, 200, 300])
def test_ack_keeps_a_fresh_max_observation_even_when_not_larger(fresh: int) -> None:
    counters = CameraCounters()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 200)
    old = counters.report()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", fresh)
    counters.acknowledge(old)
    pending = counters.report()
    # A maximum is not additive. Retaining the earlier maximum until the next
    # accepted report conservatively covers a fresh lower observation too.
    assert pending.payload == {camera(1): {"max_frame_gap_ms_max": max(200, fresh)}}
    counters.acknowledge(pending)
    counters.acknowledge(old)
    assert counters.report().payload == {}


def test_late_max_ack_cannot_clear_observations_after_a_newer_ack() -> None:
    counters = CameraCounters()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 100)
    old = counters.report()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 200)
    counters.acknowledge(counters.report())
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 100)
    counters.acknowledge(old)
    assert counters.report().payload == {camera(1): {"max_frame_gap_ms_max": 100}}


def test_max_values_are_bounded_by_the_server_limit() -> None:
    counters = CameraCounters()
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 20_000_000)
    report = counters.report()
    assert report.payload == {camera(1): {"max_frame_gap_ms_max": 10_000_000}}
    counters.acknowledge(report)
    assert counters.report().payload == {}


@pytest.mark.parametrize("count", [-1, 1.5, True])
def test_invalid_counts_are_rejected_without_mutation(count: int) -> None:
    counters = CameraCounters()
    with pytest.raises(ValueError):
        counters.add(camera(1), "frames", count)
    with pytest.raises(ValueError):
        counters.observe_max(camera(1), "max_frame_gap_ms_max", count)
    assert counters.report().payload == {}


def test_unknown_keys_and_wrong_counter_operations_are_rejected() -> None:
    counters = CameraCounters()
    with pytest.raises(ValueError):
        counters.add(camera(1), "unknown")
    with pytest.raises(ValueError):
        counters.add(camera(1), "max_frame_gap_ms_max")
    with pytest.raises(ValueError):
        counters.observe_max(camera(1), "frames", 1)
    assert counters.report().payload == {}


@pytest.mark.parametrize("invalid", ["", "camera-1", "secret@192.0.2.1", "1" * 32])
def test_non_uuid_identifiers_never_enter_the_heartbeat(invalid: str) -> None:
    counters = CameraCounters()
    process = LossCounters(SILENT_LOSS_CAUSES)
    counters.add(invalid, "frames")
    counters.observe_max(invalid, "max_frame_gap_ms_max", 200)
    counters.scoped(invalid, process, "loss_").add("empty_reply")
    assert counters.report().payload == {}
    assert process.report()["empty_reply"]["total"] == 1


def test_uuid_case_is_normalized_without_creating_two_camera_entries() -> None:
    camera_id = "aabbccdd-1234-4321-8321-aabbccddeeff"
    counters = CameraCounters()
    counters.add(camera_id.upper(), "frames")
    counters.add(camera_id, "frames")
    assert counters.report().payload == {camera_id: {"frames": 2}}


@pytest.mark.parametrize("limit", [0, -1, 17, True])
def test_report_limit_cannot_exceed_the_wire_camera_bound(limit: int) -> None:
    counters = CameraCounters()
    with pytest.raises(ValueError):
        counters.report(max_cameras=limit)


def test_scoped_sinks_forward_process_counts_and_isolate_cameras() -> None:
    counters = CameraCounters()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    questions = LossCounters(QUESTION_CAUSES)
    counters.scoped(camera(1), losses, "loss_").add("held_to_lens", 3)
    counters.scoped(camera(2), losses, "loss_").add("empty_reply")
    counters.scoped(camera(1), questions, "question_").add_together(
        ["read_failed", "read_failed_network"]
    )
    assert losses.report()["held_to_lens"]["total"] == 3
    assert losses.report()["empty_reply"]["total"] == 1
    assert questions.report()["read_failed"]["total"] == 1
    assert questions.report()["read_failed_network"]["total"] == 1
    assert counters.report().payload == {
        camera(1): {
            "loss_held_to_lens": 3,
            "question_read_failed": 1,
            "question_read_failed_network": 1,
        },
        camera(2): {"loss_empty_reply": 1},
    }


def test_scoped_batch_validates_every_cause_before_counting_any() -> None:
    counters = CameraCounters()
    process = LossCounters(QUESTION_CAUSES)
    sink = counters.scoped(camera(1), process, "question_")
    with pytest.raises(ValueError):
        sink.add_together(["read_failed", "unknown"])
    assert counters.report().payload == {}
    assert process.report()["read_failed"]["total"] == 0


def test_scoped_add_together_is_atomic_under_concurrent_reports() -> None:
    counters = CameraCounters()
    process = LossCounters(QUESTION_CAUSES)
    sink = counters.scoped(camera(1), process, "question_")

    def add_questions() -> None:
        for _ in range(500):
            sink.add_together(["read_failed", "read_failed_network"])

    with ThreadPoolExecutor(max_workers=3) as pool:
        writes = [pool.submit(add_questions) for _ in range(2)]
        for _ in range(500):
            payload = counters.report().payload.get(camera(1), {})
            assert payload.get("question_read_failed", 0) == payload.get(
                "question_read_failed_network", 0
            )
        for write in writes:
            write.result()
    assert counters.report().payload[camera(1)] == {
        "question_read_failed": 1000,
        "question_read_failed_network": 1000,
    }
    assert process.report()["read_failed"]["total"] == 1000


def test_report_cap_rotates_only_after_success_and_does_not_starve_quiet_cameras() -> None:
    counters = CameraCounters()
    for number in range(1, 34):
        counters.add(camera(number), "frames")
    first = counters.report()
    assert list(first.payload) == [camera(n) for n in range(1, 17)]
    assert counters.report().payload == first.payload
    counters.acknowledge(first)
    for number in range(1, 17):
        counters.add(camera(number), "frames")
    second = counters.report()
    assert list(second.payload) == [camera(n) for n in range(17, 33)]
    counters.acknowledge(second)
    assert next(iter(counters.report().payload)) == camera(33)
    # A duplicate success for an old report must not move that camera to the
    # back again and starve it behind cameras acknowledged since then.
    counters.acknowledge(first)
    counters.acknowledge(counters.report(max_cameras=1))
    assert next(iter(counters.report().payload)) == camera(1)


def test_camera_bound_never_evicts_pending_counts() -> None:
    counters = CameraCounters()
    for number in range(1, 201):
        counters.add(camera(number), "frames", number)
    counters.add(camera(201), "frames", 201)
    all_pending = {}
    while report := counters.report().payload:
        sent = counters.report()
        all_pending.update(report)
        counters.acknowledge(sent)
    assert len(all_pending) == 200
    assert all_pending == {camera(n): {"frames": n} for n in range(1, 201)}
    counters.add(camera(201), "frames")
    assert counters.report().payload == {camera(201): {"frames": 1}}


def test_capacity_evicts_only_least_recently_updated_acknowledged_camera() -> None:
    counters = CameraCounters()
    for number in range(1, 201):
        counters.add(camera(number), "frames")
    while counters.report().payload:
        counters.acknowledge(counters.report())
    # Camera 1 was oldest, but updating and acknowledging it makes camera 2
    # the eviction candidate; the remaining 199 then become pending.
    counters.add(camera(1), "frames")
    counters.acknowledge(counters.report())
    counters.add(camera(201), "frames")
    for number in [1, *range(3, 201)]:
        counters.add(camera(number), "frames")
    counters.add(camera(2), "frames")
    pending = {}
    while counters.report().payload:
        sent = counters.report()
        pending.update(sent.payload)
        counters.acknowledge(sent)
    assert len(pending) == 200
    assert camera(2) not in pending
    assert camera(1) in pending and camera(201) in pending


def test_full_capacity_still_counts_process_losses() -> None:
    counters = CameraCounters()
    for number in range(1, 201):
        counters.add(camera(number), "frames")
    process = LossCounters(SILENT_LOSS_CAUSES)
    counters.scoped(camera(201), process, "loss_").add("empty_reply")
    assert process.report()["empty_reply"]["total"] == 1


def test_old_report_cannot_acknowledge_an_evicted_and_readmitted_camera() -> None:
    counters = CameraCounters()
    counters.add(camera(1), "frames", 5)
    old = counters.report()
    counters.acknowledge(old)
    for number in range(2, 202):
        counters.add(camera(number), "frames")
    # Camera 1 was the only acknowledged slot, so camera 201 evicted it.
    counters.acknowledge(counters.report(max_cameras=1))
    counters.add(camera(1), "frames", 2)
    counters.acknowledge(old)
    pending = {}
    while counters.report().payload:
        sent = counters.report()
        pending.update(sent.payload)
        counters.acknowledge(sent)
    assert pending[camera(1)] == {"frames": 2}


def test_clear_fences_old_reports_and_scoped_sinks_but_keeps_process_counts() -> None:
    counters = CameraCounters()
    process = LossCounters(SILENT_LOSS_CAUSES)
    old_sink = counters.scoped(camera(1), process, "loss_")
    old_sink.add("empty_reply", 5)
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 200)
    old_report = counters.report()
    counters.clear()
    assert counters.report().payload == {}
    counters.add(camera(1), "frames", 2)
    counters.observe_max(camera(1), "max_frame_gap_ms_max", 200)
    old_sink.add("empty_reply")
    old_sink.add_together(["empty_reply", "outside_window"])
    counters.acknowledge(old_report)
    assert counters.report().payload == {camera(1): {"frames": 2, "max_frame_gap_ms_max": 200}}
    assert process.report()["empty_reply"]["total"] == 7
    assert process.report()["outside_window"]["total"] == 1
    counters.scoped(camera(1), process, "loss_").add("empty_reply")
    assert counters.report().payload[camera(1)]["loss_empty_reply"] == 1


def test_reports_from_another_collector_cannot_acknowledge_this_one() -> None:
    first, second = CameraCounters(), CameraCounters()
    first.add(camera(1), "frames", 5)
    second.add(camera(1), "frames", 2)
    second.acknowledge(first.report())
    assert second.report().payload == {camera(1): {"frames": 2}}


def test_activity_callback_counts_current_deltas_and_maxima() -> None:
    counters = CameraCounters()
    activity = counters.activity(camera(1))
    assert counters.report().payload == {}
    activity("frames", 3)
    activity("max_frame_gap_ms_max", 200)
    activity("max_frame_gap_ms_max", 100)
    assert counters.report().payload == {camera(1): {"frames": 3, "max_frame_gap_ms_max": 200}}
    counters.acknowledge(counters.report())
    activity("frames", 2)
    activity("max_frame_gap_ms_max", 100)
    assert counters.report().payload == {camera(1): {"frames": 2, "max_frame_gap_ms_max": 100}}


def test_activity_callbacks_from_before_clear_cannot_restore_old_camera_data() -> None:
    counters = CameraCounters()
    old_activity = counters.activity(camera(1))
    old_activity("frames", 3)
    counters.clear()
    fresh_activity = counters.activity(camera(1))
    fresh_activity("frames", 2)
    fresh_activity("max_frame_gap_ms_max", 100)
    old_activity("reads", 1)
    old_activity("frames_failed", 1)
    old_activity("max_frame_gap_ms_max", 500)
    assert counters.report().payload == {camera(1): {"frames": 2, "max_frame_gap_ms_max": 100}}
    counters.acknowledge(counters.report())
    old_activity("frames", 9)
    old_activity("max_frame_gap_ms_max", 500)
    assert counters.report().payload == {}


def test_activity_callback_preserves_validation_and_wire_bounds() -> None:
    counters = CameraCounters()
    activity = counters.activity(camera(1))
    with pytest.raises(ValueError):
        activity("unknown", 1)
    with pytest.raises(ValueError):
        activity("frames", -1)
    with pytest.raises(ValueError):
        activity("max_frame_gap_ms_max", -1)
    assert counters.report().payload == {}
    activity("frames", 10_000_005)
    activity("max_frame_gap_ms_max", 20_000_000)
    assert counters.report().payload == {
        camera(1): {"frames": 10_000_000, "max_frame_gap_ms_max": 10_000_000}
    }
    counters.acknowledge(counters.report())
    assert counters.report().payload == {camera(1): {"frames": 5}}


def test_activity_callback_never_reports_invalid_camera_identifiers() -> None:
    counters = CameraCounters()
    activity = counters.activity("camera-1")
    activity("frames", 1)
    activity("max_frame_gap_ms_max", 100)
    assert counters.report().payload == {}


def test_lifetime_totals_are_copies_and_do_not_affect_delivery():
    observed, control = CameraCounters(), CameraCounters()
    for counters in (observed, control):
        counters.add(camera(1), "reads", 3)
        counters.observe_max(camera(1), "max_frame_gap_ms_max", 20)
    assert observed.totals(camera(2)) == {}
    copy = observed.totals(camera(1))
    assert copy == {"reads": 3}
    copy["reads"] = 999
    for counters in (observed, control):
        report = counters.report()
        assert report.payload == {camera(1): {"reads": 3, "max_frame_gap_ms_max": 20}}
        counters.acknowledge(report)
        assert counters.report().payload == {}
        counters.add(camera(1), "reads")
    assert observed.totals(camera(1)) == {"reads": 4}
    assert observed.report().payload == control.report().payload
