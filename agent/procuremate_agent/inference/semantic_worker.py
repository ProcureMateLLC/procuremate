"""Bounded completed reaches, so product inference cannot stall hand tracking."""

from __future__ import annotations

import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import NoReturn

from procuremate_agent.inference.diagnostics import SILENT_LOSS_CAUSES, LossCounters, QueueMetrics
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.semantic_worker")


@dataclass(frozen=True)
class SemanticTask:
    clip_bytes: int
    process: Callable[[SemanticTask], None] = field(repr=False)
    is_current: Callable[[], bool] = field(repr=False)
    queued_at: float = 0.0
    #: Run once, as soon as the task is taken and before it waits its turn, on
    #: the worker's own encoder thread: shrinks what the task holds (the clip as
    #: it will be sent, instead of the full-resolution frames it was cut from)
    #: and returns the bytes it retains afterwards.
    prepare: Callable[[], int] | None = field(default=None, repr=False)
    lane: str = ""

    def __reduce__(self) -> NoReturn:
        raise TypeError("semantic camera tasks must remain in memory")


@dataclass(frozen=True)
class SemanticQueueSnapshot:
    queued_events: int
    retained_bytes: int
    dropped_events: int


@dataclass(eq=False)
class _Queued:
    """One taken task and the bytes charged for it. Change only under the condition."""

    task: SemanticTask
    size: int
    prepared: bool
    preparing: bool = False
    removed: bool = False


