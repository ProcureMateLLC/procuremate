"""View alignment diagnostics; never an input to a counting decision.

A learned reference is a coarse edge outline of the camera's view, 96 values
wide. It may be kept on this computer between Helper runs (WS11-D4 = b) so a
camera bumped while the computer was off is still caught. It is never logged,
uploaded or shown, and it is deleted when the camera's room or watched area
changes, the camera leaves this Helper, or the workspace switches.
"""

from __future__ import annotations

import math
import os
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, TypedDict

import cv2
import numpy as np

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.scene_check")

SceneState = Literal["learning", "steady", "moved", "unclear"]


@dataclass(frozen=True)
class SceneCheckConfig:
    signature_width: int = 96
    learn_samples: int = 15
    learn_every_s: float = 4.0
    check_every_s: float = 60.0
    min_response: float = 0.2
    moved_area_share: float = 0.25
    steady_area_share: float = 0.10
    moved_checks: int = 10
    steady_checks: int = 3
    unclear_checks: int = 30

    def __post_init__(self) -> None:
        for count in (
            self.signature_width,
            self.learn_samples,
            self.moved_checks,
            self.steady_checks,
            self.unclear_checks,
        ):
            if isinstance(count, bool) or not isinstance(count, int) or count < 1:
                raise ValueError("scene sample counts must be positive integers")
        if self.signature_width < 2:
            raise ValueError("scene signature must have at least two columns")
        for interval in (self.learn_every_s, self.check_every_s):
            if not math.isfinite(interval) or interval <= 0:
                raise ValueError("scene sampling intervals must be finite and positive")
        if not 0 < self.min_response <= 1:
            raise ValueError("scene response threshold must be in (0, 1]")
        if not (
            math.isfinite(self.moved_area_share)
            and 0 < self.steady_area_share < self.moved_area_share
        ):
            raise ValueError("scene steady threshold must be below the moved threshold")


@dataclass(frozen=True)
class SceneStep:
    checked: bool
    state: SceneState
    changed: bool


class SceneReport(TypedDict):
    state: SceneState
    shift_x: float | None
    shift_y: float | None
    for_s: float


@dataclass(frozen=True)
class SceneReference:
    """A learned check's frame aspect and coarse edge outline (float16)."""

    aspect: float
    signature: np.ndarray


class SceneCheck:
    def __init__(
        self,
        area: NormalizedBox,
        config: SceneCheckConfig | None = None,
        *,
        on_learned: Callable[[SceneReference], None] | None = None,
    ) -> None:
        self._area = area
        self._config = config or SceneCheckConfig()
        self._on_learned = on_learned
        self._state: SceneState = "learning"
        self._state_at: float | None = None
        self._last_t = 0.0
        self._aspect: float | None = None
        self._last_sample: float | None = None
        self._learning: list[np.ndarray] = []
        self._reference: np.ndarray | None = None
        self._shift: tuple[float, float] | None = None
        self._move_anchor: tuple[float, float] | None = None
        self._moved_run = self._steady_run = self._unclear_run = 0

    @classmethod
    def from_reference(
        cls,
        area: NormalizedBox,
        reference: SceneReference,
        config: SceneCheckConfig | None = None,
        *,
        on_learned: Callable[[SceneReference], None] | None = None,
    ) -> SceneCheck:
        """A check that starts steady on a kept reference and keeps checking."""
        check = cls(area, config, on_learned=on_learned)
        aspect = float(reference.aspect)
        if not (math.isfinite(aspect) and aspect > 0):
            raise ValueError("scene reference aspect must be finite and positive")
        width = check._config.signature_width
        signature = np.asarray(reference.signature)
        if signature.shape != (max(2, round(width / aspect)), width) or not bool(
            np.isfinite(signature).all()
        ):
            raise ValueError("scene reference does not fit this check")
        check._aspect = aspect
        check._reference = signature.astype(np.float32)
        check._state = "steady"
        return check

    def export_reference(self) -> SceneReference | None:
        """The learned reference to keep on this computer, or None while learning."""
        if self._reference is None or self._aspect is None:
            return None
        return SceneReference(self._aspect, self._reference.astype(np.float16))

    def _signature(self, frame: np.ndarray) -> np.ndarray:
        width = self._config.signature_width
        height = max(2, round(width / (self._aspect or (frame.shape[1] / frame.shape[0]))))
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        small = cv2.resize(gray, (width, height), interpolation=cv2.INTER_AREA).astype(np.float32)
        gradient = cv2.magnitude(
            cv2.Sobel(small, cv2.CV_32F, 1, 0), cv2.Sobel(small, cv2.CV_32F, 0, 1)
        )
        deviation = float(gradient.std())
        return np.asarray((gradient - gradient.mean()) / max(deviation, 1e-6), dtype=np.float32)

    def observe(self, frame: np.ndarray, t: float, *, quiet: bool) -> SceneStep:
        if not math.isfinite(t):
            raise ValueError("scene timestamps must be finite")
        if frame.ndim != 3 or frame.shape[2] != 3 or min(frame.shape[:2]) < 2:
            raise ValueError("scene frame must be a BGR image")
        previous = self._state
        self._last_t = t
        if self._state_at is None:
            self._state_at = t
        aspect = frame.shape[1] / frame.shape[0]
        if self._aspect is not None and abs(aspect / self._aspect - 1) > 0.01:
            self._learning.clear()
            self._reference = None
            self._last_sample = None
            self._shift = self._move_anchor = None
            self._moved_run = self._steady_run = self._unclear_run = 0
            self._state = "learning"
            self._state_at = t
            self._aspect = aspect
        if self._aspect is None:
            self._aspect = aspect
        interval = (
            self._config.learn_every_s if self._reference is None else self._config.check_every_s
        )
        if not quiet or (self._last_sample is not None and t - self._last_sample < interval):
            return SceneStep(False, self._state, self._state != previous)
        self._last_sample = t
        signature = self._signature(frame)
        if self._reference is None:
            self._learning.append(signature)
            if len(self._learning) == self._config.learn_samples:
                self._reference = np.median(np.stack(self._learning), axis=0).astype(np.float32)
                self._learning.clear()
                self._state = "steady"
                self._state_at = t
                learned = self.export_reference()
                if self._on_learned is not None and learned is not None:
                    self._on_learned(learned)
            return SceneStep(False, self._state, self._state != previous)

        height, width = signature.shape
        window = cv2.createHanningWindow((width, height), cv2.CV_32F)
        # OpenCV may apply its window in place; the learned reference must stay fixed.
        (dx, dy), response = cv2.phaseCorrelate(self._reference.copy(), signature, window)
        shift = (dx / width / self._area.width, dy / height / self._area.height)
        reliable = response >= self._config.min_response and all(math.isfinite(v) for v in shift)
        self._shift = shift if reliable else None
        distance = max(abs(value) for value in shift)
        if reliable and distance >= self._config.moved_area_share:
            self._steady_run = self._unclear_run = 0
            if (
                self._move_anchor is None
                or max(
                    abs(value - anchor)
                    for value, anchor in zip(shift, self._move_anchor, strict=True)
                )
                > 0.05
            ):
                self._move_anchor = shift
                self._moved_run = 0
            self._moved_run += 1
            if self._moved_run >= self._config.moved_checks:
                self._state = "moved"
        elif reliable and distance < self._config.steady_area_share:
            self._moved_run = self._unclear_run = 0
            self._move_anchor = None
            self._steady_run += 1
            if self._steady_run >= self._config.steady_checks:
                self._state = "steady"
        else:
            self._moved_run = self._steady_run = 0
            self._move_anchor = None
            self._unclear_run += 1
            if self._unclear_run >= self._config.unclear_checks:
                self._state = "unclear"
        changed = self._state != previous
        if changed:
            self._state_at = t
        return SceneStep(True, self._state, changed)

    def report(self) -> SceneReport:
        return {
            "state": self._state,
            "shift_x": round(self._shift[0], 2) if self._shift is not None else None,
            "shift_y": round(self._shift[1], 2) if self._shift is not None else None,
            "for_s": max(0.0, self._last_t - self._state_at) if self._state_at is not None else 0.0,
        }


