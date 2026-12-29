from __future__ import annotations

import pickle
import threading
import time
import weakref
from collections.abc import Callable

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.diagnostics import SILENT_LOSS_CAUSES, LossCounters
from procuremate_agent.inference.semantic_worker import SemanticTask, SemanticWorker


def encode(frame: np.ndarray) -> bytes:
    ok, jpeg = cv2.imencode(".jpg", frame)
    assert ok
    return jpeg.tobytes()


def clip_task(
    jpeg: bytes,
    process: Callable[[SemanticTask, bytes], None],
    current: Callable[[], bool] = lambda: True,
) -> SemanticTask:
    return SemanticTask(len(jpeg), lambda task: process(task, jpeg), current)


def test_clips_wait_in_order_without_exceeding_the_shared_byte_budget() -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    seen: list[int] = []

    def process(_task: SemanticTask, jpeg: bytes) -> None:
        decoded = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
        seen.append(int(decoded[0, 0, 0]))
        if len(seen) == 1:
            entered.set()
            assert release.wait(2)
        else:
            finished.set()

    frame = np.zeros((16, 16, 3), dtype=np.uint8)
    first = encode(frame)
    frame.fill(200)
    second = encode(frame)
    worker = SemanticWorker(max_bytes=len(first) + len(second), max_pending=2)
    try:
        assert worker.submit(clip_task(first, process))
        assert entered.wait(1)
        assert worker.submit(clip_task(second, process))
        frame.fill(10)
        assert not worker.submit(clip_task(encode(frame), process))
        snapshot = worker.snapshot()
        assert snapshot.retained_bytes == len(first) + len(second)
        assert snapshot.queued_events == 1
        assert snapshot.dropped_events == 1
        release.set()
        assert finished.wait(1)
        assert seen == [0, 200]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)
    assert worker.snapshot().retained_bytes == 0


def test_stop_and_target_changes_discard_stale_events_and_prevent_overlapping_workers() -> None:
    entered, release = threading.Event(), threading.Event()
    valid = True
    seen: list[bool] = []

    def process(task: SemanticTask, _jpeg: bytes) -> None:
        entered.set()
        assert release.wait(2)
        seen.append(task.is_current())

    worker = SemanticWorker()
    task = clip_task(encode(np.zeros((2, 2, 3), dtype=np.uint8)), process, lambda: valid)
    try:
        assert worker.submit(task)
        assert entered.wait(1)
        assert worker.submit(task)
        valid = False
        worker.discard_stale()
        assert worker.snapshot().queued_events == 0
        assert not worker.stop(timeout_s=0.01)
        assert not worker.resume()
        valid = True
        assert not worker.submit(task)
        release.set()
        assert worker.stop(timeout_s=2)
        assert seen == [False]
        assert worker.snapshot().retained_bytes == 0
        assert worker.resume()
        assert worker.stop(timeout_s=2, permanent=True)
        assert not worker.resume()
    finally:
        release.set()
        worker.stop(timeout_s=2, permanent=True)


def test_private_clips_cannot_serialize_and_failed_task_does_not_kill_worker() -> None:
    entered, finished = threading.Event(), threading.Event()

    def fail(task: SemanticTask, jpeg: bytes) -> None:
        assert repr(jpeg) not in repr(task)
        with pytest.raises(TypeError):
            pickle.dumps(task)
        entered.set()
        raise RuntimeError("private recognizer failure")

    worker = SemanticWorker()
    jpeg = encode(np.zeros((2, 2, 3), dtype=np.uint8))
    try:
        assert worker.submit(clip_task(jpeg, fail))
        assert entered.wait(1)
        assert worker.submit(clip_task(jpeg, lambda _task, _jpeg: finished.set()))
        assert finished.wait(1)
    finally:
        assert worker.stop(timeout_s=2)


def test_queued_encoded_clip_does_not_retain_the_decoded_full_frame() -> None:
    entered, release = threading.Event(), threading.Event()

    def process(_task: SemanticTask, _jpeg: bytes) -> None:
        entered.set()
        assert release.wait(2)

    worker = SemanticWorker()
    full_frame = np.zeros((1000, 1000, 3), dtype=np.uint8)
    reference = weakref.ref(full_frame)
    jpeg = encode(full_frame[:16, :16])
    task = clip_task(jpeg, process)
    try:
        assert worker.submit(task)
        assert entered.wait(1)
        del task, full_frame
        assert reference() is None
        assert worker.snapshot().retained_bytes == len(jpeg)
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def _totals(losses: LossCounters) -> dict[str, int]:
    return {cause: counts["total"] for cause, counts in losses.report().items() if counts["total"]}


