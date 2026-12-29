"""Bundled MediaPipe palm detection and local hand tracking for shelf reaches.

The detector's normalized observations feed the shared reach segmenter. Frames
stay in-process; only completed reach clips pass to the cloud reader. A hand
held toward the lens throughout a reach is recorded in local diagnostics.

The full-range BlazePalm detector is converted to ONNX and decoded using its
192x192 letterboxed RGB input, 2016 SSD anchors and weighted suppression.
"""

from __future__ import annotations

import hashlib
import math
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import cv2
import numpy as np

from procuremate_agent.inference.pose import PoseUnavailableError, Session
from procuremate_agent.inference.reach import Point, PoseSample

Region = tuple[float, float, float, float]  # x, y, width, height in frame-relative units

#: The palm model's square input edge: a region is letterboxed into it.
PALM_INPUT_PX = 192
_INPUT = PALM_INPUT_PX
_ANCHORS = 2016
_VALUES = 18
_WRIST = 0
_MIDDLE_KNUCKLE = 2


def _anchors() -> np.ndarray:
    # SsdAnchorsCalculator: strides 8,16,16,16; fixed-size anchors with aspect
    # 1.0 plus the interpolated scale give two per cell per layer, and equal
    # consecutive strides share one grid (24x24x2 + 12x12x6 = 2016).
    centres: list[tuple[float, float]] = []
    for stride, per_cell in ((8, 2), (16, 6)):
        cells = math.ceil(_INPUT / stride)
        for row in range(cells):
            for column in range(cells):
                centres.extend([((column + 0.5) / cells, (row + 0.5) / cells)] * per_cell)
    return np.asarray(centres, dtype=np.float32)


PALM_ANCHORS = _anchors()


@dataclass(frozen=True)
class HandDetection:
    """One palm in frame-relative coordinates."""

    score: float
    box: Region
    wrist: Point
    #: The middle finger's knuckle: the part of the hand that goes deepest into
    #: a shelf, and the point measured against the watched area.
    palm: Point


class HandDetector(Protocol):
    @property
    def model_id(self) -> str: ...

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]: ...


class PalmDetectorRunError(PoseUnavailableError):
    """The shared palm model could not run or returned an invalid model output."""


