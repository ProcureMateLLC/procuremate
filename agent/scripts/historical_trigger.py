"""Replay-only adapters for the committed historical pose comparison fixtures.

These pure trackers consume saved numeric detections. They do not load model
weights or perform pose inference and are not included in the desktop runtime.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, replace
from typing import Protocol

import numpy as np

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import HandDetection, HandDetector, Region, fingers
from procuremate_agent.inference.pose import PoseUnavailableError
from procuremate_agent.inference.reach import Point, PoseSample, ReachConfig, depth_in
from procuremate_agent.inference.trigger import HANDS, Trigger

# Provenance of the saved pose outputs, not a runtime model configuration.
DYNAMIC_INPUT_EDGE = 320
_LEFT_SHOULDER = 5
_RIGHT_SHOULDER = 6
_LEFT_ELBOW = 7
_RIGHT_ELBOW = 8
_LEFT_WRIST = 9
_RIGHT_WRIST = 10


@dataclass(frozen=True)
class PosePerson:
    """One model detection in frame-relative coordinates."""

    score: float
    box: tuple[float, float, float, float]  # x, y, width, height
    keypoints: tuple[tuple[float, float, float], ...]  # x, y, confidence

    @property
    def center(self) -> tuple[float, float]:
        x, y, width, height = self.box
        return x + width / 2, y + height / 2


class RecordedPoseModel(Protocol):
    @property
    def model_id(self) -> str: ...
    @property
    def input_size(self) -> tuple[int, int]: ...
    def infer(self, frame: np.ndarray) -> list[PosePerson]: ...


@dataclass
class _Track:
    track_id: int
    center: tuple[float, float]
    last_seen: float
    missed: int = 0


class PoseTracker:
    """Small non-identifying tracker that stabilizes model row order.

    IDs live only for the current camera process and are never sent or stored.
    They exist solely to prevent two people at the shelf from sharing a reach
    state machine.

    A person is forgotten only once unseen for ``max_age_s`` AND reported
    missing ``closing_samples`` times: a reach closes on a count of inactive
    samples, and at the 2.5-4 fps the runtime measures, one second alone is too
    few to close it. Until then the person can still be matched, so a detection
    dropout mid-reach continues the same reach rather than starting a second one.
    """

    def __init__(
        self,
        *,
        max_distance: float = 0.25,
        max_age_s: float = 1.0,
        closing_samples: int = 4,
    ) -> None:
        if not 0 < max_distance <= math.sqrt(2):
            raise ValueError("max_distance must be within frame bounds")
        if max_age_s <= 0:
            raise ValueError("max_age_s must be positive")
        if closing_samples < 1:
            raise ValueError("closing_samples must be at least 1")
        self._max_distance = max_distance
        self._max_age_s = max_age_s
        self._closing_samples = closing_samples
        self._tracks: dict[int, _Track] = {}
        self._next_id = 1

    @staticmethod
    def _distance(a: tuple[float, float], b: tuple[float, float]) -> float:
        return math.hypot(a[0] - b[0], a[1] - b[1])

    def assign(self, people: list[PosePerson], t: float) -> list[tuple[int, PosePerson | None]]:
        if not math.isfinite(t):
            raise ValueError("pose timestamp must be finite")
        self._tracks = {
            track_id: track
            for track_id, track in self._tracks.items()
            if t - track.last_seen <= self._max_age_s or track.missed < self._closing_samples
        }
        unmatched_tracks = set(self._tracks)
        assigned: list[tuple[int, PosePerson | None]] = []
        for person in sorted(people, key=lambda candidate: candidate.score, reverse=True):
            nearest = min(
                unmatched_tracks,
                key=lambda track_id: self._distance(
                    self._tracks[track_id].center,
                    person.center,
                ),
                default=None,
            )
            too_far = (
                nearest is not None
                and self._distance(
                    self._tracks[nearest].center,
                    person.center,
                )
                > self._max_distance
            )
            if nearest is None or too_far:
                nearest = self._next_id
                self._next_id += 1
            else:
                unmatched_tracks.remove(nearest)
            self._tracks[nearest] = _Track(nearest, person.center, t)
            assigned.append((nearest, person))

        # A missing detection has to emit an inactive sample; otherwise an open
        # reach would never receive the close samples that finish it.
        for track_id in sorted(unmatched_tracks):
            self._tracks[track_id].missed += 1
            assigned.append((track_id, None))
        return assigned


class MoveNetPoseSampler:
    """Per-camera tracker that turns model detections into left/right-arm samples."""

    def __init__(self, model: RecordedPoseModel, tracker: PoseTracker | None = None) -> None:
        self._model = model
        self._tracker = tracker or PoseTracker()

    @property
    def input_size(self) -> tuple[int, int]:
        return self._model.input_size

    @staticmethod
    def _sample(
        t: float,
        person_id: int,
        person: PosePerson | None,
        *,
        arm: int,
    ) -> PoseSample:
        # Separate arm ids keep a person's left and right wrist from being
        # joined into one synthetic reach. The base track is still stable.
        sample_id = person_id * 2 + arm
        if person is None:
            return PoseSample(t=t, person=sample_id, wrist=None, wrist_visibility=0.0)
        elbow_index, wrist_index = (
            (_LEFT_ELBOW, _LEFT_WRIST) if arm == 0 else (_RIGHT_ELBOW, _RIGHT_WRIST)
        )
        wrist_x, wrist_y, wrist_score = person.keypoints[wrist_index]
        elbow_x, elbow_y, elbow_score = person.keypoints[elbow_index]
        # box is (x, y, width, height) in frame-relative units, so its height
        # is already the fraction of the frame the person spans.
        _, _, _, box_height = person.box
        return PoseSample(
            t=t,
            person=sample_id,
            wrist=(wrist_x, wrist_y),
            wrist_visibility=wrist_score,
            elbow=(elbow_x, elbow_y),
            elbow_visibility=elbow_score,
            body_scale=box_height if box_height > 0 else None,
            shoulder_span=person.keypoints[_LEFT_SHOULDER][0]
            - person.keypoints[_RIGHT_SHOULDER][0],
        )

    def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
        assignments = self._tracker.assign(self._model.infer(frame), t)
        return [
            self._sample(t, track_id, person, arm=arm)
            for track_id, person in assignments
            for arm in (0, 1)
        ]


# A MoveNet wrist this sure is at least reported; below it there is nothing to back.
PALM_BACKING_MIN_WRIST = 0.2
# The palm's wrist or knuckle must be within one palm-box height of MoveNet's wrist.
PALM_BACKING_MAX_PALM_HEIGHTS = 1.0
# The palm's fingers really inside the watched area: the hand trigger's minimum depth.
PALM_BACKING_MIN_FINGER_DEPTH = 0.2
# A person whose shoulders squarely face the camera is not reaching into the
# storage it looks at: they are showing an item, waving or turning to leave.
# Shoulder span over body height; on the test doorway footage the backings of
# products shown sat at 0.31-0.49 and real reaches, made with the back to the
# camera, mostly under 0.2. A reach from beside the storage is not like that: a
# fridge take from beside its open door read 0.21-0.35. Only unsure wrists are
# held to this, so that take, made with sure wrists, was unaffected.
PALM_BACKING_MAX_FACING = 0.3
# Part of the trigger's identity, and so of the accepted recognition policy.
PALM_BACKING_RULE = "palm-backed-wrists-v2"


def facing(sample: PoseSample, aspect: float) -> float | None:
    """How squarely the sample's person faces the camera, or None without shoulders."""
    if sample.shoulder_span is None or not sample.body_scale:
        return None
    return sample.shoulder_span * aspect / sample.body_scale