def test_full_queue_and_reset_discards_are_counted_as_silent_losses() -> None:
    entered, release = threading.Event(), threading.Event()
    valid = True

    def process(_task: SemanticTask, _jpeg: bytes) -> None:
        entered.set()
        assert release.wait(2)

    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = SemanticWorker(max_pending=1, silent_losses=losses)
    jpeg = encode(np.zeros((2, 2, 3), dtype=np.uint8))
    try:
        assert worker.submit(clip_task(jpeg, process))
        assert entered.wait(1)
        assert worker.submit(clip_task(jpeg, process, lambda: valid))
        assert not worker.submit(clip_task(jpeg, process))
        assert _totals(losses) == {"queue_full": 1}
        valid = False  # readiness flip or target sync
        worker.discard_stale()
        assert _totals(losses) == {"queue_full": 1, "discarded_on_reset": 1}
        assert worker.submit(clip_task(jpeg, process))
        assert not worker.stop(timeout_s=0.01)
        assert _totals(losses) == {"queue_full": 1, "discarded_on_reset": 2}
    finally:
        release.set()
        assert worker.stop(timeout_s=2, permanent=True)
    # The clip that was already being read is not the queue's to count.
    assert _totals(losses) == {"queue_full": 1, "discarded_on_reset": 2}


def test_a_clip_that_went_stale_while_waiting_its_turn_is_counted_once() -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    current = True

    def hold(_task: SemanticTask, _jpeg: bytes) -> None:
        entered.set()
        assert release.wait(2)

    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = SemanticWorker(silent_losses=losses)
    jpeg = encode(np.zeros((2, 2, 3), dtype=np.uint8))
    try:
        assert worker.submit(clip_task(jpeg, hold))
        assert entered.wait(1)
        assert worker.submit(
            clip_task(jpeg, lambda *_args: pytest.fail("stale clip was read"), lambda: current)
        )
        assert worker.submit(clip_task(jpeg, lambda *_args: finished.set()))
        current = False  # no discard_stale(): the worker meets it at its turn
        release.set()
        assert finished.wait(1)
        assert _totals(losses) == {"discarded_on_reset": 1}
    finally:
        release.set()
        assert worker.stop(timeout_s=2, permanent=True)


