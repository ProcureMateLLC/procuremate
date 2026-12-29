"""Record and replay numeric detector outputs without retaining pixels.

Fresh recordings contain palm inference and explicitly mark pose as not-run.
The historical fixture retains both MoveNet people and palms; its pure tracking,
backing and reach rules replay without loading a pose model. A replay must not
be presented as fresh inference or used for a different palm search region.
Whole-frame coordinates and scores are kept; pixels are not.
"""

from __future__ import annotations

import gzip
import io
import json
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import numpy as np

from procuremate_agent.inference.hands import HandDetection, HandDetector, Region
from scripts.historical_trigger import PosePerson, RecordedPoseModel

People = tuple[PosePerson, ...]
Palms = tuple[HandDetection, ...]


class NoPoseInference:
    """Fresh palm recordings explicitly contain no pose inference or synthetic people."""

    model_id = "not-run"
    input_size = (0, 0)

    def infer(self, _frame: np.ndarray) -> list[PosePerson]:
        return []


@dataclass(frozen=True)
class FrameOutputs:
    """Both models' outputs for one processed frame."""

    t: float
    people: People
    palms: Palms


@dataclass(frozen=True)
class ClipOutputs:
    """Both models' outputs for every processed frame of one recording."""

    clip: str
    #: The frames' height and width: the samplers measure distances in their aspect.
    size: tuple[int, int]
    #: Where the palm detector searched: the trigger's region for the clip's area.
    region: Region
    #: The cadence the frames were taken at.
    every_s: float
    #: The recording's frame rate and how many frames it decoded to: the frames
    #: taken at the cadence follow from them.
    source_fps: float
    source_frames: int
    pose_model: str
    pose_input: tuple[int, int]
    palm_model: str
    frames: tuple[FrameOutputs, ...]
    #: Both models on the blank frames the harness ends a recording with.
    blank_people: People
    blank_palms: Palms


def _size(picture: np.ndarray) -> tuple[int, int]:
    return int(picture.shape[0]), int(picture.shape[1])


#: Hands the recorder a model's name, the picture it ran on and what it returned.
Keep = Callable[[str, np.ndarray, Any], None]


class _PoseTap:
    """The historical pose-output seam; fresh recordings supply NoPoseInference."""

    def __init__(self, model: RecordedPoseModel, keep: Keep) -> None:
        self._model = model
        self._keep = keep

    @property
    def model_id(self) -> str:
        return self._model.model_id

    @property
    def input_size(self) -> tuple[int, int]:
        return self._model.input_size

    def infer(self, frame: np.ndarray) -> list[PosePerson]:
        people = tuple(self._model.infer(frame))
        self._keep("people", frame, people)
        return list(people)


class _PalmTap:
    """The palm detector, handing each output it returns to the recorder."""

    def __init__(self, model: HandDetector, region: Region, keep: Keep) -> None:
        self._model = model
        self._region = region
        self._keep = keep

    @property
    def model_id(self) -> str:
        return self._model.model_id

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        if region != self._region:
            raise ValueError("palms are recorded for one search region per clip")
        palms = tuple(self._model.detect(frame, region))
        self._keep("palms", frame, palms)
        return list(palms)


