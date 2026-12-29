from __future__ import annotations

import re
import threading
import time

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    READ_FAILED_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
    LossReport,
    ResultLatencies,
)
from procuremate_agent.inference.event_monitor import (
    CameraEventMonitor,
    EventMonitorManager,
    MonitorTarget,
    _Worker,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.recognition_worker import RecognitionWorker
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.semantic_worker import SemanticTask, SemanticWorker


def test_result_latency_is_bounded_and_does_not_invent_an_empty_measurement() -> None:
    metrics = ResultLatencies()
    assert metrics.snapshot()["last_seconds"] is None
    for n in range(200):
        metrics.record(float(n))
    metrics.record(float("nan"))
    metrics.record(-1)
    result = metrics.snapshot()
    assert result["results"] == 200
    assert result["sample_count"] == 128
    assert result["last_seconds"] == 199
    assert result["max_seconds"] == 199


def test_silent_losses_report_every_cause_in_the_heartbeat_shape() -> None:
    # The web intake (M8) accepts at most 32 keys matching ^[a-z0-9_]{1,40}$.
    assert len(SILENT_LOSS_CAUSES) == len(set(SILENT_LOSS_CAUSES)) <= 32
    assert all(re.fullmatch(r"[a-z0-9_]{1,40}", cause) for cause in SILENT_LOSS_CAUSES)
    assert set(SILENT_LOSS_CAUSES) == {
        "frames_trigger_failed",
        "held_to_lens",
        # The per-camera toward-lens fallback: reaches it read, and those it
        # dropped because this hour's reads were spent.
        "held_to_lens_sent",
        "held_to_lens_capped",
        "empty_reply",
        "outside_window",
        "queue_full",
        "discarded_on_reset",
        "frames_replaced",
        # Permanent invalid and stale discards, beside repeated-5xx parking
        # and parked rows that expired unsent.
        "results_rejected_4xx",
        "results_stale_config",
        "results_parked_5xx",
        "results_parked_expired",
        "schema_invalid",
        "grounding_invalid",
        "frames_not_ready",
        "seconds_not_ready",
    }
    losses = LossCounters(SILENT_LOSS_CAUSES)
    assert losses.report() == {
        cause: {"since_report": 0, "total": 0} for cause in SILENT_LOSS_CAUSES
    }
    losses.add("empty_reply")
    losses.add("frames_replaced", 3)
    losses.add("held_to_lens", 0)
    report = losses.report()
    assert report["empty_reply"] == {"since_report": 1, "total": 1}
    assert report["frames_replaced"] == {"since_report": 3, "total": 3}
    assert report["held_to_lens"] == {"since_report": 0, "total": 0}


def test_question_causes_report_every_cause_in_the_heartbeat_shape() -> None:
    # The same web intake (M8) and the same shape as the silent losses.
    assert len(QUESTION_CAUSES) == len(set(QUESTION_CAUSES)) <= 32
    assert all(re.fullmatch(r"[a-z0-9_]{1,40}", cause) for cause in QUESTION_CAUSES)
    assert set(QUESTION_CAUSES) == {
        "queue_full",
        # The total of every failed clip read, as dashboards already read it...
        "read_failed",
        # ...and exactly one of these beside it, by where the read failed.
        "read_failed_cut",
        "read_failed_network",
        "read_failed_http_4xx",
        "read_failed_http_5xx",
        "read_failed_contract",
        "read_failed_other",
        # Upload skipped during a bounded refusal pause, not a failed read.
        "read_paused",
        "movement_invalid",
        "movement_unreadable",
        "tied_arms",
        # A caller that names no cause (the detector-only evaluators).
        "unspecified",
    }
    assert set(READ_FAILED_CAUSES) < set(QUESTION_CAUSES)
    assert "read_failed" not in READ_FAILED_CAUSES
    assert "read_paused" not in READ_FAILED_CAUSES
    # Every heartbeat carries every declared cause, zeros included: 13 keys here and
    # 17 in silent_losses, each map within the web intake's 32.
    assert len(QUESTION_CAUSES) == 13 and len(SILENT_LOSS_CAUSES) == 17
    questions = LossCounters(QUESTION_CAUSES)
    assert questions.report() == {
        cause: {"since_report": 0, "total": 0} for cause in QUESTION_CAUSES
    }


def test_causes_counted_together_are_never_reported_apart() -> None:
    questions = LossCounters(QUESTION_CAUSES)
    questions.add_together(("read_failed_network", "read_failed"))
    report = questions.report()
    assert report["read_failed"] == {"since_report": 1, "total": 1}
    assert report["read_failed_network"] == report["read_failed"]
    # One unknown name refuses the whole step: nothing is counted.
    with pytest.raises(ValueError):
        questions.add_together(("read_failed", "misspelled_cause"))
    assert questions.report() == report


def test_causes_counted_together_from_concurrent_threads_always_agree() -> None:
    questions = LossCounters(QUESTION_CAUSES)
    stop = threading.Event()
    torn: list[LossReport] = []

    def count() -> None:
        while not stop.is_set():
            questions.add_together(("read_failed_cut", "read_failed"))

    counter = threading.Thread(target=count)
    counter.start()
    try:
        for _ in range(2000):
            report = questions.report()
            if report["read_failed"]["total"] != report["read_failed_cut"]["total"]:
                torn.append(report)
    finally:
        stop.set()
        counter.join()
    assert torn == []


def test_since_report_clears_only_what_an_accepted_heartbeat_carried() -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    losses.add("queue_full", 2)
    sent = losses.report()
    losses.add("queue_full")  # arrives while that heartbeat is in flight
    losses.acknowledge(sent)
    assert losses.report()["queue_full"] == {"since_report": 1, "total": 3}
    # A repeated or late acknowledgement of an older heartbeat never clears more.
    losses.acknowledge(sent)
    assert losses.report()["queue_full"] == {"since_report": 1, "total": 3}


def test_overlapping_heartbeats_never_lose_a_count_or_reset_the_total() -> None:
    # Two heartbeat generations can overlap at a workspace switch: both carry the
    # same counts, and a count arriving between their acknowledgements survives.
    losses = LossCounters(SILENT_LOSS_CAUSES)
    losses.add("held_to_lens", 5)
    first, second = losses.report(), losses.report()
    losses.acknowledge(first)
    losses.add("held_to_lens", 3)
    losses.acknowledge(second)
    assert losses.report()["held_to_lens"] == {"since_report": 3, "total": 8}
    losses.acknowledge(losses.report())
    assert losses.report()["held_to_lens"] == {"since_report": 0, "total": 8}


def test_unknown_causes_and_negative_counts_are_refused() -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    with pytest.raises(ValueError):
        losses.add("misspelled_cause")
    with pytest.raises(ValueError):
        losses.add("empty_reply", -1)
    with pytest.raises(ValueError):
        LossCounters(["Not A Wire Name"])
    with pytest.raises(ValueError):
        LossCounters([f"cause_{n}" for n in range(33)])
    # An acknowledgement only ever carries this counter's own report back.
    losses.acknowledge({"misspelled_cause": {"since_report": 1, "total": 1}})
    assert "misspelled_cause" not in losses.report()


def test_loss_counts_from_concurrent_threads_are_exact() -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    start = threading.Barrier(8)

    def count() -> None:
        start.wait()
        for _ in range(1000):
            losses.add("frames_replaced")
            losses.add("discarded_on_reset", 2)

    threads = [threading.Thread(target=count) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    report = losses.report()
    assert report["frames_replaced"]["total"] == 8000
    assert report["discarded_on_reset"]["total"] == 16000


def test_semantic_queue_reports_active_work_drops_and_recovers() -> None:
    clock = [10.0]
    entered, release = threading.Event(), threading.Event()

    def process(_task: SemanticTask) -> None:
        entered.set()
        assert release.wait(2)

    worker = SemanticWorker(max_pending=1, monotonic=lambda: clock[0])
    jpeg = cv2.imencode(".jpg", np.zeros((2, 2, 3), dtype=np.uint8))[1].tobytes()
    task = SemanticTask(len(jpeg), process, lambda: True)
    try:
        assert worker.submit(task)
        assert entered.wait(1)
        clock[0] = 14.0
        assert worker.submit(task)
        assert not worker.submit(task)
        health = worker.diagnostics()
        assert health["queued"] == 1
        assert health["active_seconds"] == 4
        assert health["dropped"] == 1
        assert health["last_drop_seconds_ago"] == 0
        assert health["completed"] == 0
        release.set()
        assert worker.stop(timeout_s=2)
        assert worker.diagnostics()["active_seconds"] is None
        assert worker.diagnostics()["retained_bytes"] == 0
    finally:
        release.set()
        worker.stop(timeout_s=2)


def test_frame_queue_distinguishes_replacements_from_capacity_rejections() -> None:
    clock = [10.0]
    entered, release = threading.Event(), threading.Event()

    def process(_work: object) -> None:
        entered.set()
        assert release.wait(2)

    worker = RecognitionWorker(process=process, max_bytes=24, monotonic=lambda: clock[0])
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1), "room", "revision", "catalog")
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        worker.sync_targets([target])
        worker.submit_frame(target, frame, buffer, 9.0)
        assert entered.wait(1)
        worker.submit_frame(target, frame, buffer, 10.0)
        worker.submit_frame(target, frame, buffer, 10.1)
        worker.submit_frame(target, np.zeros((4, 4, 3), dtype=np.uint8), buffer, 10.2)
        clock[0] = 15.0
        health = worker.diagnostics()
        assert health["dropped"] == 2
        assert health["replaced"] == 1
        assert health["active_seconds"] == 5
        assert health["oldest_seconds"] == pytest.approx(6)
        assert health["retained_bytes"] == 24
    finally:
        release.set()
        worker.stop(timeout_s=2)