def _eventually(condition: Callable[[], bool], timeout_s: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while not condition():
        if time.monotonic() > deadline:
            return False
        time.sleep(0.005)
    return True


def test_a_taken_clip_is_prepared_at_once_and_charged_only_what_it_keeps() -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    read: list[str] = []

    def hold(_task: SemanticTask) -> None:
        entered.set()
        assert release.wait(2)

    def clip(name: str) -> SemanticTask:
        def process(_task: SemanticTask) -> None:
            read.append(name)
            if name == "third":
                finished.set()

        return SemanticTask(100, process, lambda: True, prepare=lambda: 10)

    # Room for the clip being read and one full-resolution clip, never two.
    worker = SemanticWorker(max_bytes=200, max_pending=8)
    try:
        assert worker.submit(SemanticTask(50, hold, lambda: True))
        assert entered.wait(1)
        assert worker.submit(clip("second"))
        # It shrinks while the first read is still running, so the next one fits.
        assert _eventually(lambda: worker.snapshot().retained_bytes == 50 + 10)
        assert worker.submit(clip("third"))
        assert _eventually(lambda: worker.snapshot().retained_bytes == 50 + 10 + 10)
        assert worker.snapshot().queued_events == 2
        release.set()
        assert finished.wait(2)
    finally:
        release.set()
        assert worker.stop(timeout_s=2, permanent=True)
    assert read == ["second", "third"]
    assert worker.snapshot().retained_bytes == 0


def test_the_oldest_clip_is_read_first_even_while_it_is_still_being_prepared() -> None:
    preparing, release_prepare = threading.Event(), threading.Event()
    read: list[str] = []
    finished = threading.Event()

    def slow_prepare() -> int:
        preparing.set()
        assert release_prepare.wait(2)
        return 5

    def process(name: str) -> Callable[[SemanticTask], None]:
        def run(_task: SemanticTask) -> None:
            read.append(name)
            if name == "second":
                finished.set()

        return run

    worker = SemanticWorker()
    try:
        assert worker.submit(
            SemanticTask(100, process("first"), lambda: True, prepare=slow_prepare)
        )
        assert preparing.wait(1)
        assert worker.submit(SemanticTask(100, process("second"), lambda: True))
        threading.Event().wait(0.05)
        assert read == []  # the second is ready, but never overtakes the first
        release_prepare.set()
        assert finished.wait(2)
        assert read == ["first", "second"]
    finally:
        release_prepare.set()
        assert worker.stop(timeout_s=2, permanent=True)


def test_a_failed_preparation_still_reaches_its_read_step_and_keeps_its_charge() -> None:
    finished = threading.Event()
    seen: list[int] = []
    worker = SemanticWorker()

    def broken() -> int:
        raise RuntimeError("private encoder failure")

    def process(_task: SemanticTask) -> None:
        seen.append(worker.snapshot().retained_bytes)
        finished.set()

    try:
        assert worker.submit(SemanticTask(123, process, lambda: True, prepare=broken))
        assert finished.wait(2)
        # The read step asks about the reach; until then its bytes stay charged.
        assert seen == [123]
    finally:
        assert worker.stop(timeout_s=2, permanent=True)


def test_a_clip_gone_stale_before_its_preparation_is_neither_prepared_nor_read() -> None:
    preparing, release_prepare = threading.Event(), threading.Event()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    touched: list[str] = []
    current = True

    def slow_prepare() -> int:
        preparing.set()
        assert release_prepare.wait(2)
        return 1

    def stale_prepare() -> int:
        touched.append("prepared")
        return 1

    worker = SemanticWorker(silent_losses=losses)
    try:
        assert worker.submit(
            SemanticTask(1, lambda _task: None, lambda: True, prepare=slow_prepare)
        )
        assert preparing.wait(1)  # the encoder is busy with the first clip
        assert worker.submit(
            SemanticTask(
                1, lambda _task: touched.append("read"), lambda: current, prepare=stale_prepare
            )
        )
        current = False  # its camera changed before the encoder reached it
        release_prepare.set()
        assert _eventually(lambda: _totals(losses) == {"discarded_on_reset": 1})
        assert _eventually(lambda: worker.snapshot().retained_bytes == 0)
    finally:
        release_prepare.set()
        assert worker.stop(timeout_s=2, permanent=True)
    assert touched == []
    assert _totals(losses) == {"discarded_on_reset": 1}


def test_stop_while_a_clip_is_prepared_releases_its_bytes_once() -> None:
    preparing, release_prepare = threading.Event(), threading.Event()
    losses = LossCounters(SILENT_LOSS_CAUSES)

    def slow_prepare() -> int:
        preparing.set()
        assert release_prepare.wait(2)
        return 5

    read: list[int] = []
    worker = SemanticWorker(silent_losses=losses)
    try:
        assert worker.submit(
            SemanticTask(100, lambda _t: read.append(1), lambda: True, prepare=slow_prepare)
        )
        assert preparing.wait(1)
        assert not worker.stop(timeout_s=0.01)
        assert worker.snapshot().retained_bytes == 0
        assert not worker.resume()  # the encoder still owns its work
        release_prepare.set()
        assert worker.stop(timeout_s=2)
        assert worker.snapshot().retained_bytes == 0
        assert _totals(losses) == {"discarded_on_reset": 1}
        assert worker.resume()
    finally:
        release_prepare.set()
        assert worker.stop(timeout_s=2, permanent=True)
    assert read == []  # stopped before its turn, never read


@pytest.mark.parametrize("clip_bytes", [0, -1])
def test_empty_or_invalid_payload_size_is_refused(clip_bytes: int) -> None:
    worker = SemanticWorker()
    assert not worker.submit(
        SemanticTask(clip_bytes, lambda _task: pytest.fail("ran"), lambda: True)
    )
    assert worker.snapshot().retained_bytes == 0
    assert worker.stop(permanent=True)


@pytest.mark.parametrize("readers", [1, 2])
def test_distinct_camera_lanes_run_concurrently_only_with_two_readers(readers):
    entered = [threading.Event(), threading.Event()]
    release = threading.Event()
    worker = SemanticWorker(readers=readers)

    def process(index):
        def run(task):
            entered[index].set()
            assert release.wait(3)

        return run

    try:
        assert worker.submit(SemanticTask(1, process(0), lambda: True, lane="a"))
        assert entered[0].wait(1)
        assert worker.submit(SemanticTask(1, process(1), lambda: True, lane="b"))
        assert entered[1].wait(0.2) is (readers == 2)
        assert worker.diagnostics()["active"] == readers
        release.set()
        assert entered[1].wait(1)
    finally:
        release.set()
        assert worker.stop(timeout_s=2)
    assert worker.is_stopped()
    assert worker.diagnostics()["active"] == 0


def test_unprepared_head_blocks_only_its_lane_and_same_lane_stays_fifo():
    preparing, release, other_done, all_done = [threading.Event() for _ in range(4)]
    seen = []
    worker = SemanticWorker()

    def prepare():
        preparing.set()
        assert release.wait(3)
        return 1

    def process(name):
        def run(task):
            seen.append(name)
            if name == "b":
                other_done.set()
            if name == "a2":
                all_done.set()

        return run

    try:
        assert worker.submit(
            SemanticTask(1, process("a1"), lambda: True, prepare=prepare, lane="a")
        )
        assert preparing.wait(1)
        assert worker.submit(SemanticTask(1, process("a2"), lambda: True, lane="a"))
        assert worker.submit(SemanticTask(1, process("b"), lambda: True, lane="b"))
        assert other_done.wait(1)
        assert seen == ["b"]
        release.set()
        assert all_done.wait(1)
        assert seen == ["b", "a1", "a2"]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_default_allows_sixteen_waiting_reaches_but_at_most_twelve_from_one_camera():
    started, release = threading.Semaphore(0), threading.Event()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = SemanticWorker(silent_losses=losses)

    def hold(task):
        started.release()
        assert release.wait(3)

    stalled = SemanticTask(1, hold, lambda: True, lane="a")
    other = SemanticTask(1, hold, lambda: True, lane="b")
    try:
        assert worker.submit(stalled)
        assert started.acquire(timeout=1)
        for _ in range(12):
            assert worker.submit(stalled)
        # A camera whose read hangs cannot take the last waiting places.
        assert not worker.submit(stalled)
        assert worker.submit(other)
        assert started.acquire(timeout=1)
        for _ in range(4):
            assert worker.submit(other)
        assert not worker.submit(other)
        assert worker.snapshot().queued_events == 16
        assert worker.snapshot().dropped_events == 2
        assert _totals(losses) == {"queue_full": 2}
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


def test_a_lane_cap_above_the_queue_size_is_clamped_and_must_be_positive():
    worker = SemanticWorker(max_pending=2, max_pending_per_lane=12)
    release = threading.Event()
    entered = threading.Event()

    def hold(task):
        entered.set()
        assert release.wait(3)

    try:
        assert worker.submit(SemanticTask(1, hold, lambda: True, lane="a"))
        assert entered.wait(1)
        assert worker.submit(SemanticTask(1, hold, lambda: True, lane="a"))
        assert worker.submit(SemanticTask(1, hold, lambda: True, lane="a"))
        assert not worker.submit(SemanticTask(1, hold, lambda: True, lane="a"))
    finally:
        release.set()
        assert worker.stop(timeout_s=2)
    with pytest.raises(ValueError):
        SemanticWorker(max_pending_per_lane=0)


def test_stop_joins_every_lane_and_stale_pending_is_counted_once():
    entered = [threading.Event(), threading.Event()]
    release = threading.Event()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    worker = SemanticWorker(silent_losses=losses)
    valid = [True]

    def process(index):
        def run(task):
            entered[index].set()
            assert release.wait(3)

        return run

    try:
        for i, lane in enumerate(["a", "b"]):
            assert worker.submit(SemanticTask(1, process(i), lambda: True, lane=lane))
        assert all(event.wait(1) for event in entered)
        assert worker.submit(SemanticTask(1, lambda _: None, lambda: valid[0], lane="a"))
        valid[0] = False
        worker.discard_stale()
        worker.discard_stale()
        assert _totals(losses) == {"discarded_on_reset": 1}
        assert not worker.stop(timeout_s=0.01)
        assert not worker.resume()
        release.set()
        assert worker.stop(timeout_s=2)
        assert _totals(losses) == {"discarded_on_reset": 1}
        assert worker.resume()
        for event in entered:
            event.clear()
        for i, lane in enumerate(["a", "b"]):
            assert worker.submit(SemanticTask(1, process(i), lambda: True, lane=lane))
        assert all(event.wait(1) for event in entered)
    finally:
        release.set()
        assert worker.stop(timeout_s=2, permanent=True)


@pytest.mark.parametrize("readers", [0, -1, 1.5, True])
def test_reader_count_must_be_a_positive_integer(readers):
    with pytest.raises(ValueError):
        SemanticWorker(readers=readers)
