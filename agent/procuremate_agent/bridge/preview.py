"""Live preview via a background frame-grabber + single-JPEG snapshots.

Why not MJPEG (`multipart/x-mixed-replace`) into an `<img>`? It doesn't render in
headless Chromium and is finicky across browsers. A plain `image/jpeg` snapshot
renders everywhere. So a per-camera `FrameGrabber` holds ONE RTSP connection open
in the background, decodes the latest frame to JPEG, and stores it; the bridge's
`/snapshot` returns that latest frame instantly and the prod page polls it. The
credentialed URL and frames are never logged.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import unquote, urlsplit

from procuremate_agent.cameras.jpeg import encode_preview_jpeg
from procuremate_agent.cameras.rtsp_login import LoginCheck, LoginChecker, check_rtsp_login
from procuremate_agent.cameras.thumbnail import _default_capture_factory
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.bridge.preview")

#: Preview publication rate. The capture itself is drained continuously so an
#: RTSP decoder cannot accumulate old frames while the preview is open; only the
#: JPEG encode/publication step is capped.
DEFAULT_FPS = 8.0


class FrameGrabber:
    """Reads frames from one stream in a background thread, storing the latest JPEG.

    Best-effort: a failed open or read releases that capture and reconnects after
    a bounded delay, unless the camera definitively rejects the login. Stoppable
    via :meth:`stop`. Designed to be unit-tested by
    injecting ``capture_factory`` / ``encode_jpeg`` and bounding with
    ``max_frames`` / ``max_reconnect_attempts``.
    """

    def __init__(
        self,
        video_reference: str | Callable[[], str],
        on_frame: Callable[[bytes], None],
        *,
        capture_factory: Callable[[str], Any] = _default_capture_factory,
        encode_jpeg: Callable[[Any], bytes | None] = encode_preview_jpeg,
        fps: float = DEFAULT_FPS,
        sleep: Callable[[float], None] | None = None,
        clock: Callable[[], float] = time.monotonic,
        max_frames: int | None = None,
        max_reads: int | None = None,
        reconnect_delay_s: float = 1.0,
        max_reconnect_attempts: int | None = 30,
        check_login: LoginChecker | None = check_rtsp_login,
        on_unavailable: Callable[[], None] | None = None,
        on_exit: Callable[[], None] | None = None,
    ) -> None:
        self._ref = video_reference
        self._on_frame = on_frame
        self._capture_factory = capture_factory
        self._encode_jpeg = encode_jpeg
        self._fps = fps
        self._sleep = sleep
        self._clock = clock
        self._max_frames = max_frames
        self._max_reads = max_reads
        self._reconnect_delay_s = max(0.0, reconnect_delay_s)
        self._max_reconnect_attempts = max_reconnect_attempts
        self._check_login = check_login
        self._on_unavailable = on_unavailable
        self._on_exit = on_exit
        self._stop = threading.Event()

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> int:
        """Grab loop (blocking). Returns the number of frames stored. Used as the
        thread target; also called directly by tests."""
        interval = 1.0 / self._fps if self._fps and self._fps > 0 else 0.0
        count = 0
        reads = 0
        reconnects = 0
        last_published_at: float | None = None
        try:
            while not self._stop.is_set() and (
                self._max_frames is None or count < self._max_frames
            ):
                cap: Any | None = None
                reference: str | None = None
                try:
                    reference = self._ref() if callable(self._ref) else self._ref
                    cap = self._capture_factory(reference)
                    if cap.isOpened():
                        while not self._stop.is_set() and (
                            self._max_frames is None or count < self._max_frames
                        ):
                            ok, frame = cap.read()
                            if not ok or frame is None:
                                break
                            reads += 1
                            now = self._clock()
                            # Keep consuming the source at its native cadence so
                            # FFmpeg/OpenCV never serves an ever-growing queue of
                            # stale frames. Encoding is the expensive part, so
                            # cap only publication. Bounded tests publish every
                            # frame to keep their fixture semantics deterministic.
                            publish = (
                                interval == 0
                                or self._max_frames is not None
                                or last_published_at is None
                                or now - last_published_at >= interval
                            )
                            if publish:
                                jpeg = self._encode_jpeg(frame)
                                if jpeg:
                                    self._on_frame(jpeg)
                                    count += 1
                                    last_published_at = now
                            if self._max_reads is not None and reads >= self._max_reads:
                                return count
                    elif reconnects == 0:
                        logger.warning("preview: could not open stream; reconnecting")
                except Exception:  # noqa: BLE001 — native capture errors are transient
                    if reconnects == 0:
                        # Never include the exception: native backends may embed the
                        # credentialed stream URL in their message.
                        logger.warning("preview: capture failed; reconnecting")
                finally:
                    if cap is not None:
                        try:
                            cap.release()
                        except Exception:  # noqa: BLE001 — release is best-effort
                            pass

                if self._stop.is_set() or (
                    self._max_frames is not None and count >= self._max_frames
                ):
                    return count
                self._notify_unavailable()
                if (
                    self._max_reconnect_attempts is not None
                    and reconnects >= self._max_reconnect_attempts
                ):
                    return count
                if self._login_rejected(reference):
                    logger.warning("preview: camera rejected the login; stopped reconnecting")
                    return count
                if reconnects == 0:
                    logger.warning("preview: stream interrupted; reconnecting")
                reconnects += 1
                if not self._wait(self._reconnect_delay_s):
                    return count
            return count
        finally:
            if self._on_exit is not None:
                try:
                    self._on_exit()
                except Exception:  # noqa: BLE001 — cleanup cannot escape the thread
                    logger.warning("preview: exit cleanup failed")

    def _login_rejected(self, reference: str | None) -> bool:
        # Cloud providers mint a fresh URL on reconnect; an expired old token
        # must not stop that refresh. TLS streams cannot use the plain RTSP check.
        if self._check_login is None or reference is None or callable(self._ref):
            return False
        try:
            parts = urlsplit(reference)
            if parts.scheme != "rtsp" or not parts.hostname or parts.username is None:
                return False
            path = parts.path or "/"
            if parts.query:
                path += "?" + parts.query
            return (
                self._check_login(
                    parts.hostname,
                    parts.port or 554,
                    unquote(parts.username),
                    unquote(parts.password or ""),
                    path,
                )
                is LoginCheck.REJECTED
            )
        except Exception:  # noqa: BLE001 — no verdict; preserve transient recovery
            return False

    def _notify_unavailable(self) -> None:
        """Invalidate a stale preview without allowing callback failures out."""
        if self._on_unavailable is None:
            return
        try:
            self._on_unavailable()
        except Exception:  # noqa: BLE001 — preview cleanup is best-effort
            logger.warning("preview: unavailable cleanup failed")

    def _wait(self, seconds: float) -> bool:
        """Wait interruptibly; return false when stop was requested."""
        if seconds <= 0:
            return not self._stop.is_set()
        if self._sleep is not None:
            self._sleep(seconds)
            return not self._stop.is_set()
        return not self._stop.wait(seconds)

    def start(self) -> threading.Thread:
        thread = threading.Thread(target=self.run, name="preview-grabber", daemon=True)
        thread.start()
        return thread