def back_wrists(
    samples: list[PoseSample],
    palms: list[HandDetection],
    area: NormalizedBox,
    *,
    aspect: float,
    open_visibility: float,
) -> list[PoseSample]:
    """Raise each wrist a palm inside the area vouches for to the opening level.

    Seen from across the room, MoveNet often finds the arm reaching into the
    storage but is unsure of the wrist (under 0.65), so the reach never opens:
    on the test doorway footage it found 13 of 41 actions. A palm the palm detector
    finds independently, with its fingers inside the area and next to that wrist,
    is the evidence the wrist lacked; backed this way the doorway found 28 of 41
    with 7 false alarms against 5. Each palm backs at most one wrist, the nearest.
    Distances are in frame heights, so ``aspect`` is the frame's width / height.
    The unsure wrist of a person squarely facing the camera is never backed: they
    are showing an item or waving (doorway false alarms 7 -> 5). A confident wrist
    keeps its palm either way.
    """
    inside = [
        palm for palm in palms if depth_in(area, fingers(palm)) >= PALM_BACKING_MIN_FINGER_DEPTH
    ]

    def distance(a: Point, b: Point) -> float:
        return math.hypot((a[0] - b[0]) * aspect, a[1] - b[1])

    pairs = sorted(
        (min(distance(sample.wrist, palm.wrist), distance(sample.wrist, palm.palm)), i, j)
        for i, sample in enumerate(samples)
        if sample.wrist is not None
        and sample.wrist_visibility >= PALM_BACKING_MIN_WRIST
        and not (
            sample.wrist_visibility < open_visibility
            and (turned := facing(sample, aspect)) is not None
            and turned > PALM_BACKING_MAX_FACING
        )
        for j, palm in enumerate(inside)
    )
    out = list(samples)
    used_samples: set[int] = set()
    used_palms: set[int] = set()
    for gap, i, j in pairs:
        if gap > PALM_BACKING_MAX_PALM_HEIGHTS * inside[j].box[3]:
            continue
        if i in used_samples or j in used_palms:
            continue
        used_samples.add(i)
        used_palms.add(j)
        out[i] = replace(out[i], wrist_visibility=max(out[i].wrist_visibility, open_visibility))
    return out


