"""Per camera: read the reaches the toward-lens rule would drop, when it drops nearly all.

The rule (``CameraReachPipeline._held_to_lens``) drops a reach whose hand pointed its
knuckles at the lens for nearly all of it: a product shown to the camera. It was
calibrated on one close cabinet. A mount where real reaches face the lens would lose
them silently, so each camera keeps the rule's answer for its recent judged reaches.
When far more of them would be dropped than any labelled shelf mount produces, the
camera sends those reaches to be read like any other, at most ``hourly_reads`` an
hour, and drops them again once the share falls back.

Measured 2026-10-12 on the 101 labelled clips (5 fps and both 2.5 fps halves): the
most any mount would have dropped of 20 consecutive judged reaches was 5 (the fridge;
close cabinet 3, holdout and doorway 0), all 101 clips replayed as one camera 7, and
every dropped reach packed into one window 13. Production camera b9666370 dropped
about 96%. No labelled reach is decided differently at these settings.

Pure and clock-free: the caller passes each reach's frame time, from the camera's
monotonic clock. An evaluator whose clips each start their clock again only ever
caps more: a read stays counted until an hour past its own time. Thread-safe.
"""

from __future__ import annotations

import math
import threading
from collections import deque
from dataclasses import dataclass
from typing import Literal

#: What becomes of one judged reach: ``read`` (the rule keeps it), ``held`` (the rule
#: drops it), ``sent`` (the rule would drop it; the fallback sends it) or ``capped``
#: (the rule would drop it and this hour's fallback reads are spent).
LensDecision = Literal["read", "held", "sent", "capped"]

#: The fallback reads are counted over the last hour of frame time.
HOUR_S = 3600.0


@dataclass(frozen=True)
class LensFallbackConfig:
    """When a camera's own reaches say the rule, not the scene, is wrong."""

    # Judged reaches remembered; the fallback never engages on fewer.
    window: int = 20
    # Engage when at least this many of them would be dropped (0.75). The labelled
    # footage's worst case, every dropped reach in one window, is 13.
    engage_held: int = 15
    # Drop again when at most this many would be (0.50). The gap stops it flapping.
    release_held: int = 10
    # Fallback reads per camera per rolling hour: a cost ceiling, not measured. At
    # about $0.025 a read, 20 an hour is at most $0.50 a camera-hour.
    hourly_reads: int = 20

    def __post_init__(self) -> None:
        if self.window < 1:
            raise ValueError("the window must hold at least one reach")
        if not 0 < self.engage_held <= self.window:
            raise ValueError("engage_held must be within 1..window")
        if not 0 <= self.release_held < self.engage_held:
            raise ValueError("release_held must be at least 0 and below engage_held")
        if self.hourly_reads < 0:
            raise ValueError("hourly_reads cannot be negative")


class LensFallback:
    """One camera's recent toward-lens answers, and the fallback reads it has spent.

    The window keeps the rule's answer for every judged reach, those the fallback
    sent included, so it measures the scene rather than the fallback's own effect.
    """

    def __init__(self, config: LensFallbackConfig | None = None) -> None:
        self.config = config or LensFallbackConfig()
        self._lock = threading.Lock()
        self._recent: deque[bool] = deque(maxlen=self.config.window)
        self._engaged = False
        self._sent_at: deque[float] = deque()
        self._counts = dict.fromkeys(
            ("judged", "would_hold", "peak_window_held", "held", "sent", "capped"), 0
        )

    @property
    def engaged(self) -> bool:
        with self._lock:
            return self._engaged

    def decide(self, would_hold: bool, *, t: float) -> LensDecision:
        """Record the rule's answer for the reach that ended at ``t`` and decide it."""
        if not math.isfinite(t):
            raise ValueError("a reach's time must be finite")
        with self._lock:
            self._recent.append(would_hold)
            counts = self._counts
            counts["judged"] += 1
            counts["would_hold"] += would_hold
            held = sum(self._recent)
            full = len(self._recent) == self.config.window
            if full:
                counts["peak_window_held"] = max(counts["peak_window_held"], held)
            if self._engaged and held <= self.config.release_held:
                self._engaged = False
            elif not self._engaged and full and held >= self.config.engage_held:
                self._engaged = True
            if not would_hold:
                return "read"
            if not self._engaged:
                counts["held"] += 1
                return "held"
            while self._sent_at and t - self._sent_at[0] >= HOUR_S:
                self._sent_at.popleft()
            if len(self._sent_at) >= self.config.hourly_reads:
                counts["capped"] += 1
                return "capped"
            self._sent_at.append(t)
            counts["sent"] += 1
            return "sent"

    def summary(self) -> dict[str, int]:
        """Totals so far: judged reaches, those the rule would drop, the most in one full
        window, and how many were dropped (``held``), sent, or dropped over the cap."""
        with self._lock:
            return dict(self._counts)
