"""The last few seconds of one camera's video, held in memory and nowhere else (PM-446).

The rebuilt detector looks at an action — the approach, the reach, the
withdrawal — not at three still frames. This buffer is where that video lives:
always the most recent few seconds, always overwriting the oldest, one buffer
per monitored camera. The reach pipeline (``inference/reach.py``) reads back
into it for the entry/exit frames its direction decision compares.

The constraint that matters most: **the buffered video must never be written to
disk and is never uploaded as a stream.** Recognition may extract short clips
of a detected reach from it for cloud identification (a deliberate, bounded
read), but the continuous feed itself stays here, and we are deployed in
facilities where a shelf camera incidentally captures residents. So this type
actively refuses the paths by which whole frames could leak by accident:

* ``__reduce__`` raises, so the buffer can never be pickled — not by
  ``pickle``, ``copy``/``deepcopy``, ``shelve``, or ``multiprocessing``. The
  durable delivery queue (``cloud/buffer.py``) and the quarantine machinery
  serialize what they are given; a buffer that cannot be serialized cannot end
  up in them by accident.
* ``__repr__`` reports counts only, never pixel data, so a traceback, a log
  line, or a debugger dump that formats the buffer cannot embed frames.
* Memory is hard-bounded per buffer (``max_bytes``); there is no spill path.
  When the machine cannot keep up, frames are DROPPED AND COUNTED — a shrunken
  window that says so beats a detector that silently misses things.

Sizing comes from the PM-438 spike: reaches last at least ~0.5 s, pose sampling
at 7.5–10 fps suffices, and the window has to cover a slow approach before the
wrist enters the watched area. Ten seconds of look-back at the monitor's frame
rate covers that with room to spare; at 1440p/JPEG that is roughly 25–40 MB per
camera, so a normal four-camera machine stays in the low hundreds of megabytes
with the per-camera cap as the hard ceiling.
"""

from __future__ import annotations

import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.rolling_buffer")

# Log a sustained-drop warning at most this often; a machine that cannot keep
# up drops every frame, and one WARN per frame would bury the signal it carries.
_DROP_LOG_INTERVAL_S = 60.0


@dataclass(frozen=True)
class BufferedFrame:
    """One retained frame: capture instant (monotonic seconds) plus JPEG bytes.

    The bytes exist only in memory and never reach disk from here. Three bounded
    readers are allowed, each its own deliberate path: the cloud clip
    (``inference/clip.py``, a watched-area crop with context, sent once to
    ``/api/agent/recognize``), the two local evidence crops (``evidence/store.py``,
    kept on this computer for up to ``EVIDENCE_RETENTION_DAYS``), and the newest
    full frame for Desktop's loopback live view (``event_monitor.py`` live_frame).
    Handing them to anything else that persists or transmits is a privacy bug —
    see the module docstring.
    """

    t: float
    jpeg: bytes


@dataclass(frozen=True)
class RollingBufferConfig:
    """How much video to hold, and the hard ceilings that bound it."""

    # Look-back horizon. See the module docstring for how the spike sizes this.
    seconds: float = 10.0
    # Hard per-camera memory ceiling. Eviction under this cap before the time
    # horizon is reached is reported via `truncated`, never silent.
    max_bytes: int = 64 * 1024 * 1024
    # Per-frame encode budget: full resolution passes untouched; only a frame
    # that alone would crowd out the window is degraded by encode_jpeg's ladder.
    frame_budget_bytes: int = 2 * 1024 * 1024
    jpeg_quality: int = 85

    def __post_init__(self) -> None:
        if not self.seconds > 0:
            raise ValueError("seconds must be positive")
        if self.max_bytes <= 0 or self.frame_budget_bytes <= 0:
            raise ValueError("byte budgets must be positive")
        if self.frame_budget_bytes > self.max_bytes:
            raise ValueError("a single frame's budget cannot exceed the buffer's")
        if not 1 <= self.jpeg_quality <= 100:
            raise ValueError("jpeg_quality must be within 1..100")


@dataclass(frozen=True)
class RollingBufferStats:
    frames: int
    bytes: int
    seconds_covered: float
    dropped_frames: int
    evicted_for_memory: int
    # True while byte pressure is cutting the window short of its time horizon —
    # the "machine cannot keep up" signal a detector consumer must not ignore.
    truncated: bool