class OutputRecorder:
    """The real models, keeping what each returns for every processed frame.

    Hand ``pose`` and ``palms`` to the samplers and run the harness's frames
    through ``frames``: once the harness has processed a frame, a model the
    camera's route did not ask is run on it too. Calls after the frames run out
    are the blank frames the harness closes a recording with; they must agree.
    """

    def __init__(self, pose: RecordedPoseModel, palms: HandDetector, *, region: Region) -> None:
        self._pose = _PoseTap(pose, self._keep)
        self._palms = _PalmTap(palms, region, self._keep)
        # Stand-ins wherever a sampler takes a model: samplers call only what the
        # taps provide.
        self.pose = cast(RecordedPoseModel, self._pose)
        self.palms: HandDetector = self._palms
        self._region = region
        self._frame: dict[str, Any] | None = None
        self._blank: dict[str, list[Any]] = {"people": [], "palms": []}
        self._frames: list[FrameOutputs] = []
        self._size: tuple[int, int] | None = None

    def _keep(self, model: str, picture: np.ndarray, output: Any) -> None:
        if _size(picture) != self._size:
            raise ValueError(f"{model} ran on part of a frame; only whole frames replay")
        if self._frame is None:
            self._blank[model].append(output)
            return
        if model in self._frame:
            raise RuntimeError(f"{model} ran twice on one frame")
        self._frame[model] = output

    def frames(
        self, source: Iterable[tuple[float, np.ndarray]]
    ) -> Iterator[tuple[float, np.ndarray]]:
        for t, frame in source:
            if self._size is None:
                self._size = _size(frame)
            elif _size(frame) != self._size:
                raise ValueError("a recording's frames must all be one size")
            self._frame = {}
            yield t, frame
            if "people" not in self._frame:
                self.pose.infer(frame)
            if "palms" not in self._frame:
                self.palms.detect(frame, self._region)
            self._frames.append(FrameOutputs(t, self._frame["people"], self._frame["palms"]))
        self._frame = None

    def outputs(
        self, clip: str, *, every_s: float, source_fps: float, source_frames: int
    ) -> ClipOutputs:
        if self._size is None:
            raise ValueError(f"{clip}: no frame was recorded")
        blank = np.zeros((*self._size, 3), dtype=np.uint8)
        self.pose.infer(blank)
        self.palms.detect(blank, self._region)
        for model, outputs in self._blank.items():
            if any(output != outputs[-1] for output in outputs):
                raise RuntimeError(f"{clip}: {model} differ between identical blank frames")
        return ClipOutputs(
            clip=clip,
            size=self._size,
            region=self._region,
            every_s=every_s,
            source_fps=source_fps,
            source_frames=source_frames,
            pose_model=self.pose.model_id,
            pose_input=self.pose.input_size,
            palm_model=self.palms.model_id,
            frames=tuple(self._frames),
            blank_people=self._blank["people"][-1],
            blank_palms=self._blank["palms"][-1],
        )


def _whole_frame(outputs: ClipOutputs, picture: np.ndarray) -> None:
    if _size(picture) != outputs.size:
        raise ValueError(
            f"{outputs.clip}: the outputs were recorded on whole frames, not part of one; "
            "record the footage again"
        )


class _PoseReplay:
    def __init__(self, outputs: ClipOutputs, now: Callable[[], FrameOutputs | None]) -> None:
        self._outputs = outputs
        self._now = now

    @property
    def model_id(self) -> str:
        return self._outputs.pose_model

    @property
    def input_size(self) -> tuple[int, int]:
        return self._outputs.pose_input

    def infer(self, picture: np.ndarray) -> list[PosePerson]:
        _whole_frame(self._outputs, picture)
        frame = self._now()
        return list(self._outputs.blank_people if frame is None else frame.people)