class SemanticWorker:
    """Per-camera FIFO whose active and waiting JPEG clips share one byte budget.

    A task is charged what it holds: its full-resolution frames until its
    ``prepare`` has run, then only what it retains. Preparing runs on a second
    thread so a clip waiting behind a slow cloud read shrinks at once instead
    of holding its frames for the whole wait. Reads stay in order per camera:
    each reader takes the oldest prepared task in an idle lane. An unprepared
    head blocks its lane only. The default empty lane preserves global FIFO.
    One lane may hold at most ``max_pending_per_lane`` of the waiting places, so
    a camera whose reads stall always leaves room for another camera's reaches.
    """

    def __init__(
        self,
        *,
        max_bytes: int = 64 * 1024 * 1024,
        max_pending: int = 16,
        max_pending_per_lane: int = 12,
        readers: int = 2,
        monotonic: Callable[[], float] = time.monotonic,
        silent_losses: LossCounters | None = None,
    ) -> None:
        if max_bytes <= 0 or max_pending <= 0 or max_pending_per_lane <= 0:
            raise ValueError("semantic queue limits must be positive")
        if type(readers) is not int or readers <= 0:
            raise ValueError("semantic reader count must be a positive integer")
        self._reader_count = readers
        self._max_bytes, self._max_pending = max_bytes, max_pending
        self._max_pending_per_lane = min(max_pending_per_lane, max_pending)
        self._monotonic = monotonic
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        self._metrics = QueueMetrics()
        self._condition = threading.Condition()
        self._pending: deque[_Queued] = deque()
        self._retained_bytes = 0
        self._dropped = 0
        self._cancelled = threading.Event()
        self._closed = False
        self._readers: list[threading.Thread] = []
        self._active: dict[str, tuple[float, float]] = {}
        self._encoder: threading.Thread | None = None

    def _remove(self, queued: _Queued) -> None:
        queued.removed = True
        self._retained_bytes -= queued.size

    def _discard_stale(self) -> None:
        current: deque[_Queued] = deque()
        for queued in self._pending:
            if queued.task.is_current():
                current.append(queued)
            else:
                self._remove(queued)
        self._silent_losses.add("discarded_on_reset", len(self._pending) - len(current))
        if len(current) != len(self._pending):
            # The reader may be waiting on a task that just left the head.
            self._condition.notify_all()
        self._pending = current

    def discard_stale(self) -> None:
        with self._condition:
            self._discard_stale()

    def submit(self, task: SemanticTask) -> bool:
        with self._condition:
            self._discard_stale()
            if self._closed or self._cancelled.is_set() or not task.is_current():
                return False
            if (
                task.clip_bytes <= 0
                or self._retained_bytes + task.clip_bytes > self._max_bytes
                or len(self._pending) >= self._max_pending
                or self._waiting_in(task.lane) >= self._max_pending_per_lane
            ):
                self._dropped += 1
                self._silent_losses.add("queue_full")
                self._metrics.last_drop_at = self._monotonic()
                return False
            cancelled = self._cancelled
            current = task.is_current
            # The process closure retains immutable JPEG bytes, never raw frame views.
            owned = replace(
                task,
                is_current=lambda: not cancelled.is_set() and current(),
                queued_at=self._monotonic(),
            )
            self._pending.append(_Queued(owned, owned.clip_bytes, prepared=owned.prepare is None))
            self._retained_bytes += owned.clip_bytes
            self._readers = [thread for thread in self._readers if thread.is_alive()]
            while len(self._readers) < self._reader_count:
                reader = threading.Thread(
                    target=self._run,
                    name=f"camera-product-recognition-{len(self._readers) + 1}",
                    daemon=True,
                )
                self._readers.append(reader)
                reader.start()
            if owned.prepare is not None and (
                self._encoder is None or not self._encoder.is_alive()
            ):
                self._encoder = threading.Thread(
                    target=self._prepare_all, name="camera-clip-encoder", daemon=True
                )
                self._encoder.start()
            self._condition.notify_all()
            return True

    def _waiting_in(self, lane: str) -> int:
        """Caller holds the condition. A lane's read in progress is not waiting."""
        return sum(1 for queued in self._pending if queued.task.lane == lane)

    def _next_unprepared(self) -> _Queued | None:
        return next(
            (queued for queued in self._pending if not queued.prepared and not queued.preparing),
            None,
        )

    def _prepare_all(self) -> None:
        """Shrink each taken task as soon as it arrives, oldest first."""
        while True:
            with self._condition:
                while (queued := self._next_unprepared()) is None and not self._cancelled.is_set():
                    self._condition.wait()
                if queued is None:
                    return
                queued.preparing = True
                task = queued.task
            size: int | None = None
            try:
                # A stale task is discarded at its turn; never spend work on it.
                if task.prepare is not None and task.is_current():
                    size = task.prepare()
            except Exception as error:
                # Its process step reports the reach; the bytes stay charged.
                logger.warning("cloud clip preparation failed (%s)", type(error).__name__)
            finally:
                del task
                with self._condition:
                    queued.preparing = False
                    queued.prepared = True
                    if size is not None and size > 0 and not queued.removed:
                        self._retained_bytes += size - queued.size
                        queued.size = size
                    self._condition.notify_all()

    def _next_ready(self) -> _Queued | None:
        """Caller holds the condition. Never overtake a lane's unprepared head."""
        blocked = set(self._active)
        for queued in self._pending:
            lane = queued.task.lane
            if lane not in blocked:
                if queued.prepared:
                    return queued
                blocked.add(lane)
        return None

    def _update_active_metrics(self) -> None:
        if self._active:
            oldest = min(self._active.values(), key=lambda times: times[1])
            self._metrics.active_since, self._metrics.active_work_at = oldest
        else:
            self._metrics.active_since = self._metrics.active_work_at = None

    def _run(self) -> None:
        while True:
            with self._condition:
                while (queued := self._next_ready()) is None and not self._cancelled.is_set():
                    self._condition.wait()
                if self._cancelled.is_set() or queued is None:
                    return
                self._pending.remove(queued)
                task = queued.task
                self._active[task.lane] = (self._monotonic(), task.queued_at)
                self._update_active_metrics()
            completed = failed = False
            try:
                if task.is_current():
                    task.process(task)
                    completed = True
                else:
                    self._silent_losses.add("discarded_on_reset")
            except Exception as error:
                failed = True
                logger.warning("cloud clip recognition failed (%s)", type(error).__name__)
            finally:
                del task
                with self._condition:
                    self._remove(queued)
                    self._metrics.completed += int(completed)
                    self._metrics.failed += int(failed)
                    del self._active[queued.task.lane]
                    self._update_active_metrics()
                    self._condition.notify_all()
                del queued

    def _threads(self) -> list[threading.Thread]:
        return self._readers + ([self._encoder] if self._encoder is not None else [])

    def resume(self) -> bool:
        with self._condition:
            if self._closed:
                return False
            if self._cancelled.is_set():
                if any(thread.is_alive() for thread in self._threads()):
                    return False
                self._cancelled = threading.Event()
            return True

    def stop(self, *, timeout_s: float = 6.0, permanent: bool = False) -> bool:
        deadline = time.monotonic() + max(0, timeout_s)
        if not self._condition.acquire(timeout=max(0, deadline - time.monotonic())):
            return False
        try:
            self._closed = self._closed or permanent
            self._cancelled.set()
            for queued in self._pending:
                self._remove(queued)
            self._silent_losses.add("discarded_on_reset", len(self._pending))
            self._pending.clear()
            workers = self._threads()
            self._condition.notify_all()
        finally:
            self._condition.release()
        for worker in workers:
            worker.join(timeout=max(0, deadline - time.monotonic()))
        return not any(worker.is_alive() for worker in workers)

    def is_stopped(self) -> bool:
        return not any(thread.is_alive() for thread in self._threads())

    def snapshot(self) -> SemanticQueueSnapshot:
        with self._condition:
            return SemanticQueueSnapshot(len(self._pending), self._retained_bytes, self._dropped)

    def diagnostics(self) -> dict[str, object]:
        with self._condition:
            return self._metrics.snapshot(
                now=self._monotonic(),
                queued=len(self._pending),
                retained_bytes=self._retained_bytes,
                dropped=self._dropped,
                pending_times=[queued.task.queued_at for queued in self._pending],
                active=len(self._active),
            )
