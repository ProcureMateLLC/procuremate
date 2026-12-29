from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest

from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected
from procuremate_agent.inference.event_monitor import (
    BLANK_FRAME_FAULT_STREAK,
    LOGIN_REJECTED_RETRY_S,
    STALL_REAP_AFTER_S,
    CameraEventMonitor,
    EventMonitorManager,
    MonitorTarget,
    StreamUnavailable,
    _Worker,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer


def _textured(value: int, shape: tuple[int, int, int]) -> np.ndarray:
    """A fill at `value` carrying a faint deterministic ramp.

    Not a flat `np.full`, because since PM-459 the monitor treats a frame with
    no variation at all as a decode fault rather than as video (see
    frame_health.py) — a real sensor never emits identical pixels, so a fully
    flat fixture is not a realistic frame and would now be rejected.
    """
    frame = np.full(shape, value, dtype=np.uint8)
    rows = np.arange(shape[0], dtype=np.uint8).reshape(-1, 1)
    cols = np.arange(shape[1], dtype=np.uint8).reshape(1, -1)
    return frame + ((rows + cols) % 8)[:, :, None]


def _frame(value: int) -> np.ndarray:
    return _textured(value, (24, 32, 3))


def _bg(value: int = 20, shape: tuple[int, int, int] = (100, 100, 3)) -> np.ndarray:
    return _textured(value, shape)


class FakeCapture:
    def __init__(self, frames: list[Any]) -> None:
        self.frames = list(frames)
        self.released = False

    def isOpened(self) -> bool:  # noqa: N802
        return True

    def read(self) -> tuple[bool, Any | None]:
        if not self.frames:
            return False, None
        return True, self.frames.pop(0)

    def release(self) -> None:
        self.released = True


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def test_monitor_subtracts_frame_work_and_does_not_rush_after_an_overrun() -> None:
    clock = FakeClock()
    costs = iter([0.05, 0.12, 0.0, 0.3, 0.05, 0.05])
    started: list[float] = []

    class TimedCapture(FakeCapture):
        def read(self) -> tuple[bool, Any | None]:
            started.append(clock.now)
            clock.now += next(costs, 0.0)
            return super().read()

    monitor = CameraEventMonitor(
        MonitorTarget("cam-1", NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=lambda: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=lambda _reference: TimedCapture([_bg() for _ in range(6)]),
        stop_event=threading.Event(),
        sleep=clock.sleep,
        monotonic=clock.monotonic,
        frame_interval_s=0.2,
    )
    assert monitor.run_stream_once() == 6
    assert started == pytest.approx([0.0, 0.2, 0.4, 0.6, 0.9, 1.1, 1.3])
    assert clock.sleeps == pytest.approx([0.15, 0.08, 0.2, 0.15, 0.15])


def _monitor(
    *,
    frames: list[Any],
    box: NormalizedBox | None,
    frame_buffer: Any = None,
    on_frame: Any = None,
    on_video_frame: Any = None,
    stop_event: threading.Event | None = None,
) -> CameraEventMonitor:
    return CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=box),
        resolve_stream=lambda: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=lambda _reference: FakeCapture(frames),
        stop_event=stop_event if stop_event is not None else threading.Event(),
        on_frame=on_frame,
        sleep=lambda _seconds: None,
        frame_buffer=frame_buffer,
        on_video_frame=on_video_frame,
    )


def test_run_stream_once_returns_the_number_of_decoded_frames() -> None:
    monitor = _monitor(
        frames=[_bg(), _bg(), _bg()],
        box=NormalizedBox(x=0.1, y=0.1, width=0.5, height=0.5),
    )

    assert monitor.run_stream_once() == 3


def test_monitor_without_a_configured_box_refuses_to_watch() -> None:
    """The monitoring box is the administrator's statement of what may be
    watched; without one the monitor must not open the stream at all."""
    resolved: list[bool] = []
    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=None),
        resolve_stream=lambda: (
            resolved.append(True) or SimpleNamespace(video_reference="rtsp://safe/stream")
        ),
        capture_factory=lambda _reference: FakeCapture([_frame(1)]),
        stop_event=threading.Event(),
        sleep=lambda _seconds: None,
    )

    with pytest.raises(StreamUnavailable):
        monitor.run_stream_once()

    assert resolved == []


class UnopenableCapture(FakeCapture):
    def isOpened(self) -> bool:  # noqa: N802
        return False


@pytest.mark.parametrize(
    ("resolve_stream", "capture_factory"),
    [
        # The stream cannot be resolved (bad/unreadable camera credentials).
        (lambda: None, lambda _reference: FakeCapture([])),
        # The stream resolves but the device refuses to open.
        (
            lambda: SimpleNamespace(video_reference="rtsp://cam/sub"),
            lambda _reference: UnopenableCapture([]),
        ),
    ],
)
def test_unstartable_stream_is_reported_not_silently_swallowed(
    resolve_stream: Any, capture_factory: Any
) -> None:
    """A camera that can never capture must not fail silently forever."""

    monitor = CameraEventMonitor(
        MonitorTarget(
            camera_id="cam-1",
            monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        ),
        resolve_stream=resolve_stream,
        capture_factory=capture_factory,
        stop_event=threading.Event(),
        sleep=lambda _seconds: None,
    )

    with pytest.raises(StreamUnavailable):
        monitor.run_stream_once()


