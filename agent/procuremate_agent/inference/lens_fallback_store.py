"""Each camera's toward-lens fallback, kept across Helper restarts.

The fallback (``lens_fallback.py``) engages only after a full window of judged
reaches. Held in memory alone, every Helper restart started it cold, so on a mount
whose real reaches face the lens the first 15 to 19 reaches after each restart were
dropped as held to the lens before it engaged again. This keeps its window, whether
it is engaged, and the fallback reads spent in the last hour under
``<state dir>/lens/<camera_id>.json``, for the room, watched area and settings they
were judged under, like the scene outline beside it. Any other answer deletes the
file and the camera starts cold, as before.

Nothing here leaves the computer: the file holds yes/no answers and send times.
Every failure is logged by exception type only and treated as "nothing kept".
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.lens_fallback import (
    HOUR_S,
    LensDecision,
    LensFallback,
    LensFallbackConfig,
)
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.lens_fallback_store")

_CAMERA_FILE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SUFFIX = ".json"
_VERSION = 1


@dataclass(frozen=True)
class LensFallbackState:
    """What a camera's fallback has judged: oldest answer first, and how long ago (in
    seconds) each fallback read of the last hour was sent."""

    recent: tuple[bool, ...]
    engaged: bool
    sent_ago_s: tuple[float, ...]


class PersistentLensFallback(LensFallback):
    """A :class:`LensFallback` that starts from a kept state and reports each change.

    ``now`` is the camera clock's current time, the clock ``decide`` is given, so a
    kept send time still counts against the hour it was spent in.
    """

    def __init__(
        self,
        config: LensFallbackConfig | None = None,
        *,
        restored: LensFallbackState | None = None,
        now: float = 0.0,
        on_change: Callable[[LensFallbackState], None] | None = None,
    ) -> None:
        super().__init__(config)
        self._on_change = on_change
        self._save_lock = threading.Lock()
        if restored is not None:
            with self._lock:
                self._recent.extend(restored.recent[-self.config.window :])
                self._engaged = restored.engaged
                self._sent_at.extend(
                    now - ago for ago in sorted(restored.sent_ago_s, reverse=True) if ago < HOUR_S
                )

    def decide(self, would_hold: bool, *, t: float) -> LensDecision:
        decision = super().decide(would_hold, t=t)
        if self._on_change is not None:
            # One camera's reaches are judged in order; the lock only stops an
            # older snapshot overwriting a newer one if two ever raced.
            with self._save_lock:
                self._on_change(self.state(now=t))
        return decision

    def state(self, *, now: float) -> LensFallbackState:
        with self._lock:
            return LensFallbackState(
                recent=tuple(self._recent),
                engaged=self._engaged,
                sent_ago_s=tuple(
                    max(0.0, now - sent) for sent in self._sent_at if now - sent < HOUR_S
                ),
            )


def _box_list(box: NormalizedBox) -> list[float]:
    return [float(box.x), float(box.y), float(box.width), float(box.height)]


class LensFallbackStore:
    """Each camera's kept fallback state under ``<state dir>/lens/<camera_id>.json``."""

    def __init__(self, directory: Path, *, clock: Callable[[], float] = time.time) -> None:
        self._directory = directory
        self._clock = clock
        self._lock = threading.Lock()

    def _path(self, camera_id: str) -> Path | None:
        if not _CAMERA_FILE.fullmatch(camera_id):
            return None
        return self._directory / f"{camera_id}{_SUFFIX}"

    def save(
        self,
        camera_id: str,
        room_id: str,
        box: NormalizedBox,
        config: LensFallbackConfig,
        state: LensFallbackState,
    ) -> None:
        path = self._path(camera_id)
        if path is None:
            return
        now = self._clock()
        document = {
            "version": _VERSION,
            "camera_id": camera_id,
            "room_id": room_id,
            "box": _box_list(box),
            "config": asdict(config),
            "recent": [bool(answer) for answer in state.recent],
            "engaged": bool(state.engaged),
            # Wall-clock send times: the camera clock restarts with the Helper.
            "sent_at": [now - ago for ago in state.sent_ago_s],
            "saved_at": now,
        }
        with self._lock:
            temporary = self._directory / f".{camera_id}.{uuid.uuid4().hex}.tmp"
            try:
                self._directory.mkdir(parents=True, exist_ok=True, mode=0o700)
                with open(temporary, "w", encoding="utf-8") as handle:
                    json.dump(document, handle, separators=(",", ":"))
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, path)
            except (OSError, ValueError, TypeError) as error:
                logger.warning("lens fallback state not kept (%s)", type(error).__name__)
                _unlink(temporary)

    def load(
        self,
        camera_id: str,
        room_id: str,
        box: NormalizedBox,
        config: LensFallbackConfig,
    ) -> LensFallbackState | None:
        """The state kept for exactly this room, watched area and settings, or None
        (and the file deleted) for anything else."""
        path = self._path(camera_id)
        if path is None:
            return None
        with self._lock:
            if not path.exists():
                return None
            try:
                with open(path, encoding="utf-8") as handle:
                    document = json.load(handle)
                state = _read_state(document, camera_id, room_id, box, config, self._clock())
            except Exception as error:  # noqa: BLE001 - a damaged file just starts cold
                logger.warning(
                    "lens fallback state unreadable; starting cold (%s)", type(error).__name__
                )
                _unlink(path)
                return None
            if state is None:
                _unlink(path)
            return state

    def delete(self, camera_id: str) -> None:
        path = self._path(camera_id)
        if path is not None:
            with self._lock:
                _unlink(path)

    def keep_only(self, camera_ids: Iterable[str]) -> None:
        """Delete every kept state (and stray temporary) not for these cameras."""
        keep = {f"{camera_id}{_SUFFIX}" for camera_id in camera_ids}
        with self._lock:
            try:
                entries = list(self._directory.iterdir())
            except OSError:
                return
            for entry in entries:
                if entry.name not in keep and (
                    entry.name.endswith(_SUFFIX) or entry.name.endswith(".tmp")
                ):
                    _unlink(entry)


def _read_state(
    document: Any,
    camera_id: str,
    room_id: str,
    box: NormalizedBox,
    config: LensFallbackConfig,
    now: float,
) -> LensFallbackState | None:
    if not isinstance(document, dict) or document.get("version") != _VERSION:
        return None
    if (document.get("camera_id"), document.get("room_id")) != (camera_id, room_id):
        return None
    if document.get("box") != _box_list(box) or document.get("config") != asdict(config):
        return None
    recent = document.get("recent")
    engaged = document.get("engaged")
    sent_at = document.get("sent_at")
    if (
        not isinstance(recent, list)
        or len(recent) > config.window
        or not all(isinstance(answer, bool) for answer in recent)
        or not isinstance(engaged, bool)
        or not isinstance(sent_at, list)
        or len(sent_at) > config.hourly_reads
        or not all(
            isinstance(sent, int | float) and not isinstance(sent, bool) and math.isfinite(sent)
            for sent in sent_at
        )
    ):
        return None
    return LensFallbackState(
        recent=tuple(recent),
        engaged=engaged,
        # A send time ahead of this clock (the wall clock moved back) counts as now.
        sent_ago_s=tuple(max(0.0, now - sent) for sent in sent_at if now - sent < HOUR_S),
    )


def _unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
