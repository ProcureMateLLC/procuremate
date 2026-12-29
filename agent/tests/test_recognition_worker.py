from __future__ import annotations

import pickle
import threading
from dataclasses import replace

import numpy as np
import pytest

from procuremate_agent.inference.diagnostics import SILENT_LOSS_CAUSES, LossCounters
from procuremate_agent.inference.event_monitor import MonitorTarget
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.recognition_worker import RecognitionFrame, RecognitionWorker
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer


def target(camera_id: str = "camera") -> MonitorTarget:
    return MonitorTarget(camera_id, NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi", "catalog")


def test_camera_without_catalog_can_reach_product_onboarding() -> None:
    seen = threading.Event()
    worker = RecognitionWorker(process=lambda _work: seen.set())
    camera = replace(target(), catalog_version=None)
    try:
        worker.sync_targets([camera])
        worker.submit_frame(camera, np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer(), 1)
        assert seen.wait(1)
    finally:
        assert worker.stop(timeout_s=2)


def test_invalid_frames_cannot_enter_or_break_the_queue() -> None:
    seen: list[RecognitionFrame] = []
    worker = RecognitionWorker(process=seen.append)
    worker.sync_targets([target()])
    buffer = RollingFrameBuffer()
    for frame in (
        np.zeros((0, 2, 3), dtype=np.uint8),
        np.zeros((2, 2), dtype=np.uint8),
        np.zeros((2, 2, 3), dtype=object),
    ):
        worker.submit_frame(target(), frame, buffer, 1)
    worker.submit_frame(target(), np.zeros((2, 2, 3), dtype=np.uint8), buffer, float("nan"))
    assert seen == []
    assert worker.snapshot().retained_bytes == 0
    assert worker.stop(timeout_s=1)


def test_capture_never_waits_for_model_and_only_latest_waiting_frame_is_kept() -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    seen: list[int] = []

    def process(work: RecognitionFrame) -> None:
        seen.append(int(work.frame[0, 0, 0]))
        if len(seen) == 1:
            entered.set()
            assert release.wait(2)
        else:
            finished.set()

    worker = RecognitionWorker(process=process)
    worker.sync_targets([target()])
    buffer = RollingFrameBuffer()
    frame = np.zeros((2, 2, 3), dtype=np.uint8)
    try:
        worker.submit_frame(target(), frame, buffer, 1.0)
        assert entered.wait(1)
        for value in range(1, 20):
            frame.fill(value)
            worker.submit_frame(target(), frame, buffer, 1.0 + value)
        # The capture backend may reuse its array after the callback returns.
        frame.fill(99)
        assert worker.snapshot().queued_frames == 1
        assert worker.snapshot().dropped_frames == 18
        release.set()
        assert finished.wait(1)
        assert seen == [0, 19]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_frames_the_trigger_never_sees_are_counted_as_silent_losses() -> None:
    entered, release = threading.Event(), threading.Event()

    def process(_work: RecognitionFrame) -> None:
        entered.set()
        assert release.wait(2)

    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = RecognitionWorker(process=process, max_bytes=24, silent_losses=losses)
    worker.sync_targets([target()])
    buffer = RollingFrameBuffer()
    frame = np.zeros((2, 2, 3), dtype=np.uint8)
    try:
        worker.submit_frame(target(), frame, buffer, 1.0)
        assert entered.wait(1)
        worker.submit_frame(target(), frame, buffer, 2.0)
        worker.submit_frame(target(), frame, buffer, 3.0)  # replaces the waiting frame
        # Over the byte ceiling: refused, and the trigger samples below 5 Hz the same way.
        worker.submit_frame(target(), np.zeros((4, 4, 3), dtype=np.uint8), buffer, 4.0)
        assert worker.snapshot().dropped_frames == 2
        assert losses.report()["frames_replaced"] == {"since_report": 2, "total": 2}
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_waiting_cameras_are_fair_and_total_owned_frames_are_byte_bounded() -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    seen: list[str] = []

    def process(work: RecognitionFrame) -> None:
        seen.append(work.target.camera_id)
        if len(seen) == 1:
            entered.set()
            assert release.wait(2)
        if len(seen) == 3:
            finished.set()

    worker = RecognitionWorker(process=process, max_bytes=36, max_pending_cameras=2)
    a, b, c = target("a"), target("b"), target("c")
    worker.sync_targets([a, b, c])
    buffer = RollingFrameBuffer()
    frame = np.zeros((2, 2, 3), dtype=np.uint8)
    try:
        worker.submit_frame(a, frame, buffer, 1)
        assert entered.wait(1)
        worker.submit_frame(b, frame, buffer, 2)
        worker.submit_frame(c, frame, buffer, 3)
        worker.submit_frame(b, frame, buffer, 4)
        worker.submit_frame(a, frame, buffer, 5)  # no room; no existing camera is evicted
        worker.submit_frame(b, np.zeros((3, 3, 3), dtype=np.uint8), buffer, 6)
        assert worker.snapshot().retained_bytes == 36
        assert worker.snapshot().queued_frames == 2
        release.set()
        assert finished.wait(1)
        assert seen == ["a", "b", "c"]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


@pytest.mark.parametrize("change", ["room_id", "config_revision", "catalog_version", "remove"])
def test_old_work_cannot_become_current_again_after_target_changes(change: str) -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    validity: list[bool] = []

    def process(work: RecognitionFrame) -> None:
        entered.set()
        assert release.wait(2)
        validity.append(work.is_current)
        finished.set()

    worker = RecognitionWorker(process=process)
    original = target()
    worker.sync_targets([original])
    try:
        worker.submit_frame(original, np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer(), 1)
        assert entered.wait(1)
        worker.sync_targets([] if change == "remove" else [replace(original, **{change: "new"})])
        worker.sync_targets([original])
        release.set()
        assert finished.wait(1)
        assert validity == [False]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_bounded_stop_cancels_pending_work_and_refuses_resume_until_active_model_exits() -> None:
    entered, release = threading.Event(), threading.Event()
    seen: list[bool] = []

    def process(work: RecognitionFrame) -> None:
        entered.set()
        assert release.wait(2)
        seen.append(work.is_current)

    worker = RecognitionWorker(process=process)
    worker.sync_targets([target()])
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        worker.submit_frame(target(), frame, buffer, 1)
        assert entered.wait(1)
        worker.submit_frame(target(), frame, buffer, 2)
        assert worker.stop(timeout_s=0.01) is False
        assert worker.snapshot().queued_frames == 0
        assert worker.is_stopped() is False
        assert worker.sync_targets([target()]) is False
        worker.submit_frame(target(), frame, buffer, 3)
        release.set()
        assert worker.stop(timeout_s=2)
        assert seen == [False]
        assert worker.snapshot().retained_bytes == 0
        assert worker.sync_targets([target()]) is True
        assert worker.stop(timeout_s=2, permanent=True)
        assert worker.sync_targets([target()]) is False
    finally:
        release.set()
        worker.stop(timeout_s=2, permanent=True)


def test_failure_does_not_kill_worker_or_expose_frame_in_repr_or_serialization() -> None:
    failed, finished = threading.Event(), threading.Event()
    attempts = 0

    def process(work: RecognitionFrame) -> None:
        nonlocal attempts
        attempts += 1
        assert "array" not in repr(work)
        with pytest.raises(TypeError):
            pickle.dumps(work)
        if attempts == 1:
            failed.set()
            raise RuntimeError("synthetic inference failure")
        finished.set()

    worker = RecognitionWorker(process=process)
    worker.sync_targets([target()])
    try:
        frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
        worker.submit_frame(target(), frame, buffer, 1)
        assert failed.wait(1)
        worker.submit_frame(target(), frame, buffer, 2)
        assert finished.wait(1)
        assert attempts == 2
    finally:
        assert worker.stop(timeout_s=2)


def test_per_camera_replacements_include_replacement_and_capacity_refusal() -> None:
    from procuremate_agent.inference.diagnostics import CameraCounters

    entered, release = threading.Event(), threading.Event()

    def process(_work: RecognitionFrame) -> None:
        entered.set()
        assert release.wait(2)

    counters = CameraCounters()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = RecognitionWorker(
        process=process, max_bytes=24, silent_losses=losses, camera_counters=counters
    )
    first = target("00000000-0000-4000-8000-000000000001")
    second = target("00000000-0000-4000-8000-000000000002")
    worker.sync_targets([first, second])
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        worker.submit_frame(first, frame, buffer, 1)
        assert entered.wait(1)
        worker.submit_frame(first, frame, buffer, 2)
        worker.submit_frame(first, frame, buffer, 3)
        worker.submit_frame(second, frame, buffer, 4)
        assert counters.report().payload == {
            first.camera_id: {"loss_frames_replaced": 1},
            second.camera_id: {"loss_frames_replaced": 1},
        }
        assert losses.report()["frames_replaced"] == {"since_report": 2, "total": 2}
        assert worker.snapshot().dropped_frames == 2
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_per_camera_frame_failure_does_not_attribute_a_loss_to_the_next_camera() -> None:
    from procuremate_agent.inference.diagnostics import CameraCounters

    failed, recovered = threading.Event(), threading.Event()
    first = target("00000000-0000-4000-8000-000000000001")
    second = target("00000000-0000-4000-8000-000000000002")

    def process(work: RecognitionFrame) -> None:
        if work.target.camera_id == first.camera_id:
            failed.set()
            raise RuntimeError("synthetic failure")
        recovered.set()

    counters = CameraCounters()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = RecognitionWorker(process=process, silent_losses=losses, camera_counters=counters)
    worker.sync_targets([first, second])
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        worker.submit_frame(first, frame, buffer, 1)
        assert failed.wait(1)
        worker.submit_frame(second, frame, buffer, 2)
        assert recovered.wait(1)
        assert worker.stop(timeout_s=2)
        assert counters.report().payload == {first.camera_id: {"frames_failed": 1}}
        assert worker.diagnostics()["failed"] == 1
        assert worker.diagnostics()["completed"] == 1
        assert all(value["total"] == 0 for value in losses.report().values())
    finally:
        assert worker.stop(timeout_s=2)


def test_late_frame_failure_cannot_repopulate_cleared_camera_counters() -> None:
    from procuremate_agent.inference.diagnostics import CameraCounters

    entered, release = threading.Event(), threading.Event()

    def process(_work: RecognitionFrame) -> None:
        entered.set()
        assert release.wait(2)
        raise RuntimeError("synthetic late frame failure")

    counters = CameraCounters()
    worker = RecognitionWorker(process=process, camera_counters=counters)
    camera = target("00000000-0000-4000-8000-000000000001")
    worker.sync_targets([camera])
    try:
        worker.submit_frame(camera, np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), 1)
        assert entered.wait(1)
        assert worker.stop(timeout_s=0) is False
        counters.clear()
        release.set()
        assert worker.stop(timeout_s=2)
        assert counters.report().payload == {}
        assert worker.diagnostics()["failed"] == 1
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_rejected_frame_activity_binds_before_waiting_for_the_queue_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from procuremate_agent.inference.diagnostics import CameraCounters

    bound = threading.Event()
    counters = CameraCounters()
    activity = counters.activity

    def bind(camera_id: str):
        callback = activity(camera_id)
        bound.set()
        return callback

    monkeypatch.setattr(counters, "activity", bind)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = RecognitionWorker(
        process=lambda _: None, max_bytes=1, camera_counters=counters, silent_losses=losses
    )
    camera = target("00000000-0000-4000-8000-000000000001")
    worker.sync_targets([camera])
    submitter = threading.Thread(
        target=lambda: worker.submit_frame(
            camera, np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), 1
        )
    )
    try:
        with worker._condition:
            submitter.start()
            assert bound.wait(0.5)
            counters.clear()
        submitter.join(2)
        assert not submitter.is_alive()
        assert counters.report().payload == {}
        assert losses.report()["frames_replaced"]["total"] == 1
    finally:
        submitter.join(2)
        assert worker.stop(timeout_s=2)