class PalmDetectorModel:
    """Thread-safe BlazePalm decoder over one shared ONNX session."""

    def __init__(
        self,
        session: Session,
        model_id: str,
        *,
        min_score: float = 0.5,
        overlap: float = 0.3,
    ) -> None:
        if not 0 < min_score < 1 or not 0 < overlap < 1:
            raise ValueError("palm score and overlap thresholds must be within 0..1")
        inputs = session.get_inputs()
        if not inputs:
            raise PoseUnavailableError("hand artifact exposes no input")
        self._session = session
        self._input = inputs[0]
        self._model_id = model_id
        self._min_score = min_score
        self._overlap = overlap
        self._lock = threading.Lock()

    @property
    def model_id(self) -> str:
        return self._model_id

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        """Palms in `frame`, searched only inside `region` when one is given."""
        if frame.ndim != 3 or frame.shape[2] != 3 or frame.shape[0] < 2 or frame.shape[1] < 2:
            raise PoseUnavailableError("hand detection needs a non-empty BGR frame")
        frame_height, frame_width = frame.shape[:2]
        left, top = 0, 0
        image = frame
        if region is not None:
            rx, ry, rw, rh = region
            left, top = round(rx * frame_width), round(ry * frame_height)
            right = min(frame_width, round((rx + rw) * frame_width))
            bottom = min(frame_height, round((ry + rh) * frame_height))
            if right - left < 2 or bottom - top < 2:
                return []
            image = frame[top:bottom, left:right]
        height, width = image.shape[:2]
        scale = _INPUT / max(height, width)
        fitted_width, fitted_height = max(1, round(width * scale)), max(1, round(height * scale))
        pad_x, pad_y = (_INPUT - fitted_width) // 2, (_INPUT - fitted_height) // 2
        canvas = np.zeros((_INPUT, _INPUT, 3), dtype=np.float32)
        fitted = cv2.resize(
            image,
            (fitted_width, fitted_height),
            interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR,
        )
        canvas[pad_y : pad_y + fitted_height, pad_x : pad_x + fitted_width] = (
            cv2.cvtColor(fitted, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        )
        try:
            with self._lock:
                outputs = self._session.run(None, {self._input.name: canvas[np.newaxis]})
        except Exception as error:  # noqa: BLE001 - any runtime fault refuses this frame
            raise PalmDetectorRunError(
                f"hand model failed to run: {type(error).__name__}"
            ) from error
        if len(outputs) < 2:
            raise PalmDetectorRunError("hand model must return regressors and scores")
        try:
            regressors = np.asarray(outputs[0], dtype=np.float32).reshape(-1, _VALUES)
            logits = np.asarray(outputs[1], dtype=np.float32).reshape(-1)
        except (TypeError, ValueError) as error:
            raise PalmDetectorRunError("hand model returned an invalid output shape") from error
        if regressors.shape[0] != _ANCHORS or logits.shape[0] != _ANCHORS:
            raise PalmDetectorRunError(
                f"hand model head must cover {_ANCHORS} anchors, got {regressors.shape[0]}"
            )

        def to_frame(x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            # Undo the letterbox, then the region, into whole-frame 0..1 units.
            fx = ((x * _INPUT - pad_x) / fitted_width * width + left) / frame_width
            fy = ((y * _INPUT - pad_y) / fitted_height * height + top) / frame_height
            return fx, fy

        scores = 1.0 / (1.0 + np.exp(-np.clip(logits, -100.0, 100.0)))
        kept = np.flatnonzero(scores >= self._min_score)
        if kept.size == 0:
            return []
        values = regressors[kept] / _INPUT
        anchors = PALM_ANCHORS[kept]
        centre_x, centre_y = values[:, 0] + anchors[:, 0], values[:, 1] + anchors[:, 1]
        half_w, half_h = values[:, 2] / 2, values[:, 3] / 2
        corners = np.stack(
            [centre_x - half_w, centre_y - half_h, centre_x + half_w, centre_y + half_h], axis=1
        )
        points = values[:, 4:].reshape(-1, 7, 2) + anchors[:, np.newaxis, :]
        detections: list[HandDetection] = []
        for members, weights in _weighted_groups(corners, scores[kept], self._overlap):
            share = weights / weights.sum()
            box = (corners[members] * share[:, np.newaxis]).sum(axis=0)
            keypoints = (points[members] * share[:, np.newaxis, np.newaxis]).sum(axis=0)
            x0, y0 = to_frame(box[0:1], box[1:2])
            x1, y1 = to_frame(box[2:3], box[3:4])
            kx, ky = to_frame(keypoints[:, 0], keypoints[:, 1])
            detections.append(
                HandDetection(
                    score=float(weights.max()),
                    box=(float(x0[0]), float(y0[0]), float(x1[0] - x0[0]), float(y1[0] - y0[0])),
                    wrist=(float(kx[_WRIST]), float(ky[_WRIST])),
                    palm=(float(kx[_MIDDLE_KNUCKLE]), float(ky[_MIDDLE_KNUCKLE])),
                )
            )
        return detections


def _weighted_groups(
    corners: np.ndarray, scores: np.ndarray, overlap: float
) -> list[tuple[np.ndarray, np.ndarray]]:
    """MediaPipe's WEIGHTED suppression: each strongest candidate absorbs its overlaps."""
    order = np.argsort(-scores)
    areas = np.clip(corners[:, 2] - corners[:, 0], 0, None) * np.clip(
        corners[:, 3] - corners[:, 1], 0, None
    )
    remaining = list(order)
    groups: list[tuple[np.ndarray, np.ndarray]] = []
    while remaining:
        best = remaining[0]
        candidates = np.asarray(remaining)
        across = np.minimum(corners[best, 2], corners[candidates, 2]) - np.maximum(
            corners[best, 0], corners[candidates, 0]
        )
        down = np.minimum(corners[best, 3], corners[candidates, 3]) - np.maximum(
            corners[best, 1], corners[candidates, 1]
        )
        shared = np.clip(across, 0, None) * np.clip(down, 0, None)
        union = areas[best] + areas[candidates] - shared
        iou = np.where(union > 0, shared / np.maximum(union, 1e-12), 0.0)
        members = candidates[iou > overlap]
        if members.size == 0:
            members = np.asarray([best])
        groups.append((members, scores[members]))
        absorbed = set(members.tolist())
        remaining = [index for index in remaining if index not in absorbed]
    return groups


# How far past the knuckles the reach is measured, as a share of the wrist-to-
# knuckle length. A hand taking stock from the end of the shelf nearest the
# person keeps its knuckles outside the watched area while its fingers are on the
# product (clip 20-10-59 and 20-13-03). On the labelled development clips 0.3
# caught 50 of 53 close-mount actions (knuckles alone: 48); 0.6 caught 51 but
# reported 9 actions twice, against 4.
FINGER_REACH = 0.3


# A palm whose middle knuckle sits closer to its wrist than this share of the palm
# box's height is foreshortened: the knuckles point at the lens. Showing a product
# to the camera keeps a hand like that for the whole reach; a reach past a camera
# at the shelf turns toward it for a few frames (re-measured 2026-10-12: at most
# 50% of a real reach's samples on the labelled close-mount clips, 25% on the
# holdout; products shown to the camera 83-100%). A camera that would drop nearly
# every reach this way reads them anyway, within an hourly cap (lens_fallback.py).
TOWARD_LENS_MAX_PALM_LENGTH = 0.8
# Part of the hand trigger's identity, and so of the accepted recognition policy.
TOWARD_LENS_RULE = "toward-lens-v1"


def palm_turned_to_lens(hand: HandDetection, aspect: float) -> bool:
    """The knuckles point at the lens. ``aspect`` is the frame's width / height."""
    (wrist_x, wrist_y), (palm_x, palm_y) = hand.wrist, hand.palm
    return (
        math.hypot((palm_x - wrist_x) * aspect, palm_y - wrist_y)
        < TOWARD_LENS_MAX_PALM_LENGTH * hand.box[3]
    )


def fingers(hand: HandDetection) -> Point:
    """Where the hand's fingers reach: just past the knuckles, away from the wrist."""
    (wrist_x, wrist_y), (palm_x, palm_y) = hand.wrist, hand.palm
    # Reaching past the edge of the picture puts the fingers at its edge.
    return (
        min(1.0, max(0.0, palm_x + FINGER_REACH * (palm_x - wrist_x))),
        min(1.0, max(0.0, palm_y + FINGER_REACH * (palm_y - wrist_y))),
    )


@dataclass(frozen=True)
class StaticPalmConfig:
    radius: float = 0.015
    still_s: float = 20.0
    min_samples: int = 50
    forget_s: float = 60.0
    box_ratio: float = 1.5

    def __post_init__(self) -> None:
        for name in ("radius", "still_s", "forget_s"):
            value = getattr(self, name)
            if not math.isfinite(value) or value <= 0:
                raise ValueError(f"{name} must be finite and positive")
        if (
            not isinstance(self.min_samples, int)
            or isinstance(self.min_samples, bool)
            or self.min_samples < 1
        ):
            raise ValueError("min_samples must be a positive integer")
        if not math.isfinite(self.box_ratio) or self.box_ratio < 1:
            raise ValueError("box_ratio must be finite and at least 1")


DEFAULT_STATIC_PALM_CONFIG = StaticPalmConfig()


@dataclass
class _StaticSpot:
    point: Point
    height: float
    last_seen: float


@dataclass
class _Arm:
    point: Point
    last_seen: float
    missed: int = 0
    #: This body's other arm has been handed out, so it is never handed out again.
    partnered: bool = False
    anchor: Point | None = None
    anchored_at: float = 0.0
    anchor_samples: int = 0


class HandSampler:
    """Per-camera source of reach samples from palm detections.

    Satisfies ``PoseSampler``. At most two hands are followed at once, by
    proximity, and a hand that appears beside one already followed becomes that
    body's other arm. A lost hand is reported missing, like a person who left the
    pose tracker, until it is both a second old and ``closing_samples`` reports
    behind, so an open reach always receives the samples that close it; until
    then it can be found again. Arm numbers are never reused: a new hand never
    inherits another hand's reach or entry.
    """

    def __init__(
        self,
        detector: HandDetector,
        *,
        region: Region | None = None,
        max_step: float = 0.45,
        max_age_s: float = 1.0,
        closing_samples: int = 4,
        hand_to_body: float = 10.0,
        static: StaticPalmConfig | None = DEFAULT_STATIC_PALM_CONFIG,
    ) -> None:
        for name, value in (
            ("max_step", max_step),
            ("max_age_s", max_age_s),
            ("hand_to_body", hand_to_body),
        ):
            if not math.isfinite(value) or value <= 0:
                raise ValueError(f"{name} must be finite and positive")
        if closing_samples < 1:
            raise ValueError("closing_samples must be at least 1")
        self._detector = detector
        self._region = region
        # A hand reaching for a high shelf crosses a quarter of a close camera's
        # picture between samples at 5 fps (clip 19-45-18, 7.0 s). The body
        # tracker's 0.25 would call that a new hand and cut the reach in two.
        self._max_step = max_step
        self._max_age_s = max_age_s
        self._closing_samples = closing_samples
        # Convert palm height into body_scale for reach segmentation. This
        # palm-scale cut treats a palm as a tenth of a person by default; it
        # does not size an image crop. Close palms can exceed a whole-person
        # frame scale, so this conversion is not capped at one.
        self._hand_to_body = hand_to_body
        self._arms: dict[int, _Arm] = {}
        self._next_body = 0
        self._static = static
        self._static_spots: list[_StaticSpot] = []
        self._static_arms: set[int] = set()

    @property
    def input_size(self) -> tuple[int, int]:
        return _INPUT, _INPUT

    def _new_arm(self) -> int:
        """The unused other arm of the one body followed, else the first of a new body."""
        if len(self._arms) == 1:
            [(arm, state)] = self._arms.items()
            if arm % 2 == 0 and not state.partnered:
                state.partnered = True
                return arm + 1
        self._next_body += 1
        return (self._next_body - 1) * 2

    def _follow(self, hands: list[HandDetection], t: float) -> dict[int, HandDetection | None]:
        """Give each followed arm its nearest hand, then new arms the strongest others.

        Nearness, not score, decides who keeps an arm: a brighter third hand (a
        reflection, a second person) must not take over a hand already being
        followed mid-reach.
        """
        self._arms = {
            arm: state
            for arm, state in self._arms.items()
            if t - state.last_seen <= self._max_age_s or state.missed < self._closing_samples
        }
        pairs = sorted(
            (math.dist(state.point, hand.palm), arm, index)
            for arm, state in self._arms.items()
            for index, hand in enumerate(hands)
            if math.dist(state.point, hand.palm) <= self._max_step
        )
        found: dict[int, HandDetection | None] = dict.fromkeys(self._arms)
        taken: set[int] = set()
        for _, arm, index in pairs:
            if found[arm] is None and index not in taken:
                found[arm] = hands[index]
                taken.add(index)
        for index in sorted(
            (i for i in range(len(hands)) if i not in taken), key=lambda i: -hands[i].score
        ):
            if len(found) >= 2:
                break
            arm = self._new_arm()
            self._arms[arm] = _Arm(hands[index].palm, t)
            found[arm] = hands[index]
        for arm, hand in found.items():
            state = self._arms[arm]
            if hand is None:
                state.missed += 1
            else:
                state.point, state.last_seen, state.missed = hand.palm, t, 0
        return found

    def take_static_arms(self) -> set[int]:
        retired, self._static_arms = self._static_arms, set()
        return retired

    def _moving_hands(self, hands: list[HandDetection], t: float) -> list[HandDetection]:
        config = self._static
        if config is None:
            return hands
        self._static_spots = [
            spot for spot in self._static_spots if t - spot.last_seen < config.forget_s
        ]
        moving: list[HandDetection] = []
        for hand in hands:
            spot = next(
                (
                    spot
                    for spot in self._static_spots
                    if math.dist(hand.palm, spot.point) <= config.radius
                    and spot.height / config.box_ratio
                    <= hand.box[3]
                    <= spot.height * config.box_ratio
                ),
                None,
            )
            if spot is None:
                moving.append(hand)
            else:
                spot.last_seen = t
        return moving

    def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
        found = self._follow(self._moving_hands(self._detector.detect(frame, self._region), t), t)
        config = self._static
        if config is not None:
            for arm, hand in list(found.items()):
                if hand is None:
                    continue
                state = self._arms[arm]
                if state.anchor is None or math.dist(hand.palm, state.anchor) > config.radius:
                    state.anchor, state.anchored_at, state.anchor_samples = hand.palm, t, 0
                state.anchor_samples += 1
                if (
                    t - state.anchored_at >= config.still_s
                    and state.anchor_samples >= config.min_samples
                ):
                    self._static_spots.append(_StaticSpot(hand.palm, hand.box[3], t))
                    del self._arms[arm]
                    del found[arm]
                    self._static_arms.add(arm)
        height, width = frame.shape[:2]
        return [
            PoseSample(t=t, person=arm, wrist=None, wrist_visibility=0.0)
            if hand is None
            else PoseSample(
                t=t,
                person=arm,
                wrist=fingers(hand),
                wrist_visibility=hand.score,
                # Use the wrist as an elbow stand-in to sustain the reach;
                # palm height below supplies its segmentation body_scale.
                elbow=hand.wrist,
                elbow_visibility=hand.score,
                body_scale=hand.box[3] * self._hand_to_body,
                toward_lens=palm_turned_to_lens(hand, width / height),
            )
            for arm, hand in sorted(found.items())
        ]


# Bundled with the helper rather than fetched: it is part of the trigger, 4.6 MB,
# and a reach rule tuned against it must ship with it. Rebuild it byte for byte
# with scripts/export_hand_model.py; provenance and licence are in assets/.
BUNDLED_HAND_MODEL = Path(__file__).with_name("assets") / "palm_detection_full.onnx"
HAND_MODEL_SHA256 = "2fddf9e20100bf227f7d2911273229a81d3cdd19052463dfb82fa3e490245802"
HAND_MODEL_ID = f"mediapipe/palm-detection-full/v0.10.21/onnx-opset17/sha256:{HAND_MODEL_SHA256}"


def load_bundled_hand_model(path: Path = BUNDLED_HAND_MODEL) -> PalmDetectorModel:
    """Load the palm detector shipped with the helper, refusing any other bytes."""
    try:
        data = path.read_bytes()
    except OSError as error:
        raise PoseUnavailableError("the bundled hand model is missing") from error
    if hashlib.sha256(data).hexdigest() != HAND_MODEL_SHA256:
        raise PoseUnavailableError("the bundled hand model does not match its pinned hash")
    return load_hand_model(path, HAND_MODEL_ID)


def load_hand_model(path: Path, model_id: str) -> PalmDetectorModel:
    """Load a verified palm-detector ONNX artifact."""
    if not path.is_file():
        raise PoseUnavailableError(f"no verified hand artifact installed for {model_id!r}")
    try:
        import onnxruntime  # noqa: PLC0415 - heavy optional runtime stays lazy
    except ImportError as error:
        raise PoseUnavailableError("onnxruntime is not installed on this helper") from error
    try:
        session = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    except Exception as error:  # noqa: BLE001
        raise PoseUnavailableError(
            f"could not load hand artifact: {type(error).__name__}"
        ) from error
    return PalmDetectorModel(session, model_id)
