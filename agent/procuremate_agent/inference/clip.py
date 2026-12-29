"""Reach clips for cloud identification (team decision 2026-09-24).

A clip is the few seconds of one camera around one reach into the watched
area: a short lead-up, the reach, and a trail after the hand came out, when a
taken product is often held up and readable. It is sampled from the in-memory
look-back, downscaled, sent once to ProcureMate's cloud recognizer, and
dropped. Nothing here writes a frame to disk, and the recorder refuses to be
serialized so no durability path can persist it by accident.

The reading that comes back is validated with the strict product contract
(``ObservedProduct``), which rejects placeholders and ungrounded identities.
It is mapped onto the reach window here before anything becomes a result.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from typing import Annotated, Any, Literal, NoReturn

import cv2
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.inference.event_monitor import FRAME_INTERVAL_S
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.rolling_buffer import (
    BufferedFrame,
    RollingBufferConfig,
    RollingFrameBuffer,
)
from procuremate_agent.inference.semantic_observation import (
    CatalogSelection,
    MovementCandidate,
    ObservedProduct,
    QuantityEvidence,
    normalize_label,
)

_DIGEST = r"^sha256:[a-f0-9]{64}$"
_OUTLINE = (0, 255, 0)  # BGR green, matching the evaluated prompt's "outlined in green"
_QUALITY_LADDER = (0, -15, -30)
_SAME_INSTANT_S = 1e-6


@dataclass(frozen=True)
class ClipConfig:
    """How much of a reach travels, and the ceilings that bound one request."""

    # Video before the hand entered the watched area (the approach, and for a
    # put-back the product on its way in) and after it left (a take held up).
    lead_s: float = 2.0
    trail_s: float = 3.0
    # 4 fps: PR #795 measured product and direction right on 13/13 cabinet
    # clips at this rate; 1 fps missed short grabs. Sample fixed deadlines from
    # the first frame, so the monitor's 5 fps feeds 4 fps rather than 2.5 fps.
    every_s: float = 0.25
    max_frames: int = 32
    max_edge: int = 768
    jpeg_quality: int = 80
    # Encoded (base64) budget for the whole request body, under the cloud's
    # 4 MB request limit with room for the JSON around it.
    max_bytes: int = 3 * 1024 * 1024
    # Two readings can disagree about the time of the same movement by this
    # much. Valid movement times are bounded by the actual clip, not the hand.
    window_slack_s: float = 1.0
    # Two clips can time one movement this far apart. Measured on the saved
    # R1/R2 replies (2026-10-10): two reads of one clip differed by up to 0.6 s
    # (6 of 31 over a 0.25 s frame), two clips of one movement by up to 0.4 s.
    same_movement_s: float = 0.5

    def __post_init__(self) -> None:
        for name in ("lead_s", "trail_s", "window_slack_s", "same_movement_s"):
            value = getattr(self, name)
            if not math.isfinite(value) or value < 0:
                raise ValueError(f"{name} must be finite and non-negative")
        if not math.isfinite(self.every_s) or not 0.05 <= self.every_s <= 10:
            raise ValueError("every_s must be within 0.05..10 seconds")
        if self.max_frames < 2:
            raise ValueError("a clip needs at least two frames")
        if not 64 <= self.max_edge <= 2048:
            raise ValueError("max_edge must be within 64..2048")
        if not 1 <= self.jpeg_quality <= 100:
            raise ValueError("jpeg_quality must be within 1..100")
        if self.max_bytes < 16 * 1024:
            raise ValueError("max_bytes is too small to carry a clip")


def _thin(frames: list[BufferedFrame], limit: int) -> list[BufferedFrame]:
    """At most ``limit`` frames, spread evenly, always keeping both ends."""
    if len(frames) <= limit:
        return list(frames)
    picks = np.linspace(0, len(frames) - 1, num=limit)
    return [frames[int(round(index))] for index in picks]


@dataclass
class ReachClipRecorder:
    """The sampled frames of one reach, held as the look-back's own JPEG bytes."""

    entry_t: float
    config: ClipConfig
    _frames: list[BufferedFrame] = field(default_factory=list, repr=False)
    exit_t: float | None = None
    # The latest segmented end, including while still open. This keeps the same
    # bounded recorder attached when a long reach's entry ages out of pose history,
    # and ends its trail when the hand is out but the reach is not yet closed.
    observed_exit_t: float | None = field(default=None, init=False)
    done: bool = False
    # The live sampling interval. It doubles each time the reach outgrows the
    # budget, so frames kept later are spaced like the ones already thinned.
    _every_s: float = field(default=0.0, repr=False)
    # The newest frame seen, kept or not, so the clip always ends where the
    # reach ended rather than one sampling interval short of it.
    _last_seen: BufferedFrame | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        self._every_s = self.config.every_s

    @classmethod
    def open(
        cls, *, entry_t: float, buffer: RollingFrameBuffer, config: ClipConfig
    ) -> ReachClipRecorder:
        """Start a recorder at ``entry_t`` with the lead-up and all since, from the look-back.

        A reach is first reported only once it has lasted and gone deep enough
        (0.4 s and 0.2 deep for a camera at the shelf), so the recorder opens after
        the hand went in; the look-back still holds those frames.
        """
        recorder = cls(entry_t=entry_t, config=config)
        recorder.catch_up(buffer.window())
        return recorder

    def catch_up(self, window: Sequence[BufferedFrame]) -> None:
        """Sample every unseen buffered frame, even when detection skips frames.

        The snapshot is oldest first. A delayed detector can recover the clip
        from the bounded look-back, without replaying old inference work.
        """
        if self.done:
            return
        seen = (
            self._last_seen.t
            if self._last_seen is not None
            else self.entry_t - self.config.lead_s - _SAME_INSTANT_S
        )
        for frame in window:
            if frame.t > seen:
                self.offer(frame)

    def _next_step(self) -> float:
        """The next deadline anchored to the first frame, without sampling drift."""
        first, last = self._frames[0].t, self._frames[-1].t
        step = math.floor((last - first + _SAME_INSTANT_S) / self._every_s)
        return first + (step + 1) * self._every_s

    def offer(self, frame: BufferedFrame) -> None:
        """Keep the first frame that reaches each deadline; skip missed deadlines.

        Nothing past the reach's own trail is kept, even before ``close``: a reach
        whose decision waits on a partner hand still in the shelf would otherwise
        take every newer frame and thin its own away.
        """
        if self.done:
            return
        end = self.exit_t if self.exit_t is not None else self.observed_exit_t
        if end is not None and frame.t > end + self.config.trail_s + _SAME_INSTANT_S:
            return
        if self._last_seen is None or frame.t > self._last_seen.t:
            self._last_seen = frame
        if self._frames and frame.t < self._next_step() - _SAME_INSTANT_S:
            return
        self._frames.append(frame)
        # A browse can run for a minute. Hold at most twice the budget so the
        # bytes retained per reach stay bounded: drop every other frame and
        # sample half as often from here on, which keeps the spacing even.
        if len(self._frames) > 2 * self.config.max_frames:
            self._frames = self._frames[::2] + (
                [self._frames[-1]] if len(self._frames) % 2 == 0 else []
            )
            self._every_s *= 2

    def close(self, *, exit_t: float) -> None:
        self.exit_t = exit_t
        # The detector may close a reach after newer frames entered the buffer.
        # Keep only its configured trail, not later unrelated actions.
        end = exit_t + self.config.trail_s + _SAME_INSTANT_S
        self._frames = [frame for frame in self._frames if frame.t <= end]
        if self._last_seen is not None and self._last_seen.t > end:
            self._last_seen = self._frames[-1] if self._frames else None
        self._keep_last_seen()

    def _keep_last_seen(self) -> None:
        last = self._last_seen
        if last is not None and self._frames and last.t > self._frames[-1].t:
            self._frames.append(last)
            self._frames = _thin(self._frames, 2 * self.config.max_frames)

    def due(self, t: float) -> bool:
        return self.exit_t is not None and t >= self.exit_t + self.config.trail_s

    def finish(self) -> None:
        self._keep_last_seen()
        self._frames = _thin(self._frames, self.config.max_frames)
        self.done = True

    def frames(self) -> list[BufferedFrame]:
        return _thin(self._frames, self.config.max_frames)

    @property
    def retained_frames(self) -> int:
        return len(self._frames)

    @property
    def retained_bytes(self) -> int:
        return sum(len(frame.jpeg) for frame in self._frames)

    def __reduce__(self) -> NoReturn:
        raise TypeError("reach clips must remain in memory")