def test_capture_health_requires_fresh_frames_and_clears_on_stop() -> None:
    clock = [100.0]
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: clock[0])
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    # A live thread by itself must not claim to have decoded video.
    manager._workers["cam"] = _Worker(target, threading.Event(), threading.current_thread())
    assert manager.capture_diagnostics()[0]["state"] == "starting"
    manager._record_frame("cam")
    assert manager.capture_diagnostics()[0]["state"] == "live"
    clock[0] = 111.0
    assert manager.capture_diagnostics()[0]["state"] == "stalled"
    assert manager.capture_diagnostics()[0]["frame_age_seconds"] == 11
    manager._record_capture_failure("cam")
    manager._record_frame("cam")
    health = manager.capture_diagnostics()[0]
    assert health["state"] == "live"
    assert health["decoded_frames"] == 2
    assert health["capture_failures"] == 1
    manager._workers["cam"].stop_event.set()
    manager._record_frame("cam")
    # A blocked old worker awaiting replacement still represents interrupted
    # coverage; it must not disappear and leave Desktop claiming a healthy run.
    assert manager.capture_diagnostics()[0]["state"] == "stalled"
    assert manager.capture_diagnostics()[0]["decoded_frames"] == 2
    assert manager.active_camera_ids() == []


def test_replaced_generation_cannot_refresh_liveness_or_mark_replacement_failed() -> None:
    manager = EventMonitorManager(resolve_stream=lambda _: None)
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    old, current = threading.Event(), threading.Event()
    manager._workers["cam"] = _Worker(target, current, threading.current_thread())
    manager._record_frame("cam", old)
    manager._record_capture_failure("cam", old)
    assert manager.capture_diagnostics()[0]["decoded_frames"] == 0
    assert manager.capture_diagnostics()[0]["capture_failures"] == 0
    manager._record_frame("cam", current)
    assert manager.capture_diagnostics()[0]["decoded_frames"] == 1