class RollingFrameBuffer:
    """Thread-safe rolling window of one camera's most recent frames.

    ``append`` is called from the camera's monitor thread; ``window``/``stats``
    may be called from any thread. All methods take the internal lock, and
    ``window`` returns a snapshot list, so a consumer can iterate it while the
    monitor keeps appending.
    """

    def __init__(
        self,
        config: RollingBufferConfig | None = None,
        *,
        encoder: Callable[..., bytes] = encode_jpeg,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._config = config or RollingBufferConfig()
        self._encoder = encoder
        self._clock = clock
        self._lock = threading.Lock()
        self._frames: deque[BufferedFrame] = deque()
        self._bytes = 0
        self._dropped = 0
        self._evicted_for_memory = 0
        self._truncated = False
        self._last_drop_log_at: float | None = None

    def append(self, frame: Any) -> bool:
        """Encode and retain ``frame``; evict whatever no longer fits.

        Returns False — and counts the drop — when the frame could not be kept
        (encode failure, or a frame that alone exceeds the buffer's ceiling).
        Dropping loudly is deliberate: a quietly shrinking window degrades the
        detector without anyone knowing why.
        """
        now = self._clock()
        try:
            jpeg = self._encoder(
                frame,
                quality=self._config.jpeg_quality,
                max_bytes=self._config.frame_budget_bytes,
            )
        except Exception as error:  # noqa: BLE001 — one bad frame must not kill the monitor
            self._note_drop(now, f"encode failed: {type(error).__name__}: {error}")
            return False
        if len(jpeg) > self._config.max_bytes:
            self._note_drop(now, f"frame of {len(jpeg)} bytes exceeds the buffer ceiling")
            return False

        with self._lock:
            self._frames.append(BufferedFrame(t=now, jpeg=jpeg))
            self._bytes += len(jpeg)
            horizon = now - self._config.seconds
            while self._frames and self._frames[0].t < horizon:
                self._bytes -= len(self._frames.popleft().jpeg)
            evicted = 0
            while self._bytes > self._config.max_bytes and len(self._frames) > 1:
                self._bytes -= len(self._frames.popleft().jpeg)
                evicted += 1
            self._evicted_for_memory += evicted
            # Truncation tracks the PRESENT: byte pressure on this append means
            # the window is currently shorter than its horizon; a clean append
            # means it recovered.
            self._truncated = evicted > 0
        return True

    def window(self, *, last_s: float | None = None) -> list[BufferedFrame]:
        """A snapshot of the retained frames, oldest first.

        ``last_s`` narrows the snapshot to the most recent that many seconds —
        the shape the reach pipeline asks in, "give me the approach".
        """
        with self._lock:
            if last_s is None:
                return list(self._frames)
            cutoff = self._clock() - last_s
            return [frame for frame in self._frames if frame.t >= cutoff]

    def latest(self) -> BufferedFrame | None:
        with self._lock:
            return self._frames[-1] if self._frames else None

    def stats(self) -> RollingBufferStats:
        with self._lock:
            frames = len(self._frames)
            covered = self._frames[-1].t - self._frames[0].t if frames > 1 else 0.0
            return RollingBufferStats(
                frames=frames,
                bytes=self._bytes,
                seconds_covered=covered,
                dropped_frames=self._dropped,
                evicted_for_memory=self._evicted_for_memory,
                truncated=self._truncated,
            )

    def clear(self) -> None:
        with self._lock:
            self._frames.clear()
            self._bytes = 0
            self._truncated = False

    def _note_drop(self, now: float, reason: str) -> None:
        with self._lock:
            self._dropped += 1
            dropped = self._dropped
            should_log = (
                self._last_drop_log_at is None
                or now - self._last_drop_log_at >= _DROP_LOG_INTERVAL_S
            )
            if should_log:
                self._last_drop_log_at = now
        if should_log:
            logger.warning("rolling buffer dropped a frame (%d total): %s", dropped, reason)

    # ------------------------------------------------------------------
    # The never-leaves-memory guarantees. These are load-bearing, not hygiene.
    # ------------------------------------------------------------------

    def __reduce__(self) -> tuple[Any, ...]:
        raise TypeError(
            "RollingFrameBuffer holds camera video that must never be serialized, "
            "persisted, or copied out of process"
        )

    def __repr__(self) -> str:  # pragma: no cover - trivial, but the property matters
        with self._lock:
            return (
                f"<RollingFrameBuffer frames={len(self._frames)} bytes={self._bytes} "
                f"dropped={self._dropped}>"
            )
