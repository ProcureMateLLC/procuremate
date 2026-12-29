"""Credential-safe OpenCV capture factory shared by preview and event monitoring."""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import Any, cast

NATIVE_READ_TIMEOUT_MSEC = 5_000


def _disable_native_capture_logging() -> None:
    """Keep native OpenCV/FFmpeg diagnostics from printing credentialed URLs.

    Python log filters cannot intercept C/C++ writes to stderr. These variables
    must therefore be set before OpenCV first initializes its video backend.
    """
    os.environ["OPENCV_FFMPEG_LOGLEVEL"] = "-8"  # AV_LOG_QUIET
    # OpenCV's accepted quiet level is SILENT ("OFF" is ignored and falls back
    # to WARNING, which can include the full credentialed RTSP URL).
    os.environ["OPENCV_LOG_LEVEL"] = "SILENT"
    os.environ["OPENCV_FFMPEG_DEBUG"] = "0"
    os.environ["OPENCV_VIDEOIO_DEBUG"] = "0"


_disable_native_capture_logging()


def _default_capture_factory(video_reference: str) -> Any:
    from procuremate_agent.cameras.capture_process import CaptureProcess

    return CaptureProcess(video_reference)


def _load_native_capture_backend() -> Any:
    # Re-assert immediately before import as defense against a host process that
    # changed these environment variables after importing the agent package.
    _disable_native_capture_logging()
    import cv2

    # The environment variable is consumed only during OpenCV initialization.
    # Also force the already-loaded module silent for long-running processes.
    set_log_level = cast(Callable[[int], None] | None, getattr(cv2, "setLogLevel", None))
    if set_log_level is not None:
        set_log_level(0)
    return cv2


def _native_capture_factory(video_reference: str) -> Any:
    cv2 = _load_native_capture_backend()

    # Bound the connect + per-frame waits so an unreachable camera can't hang the
    # agent. Both are open-only parameters: set() before open() is ignored.
    cap = cv2.VideoCapture()
    # Live setup must prefer the newest frame over a deep RTSP queue. The FFmpeg
    # backend ignores this property; capture_worker.FreshFrameSource drains the
    # stream continuously for every consumer to prevent a growing backlog.
    buffer_size_prop = getattr(cv2, "CAP_PROP_BUFFERSIZE", None)
    # RTSP must use the FFmpeg backend directly. Letting VideoCapture auto-probe
    # fall through to CAP_IMAGES makes native OpenCV print the full URL (including
    # credentials) when FFmpeg rejects one of the candidate paths.
    cap.open(
        video_reference,
        cv2.CAP_FFMPEG,
        [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC,
            10_000,
            cv2.CAP_PROP_READ_TIMEOUT_MSEC,
            NATIVE_READ_TIMEOUT_MSEC,
            # Frame-threaded decoding queues future frames even with a drain.
            cv2.CAP_PROP_N_THREADS,
            1,
        ],
    )
    if isinstance(buffer_size_prop, int):
        cap.set(buffer_size_prop, 1)
    return cap