class _PalmReplay:
    def __init__(self, outputs: ClipOutputs, now: Callable[[], FrameOutputs | None]) -> None:
        self._outputs = outputs
        self._now = now

    @property
    def model_id(self) -> str:
        return self._outputs.palm_model

    def detect(self, picture: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        _whole_frame(self._outputs, picture)
        if region != self._outputs.region:
            raise ValueError(
                f"{self._outputs.clip}: palms were recorded in another search region; "
                "record the footage again"
            )
        frame = self._now()
        return list(self._outputs.blank_palms if frame is None else frame.palms)


class OutputReplayer:
    """Recorded outputs standing in for both models, frame by frame.

    Hand ``pose`` and ``palms`` to the samplers and ``frames()`` to the harness.
    The pictures it yields are frame-sized views of one black pixel: past the
    models, nothing reads more of a frame than its size.
    """

    def __init__(self, outputs: ClipOutputs) -> None:
        self._outputs = outputs
        self._now: FrameOutputs | None = None
        # Stand-ins wherever a sampler takes a model, as for the recorder.
        self.pose = cast(RecordedPoseModel, _PoseReplay(outputs, lambda: self._now))
        self.palms: HandDetector = _PalmReplay(outputs, lambda: self._now)

    def frames(self, *, every: int = 1, first: int = 0) -> Iterator[tuple[float, np.ndarray]]:
        """Every ``every``-th recorded frame from ``first``, as (t, picture)."""
        picture = np.broadcast_to(np.zeros(3, dtype=np.uint8), (*self._outputs.size, 3))
        for recorded in self._outputs.frames[first::every]:
            self._now = recorded
            yield recorded.t, picture
        self._now = None


def _person_values(person: PosePerson) -> list[float]:
    return [person.score, *person.box, *(value for point in person.keypoints for value in point)]


def _person(values: Sequence[float]) -> PosePerson:
    score, x, y, width, height, *points = values
    return PosePerson(
        score=score,
        box=(x, y, width, height),
        keypoints=tuple(
            (points[i], points[i + 1], points[i + 2]) for i in range(0, len(points), 3)
        ),
    )


def _palm_values(palm: HandDetection) -> list[float]:
    return [palm.score, *palm.box, *palm.wrist, *palm.palm]


def _palm(values: Sequence[float]) -> HandDetection:
    score, x, y, width, height, wrist_x, wrist_y, palm_x, palm_y = values
    return HandDetection(
        score=score, box=(x, y, width, height), wrist=(wrist_x, wrist_y), palm=(palm_x, palm_y)
    )


def to_json(outputs: ClipOutputs, *, scale: int | None = None) -> dict[str, Any]:
    """A JSON-ready record; with ``scale``, every score and coordinate is rounded to 1/scale."""

    def numbers(values: list[float]) -> list[float] | list[int]:
        return values if scale is None else [round(value * scale) for value in values]

    def people(group: People) -> list[Any]:
        return [numbers(_person_values(person)) for person in group]

    def palms(group: Palms) -> list[Any]:
        return [numbers(_palm_values(palm)) for palm in group]

    return {
        "clip": outputs.clip,
        "size": list(outputs.size),
        "region": list(outputs.region),
        "every_s": outputs.every_s,
        "source_fps": outputs.source_fps,
        "source_frames": outputs.source_frames,
        "pose_model": outputs.pose_model,
        "pose_input": list(outputs.pose_input),
        "palm_model": outputs.palm_model,
        "scale": scale,
        "t": [frame.t for frame in outputs.frames],
        "people": [people(frame.people) for frame in outputs.frames],
        "palms": [palms(frame.palms) for frame in outputs.frames],
        "blank_people": people(outputs.blank_people),
        "blank_palms": palms(outputs.blank_palms),
    }


def from_json(raw: dict[str, Any]) -> ClipOutputs:
    scale = raw["scale"]

    def numbers(values: list[float]) -> list[float]:
        return [float(value) if scale is None else value / scale for value in values]

    def people(group: list[Any]) -> People:
        return tuple(_person(numbers(values)) for values in group)

    def palms(group: list[Any]) -> Palms:
        return tuple(_palm(numbers(values)) for values in group)

    height, width = raw["size"]
    x, y, region_width, region_height = raw["region"]
    pose_height, pose_width = raw["pose_input"]
    return ClipOutputs(
        clip=raw["clip"],
        size=(height, width),
        region=(x, y, region_width, region_height),
        every_s=raw["every_s"],
        source_fps=raw["source_fps"],
        source_frames=raw["source_frames"],
        pose_model=raw["pose_model"],
        pose_input=(pose_height, pose_width),
        palm_model=raw["palm_model"],
        frames=tuple(
            FrameOutputs(t, people(found), palms(palmed))
            for t, found, palmed in zip(raw["t"], raw["people"], raw["palms"], strict=True)
        ),
        blank_people=people(raw["blank_people"]),
        blank_palms=palms(raw["blank_palms"]),
    )


def write_fixture(path: Path, clips: Iterable[ClipOutputs], *, scale: int) -> None:
    """Every clip in one gzipped JSON file, rounded to 1/scale.

    The gzip header names no time, file or operating system, so the same records
    give the same bytes wherever the same zlib compresses them.
    """
    data = json.dumps([to_json(clip, scale=scale) for clip in clips], separators=(",", ":"))
    compressed = io.BytesIO()
    with gzip.GzipFile(fileobj=compressed, mode="wb", compresslevel=9, mtime=0) as out:
        out.write(data.encode())
    path.write_bytes(compressed.getvalue())


def read_fixture(path: Path) -> list[ClipOutputs]:
    return [from_json(raw) for raw in json.loads(gzip.decompress(path.read_bytes()))]