def _decode(frame: BufferedFrame) -> np.ndarray:
    image = cv2.imdecode(np.frombuffer(frame.jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None or image.ndim != 3 or image.shape[2] != 3:
        raise ValueError("a clip frame could not be decoded")
    return image


def _prepare(image: np.ndarray, area: NormalizedBox | None, max_edge: int) -> np.ndarray:
    height, width = image.shape[:2]
    if area is not None:
        # One fixed crop throughout the clip keeps the shelf stable while
        # preserving approach/withdrawal context on every side of the ROI.
        left = min(width - 1, max(0, math.floor(round((area.x - area.width / 2) * width, 6))))
        top = min(height - 1, max(0, math.floor(round((area.y - area.height / 2) * height, 6))))
        right = min(width, max(left + 1, math.ceil(round((area.x + 1.5 * area.width) * width, 6))))
        bottom = min(
            height, max(top + 1, math.ceil(round((area.y + 1.5 * area.height) * height, 6)))
        )
        image = image[top:bottom, left:right].copy()
        thickness = max(2, round(max(image.shape[:2]) / 400))
        cv2.rectangle(
            image,
            (round(area.x * width) - left, round(area.y * height) - top),
            (
                round((area.x + area.width) * width) - left,
                round((area.y + area.height) * height) - top,
            ),
            _OUTLINE,
            thickness,
        )
        height, width = image.shape[:2]
    scale = min(1.0, max_edge / max(height, width))
    if scale < 1.0:
        image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return image


def encode_clip(
    frames: list[BufferedFrame], *, area: NormalizedBox | None, config: ClipConfig
) -> list[dict[str, Any]]:
    """The wire frames: ``{"t": seconds from the first frame, "jpeg_b64": ...}``.

    A fixed crop expands the watched area by half its width/height on every
    side and outlines the original area. Frames are downscaled to ``max_edge``,
    limited to ``max_frames``, and the encoded total is held under
    ``max_bytes`` by lowering quality first and thinning frames second. A frame
    that cannot be decoded refuses the whole clip: partial clips mislead.
    """
    if len(frames) < 2:
        raise ValueError("a clip needs at least two frames")
    frames = _thin(frames, config.max_frames)
    images = [_prepare(_decode(frame), area, config.max_edge) for frame in frames]
    t0 = frames[0].t
    stamps = [frame.t - t0 for frame in frames]
    kept = list(range(len(images)))
    while True:
        for step in _QUALITY_LADDER:
            quality = max(20, config.jpeg_quality + step)
            parts: list[dict[str, Any]] = [
                {
                    "t": round(stamps[index], 3),
                    "jpeg_b64": base64.b64encode(
                        encode_jpeg(images[index], quality=quality)
                    ).decode("ascii"),
                }
                for index in kept
            ]
            if sum(len(part["jpeg_b64"]) for part in parts) <= config.max_bytes:
                return parts
        if len(kept) <= 2:
            raise ValueError("two frames alone exceed the clip byte budget")
        picks = np.linspace(0, len(kept) - 1, num=max(2, (len(kept) + 1) // 2))
        kept = [kept[int(round(index))] for index in picks]


Seconds = Annotated[float, Field(ge=0, le=28_800, allow_inf_nan=False)]


class ClipMovement(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    seconds: Seconds
    direction: Literal["removed", "added", "uncertain"]
    product: ObservedProduct | None
    catalog_selection: CatalogSelection | None = None
    quantity_evidence: QuantityEvidence | None = None

    @model_validator(mode="after")
    def checked_stock_quantity(self) -> ClipMovement:
        if self.quantity_evidence is not None and (
            self.product is None or not self.quantity_evidence.agrees(self.product, self.direction)
        ):
            raise ValueError("stock evidence must agree with the movement")
        return self


class _Timed(BaseModel):
    """Preserve attribution time when another field failed strict validation."""

    model_config = ConfigDict(extra="ignore", strict=True, frozen=True)

    seconds: Seconds


class ClipRecognition(BaseModel):
    """The strict reply envelope; validate movements individually with read_movement."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    movements: list[Any]
    model_id: str = Field(pattern=_DIGEST)
    policy_id: str = Field(pattern=_DIGEST)

    @field_validator("movements")
    @classmethod
    def bounded(cls, value: list[Any]) -> list[Any]:
        if len(value) > 50:
            raise ValueError("a clip reading carries at most 50 movements")
        return value


#: Why a movement broke the reply contract: its shape, or a readable identity
#: the transcribed label does not support (``ObservedProduct.ground_identity``).
MovementFault = Literal["schema_invalid", "grounding_invalid"]


def read_movement_with_fault(
    raw: object,
) -> tuple[float | None, ClipMovement | None, MovementFault | None]:
    """``read_movement``, plus why a movement it cannot use broke the contract.

    The reason only feeds the heartbeat loss counters; the seconds and the
    movement are exactly what ``read_movement`` returns.
    """
    try:
        movement = ClipMovement.model_validate(raw)
    except ValidationError as error:
        fault: MovementFault = (
            "grounding_invalid"
            if all(
                problem["type"] == "value_error" and problem["loc"] == ("product",)
                for problem in error.errors()
            )
            else "schema_invalid"
        )
        try:
            return _Timed.model_validate(raw).seconds, None, fault
        except ValidationError:
            return None, None, fault
    return movement.seconds, movement, None


def read_movement(raw: object) -> tuple[float | None, ClipMovement | None]:
    """Validate one movement without losing valid neighbors when its product is invalid.

    Grounding uses the strict product contract (``ObservedProduct``). A timed invalid movement
    can become a review question instead of silently removing the whole clip.
    """
    seconds, movement, _fault = read_movement_with_fault(raw)
    return seconds, movement


def movement_candidate(movement: ClipMovement) -> MovementCandidate:
    """One movement in the local reducer's vocabulary, so one publisher serves both."""
    product = movement.product
    if movement.direction == "uncertain":
        return MovementCandidate(
            "movement_unresolved", catalog_selection=movement.catalog_selection
        )
    if product is None or not product.identity_readable:
        return MovementCandidate(
            "identity_unreadable", catalog_selection=movement.catalog_selection
        )
    if product.brand and normalize_label(product.name) == normalize_label(product.brand):
        selection = movement.catalog_selection
        # A brand alone names no product. But a reading that wrote the brand into
        # the name field, read a variant and matched a row of the room's list
        # ("LISTERINE" / "LISTERINE" / "TOTAL CARE" on R2 19-51-23) names it in
        # name and variant: drop the repeated brand, not the reading. A person
        # still confirms the match; every observed word stays in name and variant.
        if not product.variant or selection is None or selection.status != "matched":
            return MovementCandidate("identity_incomplete", catalog_selection=selection)
        product = ObservedProduct.model_validate({**product.model_dump(), "brand": ""})
    direction: Literal["taken", "added"] = "taken" if movement.direction == "removed" else "added"
    return MovementCandidate(
        "observed_movement",
        product,
        product.quantity,
        direction,
        catalog_selection=movement.catalog_selection,
        quantity_evidence=movement.quantity_evidence,
    )


def clip_policy_id(
    *,
    cloud_policy_id: str,
    pose_model_id: str | None,
    clip: ClipConfig,
    pipeline: dict[str, Any],
) -> str:
    """Bind the cloud's reading policy AND every local rule that fed it.

    Acceptance in the database is keyed on this pair, so a change to the clip
    sampling, the reach rules or the cloud prompt each yields a new id that the
    organization's accepted policy no longer matches.
    """
    policy = {
        "contract": "semantic-clip-v1",
        "static_palm": "still-palm-spot-ignored-v1",
        "cloud_policy": cloud_policy_id,
        "pose_model": pose_model_id,
        "clip": asdict(clip),
        "sampling": "anchored-deadlines-all-buffered-own-trail-v3",
        "framing": "fixed-roi-half-context-v2",
        "reading": "per-movement-strict-grounding-counted-stock-v4",
        "monitor": {
            "frame_interval_s": FRAME_INTERVAL_S,
            "cadence": "fixed-deadline-no-catch-up-v2",
            "look_back": asdict(RollingBufferConfig()),
        },
        "pipeline": pipeline,
        "window": "sent-clip-bounds-nearest-reach-ownership-v7",
        # A rule implemented in code has no setting to show its change: bump its
        # tag here whenever CameraReachPipeline decides differently.
        "arm_selection": "deepest-unshown-independent-partner-direct-overlap-closed-first-v7",
        # A low-score palm that keeps moving may also open a reach; it never delays a
        # confident one (reach.py _opens).
        "reach_opening": "strict-or-steady-moving-validated-suffix-v2",
        "reach_timing": "inclusive-microsecond-boundaries-v1",
        "reach_splitting": "peak-trough-or-palm-scale-withdrawal-v1",
        # Which reaches are set aside as shown to the lens: the share rule, unless the
        # camera's recent reaches engage its hourly-capped fallback (lens_fallback.py).
        "lens_drop": "share-rule-capped-fallback-independent-non-lens-partner-v3",
    }
    encoded = json.dumps(policy, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return "sha256:" + hashlib.sha256(encoded.encode()).hexdigest()