def test_stopped_blocking_read_cannot_emit_a_late_frame() -> None:
    from types import SimpleNamespace

    stop = threading.Event()
    seen: list[str] = []

    class Capture:
        def isOpened(self) -> bool:
            return True

        def read(self) -> tuple[bool, np.ndarray]:
            stop.set()
            return True, np.arange(300, dtype=np.uint8).reshape(10, 10, 3)

        def release(self) -> None:
            pass

    monitor = CameraEventMonitor(
        MonitorTarget("cam", NormalizedBox(0, 0, 1, 1)),
        resolve_stream=lambda: SimpleNamespace(video_reference="local-fixture"),
        capture_factory=lambda _: Capture(),
        stop_event=stop,
        on_frame=seen.append,
    )
    assert monitor.run_stream_once() == 0
    assert seen == []


def test_bridge_diagnostics_failure_is_explicit_and_does_not_leak_exception() -> None:
    from procuremate_agent.bridge.state import RuntimeState

    state = RuntimeState()

    def broken() -> dict[str, object]:
        raise RuntimeError("secret camera URL")

    state.set_diagnostics_provider(broken)
    assert state.snapshot()["diagnostics"] == {"unavailable": True}


def test_two_lane_metrics_preserve_the_oldest_remaining_active_task():
    clock = [10.0]
    entered = [threading.Event(), threading.Event()]
    releases = [threading.Event(), threading.Event()]
    worker = SemanticWorker(monotonic=lambda: clock[0])

    def process(index):
        def run(task):
            entered[index].set()
            assert releases[index].wait(5)

        return run

    try:
        assert worker.submit(SemanticTask(1, process(0), lambda: True, lane="a"))
        assert entered[0].wait(1)
        clock[0] = 14
        assert worker.submit(SemanticTask(1, process(1), lambda: True, lane="b"))
        assert entered[1].wait(1)
        clock[0] = 20
        health = worker.diagnostics()
        assert health["active"] == 2
        assert health["queued"] == 0
        assert health["oldest_seconds"] == health["active_seconds"] == 10
        releases[0].set()
        deadline = time.monotonic() + 2
        while worker.diagnostics()["active"] == 2 and time.monotonic() < deadline:
            time.sleep(0.001)
        health = worker.diagnostics()
        assert health["active"] == 1
        assert health["oldest_seconds"] == health["active_seconds"] == 6
        assert set(health) == {
            "active",
            "queued",
            "retained_bytes",
            "dropped",
            "replaced",
            "completed",
            "failed",
            "oldest_seconds",
            "active_seconds",
            "last_drop_seconds_ago",
        }
    finally:
        for release in releases:
            release.set()
        assert worker.stop(timeout_s=2)