def test_run_forever_backs_off_and_logs_when_the_stream_never_opens(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The old code reset the delay to 1s on a clean return and logged nothing,
    so an unopenable camera span at 1Hz forever in total silence."""

    stop = threading.Event()
    waits: list[float] = []
    attempts = {"count": 0}

    def wait(delay: float) -> bool:
        waits.append(delay)
        attempts["count"] += 1
        assert monitor.recovery_diagnostics() == {
            "retry_count": attempts["count"],
            "next_retry_in_seconds": delay,
            "reason": "stream_unavailable",
        }
        return attempts["count"] >= 4  # let four sessions fail, then stop

    stop.wait = wait  # type: ignore[method-assign]

    monitor = CameraEventMonitor(
        MonitorTarget(
            camera_id="cam-1",
            monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        ),
        resolve_stream=lambda: None,
        capture_factory=lambda _reference: FakeCapture([]),
        stop_event=stop,
        sleep=lambda _seconds: None,
        monotonic=lambda: 100.0,
    )

    with caplog.at_level("WARNING"):
        monitor.run_forever()

    assert waits == [2.0, 4.0, 8.0, 16.0], "each failed session must back off"
    assert any("cam-1" in record.getMessage() for record in caplog.records)
    assert monitor.recovery_diagnostics()["next_retry_in_seconds"] is None


def test_a_rejected_camera_login_waits_minutes_and_is_not_reaped_as_wedged() -> None:
    """PM-573: retrying a rejected login every few seconds kept a Tapo camera
    locked against its correct login (~464 attempts in 8 min). The long wait is
    an interruptible scheduled retry, so the wedge reaper must leave it alone."""

    now = [100.0]
    stop = threading.Event()
    waits: list[float] = []
    failures: list[str] = []

    def wait(delay: float) -> bool:
        waits.append(delay)
        now[0] += STALL_REAP_AFTER_S * 3  # far past the wedge threshold
        assert monitor.stalled_for_s() == 0.0
        assert monitor.recovery_diagnostics()["reason"] == "login_rejected"
        return True

    stop.wait = wait  # type: ignore[method-assign]

    def rejected() -> Any:
        raise CameraLoginRejected("the camera rejected this login")

    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=rejected,
        capture_factory=lambda _reference: FakeCapture([]),
        stop_event=stop,
        on_capture_failure=failures.append,
        sleep=lambda _seconds: None,
        monotonic=lambda: now[0],
    )

    monitor.run_forever()

    assert waits == [LOGIN_REJECTED_RETRY_S]
    assert failures == ["cam-1"]  # original one-argument callers keep failure notification
    assert LOGIN_REJECTED_RETRY_S >= 300


class _ManagedThreadStub:
    def __init__(self, *, alive: bool) -> None:
        self.alive = alive
        self.join_calls: list[float | None] = []

    def is_alive(self) -> bool:
        return self.alive

    def join(self, timeout: float | None = None) -> None:
        self.join_calls.append(timeout)


@pytest.mark.parametrize("blocked", ["none", "stopped", "failed", "dead", "stale", "closed"])
def test_live_frame_reuses_only_current_usable_capture(blocked: str) -> None:
    clock = FakeClock()
    clock.now = 100.0
    manager = EventMonitorManager(
        resolve_stream=lambda _camera: pytest.fail("live view must not resolve a stream"),
        monotonic=clock.monotonic,
        wall_clock=lambda: 1_000.0,
    )
    target = MonitorTarget("camera-1", NormalizedBox(0, 0, 1, 1))
    stop = threading.Event()
    worker = _Worker(target, stop, _ManagedThreadStub(alive=True))  # type: ignore[arg-type]
    manager._workers["camera-1"] = worker  # noqa: SLF001
    buffer = RollingFrameBuffer(encoder=lambda *_a, **_k: b"jpeg", clock=clock.monotonic)
    buffer.append(_bg())
    manager._buffers["camera-1"] = buffer  # noqa: SLF001
    manager._record_frame("camera-1", stop)  # noqa: SLF001
    clock.now += 0.4
    if blocked == "stopped":
        stop.set()
    elif blocked == "failed":
        manager._record_capture_failure("camera-1", stop)  # noqa: SLF001
    elif blocked == "dead":
        worker.thread.alive = False  # type: ignore[attr-defined]
    elif blocked == "stale":
        clock.now += 5
    elif blocked == "closed":
        manager._closed = True  # noqa: SLF001

    result = manager.live_frame("camera-1")
    assert manager.live_frame("other-camera").state == "unavailable"
    if blocked == "none":
        assert result.state == "live"
        assert result.jpeg is buffer.latest().jpeg
        assert result.captured_at == pytest.approx(999.6)
    else:
        assert result.state != "live"
        assert result.jpeg is None
    assert len(manager._workers) == 1  # noqa: SLF001


def test_live_frame_without_a_first_picture_is_starting_then_offline() -> None:
    clock = FakeClock()
    manager = EventMonitorManager(resolve_stream=lambda _camera: None, monotonic=clock.monotonic)
    target = MonitorTarget("camera-1", NormalizedBox(0, 0, 1, 1))
    manager._workers["camera-1"] = _Worker(  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=True),  # type: ignore[arg-type]
    )
    manager._started_at["camera-1"] = 0  # noqa: SLF001
    assert manager.live_frame("camera-1").state == "starting"
    clock.now = 11
    assert manager.live_frame("camera-1").state == "offline"


def test_revision_change_replaces_monitor_and_waits_for_old_capture_to_stop(
    caplog: pytest.LogCaptureFixture,
) -> None:
    old_target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        room_id="room-1",
        config_revision="monitoring-v1:old",
    )
    new_target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        room_id="room-1",
        config_revision="monitoring-v1:new",
    )
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)
    stop = threading.Event()
    stuck = _ManagedThreadStub(alive=True)
    manager._workers["cam-1"] = _Worker(old_target, stop, stuck)  # type: ignore[arg-type]  # noqa: SLF001

    with caplog.at_level("WARNING"):
        manager.sync([new_target])

    assert stop.is_set()
    assert len(stuck.join_calls) == 1
    assert stuck.join_calls[0] == pytest.approx(6.0, abs=0.05)
    assert manager._workers["cam-1"].thread is stuck  # noqa: SLF001
    assert any("replacement deferred" in record.getMessage() for record in caplog.records)


def test_catalog_version_change_replaces_the_monitor_generation() -> None:
    old_target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        room_id="room-1",
        config_revision="monitoring-v1:same-area",
        catalog_version="catalog-v1",
    )
    new_target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        room_id="room-1",
        config_revision="monitoring-v1:same-area",
        catalog_version="catalog-v2",
    )
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)
    stop = threading.Event()
    stuck = _ManagedThreadStub(alive=True)
    manager._workers["cam-1"] = _Worker(old_target, stop, stuck)  # type: ignore[arg-type]  # noqa: SLF001

    manager.sync([new_target])

    assert stop.is_set()
    assert len(stuck.join_calls) == 1


def test_monitor_join_never_holds_the_frame_liveness_lock() -> None:
    old_target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)

    class LockCheckingThread(_ManagedThreadStub):
        def join(self, timeout: float | None = None) -> None:
            acquired = threading.Event()

            def record_frame() -> None:
                manager._record_frame("cam-1")  # noqa: SLF001
                acquired.set()

            probe = threading.Thread(target=record_frame)
            probe.start()
            probe.join(timeout=0.5)
            assert acquired.is_set(), "sync held the manager lock while joining a worker"
            self.alive = False
            super().join(timeout)

    worker_thread = LockCheckingThread(alive=True)
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        old_target,
        threading.Event(),
        worker_thread,
    )

    manager.sync([])

    assert len(worker_thread.join_calls) == 1
    assert worker_thread.join_calls[0] == pytest.approx(6.0, abs=0.05)
    assert manager._workers == {}  # noqa: SLF001


def test_dead_monitor_is_restarted_even_when_its_target_did_not_change() -> None:
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)
    dead = _ManagedThreadStub(alive=False)
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        dead,
    )

    manager.sync([target])

    assert manager._workers["cam-1"].thread is not dead  # noqa: SLF001
    assert manager._workers["cam-1"].thread.is_alive()  # noqa: SLF001
    manager.stop()


def test_many_stuck_monitors_share_one_global_join_deadline() -> None:
    clock = [0.0]

    class DeadlineConsumingThread(_ManagedThreadStub):
        def join(self, timeout: float | None = None) -> None:
            super().join(timeout)
            clock[0] += timeout or 0.0

    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        join_monotonic=lambda: clock[0],
    )
    for index in range(25):
        camera_id = f"cam-{index}"
        target = MonitorTarget(
            camera_id=camera_id,
            monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        )
        manager._workers[camera_id] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
            target,
            threading.Event(),
            DeadlineConsumingThread(alive=True),
        )

    manager.sync([])

    assert clock[0] == pytest.approx(6.0)
    assert all(worker.stop_event.is_set() for worker in manager._workers.values())  # noqa: SLF001
    assert len(manager._workers) == 25  # noqa: SLF001 — no late tenant switch commit


def test_manager_reports_only_workers_that_read_recent_real_frames() -> None:
    """Being configured is not camera liveness; an actual decoded frame is."""
    now = [100.0]
    capture_calls = [0]

    def capture_factory(_reference: str) -> FakeCapture:
        capture_calls[0] += 1
        if capture_calls[0] == 1:
            return FakeCapture([_frame(20)])
        return FakeCapture([])

    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=capture_factory,
        monotonic=lambda: now[0],
    )
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )

    try:
        manager.sync([target])
        deadline = time.monotonic() + 1.0
        while manager.active_camera_ids(max_age_s=30.0) != ["cam-1"]:
            assert time.monotonic() < deadline
            time.sleep(0.001)
        assert manager.active_camera_ids(max_age_s=30.0) == ["cam-1"]

        now[0] = 131.0
        assert manager.active_camera_ids(max_age_s=30.0) == []
    finally:
        manager.stop()


def test_manager_does_not_report_a_dead_worker_with_a_recent_frame() -> None:
    """A cached frame must not make a crashed capture worker look connected."""
    now = [100.0]
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        monotonic=lambda: now[0],
    )
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=False),
    )
    manager._last_frame_at["cam-1"] = now[0]  # noqa: SLF001

    assert manager.active_camera_ids(max_age_s=30.0) == []


def test_manager_forgets_frame_liveness_when_a_camera_is_removed() -> None:
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        monotonic=lambda: 100.0,
    )
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=False),
    )
    manager._last_frame_at["cam-1"] = 100.0  # noqa: SLF001

    manager.sync([])

    assert "cam-1" not in manager._workers  # noqa: SLF001
    assert "cam-1" not in manager._last_frame_at  # noqa: SLF001
    assert manager.active_camera_ids() == []


def test_monitor_reports_a_capture_attempt_that_failed() -> None:
    """Until #614 a failing stream was only a log line, so the window kept
    calling the camera "Connected" through ten hours of it."""
    stop = threading.Event()
    failures: list[str] = []

    def on_capture_failure(camera_id: str) -> None:
        failures.append(camera_id)
        stop.set()  # one failed session is the whole test

    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=lambda: None,  # no reachable stream
        capture_factory=lambda _reference: FakeCapture([]),
        stop_event=stop,
        on_capture_failure=on_capture_failure,
        sleep=lambda _seconds: None,
    )

    monitor.run_forever()

    assert failures == ["cam-1"]


def test_monitor_does_not_report_a_session_that_delivered_video_as_a_failure() -> None:
    stop = threading.Event()
    failures: list[str] = []
    frames: list[str] = []

    def on_frame(camera_id: str) -> None:
        frames.append(camera_id)
        stop.set()

    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=lambda: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=lambda _reference: FakeCapture([_bg(), _bg()]),
        stop_event=stop,
        on_frame=on_frame,
        on_capture_failure=failures.append,
        sleep=lambda _seconds: None,
    )

    monitor.run_forever()

    assert frames == ["cam-1"]
    assert failures == []


def test_manager_reports_a_failing_camera_until_it_decodes_a_frame() -> None:
    """Starting and failing look the same from the active set alone; the
    window shows them differently, so the manager must tell them apart."""
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        monotonic=lambda: 100.0,
    )
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=True),
    )

    assert manager.capture_failing_camera_ids() == []

    manager._record_capture_failure("cam-1")  # noqa: SLF001
    assert manager.capture_failing_camera_ids() == ["cam-1"]
    assert manager.active_camera_ids() == []

    manager._record_frame("cam-1")  # noqa: SLF001
    assert manager.capture_failing_camera_ids() == []
    assert manager.active_camera_ids() == ["cam-1"]


def test_resume_replaces_capture_and_never_relabels_old_frame_or_failure_proof(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dataclasses import replace

    # Keep real manager threads/lifecycle, with callbacks controlled at the capture seam.
    def wait_for_stop(monitor: CameraEventMonitor) -> None:
        monitor._stop_event.wait()

    monkeypatch.setattr(CameraEventMonitor, "run_forever", wait_for_stop)
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: 100.0)
    old = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    resumed = replace(old, monitoring_resumed_at="2026-10-07T19:00:00.123456+00:00")
    try:
        manager.sync([old])
        old_worker = manager._workers["cam"]
        assert old_worker.monitor is not None
        old_worker.monitor._on_frame("cam")
        assert manager.heartbeat_camera_ids() == (["cam"], [], {})

        manager.sync([resumed])
        new_worker = manager._workers["cam"]
        assert new_worker is not old_worker
        assert old_worker.stop_event.is_set()
        assert not old_worker.thread.is_alive()
        old_worker.monitor._on_frame("cam")
        old_worker.monitor._on_capture_failure("cam")
        assert manager.heartbeat_camera_ids() == ([], [], {})

        assert new_worker.monitor is not None
        new_worker.monitor._on_frame("cam")
        expected = {"cam": resumed.monitoring_resumed_at}
        assert manager.heartbeat_camera_ids() == (["cam"], [], expected)
        manager.sync([resumed])  # repeated config cannot discard valid current proof
        assert manager._workers["cam"] is new_worker
        new_worker.monitor._on_capture_failure("cam")
        assert manager.heartbeat_camera_ids() == ([], ["cam"], expected)
        new_worker.monitor._on_frame("cam")
        old_worker.monitor._on_capture_failure("cam")
        assert manager.heartbeat_camera_ids() == (["cam"], [], expected)
    finally:
        manager.stop()


def test_heartbeat_snapshot_keeps_explicit_failure_until_a_fresh_frame() -> None:
    clock = [100.0]
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: clock[0])
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    manager._workers["cam"] = _Worker(target, threading.Event(), threading.current_thread())

    assert manager.heartbeat_camera_ids() == ([], [], {})
    manager._record_frame("cam")
    assert manager.heartbeat_camera_ids() == (["cam"], [], {})
    manager._record_capture_failure("cam")
    clock[0] += 600
    assert manager.heartbeat_camera_ids() == ([], ["cam"], {})
    manager._record_frame("cam")
    assert manager.heartbeat_camera_ids() == (["cam"], [], {})
    clock[0] += 91
    # Missing recent video is not itself a reported capture failure.
    assert manager.heartbeat_camera_ids() == ([], [], {})


def test_login_failure_classification_outlives_retry_deadline_until_new_capture_evidence() -> None:
    clock = [100.0]
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: clock[0])
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    generation = threading.Event()
    manager._workers["cam"] = _Worker(target, generation, threading.current_thread())
    manager._record_capture_failure("cam", generation)
    assert manager._record_login_refused("cam", generation)

    health = manager.heartbeat_capture_health()
    assert health.failed_camera_ids == health.login_rejected_camera_ids == ["cam"]
    clock[0] += LOGIN_REJECTED_RETRY_S + 1
    # Expiring the retry delay is not new evidence about the camera's login.
    manager.sync([target])
    assert manager._login_retry_in("cam") == 0
    assert manager.heartbeat_capture_health().login_rejected_camera_ids == ["cam"]

    manager._record_capture_failure("cam", generation)  # the next attempt fails generically
    health = manager.heartbeat_capture_health()
    assert health.failed_camera_ids == ["cam"]
    assert health.login_rejected_camera_ids == []
    manager._record_frame("cam", generation)
    health = manager.heartbeat_capture_health()
    assert health.active_camera_ids == ["cam"]
    assert health.failed_camera_ids == health.login_rejected_camera_ids == []


def test_verified_login_then_generic_failure_cannot_reuse_an_old_login_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def wait_for_stop(monitor: CameraEventMonitor) -> None:
        monitor._stop_event.wait()

    monkeypatch.setattr(CameraEventMonitor, "run_forever", wait_for_stop)
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: 100.0)
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    try:
        manager.sync([target])
        old = manager._workers["cam"]
        assert old.monitor is not None
        old.monitor._on_capture_failure("cam")
        assert old.monitor._on_login_rejected("cam")
        # The worker's diagnostic string can lag verified-login clearing. The
        # heartbeat must use the manager's coordinated state, never this value.
        old.monitor._failure_reason = "login_rejected"
        assert manager.heartbeat_capture_health().login_rejected_camera_ids == ["cam"]
        manager.clear_login_refusals({"other-camera"})
        assert manager.heartbeat_capture_health().login_rejected_camera_ids == ["cam"]

        manager.clear_login_refusals({"cam"})
        old.monitor._on_capture_failure("cam")
        assert not old.monitor._on_login_rejected("cam")  # obsolete in-flight result
        health = manager.heartbeat_capture_health()
        assert health.failed_camera_ids == ["cam"]
        assert health.login_rejected_camera_ids == []

        manager.interrupt()
        manager.sync([target])
        current = manager._workers["cam"]
        assert current is not old and current.monitor is not None
        current.monitor._on_capture_failure("cam")
        old.monitor._on_capture_failure("cam")
        assert not old.monitor._on_login_rejected("cam")
        health = manager.heartbeat_capture_health()
        assert health.failed_camera_ids == ["cam"]
        assert health.login_rejected_camera_ids == []
        assert current.monitor._on_login_rejected("cam")  # a new refusal still counts
        assert manager.heartbeat_capture_health().login_rejected_camera_ids == ["cam"]
        current.monitor._on_frame("cam")
        health = manager.heartbeat_capture_health()
        assert health.active_camera_ids == ["cam"]
        assert health.failed_camera_ids == health.login_rejected_camera_ids == []
    finally:
        manager.stop()


def test_rejected_attempt_publishes_one_atomically_classified_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def wait_for_stop(monitor: CameraEventMonitor) -> None:
        monitor._stop_event.wait()

    def refused(_camera_id: str) -> Any:
        raise CameraLoginRejected("test refusal")

    observations: list[tuple[list[str], list[str]]] = []

    def observe(_camera_id: str) -> None:
        health = manager.heartbeat_capture_health()
        observations.append((health.failed_camera_ids, health.login_rejected_camera_ids))

    monkeypatch.setattr(CameraEventMonitor, "run_forever", wait_for_stop)
    manager = EventMonitorManager(resolve_stream=refused, on_stream_break=observe)
    try:
        manager.sync([MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))])
        monitor = manager._workers["cam"].monitor
        assert monitor is not None
        assert monitor._attempt(1.0) == (LOGIN_REJECTED_RETRY_S, 1.0)
        assert observations == [(["cam"], ["cam"])]
        assert manager.capture_diagnostics()[0]["capture_failures"] == 1
    finally:
        manager.stop()


def test_malformed_resume_metadata_does_not_poison_other_camera_heartbeats() -> None:
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: 100.0)
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1), monitoring_resumed_at="")
    manager._workers["cam"] = _Worker(target, threading.Event(), threading.current_thread())
    manager._record_frame("cam")
    # No echo means the stored (present, invalid) marker cannot match on the server.
    assert manager.heartbeat_camera_ids() == (["cam"], [], {})


@pytest.mark.parametrize("state", ["starting", "stopped", "dead", "removed", "old_generation"])
def test_heartbeat_snapshot_never_invents_failure_for_inactive_generations(state: str) -> None:
    manager = EventMonitorManager(resolve_stream=lambda _: None, monotonic=lambda: 100.0)
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    generation = threading.Event()
    if state != "removed":
        manager._workers["cam"] = _Worker(  # type: ignore[arg-type]
            target, generation, _ManagedThreadStub(alive=state != "dead")
        )
    if state == "stopped":
        manager._record_capture_failure("cam", generation)
        manager._record_login_refused("cam", generation)
        generation.set()  # paused cameras must not remain in the failure report
    elif state != "starting":
        callback_generation = threading.Event() if state == "old_generation" else generation
        manager._record_capture_failure("cam", callback_generation)
        manager._record_login_refused("cam", callback_generation)

    assert manager.heartbeat_camera_ids() == ([], [], {})
    assert manager.heartbeat_capture_health().login_rejected_camera_ids == []


def test_heartbeat_snapshot_holds_the_lock_across_both_health_sets() -> None:
    acquired: list[bool] = []
    manager = EventMonitorManager(resolve_stream=lambda _: None)
    target = MonitorTarget("cam", NormalizedBox(0, 0, 1, 1))
    manager._workers["cam"] = _Worker(target, threading.Event(), threading.current_thread())
    manager._record_capture_failure("cam")
    manager._record_login_refused("cam")

    def try_lock() -> None:
        locked = manager._lock.acquire(blocking=False)
        acquired.append(locked)
        if locked:
            manager._lock.release()

    def clock() -> float:
        # A frame/failure callback on another thread must not enter while the
        # heartbeat samples its shared time, failure reasons and camera states.
        writer = threading.Thread(target=try_lock)
        writer.start()
        writer.join(timeout=2)
        assert not writer.is_alive()
        return 100.0

    manager._monotonic = clock
    health = manager.heartbeat_capture_health()
    assert health.active_camera_ids == []
    assert health.failed_camera_ids == health.login_rejected_camera_ids == ["cam"]
    assert acquired == [False]


def test_manager_wires_capture_failures_from_its_own_workers() -> None:
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,  # every session fails to start
        capture_factory=lambda _reference: FakeCapture([]),
    )
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))

    try:
        manager.sync([target])
        deadline = time.monotonic() + 1.0
        while manager.capture_failing_camera_ids() != ["cam-1"]:
            assert time.monotonic() < deadline
            time.sleep(0.001)
        assert manager.active_camera_ids() == []
    finally:
        manager.stop()


def test_manager_does_not_report_a_dead_worker_as_failing() -> None:
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=False),
    )
    manager._record_capture_failure("cam-1")  # noqa: SLF001

    assert manager.capture_failing_camera_ids() == []


def test_manager_forgets_a_capture_failure_when_a_camera_is_removed() -> None:
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    manager = EventMonitorManager(resolve_stream=lambda _camera_id: None)
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        threading.Event(),
        _ManagedThreadStub(alive=False),
    )
    manager._record_capture_failure("cam-1")  # noqa: SLF001

    manager.sync([])

    assert "cam-1" not in manager._capture_failed  # noqa: SLF001
    assert manager.capture_failing_camera_ids() == []


def test_manager_stop_retains_a_worker_until_capture_is_confirmed_stopped() -> None:
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    worker_thread = _ManagedThreadStub(alive=True)
    worker_stop = threading.Event()
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        monotonic=lambda: 100.0,
    )
    manager._workers["cam-1"] = _Worker(  # type: ignore[arg-type]  # noqa: SLF001
        target,
        worker_stop,
        worker_thread,
    )
    manager._last_frame_at["cam-1"] = 100.0  # noqa: SLF001

    stopped = manager.stop()

    assert worker_stop.is_set()
    assert len(worker_thread.join_calls) == 1
    assert worker_thread.join_calls[0] == pytest.approx(6.0, abs=0.05)
    assert stopped is False
    assert manager._workers["cam-1"].thread is worker_thread  # noqa: SLF001
    assert manager._last_frame_at == {}  # noqa: SLF001
    assert manager.active_camera_ids() == []

    worker_thread.alive = False
    assert manager.is_stopped() is True
    assert manager._workers == {}  # noqa: SLF001


def test_workspace_stop_waits_for_decoder_cleanup_after_capture_thread_exits() -> None:
    manager = EventMonitorManager(resolve_stream=lambda _: None)
    capture = _ManagedThreadStub(alive=False)
    cleanup = _ManagedThreadStub(alive=True)
    manager._workers["camera"] = _Worker(
        MonitorTarget("camera", NormalizedBox(0, 0, 1, 1)),
        threading.Event(),
        capture,
        release_thread=cleanup,
    )
    assert manager.stop(timeout_s=0.1) is False
    assert cleanup.join_calls
    assert manager.is_stopped() is False
    cleanup.alive = False
    assert manager.is_stopped() is True


def test_network_recovery_retries_failed_cameras_without_interrupting_live_video() -> None:
    manager = EventMonitorManager(resolve_stream=lambda _: None)
    for camera_id in ("live", "failed"):
        manager._workers[camera_id] = _Worker(
            MonitorTarget(camera_id, NormalizedBox(0, 0, 1, 1)),
            threading.Event(),
            _ManagedThreadStub(alive=True),
        )
    manager._record_capture_failure("failed")
    manager.retry_failed()
    assert manager._workers["failed"].stop_event.is_set()
    assert not manager._workers["live"].stop_event.is_set()


def test_workspace_stop_refuses_an_unreaped_decoder_even_after_cleanup_thread_failed(monkeypatch):
    monkeypatch.setattr(
        "procuremate_agent.inference.event_monitor.capture_cleanup_complete", lambda: False
    )
    manager = EventMonitorManager(resolve_stream=lambda _: None)
    assert manager.stop() is False
    assert manager.is_stopped() is False


class TestBlankVideoIsAFaultNotAQuietShelf:
    """PM-459. Some cameras hand the decoder video it mishandles and what comes
    back is a buffer of identical pixels: `read()` succeeds, the shape is right,
    the picture is gone.

    Before this, such a frame refreshed the camera's cloud liveness like any
    other, because the callback fired on decode success alone. A camera showing
    pure black therefore reported itself healthy and produced no events —
    indistinguishable, from either end, from a shelf nobody had touched."""

    @staticmethod
    def _monitor_over(frames: list[Any], seen: list[str]) -> CameraEventMonitor:
        return _monitor(
            frames=frames,
            box=NormalizedBox(x=0.0, y=0.0, width=1.0, height=1.0),
            on_frame=seen.append,
        )

    def test_a_blank_frame_never_refreshes_liveness(self) -> None:
        seen: list[str] = []
        blanks = [np.zeros((100, 100, 3), dtype=np.uint8) for _ in range(3)]

        # A short burst of blanks does not reach the fault streak, but it also
        # never counts as delivered video — so the session ends having decoded
        # nothing, which is itself a fault.
        with pytest.raises(StreamUnavailable):
            self._monitor_over(blanks, seen).run_stream_once()

        assert seen == []

    def test_a_real_frame_still_refreshes_liveness(self) -> None:
        seen: list[str] = []

        self._monitor_over([_bg(), _bg()], seen).run_stream_once()

        assert seen == ["cam-1", "cam-1"]

    def test_a_sustained_blank_stream_is_reported_as_a_fault(self) -> None:
        seen: list[str] = []
        blanks = [
            np.zeros((100, 100, 3), dtype=np.uint8) for _ in range(BLANK_FRAME_FAULT_STREAK + 1)
        ]

        with pytest.raises(StreamUnavailable) as excinfo:
            self._monitor_over(blanks, seen).run_stream_once()

        # The operator only ever sees this sentence, so it has to name the
        # problem rather than say the camera is unreachable — it is reachable,
        # and that is exactly what makes this confusing without the wording.
        assert "no usable video" in str(excinfo.value)
        assert seen == []

    @pytest.mark.parametrize("interval", [0.2, 0.0])
    def test_blank_frames_keep_the_configured_sampling_interval(self, interval: float) -> None:
        # A decoder may return corrupt frames immediately from its buffer.
        # They must not burn through the grace period faster than usable video.
        clock = FakeClock()
        seen: list[str] = []
        capture = FakeCapture([np.zeros((100, 100, 3), dtype=np.uint8)] * BLANK_FRAME_FAULT_STREAK)
        monitor = CameraEventMonitor(
            MonitorTarget("cam-1", NormalizedBox(0.0, 0.0, 1.0, 1.0)),
            resolve_stream=lambda: SimpleNamespace(video_reference="rtsp://safe/stream"),
            capture_factory=lambda _reference: capture,
            stop_event=threading.Event(),
            on_frame=seen.append,
            sleep=clock.sleep,
            monotonic=clock.monotonic,
            frame_interval_s=interval,
        )

        with pytest.raises(StreamUnavailable, match="no usable video"):
            monitor.run_stream_once()

        expected = [interval] * (BLANK_FRAME_FAULT_STREAK - 1) if interval > 0 else []
        assert clock.sleeps == pytest.approx(expected)
        assert seen == []
        assert capture.released

    def test_one_blank_frame_does_not_condemn_a_working_camera(self) -> None:
        # A single dropped or corrupt frame is ordinary. Only an unbroken run
        # of them means the decoder has given up, so the streak must reset.
        seen: list[str] = []
        blank = np.zeros((100, 100, 3), dtype=np.uint8)
        frames: list[Any] = []
        for _ in range(BLANK_FRAME_FAULT_STREAK):
            frames.extend([blank, _bg()])

        self._monitor_over(frames, seen).run_stream_once()

        assert len(seen) == BLANK_FRAME_FAULT_STREAK


class TestAStreamEndingIsNeverSilent:
    """PM-459, second half. `capture.read()` failing mid-session returned the
    frame count and logged nothing at all, so a camera dropping its stream all
    day looked identical to one watching quietly — the same disease as a blank
    frame, in a different place.

    A helper log for 28 Aug shows the stream re-resolving every few
    minutes for hours with not one monitor warning between resolutions, which
    is what this covers."""

    @staticmethod
    def _monitor_over(frames: list[Any]) -> CameraEventMonitor:
        return _monitor(
            frames=frames,
            box=NormalizedBox(x=0.0, y=0.0, width=1.0, height=1.0),
        )

    def test_a_working_stream_that_drops_is_reported(self, caplog: Any) -> None:
        with caplog.at_level("WARNING"):
            self._monitor_over([_bg(), _bg()]).run_stream_once()

        messages = [record.getMessage() for record in caplog.records]
        assert any("cam-1" in message and "stream ended" in message for message in messages)

    def test_the_report_says_how_much_video_we_got(self, caplog: Any) -> None:
        # Without the count, "stream ended" cannot be told apart from a camera
        # that dropped after hours of healthy monitoring, which is the whole
        # judgement an operator has to make from this line.
        with caplog.at_level("WARNING"):
            self._monitor_over([_bg(), _bg(), _bg()]).run_stream_once()

        assert any("3 frames" in record.getMessage() for record in caplog.records)

    def test_a_stream_that_never_delivers_a_frame_is_a_fault_not_a_drop(self) -> None:
        # This is the case that used to spin: nothing decoded, returned
        # normally, and run_forever reset the backoff to one second and went
        # straight round again. Raising puts it on the backoff path instead.
        with pytest.raises(StreamUnavailable) as excinfo:
            self._monitor_over([]).run_stream_once()

        assert "without delivering a frame" in str(excinfo.value)

    def test_a_stop_request_is_not_reported_as_a_drop(self) -> None:
        # Shutting the agent down is not a camera fault and must not log like
        # one, or every restart looks like an outage.
        stop = threading.Event()
        stop.set()
        monitor = _monitor(
            frames=[_bg()],
            box=NormalizedBox(x=0.0, y=0.0, width=1.0, height=1.0),
            stop_event=stop,
        )

        assert monitor.run_stream_once() == 0


# ---------------------------------------------------------------------------
# Rolling look-back wiring (PM-446): the monitor feeds the in-memory buffer,
# the manager owns one per camera and frees it with the camera.
# ---------------------------------------------------------------------------


class RecordingRollingBuffer:
    """Stand-in for RollingFrameBuffer: records exactly what append receives."""

    def __init__(self) -> None:
        self.appended: list[Any] = []

    def append(self, frame: Any) -> bool:
        self.appended.append(frame)
        return True

    def clear(self) -> None:
        pass  # Keep the append receipt while modelling disposal of retained pixels.


def test_monitor_feeds_every_usable_frame_to_the_rolling_buffer() -> None:
    """Each usable decoded frame lands in the look-back window, FULL frame,
    pre-crop — cloud clips crop the watched area plus nearby context, while
    Desktop live view uses the full frame. A blank decode fault is never video."""
    buffer = RecordingRollingBuffer()
    usable = [_bg(), _bg(), _bg()]
    frames: list[Any] = [
        usable[0],
        np.zeros((100, 100, 3), dtype=np.uint8),  # blank — not video, not buffered
        usable[1],
        usable[2],
    ]
    monitor = _monitor(
        frames=frames,
        box=NormalizedBox(x=0.25, y=0.25, width=0.5, height=0.5),
        frame_buffer=buffer,
    )

    decoded = monitor.run_stream_once()

    assert decoded == len(usable)
    assert len(buffer.appended) == len(usable)
    # The ORIGINAL full frames, not the monitoring-box crops.
    assert all(kept.shape == usable[0].shape for kept in buffer.appended)


def test_monitor_offers_only_retained_frames_to_local_recognition() -> None:
    from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer

    now = [4.5]
    buffer = RollingFrameBuffer(
        encoder=lambda _frame, **_kwargs: b"jpeg",
        clock=lambda: now[0],
    )
    seen: list[tuple[str, float, tuple[int, ...]]] = []
    target = MonitorTarget(
        camera_id="cam-1",
        room_id="room-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    monitor = CameraEventMonitor(
        target,
        resolve_stream=lambda: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=lambda _reference: FakeCapture([_bg()]),
        stop_event=threading.Event(),
        sleep=lambda _seconds: None,
        frame_buffer=buffer,
        on_video_frame=lambda received, frame, _buffer, captured: seen.append(
            (received.room_id or "", captured, tuple(frame.shape))
        ),
    )

    assert monitor.run_stream_once() == 1
    assert seen == [("room-1", 4.5, (100, 100, 3))]


def test_manager_owns_one_buffer_per_camera_and_frees_it_with_the_camera() -> None:
    """A camera that is no longer monitored keeps no video: retained frames
    nobody consumes are pure exposure (PM-446)."""
    from procuremate_agent.inference.rolling_buffer import (
        RollingBufferConfig,
        RollingFrameBuffer,
    )

    created: list[RollingFrameBuffer] = []

    def factory() -> RollingFrameBuffer:
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=1.0),
            encoder=lambda _frame, **_kwargs: b"jpeg",
        )
        created.append(buffer)
        return buffer

    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        capture_factory=lambda _reference: FakeCapture([]),
        rolling_buffer_factory=factory,
    )
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    try:
        manager.sync([target])
        assert len(created) == 1
        assert manager.rolling_buffer("cam-1") is created[0]
        assert set(manager.rolling_buffer_stats()) == {"cam-1"}

        # A new room/area generation must never consume the old area's pixels.
        created[0].append(_frame(20))
        assert created[0].stats().frames == 1
        retargeted = MonitorTarget(
            camera_id="cam-1",
            monitoring_box=NormalizedBox(0.1, 0.1, 0.5, 0.5),
        )
        manager.sync([retargeted])
        assert len(created) == 2
        assert manager.rolling_buffer("cam-1") is created[1]
        assert created[0].stats().frames == 0
        assert created[1].stats().frames == 0

        # Removing the camera frees its video with its worker.
        manager.sync([])
        assert manager.rolling_buffer("cam-1") is None
        assert manager.rolling_buffer_stats() == {}
    finally:
        manager.stop()


def test_manager_stop_clears_every_buffer() -> None:
    from procuremate_agent.inference.rolling_buffer import (
        RollingBufferConfig,
        RollingFrameBuffer,
    )

    buffer = RollingFrameBuffer(
        RollingBufferConfig(seconds=5.0),
        encoder=lambda _frame, **_kwargs: b"jpeg",
    )
    buffer.append(_frame(20))
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        capture_factory=lambda _reference: FakeCapture([]),
        rolling_buffer_factory=lambda: buffer,
    )
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
    )
    manager.sync([target])

    manager.stop()

    # The held video is freed promptly on shutdown, not left for GC.
    assert buffer.stats().frames == 0
    assert manager.rolling_buffer("cam-1") is None


class WedgedCapture:
    """A connection that was accepted and then went silent: read() blocks
    forever until someone releases the capture out-of-band (PM-474)."""

    def __init__(self, first_frames: list[Any]) -> None:
        self.frames = list(first_frames)
        self._unblock = threading.Event()
        self.released = False
        self.blocked = threading.Event()

    def isOpened(self) -> bool:  # noqa: N802
        return True

    def read(self) -> tuple[bool, Any | None]:
        if self.frames:
            return True, self.frames.pop(0)
        self.blocked.set()
        self._unblock.wait()
        return False, None

    def release(self) -> None:
        self.released = True
        self._unblock.set()


def test_monitor_reports_how_long_it_has_made_no_progress() -> None:
    now = [500.0]
    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=lambda: None,
        stop_event=threading.Event(),
        sleep=lambda _seconds: None,
        monotonic=lambda: now[0],
    )

    assert monitor.stalled_for_s() == pytest.approx(0.0)
    now[0] = 700.0
    assert monitor.stalled_for_s() == pytest.approx(200.0)
    # Any attempt to run marks progress again, even a failing one.
    with pytest.raises(StreamUnavailable):
        monitor.run_stream_once()
    assert monitor.stalled_for_s() == pytest.approx(0.0)
    # With no session open, an out-of-band release is a safe no-op.
    monitor.force_release()


def test_manager_reaps_a_worker_wedged_in_a_blocking_read() -> None:
    """The single most likely way a live install quietly dies (PM-474): the
    stream was accepted, went silent mid-read, and the backend timeout never
    fired. The worker thread is alive, so from the outside it looks fine —
    the manager must notice the lack of progress, abandon it, and start a
    fresh watcher by itself."""
    now = [1_000.0]
    wedged = WedgedCapture([_bg()])
    captures: list[Any] = []

    def capture_factory(_reference: str) -> Any:
        if not captures:
            captures.append(wedged)
            return wedged
        replacement = FakeCapture([_bg()])
        captures.append(replacement)
        return replacement

    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=capture_factory,
        monotonic=lambda: now[0],
    )
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))

    try:
        manager.sync([target])
        assert wedged.blocked.wait(timeout=2.0), "worker never reached the blocking read"
        first_worker = manager._workers["cam-1"]  # noqa: SLF001

        # Not stalled long enough yet — the worker is left alone.
        now[0] += 30.0
        manager.sync([target])
        assert manager._workers["cam-1"] is first_worker  # noqa: SLF001
        assert not wedged.released

        # Well past the reap threshold: the wedged generation is stopped,
        # its capture force-released, and a replacement starts this sync.
        now[0] += 300.0
        manager.sync([target])
        second_worker = manager._workers["cam-1"]  # noqa: SLF001
        assert second_worker is not first_worker
        assert first_worker.stop_event.is_set()
        assert wedged.released

        # The freed zombie exits instead of opening a second capture loop.
        deadline = time.monotonic() + 2.0
        while first_worker.thread.is_alive():
            assert time.monotonic() < deadline, "abandoned worker never exited"
            time.sleep(0.001)
        # The replacement actually watches: it decodes a frame.
        deadline = time.monotonic() + 2.0
        while len(captures) < 2:
            assert time.monotonic() < deadline, "no replacement capture was opened"
            time.sleep(0.001)
    finally:
        manager.stop()


def test_manager_leaves_a_progressing_worker_alone() -> None:
    """A camera that is merely offline keeps its worker: the retry loop makes
    progress (fails, backs off, retries) even though it never decodes a frame.
    Only the absence of ANY progress means wedged."""
    now = [1_000.0]
    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: None,
        monotonic=lambda: now[0],
    )
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    monitor = CameraEventMonitor(
        target,
        resolve_stream=lambda: None,
        stop_event=threading.Event(),
        sleep=lambda _seconds: None,
        monotonic=lambda: now[0],
    )
    worker = _Worker(  # type: ignore[arg-type]
        target,
        threading.Event(),
        _ManagedThreadStub(alive=True),
        monitor,
    )
    manager._workers["cam-1"] = worker  # noqa: SLF001

    # Progress 40s ago — the longest legitimate quiet stretch (a capped 30s
    # backoff wait) plus margin. Nowhere near the reap threshold.
    now[0] += 40.0
    manager.sync([target])
    assert manager._workers["cam-1"] is worker  # noqa: SLF001
    assert not worker.stop_event.is_set()


@pytest.mark.parametrize("remove_camera", [False, True])
def test_manager_recovers_a_stopping_worker_with_a_blocked_read(remove_camera: bool) -> None:
    now = [1_000.0]
    wedged = WedgedCapture([_bg()])
    replacement_opened = threading.Event()
    captures = [0]

    def capture_factory(_reference: str) -> Any:
        captures[0] += 1
        if captures[0] == 1:
            return wedged
        replacement_opened.set()
        return FakeCapture([_bg()])

    manager = EventMonitorManager(
        resolve_stream=lambda _camera_id: SimpleNamespace(video_reference="rtsp://safe/stream"),
        capture_factory=capture_factory,
        monotonic=lambda: now[0],
    )
    target = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0),
        config_revision="original",
    )
    updated = MonitorTarget(
        camera_id="cam-1",
        monitoring_box=NormalizedBox(0.1, 0.1, 0.5, 0.5),
        config_revision="updated",
    )
    desired = [] if remove_camera else [updated]

    try:
        manager.sync([target])
        assert wedged.blocked.wait(timeout=2.0)
        first_worker = manager._workers["cam-1"]  # noqa: SLF001
        first_buffer = manager.rolling_buffer("cam-1")
        assert first_buffer is not None

        # The new configuration asks the old worker to stop, but its backend
        # read outlives the join deadline. It still needs watchdog recovery.
        manager.sync(desired)
        assert first_worker.stop_event.is_set()
        assert manager._workers["cam-1"] is first_worker  # noqa: SLF001
        assert not wedged.released

        now[0] += 300.0
        manager.sync(desired)

        assert wedged.released
        assert first_buffer.stats().frames == 0
        if remove_camera:
            assert manager._workers == {}  # noqa: SLF001
            assert manager.rolling_buffer("cam-1") is None
            assert not replacement_opened.is_set()
        else:
            assert manager._workers["cam-1"] is not first_worker  # noqa: SLF001
            assert manager._workers["cam-1"].target == updated  # noqa: SLF001
            assert replacement_opened.wait(timeout=2.0)
        first_worker.thread.join(timeout=2.0)
        assert not first_worker.thread.is_alive()
    finally:
        wedged.release()
        manager.stop()


# --- PM-573 review: a refused login outlives the worker that saw it ----------


def _eventually(predicate: Any, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(0.001)


def _camera_row(manager: EventMonitorManager) -> dict[str, Any]:
    return next(row for row in manager.capture_diagnostics() if row["camera_id"] == "cam-1")


def _waiting_on_refusal(manager: EventMonitorManager) -> bool:
    row = _camera_row(manager)
    return row["reason"] == "login_rejected" and row["next_retry_in_seconds"] is not None


def _refusing_manager(
    now: list[float], state_path: Path | None = None
) -> tuple[EventMonitorManager, list[str]]:
    attempts: list[str] = []

    def refused(camera_id: str) -> Any:
        attempts.append(camera_id)
        raise CameraLoginRejected("the camera rejected this login")

    manager = EventMonitorManager(
        resolve_stream=refused,
        capture_factory=lambda _reference: FakeCapture([]),
        monotonic=lambda: now[0],
        login_refusals_path=state_path,
        wall_clock=lambda: now[0] + 100_000,
    )
    return manager, attempts


def test_a_refusal_survives_helper_restart_and_temporary_missing_configuration(
    tmp_path: Path,
) -> None:
    now = [1000.0]
    state_path = tmp_path / "camera-login-refusals.json"
    target = MonitorTarget("cam-1", NormalizedBox(0.0, 0.0, 1.0, 1.0))
    manager, attempts = _refusing_manager(now, state_path)
    try:
        manager.sync([target])
        _eventually(lambda: attempts == ["cam-1"] and _waiting_on_refusal(manager))
    finally:
        manager.stop()

    now[0] += 70  # the Helper was closed for part of the original wait
    restarted, retries = _refusing_manager(now, state_path)
    try:
        restarted.sync([])  # cloud configuration has not arrived yet
        restarted.sync([target])
        _eventually(lambda: _waiting_on_refusal(restarted))
        assert retries == []
        assert _camera_row(restarted)["next_retry_in_seconds"] == 530
        health = restarted.heartbeat_capture_health()
        assert health.failed_camera_ids == health.login_rejected_camera_ids == ["cam-1"]

        restarted.clear_login_refusals({"cam-2"})
        restarted.retry_failed()
        restarted.sync([target])
        assert retries == []

        now[0] += 531
        restarted.retry_failed()
        restarted.sync([target])
        _eventually(lambda: retries == ["cam-1"])
    finally:
        restarted.stop()


def test_verified_login_removes_only_its_own_persisted_refusal(tmp_path: Path) -> None:
    now = [1000.0]
    state_path = tmp_path / "camera-login-refusals.json"
    targets = [MonitorTarget(key, NormalizedBox(0.0, 0.0, 1.0, 1.0)) for key in ("cam-1", "cam-2")]
    manager, attempts = _refusing_manager(now, state_path)
    try:
        manager.sync(targets)
        _eventually(
            lambda: (
                len(attempts) == 2
                and all(
                    row["reason"] == "login_rejected" and row["next_retry_in_seconds"] is not None
                    for row in manager.capture_diagnostics()
                )
            )
        )
        assert len(json.loads(state_path.read_text())) == 2
        manager.clear_login_refusals({"cam-1"})
    finally:
        manager.stop()

    restarted, retries = _refusing_manager(now, state_path)
    try:
        restarted.sync(targets)
        _eventually(lambda: retries == ["cam-1"] and _waiting_on_refusal(restarted))
        assert restarted.capture_failing_camera_ids() == ["cam-1", "cam-2"]
    finally:
        restarted.stop()


@pytest.mark.parametrize("closing", [False, True])
def test_a_login_rejected_while_stopping_still_persists_its_wait(
    tmp_path: Path,
    closing: bool,
) -> None:
    started = threading.Event()
    release = threading.Event()
    state_path = tmp_path / "camera-login-refusals.json"

    def resolve(_camera_id: str) -> Any:
        started.set()
        assert release.wait(2)
        raise CameraLoginRejected("the camera rejected this login")

    manager = EventMonitorManager(resolve_stream=resolve, login_refusals_path=state_path)
    target = MonitorTarget("cam-1", NormalizedBox(0.0, 0.0, 1.0, 1.0))
    try:
        manager.sync([target])
        assert started.wait(2)
        if closing:
            manager.close(timeout_s=0)
        else:
            manager.interrupt()
        release.set()
        assert manager.stop(timeout_s=2)
        assert "cam-1" in json.loads(state_path.read_text())
    finally:
        release.set()
        manager.stop()

    restarted = EventMonitorManager(resolve_stream=resolve, login_refusals_path=state_path)
    try:
        assert 590 < restarted._login_retry_in("cam-1") <= 600
    finally:
        restarted.stop()


def test_a_later_verified_login_supersedes_only_the_in_flight_attempt(tmp_path: Path) -> None:
    started = threading.Event()
    release = threading.Event()
    attempts: list[str] = []
    state_path = tmp_path / "camera-login-refusals.json"

    def resolve(camera_id: str) -> Any:
        attempts.append(camera_id)
        if len(attempts) == 1:
            started.set()
            assert release.wait(2)
        raise CameraLoginRejected("the camera rejected this login")

    manager = EventMonitorManager(resolve_stream=resolve, login_refusals_path=state_path)
    target = MonitorTarget("cam-1", NormalizedBox(0.0, 0.0, 1.0, 1.0))
    try:
        manager.sync([target])
        assert started.wait(2)
        manager.clear_login_refusals({"cam-1"})  # setup proved a newer login works
        release.set()
        # The obsolete rejection cannot delay a fresh attempt, but a NEW
        # rejection must start its own wait (proof cannot disable the guard).
        _eventually(lambda: len(attempts) == 2 and _waiting_on_refusal(manager))
        assert set(json.loads(state_path.read_text())) == {"cam-1"}
    finally:
        release.set()
        manager.stop()


def test_a_refused_login_is_not_resent_when_routine_events_restart_the_worker() -> None:
    """Heartbeat recovery, sleep/resume and area edits replace workers. Each
    replacement re-sent the refused login at once (2 more failed logins at the
    camera), so flaky Wi-Fi turned the 10-minute wait into about one minute."""
    now = [1000.0]
    manager, attempts = _refusing_manager(now)
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    moved = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.1, 0.1, 0.5, 0.5))
    try:
        manager.sync([target])
        _eventually(lambda: attempts == ["cam-1"] and _waiting_on_refusal(manager))

        manager.retry_failed()  # the cloud heartbeat recovered
        manager.sync([target])
        manager.interrupt()  # Mac went to sleep and woke
        manager.sync([target])
        _eventually(lambda: _waiting_on_refusal(manager))
        manager.sync([moved])  # the watched area changed
        _eventually(lambda: _waiting_on_refusal(manager))

        assert attempts == ["cam-1"]
        assert manager.capture_failing_camera_ids() == ["cam-1"]
    finally:
        manager.stop()


def test_a_confirmed_login_or_the_end_of_the_wait_allows_the_next_attempt() -> None:
    now = [1000.0]
    manager, attempts = _refusing_manager(now)
    target = MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0))
    try:
        manager.sync([target])
        _eventually(lambda: attempts == ["cam-1"] and _waiting_on_refusal(manager))

        manager.clear_login_refusals({"cam-2"})  # another camera's login works
        manager.retry_failed()
        manager.sync([target])
        assert attempts == ["cam-1"] and _waiting_on_refusal(manager)

        manager.clear_login_refusals({"cam-1"})  # setup proved this login works
        manager.retry_failed()
        manager.sync([target])
        _eventually(lambda: len(attempts) == 2 and _waiting_on_refusal(manager))

        now[0] += LOGIN_REJECTED_RETRY_S + 1  # the wait is over
        manager.retry_failed()
        manager.sync([target])
        _eventually(lambda: len(attempts) == 3)
    finally:
        manager.stop()


def test_a_finished_retry_wait_is_never_mistaken_for_a_wedge() -> None:
    now = [100.0]
    stop = threading.Event()
    stalled_seen: list[float] = []
    waits = [0]

    def wait(_delay: float) -> bool:
        waits[0] += 1
        now[0] += STALL_REAP_AFTER_S * 3
        return waits[0] > 1

    stop.wait = wait  # type: ignore[method-assign]

    def login_retry_in() -> float:
        stalled_seen.append(monitor.stalled_for_s())
        return 0.0

    monitor = CameraEventMonitor(
        MonitorTarget(camera_id="cam-1", monitoring_box=NormalizedBox(0.0, 0.0, 1.0, 1.0)),
        resolve_stream=lambda: None,
        capture_factory=lambda _reference: FakeCapture([]),
        stop_event=stop,
        sleep=lambda _seconds: None,
        monotonic=lambda: now[0],
        login_retry_in=login_retry_in,
    )

    monitor.run_forever()

    assert len(stalled_seen) == 2
    assert max(stalled_seen) < STALL_REAP_AFTER_S
