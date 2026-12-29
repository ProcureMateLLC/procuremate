"""Persistent local RTSP monitors: stream health, liveness, and the in-memory look-back.

One reconnecting reader per connected camera. A monitor proves a camera is live
(the on-frame callback is the only liveness signal the cloud ever gets), raises
loudly when a stream is dead or decoding blank (PM-459), and feeds every usable
full frame into the camera's :class:`RollingFrameBuffer` (PM-446) — the window
the on-device reach pipeline reads back into.

This module only feeds frames into the look-back; it never crops or emits
anything itself. Cloud-assisted recognition reads clips of a reach from the
buffer downstream (``inference/clip.py``). The monitoring box is
still synced and required — it is the administrator's statement of what may
be watched.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from procuremate_agent.cameras.capture_process import (
    CaptureCleanupPending,
    CaptureTimeout,
    capture_cleanup_complete,
)
from procuremate_agent.cameras.login_refusals import load_login_refusals, save_login_refusals
from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected
from procuremate_agent.cameras.thumbnail import _default_capture_factory
from procuremate_agent.inference.frame_health import is_usable_frame
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.rolling_buffer import RollingBufferStats, RollingFrameBuffer
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.event_monitor")
_WORKER_JOIN_DEADLINE_S = 6.0

# How many consecutive blank frames mean the decoder has given up rather than
# dropped one (PM-459). At the default 0.2s frame interval this is ~5 seconds
# of solid nothing — long enough that an ordinary corrupt frame or a keyframe
# gap cannot trip it, short enough that an operator is not left staring at a
# camera the product calls healthy.
BLANK_FRAME_FAULT_STREAK = 25

# How long a worker may go without ANY progress before the manager treats it as
# wedged in a blocking call and replaces it (PM-474). A camera that goes to
# sleep can leave the accepted connection open and silent; if the backend's
# read timeout does not fire (it is an optional capture property, not a
# guarantee), the worker blocks in read() forever — alive from the outside,
# dead in fact, and nothing else would ever restart it. The longest LEGITIMATE
# quiet stretch is the capped 30s reconnect backoff plus a 10s open timeout,
# so two minutes is 3× that margin while still recovering within the same
# shift, not the next one.
STALL_REAP_AFTER_S = 120.0

# A camera that definitively rejected its saved login is not retried at the
# reconnect cadence: on 2026-09-25 that cadence (~464 attempts in 8 minutes)
# kept a Tapo C110 locked against its correct login until it was power-cycled
# (PM-573). Updating the camera login wakes the worker at once.
LOGIN_REJECTED_RETRY_S = 600.0


FRAME_INTERVAL_S = 0.2


class _FramePacer:
    """Subtract read/encode time from each period; never rush missed frames."""

    def __init__(
        self,
        period_s: float,
        *,
        monotonic: Callable[[], float],
        sleep: Callable[[float], None],
    ) -> None:
        self._period_s = period_s
        self._monotonic = monotonic
        self._sleep = sleep
        self._due = monotonic() + period_s

    def wait(self) -> None:
        if self._period_s <= 0:
            return
        now = self._monotonic()
        if self._due > now:
            self._sleep(self._due - now)
            # If scheduling itself overslept, restart at the actual wake time.
            self._due = max(self._due, self._monotonic()) + self._period_s
        else:
            self._due = now + self._period_s


class StreamUnavailable(RuntimeError):
    """A monitoring session could not be started for this camera.

    Distinct from "the session ran and saw nothing", which is the healthy quiet
    shelf. Carrying a reason lets ``run_forever`` say *why* a camera is dark.
    """


@dataclass(frozen=True)
class MonitorTarget:
    camera_id: str
    monitoring_box: NormalizedBox | None
    # Capture-time tenant context. The cloud result route verifies this room
    # again before the database gate can act on anything.
    room_id: str | None = None
    # Opaque room + monitoring-area revision from the cloud. Equality is
    # load-bearing: a changed revision stops the old monitor generation before
    # it can produce another fact under an obsolete admin-selected area.
    config_revision: str | None = None
    # Separate from config_revision: the catalog snapshot identity carried
    # with this target. A catalog change must not inherit old observations.
    catalog_version: str | None = None
    # A server resume starts a new capture generation even if room/area match.
    monitoring_resumed_at: str | None = None


@dataclass(frozen=True)
class CaptureHealthSnapshot:
    active_camera_ids: list[str]
    failed_camera_ids: list[str]
    camera_resume_markers: dict[str, str]
    login_rejected_camera_ids: list[str]


@dataclass(frozen=True)
class LiveCameraFrame:
    state: Literal["live", "starting", "offline", "unavailable"]
    jpeg: bytes | None = field(default=None, repr=False)
    captured_at: float | None = None


class CameraEventMonitor:
    """One reconnecting local stream reader for a connected camera."""

    def __init__(
        self,
        target: MonitorTarget,
        *,
        resolve_stream: Callable[[], Any | None],
        capture_factory: Callable[[str], Any] = _default_capture_factory,
        stop_event: threading.Event,
        on_frame: Callable[[str], None] | None = None,
        on_capture_failure: Callable[[str], None] | None = None,
        sleep: Callable[[float], None] = time.sleep,
        frame_interval_s: float = FRAME_INTERVAL_S,
        frame_buffer: RollingFrameBuffer | None = None,
        on_video_frame: (
            Callable[[MonitorTarget, Any, RollingFrameBuffer, float], None] | None
        ) = None,
        monotonic: Callable[[], float] = time.monotonic,
        on_login_rejected: Callable[[str], bool] | None = None,
        login_retry_in: Callable[[], float] | None = None,
    ) -> None:
        self._target = target
        self._resolve_stream = resolve_stream
        self._capture_factory = capture_factory
        self._stop_event = stop_event
        self._on_frame = on_frame or (lambda _camera_id: None)
        # Fired when a capture session could not start or died without a
        # frame. Until #614 that fact lived only in the log, so the status
        # window kept calling a camera "Connected" through ten hours of it.
        self._on_capture_failure = on_capture_failure or (lambda _camera_id: None)
        # A refused login is remembered by the manager, outside this worker:
        # restarts must not re-send it (PM-573).
        self._on_login_rejected = on_login_rejected
        self._login_retry_in = login_retry_in or (lambda: 0.0)
        self._sleep = sleep
        self._frame_interval_s = frame_interval_s
        self._frame_buffer = frame_buffer
        self._on_video_frame = on_video_frame
        self._monotonic = monotonic
        # Stamped by the worker at every point it provably has control (loop
        # iterations, failures, backoff). A stamp that stops moving while the
        # thread is alive means the worker is wedged inside a blocking call —
        # the failure mode where a slept camera leaves its accepted connection
        # open and the backend read timeout never fires (PM-474).
        self._last_progress_at: float = monotonic()
        # The session's live capture, held so the manager can force a wedged
        # read to return from outside the worker thread.
        self._active_capture: Any | None = None
        self._retry_count = 0
        self._next_retry_at: float | None = None
        self._failure_reason: str | None = None

    def recovery_diagnostics(self) -> dict[str, object]:
        return {
            "retry_count": self._retry_count,
            "next_retry_in_seconds": (
                max(0.0, self._next_retry_at - self._monotonic())
                if self._next_retry_at is not None
                else None
            ),
            "reason": self._failure_reason,
        }

    def _mark_progress(self) -> None:
        self._last_progress_at = self._monotonic()

    def stalled_for_s(self) -> float:
        """Seconds since the worker last provably had control.

        A worker sitting out a scheduled retry is blocked on its interruptible
        stop event, never in native code, so it is not wedged however long the
        retry delay is.
        """
        if self._next_retry_at is not None:
            return 0.0
        return self._monotonic() - self._last_progress_at

    def force_release(self) -> None:
        """Release the live capture from OUTSIDE the worker thread.

        Production captures own a bounded decoder process. Termination runs
        outside the manager lock; a failed OS reap keeps the cleanup barrier
        closed. A no-op without a session, and safe alongside the worker's
        idempotent release in ``run_stream_once``'s finally.
        """
        capture = self._active_capture
        if capture is None:
            return
        try:
            capture.release()
        except Exception as error:  # noqa: BLE001 — best-effort escape hatch
            logger.warning(
                "force-release of camera %s capture failed: %s",
                self._target.camera_id,
                type(error).__name__,
            )

    def run_stream_once(self) -> int:
        login_rejected = False
        try:
            return self._read_session()
        except CameraLoginRejected:
            # The refusal callback classifies this failure atomically in _attempt.
            # A generic failure first could send misleading cloud guidance.
            login_rejected = True
            raise
        finally:
            # No reach or semantic result may span a disconnected video session.
            if self._frame_buffer is not None:
                self._frame_buffer.clear()
            if not self._stop_event.is_set() and (
                not login_rejected or self._on_login_rejected is None
            ):
                self._on_capture_failure(self._target.camera_id)

    def _read_session(self) -> int:
        """Read one stream session until failure/stop and return decoded frames.

        Raises :class:`StreamUnavailable` when the session could not start at
        all. Returning 0 here would be indistinguishable from a healthy quiet
        shelf, and ``run_forever`` would spin on it silently.
        """

        self._mark_progress()
        if self._target.monitoring_box is None:
            self._failure_reason = "setup_incomplete"
            raise StreamUnavailable("no monitoring area is configured for this camera")
        stream = self._resolve_stream()
        self._mark_progress()
        if stream is None:
            self._failure_reason = "stream_unavailable"
            raise StreamUnavailable(
                "no reachable stream - check the camera login and that it is online"
            )
        capture = self._capture_factory(stream.video_reference)
        self._active_capture = capture
        blank_streak = 0
        decoded = 0
        try:
            if not capture.isOpened():
                self._failure_reason = "stream_not_open"
                raise StreamUnavailable("the camera refused the stream connection")
            pacer = _FramePacer(
                self._frame_interval_s, monotonic=self._monotonic, sleep=self._sleep
            )
            while not self._stop_event.is_set():
                # Stamped per iteration, immediately before the one call that
                # can block without bound. If this stamp goes stale the read
                # never returned — the manager's reap is the way out.
                self._mark_progress()
                ok, frame = capture.read()
                # A reaped read can return after a replacement has started. Its
                # last pixels must never refresh liveness or enter recognition.
                if self._stop_event.is_set():
                    break
                if not ok or frame is None:
                    self._failure_reason = "stream_ended" if decoded else "stream_no_frames"
                    # The session ended on its own. This used to return in
                    # silence, which is why a camera dropping its stream every
                    # few minutes all day produced no signal anywhere: the log
                    # showed only the reconnects, and a dropping camera read
                    # exactly like a quiet one.
                    if decoded == 0:
                        # Opened, then gave us nothing. Raising puts this on
                        # run_forever's backoff instead of its reset-to-one-
                        # second path, so a camera that fails instantly cannot
                        # spin reconnecting.
                        raise StreamUnavailable(
                            "the stream opened and closed without delivering a frame"
                        )
                    logger.warning(
                        "stream ended for camera %s after %d frames; reconnecting",
                        self._target.camera_id,
                        decoded,
                    )
                    return decoded
                if not is_usable_frame(frame):
                    # PM-459: the decode succeeded and the picture is missing.
                    # Some cameras hand us video the decoder mishandles and
                    # return a buffer of identical pixels, so `ok` proves
                    # nothing on its own.
                    #
                    # Deliberately BEFORE the liveness callback. A blank frame
                    # used to refresh liveness like any other, which let a
                    # camera seeing nothing report itself healthy indefinitely
                    # — and because a quiet shelf is silent by design too,
                    # there was no symptom to notice at either end.
                    blank_streak += 1
                    if blank_streak >= BLANK_FRAME_FAULT_STREAK:
                        self._failure_reason = "stream_blank"
                        raise StreamUnavailable(
                            "the camera is connected but sending no usable video - "
                            "every recent frame decoded blank"
                        )
                    # Keep the same cadence as usable video. Buffered corrupt
                    # frames can return immediately; without this pause the
                    # intended grace period collapses into a tight loop.
                    pacer.wait()
                    continue
                # One bad frame is ordinary; only an unbroken run of them means
                # the decoder has given up.
                blank_streak = 0
                self._failure_reason = None
                decoded += 1
                # This callback is the only camera-liveness signal sent to the
                # cloud. Discovery and saved configuration prove that a device
                # exists; only a successfully decoded frame proves it is live.
                self._on_frame(self._target.camera_id)
                # The rolling look-back holds the FULL frame, pre-crop: the
                # cloud clip crops the watched area plus nearby context, which
                # can extend past its edge. Desktop live view uses the full frame.
                if self._frame_buffer is not None:
                    retained = self._frame_buffer.append(frame)
                    if retained and self._on_video_frame is not None:
                        buffered = self._frame_buffer.latest()
                    else:
                        buffered = None
                    if buffered is not None and self._on_video_frame is not None:
                        try:
                            self._on_video_frame(
                                self._target,
                                frame,
                                self._frame_buffer,
                                buffered.t,
                            )
                        except Exception as error:  # noqa: BLE001 — recognition self-heals
                            # Never log a frame or crop. The error class and camera
                            # are enough to diagnose a local model/runtime fault.
                            logger.warning(
                                "local recognition failed for camera %s (%s)",
                                self._target.camera_id,
                                type(error).__name__,
                            )
                pacer.wait()
        finally:
            self._active_capture = None
            capture.release()
        return decoded

    def run_forever(self) -> None:
        reconnect_delay = 1.0
        while not self._stop_event.is_set():
            # Progress first: a just-finished long wait must never look wedged.
            self._mark_progress()
            self._next_retry_at = None
            retry_delay: float | None = None
            refused_for = self._login_retry_in()
            if refused_for > 0:
                # Refused before this worker existed: keep waiting, send nothing.
                self._failure_reason = "login_rejected"
                self._on_capture_failure(self._target.camera_id)
                retry_delay = refused_for
            else:
                retry_delay, reconnect_delay = self._attempt(reconnect_delay)
            self._mark_progress()
            if self._stop_event.is_set():
                return
            delay = retry_delay if retry_delay is not None else reconnect_delay
            self._retry_count += 1
            self._next_retry_at = self._monotonic() + delay
            if self._stop_event.wait(delay):
                self._next_retry_at = None
                return

    def _attempt(self, reconnect_delay: float) -> tuple[float | None, float]:
        """Run one capture session; return (fixed retry delay or None, backoff)."""
        try:
            self.run_stream_once()
            return None, 1.0
        except CameraLoginRejected:
            if self._on_login_rejected is not None and not self._on_login_rejected(
                self._target.camera_id
            ):
                # Setup proved a newer login while this request was in flight.
                # Retry with that login rather than delaying it for ten minutes.
                return 0.0, reconnect_delay
            self._failure_reason = "login_rejected"
            logger.warning(
                "camera %s rejected its saved login; next attempt in %.0f minutes",
                self._target.camera_id,
                LOGIN_REJECTED_RETRY_S / 60,
            )
            return LOGIN_REJECTED_RETRY_S, reconnect_delay
        except StreamUnavailable as error:
            # Expected and actionable (offline camera, wrong login, no area).
            # Report the reason: this is the only signal a stuck camera gives.
            logger.warning(
                "event monitor cannot capture from camera %s: %s",
                self._target.camera_id,
                error,
            )
        except Exception as error:  # noqa: BLE001 — one camera must self-heal
            self._failure_reason = (
                "capture_cleanup_pending"
                if isinstance(error, CaptureCleanupPending)
                else "stream_timeout"
                if isinstance(error, CaptureTimeout)
                else "stream_unavailable"
            )
            logger.warning(
                "event monitor failed for camera %s: %s",
                self._target.camera_id,
                type(error).__name__,
            )
        # Sitting out a capped 30s backoff is a legitimate quiet stretch.
        return None, min(30.0, reconnect_delay * 2.0)


@dataclass
class _Worker:
    target: MonitorTarget
    stop_event: threading.Event
    thread: threading.Thread
    # None only for test stubs constructed without a real monitor; the reap
    # pass skips those.
    monitor: CameraEventMonitor | None = None
    release_thread: threading.Thread | None = None
    login_confirmed_during_attempt: bool = False


class EventMonitorManager:
    """Keeps exactly one local monitor thread per configured connected camera."""

    def __init__(
        self,
        *,
        resolve_stream: Callable[[str], Any | None],
        capture_factory: Callable[[str], Any] = _default_capture_factory,
        monotonic: Callable[[], float] = time.monotonic,
        join_monotonic: Callable[[], float] = time.monotonic,
        rolling_buffer_factory: Callable[[], RollingFrameBuffer] = RollingFrameBuffer,
        on_video_frame: (
            Callable[[MonitorTarget, Any, RollingFrameBuffer, float], None] | None
        ) = None,
        stall_reap_after_s: float = STALL_REAP_AFTER_S,
        on_stream_break: Callable[[str], None] | None = None,
        login_refusals_path: Path | None = None,
        wall_clock: Callable[[], float] = time.time,
    ) -> None:
        self._resolve_stream = resolve_stream
        self._capture_factory = capture_factory
        self._monotonic = monotonic
        self._join_monotonic = join_monotonic
        self._rolling_buffer_factory = rolling_buffer_factory
        self._on_video_frame = on_video_frame
        self._on_stream_break = on_stream_break or (lambda _camera_id: None)
        self._stall_reap_after_s = stall_reap_after_s
        self._workers: dict[str, _Worker] = {}
        self._buffers: dict[str, RollingFrameBuffer] = {}
        self._last_frame_at: dict[str, float] = {}
        self._started_at: dict[str, float] = {}
        self._decoded_frames: dict[str, int] = {}
        self._capture_failures: dict[str, int] = {}
        # Cameras whose worker's last capture attempt raised. A decoded frame
        # clears the entry; a replaced or removed worker takes it with it.
        self._capture_failed: dict[str, Literal["login_rejected"] | None] = {}
        # Survives workers AND process restarts; only a decoded frame, confirmed
        # login or the original deadline ends the wait (PM-573 / PM-577).
        self._login_refusals_path = login_refusals_path
        self._wall_clock = wall_clock
        self._login_refused_until = (
            load_login_refusals(
                login_refusals_path,
                now=monotonic(),
                wall_time=wall_clock(),
                max_wait_s=LOGIN_REJECTED_RETRY_S,
            )
            if login_refusals_path is not None
            else {}
        )
        self._lock = threading.RLock()
        self._closed = False

    def _record_frame(self, camera_id: str, generation: threading.Event | None = None) -> None:
        with self._lock:
            if self._closed or not self._current_generation(camera_id, generation):
                return
            self._last_frame_at[camera_id] = self._monotonic()
            self._decoded_frames[camera_id] = self._decoded_frames.get(camera_id, 0) + 1
            self._capture_failed.pop(camera_id, None)
            if self._login_refused_until.pop(camera_id, None) is not None:
                self._persist_login_refusals()

    def _record_login_refused(
        self, camera_id: str, generation: threading.Event | None = None
    ) -> bool:
        with self._lock:
            worker = self._workers.get(camera_id)
            # A definitive response still counts while this owned worker is
            # stopping. Dropping it would let a restart bypass the wait. A
            # newer verified login, or a replacement generation, supersedes it.
            if (
                worker is None
                or (generation is not None and worker.stop_event is not generation)
                or worker.login_confirmed_during_attempt
            ):
                return False
            self._login_refused_until[camera_id] = self._monotonic() + LOGIN_REJECTED_RETRY_S
            self._record_capture_failure(camera_id, generation, reason="login_rejected")
            self._persist_login_refusals()
            return True

    def _persist_login_refusals(self) -> None:
        if self._login_refusals_path is not None:
            save_login_refusals(
                self._login_refusals_path,
                self._login_refused_until,
                now=self._monotonic(),
                wall_time=self._wall_clock(),
            )

    def _login_retry_in(self, camera_id: str) -> float:
        with self._lock:
            until = self._login_refused_until.get(camera_id)
            return 0.0 if until is None else max(0.0, until - self._monotonic())

    def clear_login_refusals(self, camera_ids: Iterable[str]) -> None:
        """Setup proved these cameras' logins work; their monitors may retry.

        Only the confirmed cameras: a preview that restarts often must never
        re-send another camera's refused login.
        """
        with self._lock:
            changed = False
            for camera_id in camera_ids:
                worker = self._workers.get(camera_id)
                if worker is not None:
                    worker.login_confirmed_during_attempt = True
                if camera_id in self._capture_failed:
                    self._capture_failed[camera_id] = None
                changed |= self._login_refused_until.pop(camera_id, None) is not None
            if changed:
                self._persist_login_refusals()

    def _current_generation(self, camera_id: str, generation: threading.Event | None) -> bool:
        worker = self._workers.get(camera_id)
        return (
            worker is not None
            and not worker.stop_event.is_set()
            and (generation is None or worker.stop_event is generation)
        )

    def _record_capture_failure(
        self,
        camera_id: str,
        generation: threading.Event | None = None,
        *,
        reason: Literal["login_rejected"] | None = None,
    ) -> None:
        with self._lock:
            if self._closed or not self._current_generation(camera_id, generation):
                return
            self._capture_failed[camera_id] = reason
            self._capture_failures[camera_id] = self._capture_failures.get(camera_id, 0) + 1
            self._last_frame_at.pop(camera_id, None)
            self._on_stream_break(camera_id)

    def capture_diagnostics(self) -> list[dict[str, object]]:
        """Local health has a 10s video freshness window; cloud ownership stays unchanged."""
        now = self._monotonic()
        with self._lock:
            result: list[dict[str, object]] = []
            for camera_id, worker in sorted(self._workers.items()):
                last = self._last_frame_at.get(camera_id)
                age = max(0.0, now - last) if last is not None else None
                state = "stalled"
                if (
                    not worker.stop_event.is_set()
                    and worker.thread.is_alive()
                    and camera_id not in self._capture_failed
                ):
                    if age is not None and age <= 10.0:
                        state = "live"
                    elif age is None and now - self._started_at.get(camera_id, now) <= 10.0:
                        state = "starting"
                result.append(
                    {
                        "camera_id": camera_id,
                        "state": state,
                        "frame_age_seconds": age,
                        "decoded_frames": self._decoded_frames.get(camera_id, 0),
                        "capture_failures": self._capture_failures.get(camera_id, 0),
                        "area_configured": worker.target.monitoring_box is not None,
                        **(worker.monitor.recovery_diagnostics() if worker.monitor else {}),
                    }
                )
            return result

    def _reap_wedged_workers_locked(self) -> None:
        """Request cleanup without blocking diagnostics or disowning live workers."""
        for camera_id, worker in list(self._workers.items()):
            # A target change can request stop while read() remains blocked.
            # That generation still needs reaping after its join times out;
            # skipping stopped workers would prevent its replacement forever.
            if worker.monitor is None:
                continue
            if not worker.thread.is_alive():
                continue
            stalled = worker.monitor.stalled_for_s()
            if stalled < self._stall_reap_after_s:
                continue
            logger.error(
                "event monitor for camera %s made no progress for %.0fs - "
                "wedged in a blocking read; releasing the stalled watcher",
                camera_id,
                stalled,
            )
            worker.stop_event.set()
            if worker.release_thread is None:
                worker.release_thread = threading.Thread(
                    target=worker.monitor.force_release, daemon=True, name="capture-cleanup"
                )
                worker.release_thread.start()
            self._last_frame_at.pop(camera_id, None)
            self._on_stream_break(camera_id)
            buffer = self._buffers.get(camera_id)
            if buffer is not None:
                buffer.clear()

    def heartbeat_capture_health(self, *, max_age_s: float = 90.0) -> CaptureHealthSnapshot:
        """Snapshot disjoint health sets and their resume generations under one lock.

        A frame or failure callback cannot move a camera between the two sets
        halfway through a heartbeat. Starting or stopped workers imply neither;
        a new config can never relabel old frame proof with its new resume marker.
        """
        with self._lock:
            now = self._monotonic()
            active: list[str] = []
            failed: list[str] = []
            login_rejected: list[str] = []
            resume_markers: dict[str, str] = {}
            for camera_id, worker in sorted(self._workers.items()):
                if worker.stop_event.is_set() or not worker.thread.is_alive():
                    continue
                if camera_id in self._capture_failed:
                    failed.append(camera_id)
                    if self._capture_failed[camera_id] == "login_rejected":
                        login_rejected.append(camera_id)
                elif (
                    last_frame_at := self._last_frame_at.get(camera_id)
                ) is not None and now - last_frame_at <= max_age_s:
                    active.append(camera_id)
                else:
                    continue
                # The config uses an empty marker for malformed stored metadata.
                # Omit invalid proof so this camera fails closed on the server
                # without rejecting the entire site's heartbeat.
                if worker.target.monitoring_resumed_at:
                    resume_markers[camera_id] = worker.target.monitoring_resumed_at
            return CaptureHealthSnapshot(active, failed, resume_markers, login_rejected)

    def heartbeat_camera_ids(
        self, *, max_age_s: float = 90.0
    ) -> tuple[list[str], list[str], dict[str, str]]:
        """Preserve the original health tuple for local callers."""
        health = self.heartbeat_capture_health(max_age_s=max_age_s)
        return health.active_camera_ids, health.failed_camera_ids, health.camera_resume_markers

    def active_camera_ids(self, *, max_age_s: float = 90.0) -> list[str]:
        """Return cameras with a live worker and a recently decoded real frame."""
        return self.heartbeat_camera_ids(max_age_s=max_age_s)[0]

    def capture_failing_camera_ids(self) -> list[str]:
        """Return cameras with a live worker whose last capture attempt failed.

        The complement of :meth:`active_camera_ids` is not enough on its own: a
        worker that has simply not decoded its first frame yet is starting,
        not failing, and the status window shows the two differently (#614).
        """
        return self.heartbeat_camera_ids()[1]

    def sync(self, targets: list[MonitorTarget]) -> None:
        desired = {
            target.camera_id: target for target in targets if target.monitoring_box is not None
        }
        stopping: list[tuple[str, _Worker]] = []
        with self._lock:
            if self._closed:
                desired = {}
            self._reap_wedged_workers_locked()
            for camera_id, worker in list(self._workers.items()):
                if (
                    desired.get(camera_id) == worker.target
                    and worker.thread.is_alive()
                    and not worker.stop_event.is_set()
                ):
                    continue
                worker.stop_event.set()
                stopping.append((camera_id, worker))

        # A worker records its latest decoded frame under this same manager lock.
        # Joining while holding it can make sync wait the full timeout for a worker
        # that is ready to exit but blocked in _record_frame(). Stop first, join
        # outside the lock, then reconcile only the generations we stopped.
        self._join_workers_before_deadline([worker for _camera_id, worker in stopping])

        with self._lock:
            if self._closed:
                desired = {}
            for camera_id, worker in stopping:
                if self._workers.get(camera_id) is not worker:
                    continue
                if worker.thread.is_alive() or (
                    worker.release_thread is not None and worker.release_thread.is_alive()
                ):
                    # A blocking camera backend can outlive the join timeout. Keep
                    # ownership of that worker and try again on the next sync;
                    # starting its replacement now would run two capture loops for
                    # one camera.
                    logger.warning(
                        "event monitor for camera %s did not stop yet; replacement deferred",
                        camera_id,
                    )
                    continue
                del self._workers[camera_id]
                self._last_frame_at.pop(camera_id, None)
                self._capture_failed.pop(camera_id, None)
                # Every replacement gets a fresh look-back. The same camera ID
                # can now name a different room/area or a recovered stream.
                buffer = self._buffers.pop(camera_id, None)
                if buffer is not None:
                    buffer.clear()

            for camera_id, target in desired.items():
                if camera_id in self._workers:
                    continue
                stop_event = threading.Event()
                self._started_at[camera_id] = self._monotonic()

                def resolve_camera_stream(
                    camera_id: str = camera_id,
                    generation: threading.Event = stop_event,
                ) -> Any | None:
                    with self._lock:
                        worker = self._workers.get(camera_id)
                        if worker is not None and worker.stop_event is generation:
                            worker.login_confirmed_during_attempt = False
                    return self._resolve_stream(camera_id)

                def record_frame(
                    key: str,
                    generation: threading.Event = stop_event,
                ) -> None:
                    self._record_frame(key, generation)

                def record_failure(
                    key: str,
                    generation: threading.Event = stop_event,
                ) -> None:
                    with self._lock:
                        # A restored refusal wait reports failure without making
                        # another login attempt. Its reason is manager-owned too.
                        self._record_capture_failure(
                            key,
                            generation,
                            reason="login_rejected" if self._login_retry_in(key) > 0 else None,
                        )

                def record_refusal(
                    key: str,
                    generation: threading.Event = stop_event,
                ) -> bool:
                    return self._record_login_refused(key, generation)

                def login_retry_in(camera_id: str = camera_id) -> float:
                    return self._login_retry_in(camera_id)

                def offer_frame(
                    target: MonitorTarget,
                    frame: Any,
                    buffer: RollingFrameBuffer,
                    stamp: float,
                    generation: threading.Event = stop_event,
                ) -> None:
                    with self._lock:
                        if self._current_generation(target.camera_id, generation):
                            if self._on_video_frame is not None:
                                self._on_video_frame(target, frame, buffer, stamp)

                buffer = self._buffers.get(camera_id)
                if buffer is None:
                    buffer = self._rolling_buffer_factory()
                    self._buffers[camera_id] = buffer
                monitor = CameraEventMonitor(
                    target,
                    resolve_stream=resolve_camera_stream,
                    capture_factory=self._capture_factory,
                    stop_event=stop_event,
                    on_frame=record_frame,
                    on_capture_failure=record_failure,
                    frame_buffer=buffer,
                    on_video_frame=offer_frame,
                    monotonic=self._monotonic,
                    on_login_rejected=record_refusal,
                    login_retry_in=login_retry_in,
                )
                thread = threading.Thread(
                    target=monitor.run_forever,
                    name=f"camera-event-{camera_id[:8]}",
                    daemon=True,
                )
                self._workers[camera_id] = _Worker(target, stop_event, thread, monitor)
                thread.start()
            for records in (
                self._started_at,
                self._decoded_frames,
                self._capture_failures,
            ):
                for camera_id in set(records) - desired.keys():
                    del records[camera_id]
            # Empty configuration while booting, paused or offline is not proof
            # that a saved login works. Retain its deadline until it expires.
            now = self._monotonic()
            for camera_id, until in list(self._login_refused_until.items()):
                if until <= now:
                    del self._login_refused_until[camera_id]

    def rolling_buffer(self, camera_id: str) -> RollingFrameBuffer | None:
        """The camera's live look-back window — the reach pipeline's read seam."""
        with self._lock:
            return self._buffers.get(camera_id)

    def live_frame(self, camera_id: str) -> LiveCameraFrame:
        """Read the current monitor's JPEG without starting or retaining a reader."""
        if not self._lock.acquire(timeout=0.1):
            return LiveCameraFrame("offline")
        try:
            worker = self._workers.get(camera_id)
            if self._closed or worker is None or worker.stop_event.is_set():
                return LiveCameraFrame("unavailable")
            if not worker.thread.is_alive() or camera_id in self._capture_failed:
                return LiveCameraFrame("offline")
            now = self._monotonic()
            buffer = self._buffers.get(camera_id)
            frame = buffer.latest() if buffer is not None else None
            if frame is None:
                starting = now - self._started_at.get(camera_id, now) <= 10.0
                return LiveCameraFrame("starting" if starting else "offline")
            age = now - frame.t
            if not 0 <= age < 5.0 or len(frame.jpeg) > 2 * 1024 * 1024:
                return LiveCameraFrame("offline")
            return LiveCameraFrame("live", frame.jpeg, self._wall_clock() - age)
        finally:
            self._lock.release()

    def interrupt(self, camera_ids: set[str] | None = None) -> None:
        """Fence sessions immediately on a power transition; sync owns replacement."""
        with self._lock:
            for camera_id, worker in self._workers.items():
                if camera_ids is not None and camera_id not in camera_ids:
                    continue
                worker.stop_event.set()
                self._on_stream_break(camera_id)
                if worker.monitor is not None and worker.release_thread is None:
                    worker.release_thread = threading.Thread(
                        target=worker.monitor.force_release, daemon=True, name="capture-cleanup"
                    )
                    worker.release_thread.start()
                self._last_frame_at.pop(camera_id, None)
                buffer = self._buffers.get(camera_id)
                if buffer is not None:
                    buffer.clear()

    def retry_failed(self) -> None:
        """A restored network wakes failed cameras without disturbing live ones.

        A camera that refused its saved login keeps waiting: the network coming
        back does not make that login any more likely to work.
        """
        with self._lock:
            now = self._monotonic()
            refused = {c for c, until in self._login_refused_until.items() if until > now}
            self.interrupt(set(self._capture_failed) - refused)

    def rolling_buffer_stats(self) -> dict[str, RollingBufferStats]:
        """Per-camera buffer health for diagnostics: sizes, coverage, drops."""
        with self._lock:
            buffers = dict(self._buffers)
        return {camera_id: buffer.stats() for camera_id, buffer in buffers.items()}

    def _join_workers_before_deadline(
        self,
        workers: list[_Worker],
        *,
        timeout_s: float = _WORKER_JOIN_DEADLINE_S,
    ) -> None:
        """Give the whole worker set one bounded stop window, not 6s per camera."""
        deadline = self._join_monotonic() + max(0.0, timeout_s)
        for worker in workers:
            for thread in (worker.thread, worker.release_thread):
                if thread is None:
                    continue
                remaining = deadline - self._join_monotonic()
                if remaining <= 0:
                    return
                thread.join(timeout=remaining)

    def stop(self, *, timeout_s: float = _WORKER_JOIN_DEADLINE_S) -> bool:
        """Request every worker to stop and retain ownership until each exits."""
        deadline = self._join_monotonic() + max(0.0, timeout_s)
        if not self._lock.acquire(timeout=max(0.0, deadline - self._join_monotonic())):
            return False
        try:
            workers = list(self._workers.items())
            self._last_frame_at.clear()
            self._started_at.clear()
            self._decoded_frames.clear()
            self._capture_failures.clear()
            self._capture_failed.clear()
            buffers = list(self._buffers.values())
            self._buffers.clear()
            for _camera_id, worker in workers:
                worker.stop_event.set()
        finally:
            self._lock.release()
        # Free the held video promptly on shutdown rather than waiting for GC.
        for buffer in buffers:
            buffer.clear()
        self._join_workers_before_deadline(
            [worker for _camera_id, worker in workers],
            timeout_s=max(0.0, deadline - self._join_monotonic()),
        )
        if not self._lock.acquire(timeout=max(0.0, deadline - self._join_monotonic())):
            return False
        try:
            for camera_id, worker in workers:
                if (
                    self._workers.get(camera_id) is worker
                    and not worker.thread.is_alive()
                    and (worker.release_thread is None or not worker.release_thread.is_alive())
                ):
                    del self._workers[camera_id]
            return not self._workers and capture_cleanup_complete()
        finally:
            self._lock.release()

    def close(self, *, timeout_s: float = _WORKER_JOIN_DEADLINE_S) -> bool:
        """Permanently prevent new capture generations and stop existing ones."""
        deadline = self._join_monotonic() + max(0.0, timeout_s)
        if not self._lock.acquire(timeout=max(0.0, deadline - self._join_monotonic())):
            return False
        try:
            self._closed = True
        finally:
            self._lock.release()
        return self.stop(timeout_s=max(0.0, deadline - self._join_monotonic()))

    def is_stopped(self, *, timeout_s: float = 0.25) -> bool:
        """Confirm no retained capture generation can still call back."""
        if not self._lock.acquire(timeout=max(0.0, timeout_s)):
            return False
        try:
            for camera_id, worker in list(self._workers.items()):
                if not worker.thread.is_alive() and (
                    worker.release_thread is None or not worker.release_thread.is_alive()
                ):
                    del self._workers[camera_id]
            return not self._workers and capture_cleanup_complete()
        finally:
            self._lock.release()
