"""The private decoder must serve current video, never a growing backlog.

OpenCV's FFmpeg backend returns frames in arrival order and ignores
CAP_PROP_BUFFERSIZE, so one decode per request from a slower consumer reads
ever-older video. On the owner's Mac on 2026-09-25 the event monitor kept decoding
~107 buffered frames and reported the camera live for ~31 s after Wi-Fi was
turned off. These fixtures model a network stream with synthetic pixels only.
"""

from __future__ import annotations

import sys
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest
from numpy.typing import NDArray

from procuremate_agent.cameras import capture_worker
from procuremate_agent.cameras.capture_process import CaptureProcess

# A network-like source: frames are produced at a fixed rate and queue up until
# read, exactly like the socket and decoder buffers behind a real RTSP stream.
# Each frame carries its own sequence number in its three pixel bytes.
SOURCE = """
import sys, time
import numpy as np
from procuremate_agent.cameras import thumbnail

FPS = 100.0
STOP_AFTER = {stop_after}

class QueuedLiveSource:
    def __init__(self):
        self.t0 = time.monotonic()
        self.next_index = 0
        self.current = None

    def _produced(self):
        produced = int((time.monotonic() - self.t0) * FPS)
        return produced if STOP_AFTER is None else min(produced, STOP_AFTER)

    def isOpened(self):
        return True

    def grab(self):
        while self._produced() <= self.next_index:
            if STOP_AFTER is not None and self.next_index >= STOP_AFTER:
                time.sleep(0.05)  # a quiet stream times out rather than returning at once
                return False
            time.sleep(0.002)
        self.current = self.next_index
        self.next_index += 1
        return True

    def retrieve(self):
        index = self.current
        return True, np.array([[[index & 255, (index >> 8) & 255, (index >> 16) & 255]]], np.uint8)

    def read(self):
        return self.retrieve() if self.grab() else (False, None)

    def release(self):
        pass

thumbnail._native_capture_factory = lambda _reference: QueuedLiveSource()
from procuremate_agent.cameras.capture_worker import main
sys.exit(main())
"""


def _index(frame: NDArray[np.uint8]) -> int:
    pixel = frame[0, 0]
    return int(pixel[0]) | int(pixel[1]) << 8 | int(pixel[2]) << 16


def _source(stop_after: int | None) -> CaptureProcess:
    return CaptureProcess(
        "synthetic", command=[sys.executable, "-c", SOURCE.format(stop_after=stop_after)]
    )


def test_a_slow_consumer_receives_current_frames_not_a_backlog() -> None:
    capture = _source(stop_after=None)
    try:
        indices: list[int] = []
        for _ in range(20):  # ~20 reads/s against a 100 frames/s source
            ok, frame = capture.read()
            assert ok
            indices.append(_index(frame))
            time.sleep(0.05)
        # Draining keeps pace with the source (~5 frames per read). One decode
        # per request advances a single frame per read and falls ever further
        # behind the camera.
        assert indices[-1] - indices[0] >= 60, indices
    finally:
        capture.release()


class _TimedGrab:
    """Native grab may return true with the old pixels after its read timeout."""

    def __init__(self, elapsed: float) -> None:
        self.elapsed = elapsed
        self.now = 100.0
        self.allowed = threading.Event()
        self.grabs = 0
        self.retrieved = 0
        self.pixels = np.zeros((2, 2, 3), dtype=np.uint8)

    def monotonic(self) -> float:
        return self.now

    def grab(self) -> bool:
        self.grabs += 1
        if self.grabs > 1:
            return False
        if not self.allowed.wait(2.0):
            return False
        self.now += self.elapsed
        return True

    def retrieve(self) -> tuple[bool, NDArray[np.uint8]]:
        self.retrieved += 1
        return True, self.pixels


def _timed_read(
    monkeypatch: pytest.MonkeyPatch, elapsed: float
) -> tuple[_TimedGrab, bool, NDArray[np.uint8] | None]:
    capture = _TimedGrab(elapsed)
    # Replace only this module's clock, not threading's or the test runner's.
    monkeypatch.setattr(capture_worker, "time", SimpleNamespace(monotonic=capture.monotonic))
    source = capture_worker.FreshFrameSource(capture)
    with source._condition:
        # Register the request before the drain can publish its answer. The
        # condition's reentrant wait releases the lock for the real drain thread.
        capture.allowed.set()
        ok, frame = source.read(timeout=20.0)
    return capture, ok, frame


@pytest.mark.parametrize("elapsed", [5.0, 5.01, 12.0])
def test_successful_native_grab_at_or_after_timeout_never_publishes_old_pixels(
    monkeypatch: pytest.MonkeyPatch, elapsed: float
) -> None:
    capture, ok, frame = _timed_read(monkeypatch, elapsed)
    assert (ok, frame) == (False, None)
    assert capture.retrieved == 0
    assert capture.grabs == 1  # retire this stream; do not retry the same stale read


@pytest.mark.parametrize("elapsed", [0.0, 4.999])
def test_frame_inside_native_deadline_is_not_rejected_for_being_visually_static(
    monkeypatch: pytest.MonkeyPatch, elapsed: float
) -> None:
    capture, ok, frame = _timed_read(monkeypatch, elapsed)
    assert ok
    assert frame is capture.pixels
    assert capture.retrieved == 1


def test_reads_stop_promptly_when_the_source_stops_instead_of_replaying_buffered_video() -> None:
    capture = _source(stop_after=30)  # the camera sends 0.3 s of video, then nothing
    try:
        started = time.monotonic()
        last_success = None
        while time.monotonic() - started < 2.5:
            ok, _frame = capture.read()
            if not ok:
                break
            last_success = time.monotonic() - started
            time.sleep(0.05)
        # With a drain the reader has consumed the stream as it arrived and
        # fails soon after it ends. Replaying one frame per request would keep
        # "succeeding" for ~1.5 s after the source went quiet.
        assert last_success is not None and last_success < 0.8, last_success
    finally:
        capture.release()
