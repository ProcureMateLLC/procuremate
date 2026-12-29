"""A shelf-change trigger that needs no palm: the watched area moved, then settled different.

The palm trigger needs a palm it is sure of. From across a room a hand is a few
pixels and is often never sure (RJ room1, 2026-10-23), and stock carried in on a
tray or reached for at an odd angle shows no palm at all. This watches the drawn area
itself, as a small grey map:

1. While the map is still, it is the settled shelf.
2. Motion in the area (enough cells changing between frames) starts a change.
3. When it has been still again for ``settle_s``, the new map is compared with the
   settled shelf from before. Enough cells changed, but not nearly all of them, is a
   shelf change from the first motion to the last.

The area going back to how it was (a person passing in front, an arm that took
nothing) changes nothing. Light is filtered three ways: maps are compared after
removing their mean brightness, a change across more than ``max_change_share`` of the
area is the whole scene (light, a bumped camera) rather than a product, and changes
come at most every ``min_gap_s`` and ``hourly_cap`` an hour. Pure and clock-free: the
caller passes frame times from the camera's monotonic clock.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

import cv2
import numpy as np

from procuremate_agent.inference.geometry import NormalizedBox


@dataclass(frozen=True)
class ShelfChangeConfig:
    #: Width of the grey map of the watched area, in cells.
    map_width: int = 64
    #: A cell moves when it differs this much (0-255) from the previous frame's map.
    motion_level: float = 14.0
    #: The area is moving when at least this share of its cells move.
    motion_share: float = 0.015
    #: Still this long after the last motion, the area has settled.
    settle_s: float = 1.0
    #: A cell changed when the settled maps differ this much (0-255), mean removed.
    change_level: float = 20.0
    #: At least this share of cells changed is a shelf change...
    min_change_share: float = 0.008
    #: ...and more than this share is the whole scene, not a product.
    max_change_share: float = 0.45
    #: Motion shorter than this is noise; longer than max_motion_s is not one action.
    min_motion_s: float = 0.4
    max_motion_s: float = 30.0
    #: Rate limits: never two changes within min_gap_s, never more than hourly_cap.
    min_gap_s: float = 8.0
    hourly_cap: int = 60

    def __post_init__(self) -> None:
        if self.map_width < 8:
            raise ValueError("the map must be at least 8 cells wide")
        for name in ("motion_level", "change_level", "settle_s", "min_motion_s", "min_gap_s"):
            if not getattr(self, name) > 0:
                raise ValueError(f"{name} must be positive")
        if not 0 < self.motion_share < 1:
            raise ValueError("motion_share must be within 0..1")
        if not 0 < self.min_change_share < self.max_change_share < 1:
            raise ValueError("change shares must satisfy 0 < min < max < 1")
        if self.max_motion_s <= self.min_motion_s:
            raise ValueError("max_motion_s must exceed min_motion_s")
        if self.hourly_cap < 1:
            raise ValueError("hourly_cap must be at least 1")

    @property
    def tag(self) -> str:
        """Binds the setting into the clip policy, so changing it is a new policy."""
        return (
            f"shelf-change-w{self.map_width}-m{self.motion_level:g}x{self.motion_share:g}"
            f"-s{self.settle_s:g}-c{self.change_level:g}x{self.min_change_share:g}"
            f"-{self.max_change_share:g}-d{self.min_motion_s:g}-{self.max_motion_s:g}"
            f"-g{self.min_gap_s:g}-h{self.hourly_cap}-v1"
        )


@dataclass(frozen=True)
class ShelfOnset:
    """The area started moving at ``t``: a clip may start recording from here."""

    t: float


@dataclass(frozen=True)
class ShelfChange:
    """The area moved from ``entry_t`` to ``exit_t`` and settled ``share`` different."""

    entry_t: float
    exit_t: float
    share: float


@dataclass(frozen=True)
class ShelfSettled:
    """The motion that began at ``entry_t`` ended without a shelf change (``reason``)."""

    entry_t: float
    reason: str


ShelfEvent = ShelfOnset | ShelfChange | ShelfSettled


def area_map(frame: np.ndarray, area: NormalizedBox, width: int) -> np.ndarray | None:
    """The watched area as a small blurred grey map, or None when it is empty."""
    height, frame_width = frame.shape[:2]
    left, top = round(area.x * frame_width), round(area.y * height)
    right = min(frame_width, round((area.x + area.width) * frame_width))
    bottom = min(height, round((area.y + area.height) * height))
    if right - left < 2 or bottom - top < 2:
        return None
    crop = frame[top:bottom, left:right]
    grey = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
    map_height = max(2, round(width * (bottom - top) / (right - left)))
    small = cv2.resize(grey, (width, map_height), interpolation=cv2.INTER_AREA)
    return cv2.GaussianBlur(small.astype(np.float32), (3, 3), 0)


def _centred(values: np.ndarray) -> np.ndarray:
    return values - float(values.mean())


class ShelfChangeDetector:
    """One camera's settled shelf and the motion since. Not thread-safe; one per pipeline."""

    def __init__(self, config: ShelfChangeConfig | None = None) -> None:
        self.config = config or ShelfChangeConfig()
        self._settled: np.ndarray | None = None
        self._previous: np.ndarray | None = None
        self._onset_t: float | None = None
        self._last_motion_t: float | None = None
        self._last_change_t = -math.inf
        self._recent: deque[float] = deque()

    @property
    def moving(self) -> bool:
        return self._onset_t is not None

    def reset(self) -> None:
        """Forget the shelf: the stream broke or the area changed."""
        self._settled = self._previous = None
        self._onset_t = self._last_motion_t = None

    def observe(self, current: np.ndarray, t: float) -> ShelfEvent | None:
        """Feed the area's map at frame time ``t``; at most one event a frame."""
        if not math.isfinite(t):
            raise ValueError("a frame time must be finite")
        previous, self._previous = self._previous, current
        if previous is None or previous.shape != current.shape:
            self._settled = current
            self._onset_t = self._last_motion_t = None
            return None
        moved = float(np.mean(np.abs(current - previous) >= self.config.motion_level))
        if moved >= self.config.motion_share:
            self._last_motion_t = t
            if self._onset_t is None:
                self._onset_t = t
                return ShelfOnset(t)
            return None
        if self._onset_t is None:
            # Still: the shelf as it is now, following slow light changes.
            self._settled = current
            return None
        assert self._last_motion_t is not None
        if t - self._last_motion_t < self.config.settle_s:
            return None
        entry_t, exit_t = self._onset_t, self._last_motion_t
        before, self._settled = self._settled, current
        self._onset_t = self._last_motion_t = None
        return self._judge(before, current, entry_t, exit_t)

    def _judge(
        self, before: np.ndarray | None, after: np.ndarray, entry_t: float, exit_t: float
    ) -> ShelfChange | ShelfSettled:
        config = self.config
        duration = exit_t - entry_t
        if duration < config.min_motion_s:
            return ShelfSettled(entry_t, "brief")
        if duration > config.max_motion_s:
            return ShelfSettled(entry_t, "long")
        if before is None or before.shape != after.shape:
            return ShelfSettled(entry_t, "no_reference")
        changed = float(np.mean(np.abs(_centred(after) - _centred(before)) >= config.change_level))
        if changed < config.min_change_share:
            return ShelfSettled(entry_t, "unchanged")
        if changed > config.max_change_share:
            return ShelfSettled(entry_t, "whole_scene")
        if exit_t - self._last_change_t < config.min_gap_s:
            return ShelfSettled(entry_t, "too_soon")
        while self._recent and exit_t - self._recent[0] >= 3600.0:
            self._recent.popleft()
        if len(self._recent) >= config.hourly_cap:
            return ShelfSettled(entry_t, "hourly_cap")
        self._last_change_t = exit_t
        self._recent.append(exit_t)
        return ShelfChange(entry_t, exit_t, round(changed, 4))