class PalmBackedPoseSampler:
    """MoveNet samples whose unsure wrists the palm detector can vouch for.

    Satisfies ``PoseSampler``. The palm detector runs only on frames where some
    wrist is reported but unsure, so a frame nobody reaches in costs nothing
    extra, and a palm detector fault leaves the frame exactly as MoveNet saw it.
    """

    def __init__(
        self,
        pose: MoveNetPoseSampler,
        palms: HandDetector,
        *,
        area: NormalizedBox,
        region: Region,
        open_visibility: float,
    ) -> None:
        self._pose = pose
        self._palms = palms
        self._area = area
        self._region = region
        self._open_visibility = open_visibility

    @property
    def input_size(self) -> tuple[int, int]:
        return self._pose.input_size

    def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
        samples = self._pose.sample(frame, t)
        if not any(
            s.wrist is not None
            and PALM_BACKING_MIN_WRIST <= s.wrist_visibility < self._open_visibility
            for s in samples
        ):
            return samples
        try:
            palms = self._palms.detect(frame, self._region)
        except PoseUnavailableError:
            return samples
        height, width = frame.shape[:2]
        return back_wrists(
            samples, palms, self._area, aspect=width / height, open_visibility=self._open_visibility
        )


# The historical receipt selected its trigger from the configured area size.
POSE = Trigger("pose", ReachConfig())
CLOSE_MOUNT_MIN_AREA = 0.35


def choose_trigger(area: NormalizedBox) -> Trigger:
    return HANDS if area.width * area.height >= CLOSE_MOUNT_MIN_AREA else POSE


@dataclass(frozen=True)
class HandCropConfig:
    # Person height stays stable when the reaching forearm is foreshortened.
    body_fraction: float = 0.35
    edge_fraction: float = 0.22
    pair_offset: float = 0.35
    min_edge_px: int = 64
    max_time_gap_s: float = 0.55
    max_edge_fraction: float = 0.5

    def __post_init__(self) -> None:
        for name in ("body_fraction", "edge_fraction", "max_edge_fraction"):
            if not 0 < getattr(self, name) <= 1:
                raise ValueError(f"{name} must be within 0..1")
        if not 0 <= self.pair_offset <= 1:
            raise ValueError("pair_offset must be within 0..1")
        if self.min_edge_px < 2:
            raise ValueError("min_edge_px must be at least 2")
        if not math.isfinite(self.max_time_gap_s) or self.max_time_gap_s <= 0:
            raise ValueError("max_time_gap_s must be finite and positive")
