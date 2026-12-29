"""Safe setup failure categories shared by ONVIF and RTSP frame checks."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from procuremate_agent.cameras.capture_process import CaptureCleanupPending, CaptureTimeout
from procuremate_agent.inference.frame_health import is_usable_frame


class ProbedCapture:
    def __init__(self, capture: Any, report: Callable[[str], None]) -> None:
        self._capture = capture
        self._report = report

    def isOpened(self) -> bool:  # noqa: N802
        opened = bool(self._capture.isOpened())
        if not opened:
            self._report("stream_not_open")
        return opened

    def read(self) -> tuple[bool, Any]:
        try:
            ok, frame = self._capture.read()
        except CaptureCleanupPending:
            self._report("capture_cleanup_pending")
            raise
        except CaptureTimeout:
            self._report("stream_timeout")
            raise
        if not ok or frame is None:
            self._report("stream_no_frames")
            return False, None
        if not is_usable_frame(frame):
            self._report("stream_blank")
            return False, None
        return True, frame

    def release(self) -> None:
        self._capture.release()


def diagnostic_factory(
    factory: Callable[[str], Any], report: Callable[[str], None]
) -> Callable[[str], Any]:
    def create(reference: str) -> ProbedCapture:
        try:
            return ProbedCapture(factory(reference), report)
        except CaptureCleanupPending:
            report("capture_cleanup_pending")
            raise
        except CaptureTimeout:
            report("stream_timeout")
            raise

    return create
