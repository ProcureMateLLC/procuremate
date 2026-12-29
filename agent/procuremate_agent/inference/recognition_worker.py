"""Bounded, memory-only recognition work, independent of camera decoding."""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import NoReturn

import numpy as np

from procuremate_agent.inference.diagnostics import (
    SILENT_LOSS_CAUSES,
    CameraCounters,
    LossCounters,
    QueueMetrics,
)
from procuremate_agent.inference.event_monitor import MonitorTarget
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.worker")


@dataclass(eq=False)
class TargetGeneration:
    target: MonitorTarget
    cancelled: threading.Event = field(default_factory=threading.Event)


@dataclass(frozen=True)
class RecognitionFrame:
    generation: TargetGeneration = field(repr=False)
    frame: np.ndarray = field(repr=False)
    buffer: RollingFrameBuffer = field(repr=False)
    t: float

    @property
    def target(self) -> MonitorTarget:
        return self.generation.target

    @property
    def is_current(self) -> bool:
        return not self.generation.cancelled.is_set()

    def __reduce__(self) -> NoReturn:
        raise TypeError("recognition frames must remain in memory")


@dataclass(frozen=True)
class WorkerSnapshot:
    queued_frames: int
    retained_bytes: int
    dropped_frames: int


class RecognitionWorker:
    """One model worker with one latest waiting frame per camera.

    The capture callback never runs model, evidence-store, or journal IO. Both
    waiting and active frame copies count against the byte ceiling. Replacing a
    waiting frame preserves its camera's place in line. A blocked native model
    retains ownership: stop is bounded, but resuming cannot start a second worker.
    """

    def __init__(
        self,
        *,
        process: Callable[[RecognitionFrame], None],
        max_bytes: int = 64 * 1024 * 1024,
        max_pending_cameras: int = 16,
        monotonic: Callable[[], float] = time.monotonic,
        silent_losses: LossCounters | None = None,
        camera_counters: CameraCounters | None = None,
    ) -> None:
        if max_bytes <= 0 or max_pending_cameras <= 0:
            raise ValueError("recognition queue limits must be positive")
        self._process = process
        self._monotonic = monotonic
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        self._camera_counters = camera_counters
        self._metrics = QueueMetrics()
        self._max_bytes = max_bytes
        self._max_pending_cameras = max_pending_cameras
        self._condition = threading.Condition()
        self._targets: dict[str, TargetGeneration] = {}
        self._pending: dict[str, RecognitionFrame] = {}
        self._order: deque[str] = deque()
        self._pending_bytes = 0
        self._active_bytes = 0
        self._dropped = 0
        self._last_drop_warning = 0.0
        self._warned_drops = 0
        self._thread: threading.Thread | None = None
        self._paused = False
        self._closed = False

    def sync_targets(self, targets: list[MonitorTarget]) -> bool:
        desired = {
            target.camera_id: target
            for target in targets
            if target.room_id is not None
            and target.monitoring_box is not None
            and target.config_revision is not None
        }
        with self._condition:
            if self._closed or (
                self._paused and self._thread is not None and self._thread.is_alive()
            ):
                return False
            self._paused = False
            for camera_id, generation in self._targets.items():
                if desired.get(camera_id) != generation.target:
                    generation.cancelled.set()
            self._targets = {
                camera_id: self._targets[camera_id]
                if camera_id in self._targets and not self._targets[camera_id].cancelled.is_set()
                else TargetGeneration(target)
                for camera_id, target in desired.items()
            }
            self._pending = {
                camera_id: work for camera_id, work in self._pending.items() if work.is_current
            }
            self._order = deque(key for key in self._order if key in self._pending)
            self._pending_bytes = sum(work.frame.nbytes for work in self._pending.values())
            return True

    def reset_camera(self, camera_id: str) -> None:
        """Cancel pending/in-flight facts when a stream loses continuity."""
        with self._condition:
            generation = self._targets.get(camera_id)
            if generation is None:
                return
            generation.cancelled.set()
            self._targets[camera_id] = TargetGeneration(generation.target)
            pending = self._pending.pop(camera_id, None)
            if pending is not None:
                self._pending_bytes -= pending.frame.nbytes
            self._order = deque(key for key in self._order if key != camera_id)

    def submit_frame(
        self, target: MonitorTarget, frame: np.ndarray, buffer: RollingFrameBuffer, t: float
    ) -> None:
        if (
            frame.dtype != np.uint8
            or frame.ndim != 3
            or frame.shape[2] != 3
            or frame.size == 0
            or not math.isfinite(t)
        ):
            return
        activity = (
            self._camera_counters.activity(target.camera_id)
            if self._camera_counters is not None
            else None
        )
        with self._condition:
            generation = self._targets.get(target.camera_id)
            if self._paused or self._closed or generation is None or generation.target != target:
                return
            previous = self._pending.get(target.camera_id)
            previous_bytes = previous.frame.nbytes if previous is not None else 0
            retained = self._pending_bytes + self._active_bytes - previous_bytes + frame.nbytes
            if retained > self._max_bytes or (
                previous is None and len(self._pending) >= self._max_pending_cameras
            ):
                self._dropped += 1
                self._silent_losses.add("frames_replaced")
                if activity is not None:
                    activity("loss_frames_replaced", 1)
                self._metrics.last_drop_at = self._monotonic()
                return
            if previous is not None:
                self._dropped += 1
                self._silent_losses.add("frames_replaced")
                if activity is not None:
                    activity("loss_frames_replaced", 1)
                self._metrics.replaced += 1
                del self._pending[target.camera_id]
                self._pending_bytes -= previous_bytes
                del previous  # release the old copy before allocating its replacement
            # Only a bounded copy happens on the decode thread. Queued frames do
            # not alias the backend's reusable capture array.
            try:
                owned = frame.copy()
            except Exception:
                if previous_bytes:
                    self._order.remove(target.camera_id)
                raise
            self._pending[target.camera_id] = RecognitionFrame(generation, owned, buffer, t)
            self._pending_bytes += frame.nbytes
            if previous_bytes == 0:
                self._order.append(target.camera_id)
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(
                    target=self._run, name="camera-recognition", daemon=True
                )
                self._thread.start()
            self._condition.notify_all()

    def _run(self) -> None:
        while True:
            with self._condition:
                while not self._order and not self._paused:
                    self._condition.wait()
                if self._paused:
                    return
                work = self._pending.pop(self._order.popleft())
                self._pending_bytes -= work.frame.nbytes
                self._active_bytes = work.frame.nbytes
                self._metrics.active_since = self._monotonic()
                self._metrics.active_work_at = work.t
                dropped = self._dropped
                activity = (
                    self._camera_counters.activity(work.target.camera_id)
                    if self._camera_counters is not None
                    else None
                )
            completed = failed = False
            try:
                if work.is_current:
                    self._process(work)
                    completed = True
            except Exception as error:
                failed = True
                if activity is not None:
                    activity("frames_failed", 1)
                # Model errors may include inputs; log only their type. A failed
                # journal write already publishes its persistent runtime fault.
                logger.warning("local recognition failed (%s)", type(error).__name__)
            finally:
                del work
                with self._condition:
                    self._active_bytes = 0
                    self._metrics.completed += int(completed)
                    self._metrics.failed += int(failed)
                    self._metrics.active_since = self._metrics.active_work_at = None
                    self._condition.notify_all()
            now = time.monotonic()
            if dropped > self._warned_drops and now - self._last_drop_warning >= 60:
                logger.warning("recognition queue has dropped %d waiting frames", dropped)
                self._last_drop_warning = now
                self._warned_drops = dropped

    def stop(self, *, timeout_s: float = 6.0, permanent: bool = False) -> bool:
        deadline = time.monotonic() + max(0.0, timeout_s)
        if not self._condition.acquire(timeout=max(0.0, deadline - time.monotonic())):
            return False
        try:
            self._closed = self._closed or permanent
            self._paused = True
            for generation in self._targets.values():
                generation.cancelled.set()
            self._targets.clear()
            self._pending.clear()
            self._order.clear()
            self._pending_bytes = 0
            worker = self._thread
            self._condition.notify_all()
        finally:
            self._condition.release()
        if worker is not None:
            worker.join(timeout=max(0.0, deadline - time.monotonic()))
        return worker is None or not worker.is_alive()

    def is_stopped(self) -> bool:
        worker = self._thread
        return worker is None or not worker.is_alive()

    def snapshot(self) -> WorkerSnapshot:
        with self._condition:
            return WorkerSnapshot(
                len(self._pending), self._pending_bytes + self._active_bytes, self._dropped
            )

    def diagnostics(self) -> dict[str, object]:
        with self._condition:
            return self._metrics.snapshot(
                now=self._monotonic(),
                queued=len(self._pending),
                retained_bytes=self._pending_bytes + self._active_bytes,
                dropped=self._dropped,
                pending_times=[work.t for work in self._pending.values()],
            )