_CAMERA_FILE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SUFFIX = ".npz"


class SceneReferenceStore:
    """Each camera's learned outline under ``<state dir>/scene/<camera_id>.npz``.

    A file is used only for the room and watched area it was learned for; any
    other answer deletes it. Every failure is logged by exception type only and
    treated as "nothing kept", so a check learns again instead of failing.
    """

    def __init__(self, directory: Path, *, clock: Callable[[], float] = time.time) -> None:
        self._directory = directory
        self._clock = clock
        self._lock = threading.Lock()

    def _path(self, camera_id: str) -> Path | None:
        if not _CAMERA_FILE.fullmatch(camera_id):
            return None
        return self._directory / f"{camera_id}{_SUFFIX}"

    def save(
        self, camera_id: str, room_id: str, box: NormalizedBox, reference: SceneReference
    ) -> None:
        path = self._path(camera_id)
        if path is None:
            return
        with self._lock:
            temporary = self._directory / f".{camera_id}.{uuid.uuid4().hex}.tmp"
            try:
                self._directory.mkdir(parents=True, exist_ok=True, mode=0o700)
                with open(temporary, "wb") as handle:
                    np.savez(
                        handle,
                        camera_id=np.array(camera_id),
                        room_id=np.array(room_id),
                        box=_box_array(box),
                        aspect=np.float64(reference.aspect),
                        created_at=np.float64(self._clock()),
                        signature=np.asarray(reference.signature, dtype=np.float16),
                    )
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, path)
            except (OSError, ValueError) as error:
                logger.warning("scene outline not kept (%s)", type(error).__name__)
                _unlink(temporary)

    def load(self, camera_id: str, room_id: str, box: NormalizedBox) -> SceneReference | None:
        path = self._path(camera_id)
        if path is None:
            return None
        with self._lock:
            if not path.exists():
                return None
            try:
                # Our own handle, so a file numpy refuses is closed before it is deleted.
                with open(path, "rb") as handle, np.load(handle, allow_pickle=False) as data:
                    kept_for = (str(data["camera_id"]), str(data["room_id"]))
                    kept_box = np.asarray(data["box"], dtype=np.float64)
                    aspect = float(data["aspect"])
                    signature = np.asarray(data["signature"])
            except Exception as error:  # noqa: BLE001 - a damaged file just learns again
                logger.warning(
                    "scene outline unreadable; learning again (%s)", type(error).__name__
                )
                _unlink(path)
                return None
            if (
                kept_for != (camera_id, room_id)
                or not np.array_equal(kept_box, _box_array(box))
                or signature.dtype != np.float16
                or signature.ndim != 2
            ):
                _unlink(path)
                return None
            return SceneReference(aspect, signature)

    def delete(self, camera_id: str) -> None:
        path = self._path(camera_id)
        if path is not None:
            with self._lock:
                _unlink(path)

    def keep_only(self, camera_ids: Iterable[str]) -> None:
        """Delete every kept outline (and stray temporary) not for these cameras."""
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


def _box_array(box: NormalizedBox) -> np.ndarray:
    return np.array([box.x, box.y, box.width, box.height], dtype=np.float64)


def _unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError as error:
        logger.warning("scene outline not deleted (%s)", type(error).__name__)
