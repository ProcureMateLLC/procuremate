"""Measure fresh palm reach detection or replay historical recorded trigger outputs.

Fresh clips run through ``CameraReachPipeline`` using the first available frame
at each anchored ``--every-seconds`` deadline, matching the cloud evaluator.
A detector-only adapter records qualified reaches
without invoking product recognition, using the real arm-collapse, handling-arm and
close rules. The receipt is text only: no frame or crop leaves this machine or
is written. Fresh inference uses bundled palms at every placement.
``--record-model-outputs`` writes palm outputs, with the recording's sha256, and
marks pose as not-run;
the older committed fixture retains its original pose and palm outputs for
historical regression replay at its original minimum-gap cadence. This does not
measure live scheduling, frame dropping under load, or product recognition.

Reported per setup: event recall, duplicates (one action reported twice),
false alarms per minute (attributed to the labelled distractor they overlap),
how far the reported window is from the labelled one, whether the cloud clip
window (2 s before, 3 s after) covers the action, whether a crop around the
hand the pipeline acted on, at the moment of contact, contains the labelled
hand, and the per-frame cost of the trigger.

Each independent recording starts fresh palm calibration and tracking, like a
new runtime generation. Each setup shares its toward-lens fallback only while
its watched area and fallback settings stay unchanged, as a live camera does
across pipeline rebuilds. A scene change discards that state; receipt totals
still count every reach judged, sent and capped (``lens_fallback``).

Every labelled action is also given the first cause, in the trigger's own order,
that explains what the run did with it (``scripts/trigger_taxonomy.py``): matched,
given to a neighbouring action, shown to the lens, no palm, palms too faint,
outside the area, never opened, or cut short by a gate. Each false reach is
counted under a coarse category of the distractor it overlaps.

``--model-outputs`` replays palms recorded with ``--record-model-outputs``
instead of the footage: no model runs and no frame is decoded, so it takes
seconds and reproduces the recorded run. Whenever palms are recorded, the run
is replayed again with the reach gates set to zero and the lens drop switched
off (``scripts/reach_features.py``): the receipt counts those candidate windows
and whether the hand rule over them gives the run (``rule_reproduces_run``),
and ``--log-candidate-features`` writes their numbers to a private folder. A
replay that does not give the recorded run, or a rule that does not give the
run, is also printed as a warning.

``--output`` is the full receipt, with label text and per-clip rows: it is
private and refused inside a git checkout, as are recorded palms and feature
logs (``scripts/private_paths.py``). Palm records and feature logs keep numeric
hand data, so either needs ``--registry``: every selected clip's recording must
be registered with consent to ``numeric_features`` (``scripts/dataset_registry.py``),
and the full receipt records that consent. A clip's palms are recorded once: a
``--record-model-outputs`` folder already holding a chosen clip's record is
refused before anything is decoded. The run reads ``--split dev`` unless told
otherwise; the labels' former holdout needs ``--allow-exposed-holdout``. A sealed
holdout session's clips are read only with ``--registry`` and ``--sealed-run``
naming its open ledger entry, on its sealed labels; the trigger layer never
closes the entry (``scripts/dataset_registry.py``). Once a reader run's receipt
(or a person) closes it, the session is exposed, read only with ``--registry`` and
``--allow-exposed-holdout``.
``--public-receipt`` writes the
aggregates only, into ``fixtures/camera/receipts/``. The full receipt also
records the commit and whether tracked files under ``agent/`` or
``fixtures/camera/`` differed from it (``git_dirty``), the pinned input code
(``scripts/source_pins.py``), the scoring scripts' sha256 (``scoring_files``)
and the package versions that decode, detect and compute.
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import importlib.metadata
import json
import math
import platform
import statistics
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from procuremate_agent.inference.clip import ClipConfig
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    HandDetector,
    HandSampler,
    load_bundled_hand_model,
)
from procuremate_agent.inference.lens_fallback import LensFallback
from procuremate_agent.inference.palm_tiles import PalmTileConfig
from procuremate_agent.inference.pipeline import (
    SHELF_ARM,
    CameraReachPipeline,
    PipelineConfig,
    _collapse_arms,
)
from procuremate_agent.inference.pose import PoseSampler, StaticArmSource
from procuremate_agent.inference.reach import PoseSample, ReachConfig, ReachEvent, segment_reaches
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.shelf_change import ShelfChangeConfig
from procuremate_agent.inference.trigger import (
    HANDS,
    Trigger,
    hand_search_region,
    shipped_palms,
)
from scripts.dataset_registry import (
    Registry,
    consent_record,
    consent_refusals,
    file_sha256,
    holdout_check,
    load_registry,
    recording_for,
    sealed_input_refusals,
)
from scripts.event_labels import (
    Box,
    ClipLabels,
    Detected,
    LabelledEvent,
    containment,
    load_labels,
    score_clip,
    select_clips,
    summarize,
)
from scripts.historical_trigger import (
    POSE,
    HandCropConfig,
    MoveNetPoseSampler,
    PalmBackedPoseSampler,
    RecordedPoseModel,
    choose_trigger,
)
from scripts.model_outputs import (
    ClipOutputs,
    NoPoseInference,
    OutputRecorder,
    OutputReplayer,
    from_json,
    to_json,
)
from scripts.private_paths import public_receipt_path, refuse_inside_git
from scripts.source_pins import DETECTOR_FUNCTIONS, INPUT_FUNCTIONS, PinSpec, file_sha, pins
from scripts.trigger_taxonomy import (
    CAUSES,
    FALSE_ALARM_CATEGORIES,
    STOCK_KINDS,
    classify_event,
    false_alarm_category,
)

AGENT = Path(__file__).resolve().parents[1]
#: The helper package whose input code the receipt pins.
PACKAGE = AGENT / "procuremate_agent"
EPOCH = datetime(2026, 1, 1, tzinfo=UTC)
# How far past a label's edges a detection still matches it: labels are good to
# about half a second.
LABEL_SLACK_S = 0.5
# The clip reader sends [entry - lead, exit + trail] to the cloud model and keeps
# the movements it reads within window_slack_s of the reach.
CLIP_LEAD_S = ClipConfig().lead_s
CLIP_TRAIL_S = ClipConfig().trail_s
READ_SLACK_S = ClipConfig().window_slack_s
INPUT_SAMPLER = "anchored-deadlines-v1"
INPUT_TIMESTAMPS = "decoder-presentation-time-v1"
#: The scripts that turn a run into the receipt's numbers, pinned by LF sha256
#: beside the commit: a run from uncommitted edits still names the code it ran.
SCORING_FILES = (
    "evaluate_event_detection.py",
    "event_labels.py",
    "historical_trigger.py",
    "model_outputs.py",
    "reach_features.py",
    "trigger_taxonomy.py",
)


class Recording:
    """Wraps a sampler to keep every frame's samples and the time each call took."""

    def __init__(self, sampler: PoseSampler) -> None:
        self._sampler = sampler
        self.frames: list[list[PoseSample]] = []
        self.milliseconds: list[float] = []

    def take_static_arms(self) -> set[int]:
        return (
            self._sampler.take_static_arms()
            if isinstance(self._sampler, StaticArmSource)
            else set()
        )

    @property
    def input_size(self) -> tuple[int, int]:
        return getattr(self._sampler, "input_size", (0, 0))

    def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
        started = time.perf_counter()
        samples = self._sampler.sample(frame, t)
        self.milliseconds.append(1000 * (time.perf_counter() - started))
        self.frames.append(samples)
        return samples


class ObservedPipeline(CameraReachPipeline):
    """The shipped pipeline, noting the arm reach behind each result it acts on,
    and each reach it drops as a product held up to the lens.

    Re-segmenting the whole recording afterwards is not the same: a reach's
    boundaries can move once later samples arrive, so the reach the runtime
    acted on mid-recording may not exist in hindsight.
    """

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(clip_recognizer=self, **kwargs)
        #: (exit instant, arm, entry instant) of each reach acted on, in order. A
        #: list, not keyed by exit: two results can leave on the same sample.
        self.acted: list[tuple[float, int, float]] = []
        #: (entry instant, exit instant, arm) of each reach dropped as a product
        #: held up to the lens, by the rule or over the fallback's cap. The runtime
        #: only counts these.
        self.held: list[tuple[float, float, int]] = []
        #: How many results were read from a shelf change rather than a palm reach.
        self.shelf_reads = 0

    def _drops_held_to_lens(self, reach: ReachEvent) -> bool:
        # Noting the answer changes nothing the pipeline does with it.
        dropped = super()._drops_held_to_lens(reach)
        if dropped:
            self.held.append((reach.entry_t, reach.exit_t, reach.person))
        return dropped

    def recognize(self, _payload: dict[str, Any]) -> dict[str, Any]:
        raise AssertionError("Detector-only replay must never invoke product recognition")

    def _follow_clips(self, t: float, buffer: RollingFrameBuffer) -> None:
        # Detection diagnostics have no retained pixels and never call a reader.
        return

    def _recognise_clip(self, *, person: int, event_t: float, entry_t: float, **rest: Any) -> None:
        # A shelf change keeps its own start; a body's reach is recovered below.
        if person >= 0 or person == SHELF_ARM:
            self.acted.append((event_t, person, entry_t))
        if person == SHELF_ARM:
            self.shelf_reads += 1
        self._emit_unidentified(event_t)


class Footage:
    """Sequentially decoded frames timed by presentation timestamps, relative to the first."""

    def __init__(self, path: Path) -> None:
        self._path = path
        capture = cv2.VideoCapture(str(path))
        try:
            self.fps = float(capture.get(cv2.CAP_PROP_FPS))
        finally:
            capture.release()
        if not math.isfinite(self.fps) or self.fps <= 0:
            raise ValueError(f"{path.name} has no valid frame rate")
        #: How many frames the last pass over the recording has decoded.
        self.decoded = 0

    def __iter__(self) -> Iterator[tuple[float, np.ndarray]]:
        self.decoded = 0
        capture = cv2.VideoCapture(str(self._path))
        origin: float | None = None
        previous: float | None = None
        try:
            while True:
                ok, frame = capture.read()
                if not ok or frame is None:
                    return
                stamp = float(capture.get(cv2.CAP_PROP_POS_MSEC)) / 1000
                if (
                    not math.isfinite(stamp)
                    or stamp < 0
                    or (previous is not None and stamp <= previous)
                ):
                    raise ValueError(
                        f"{self._path.name} has unusable presentation timestamps at "
                        f"decoded frame {self.decoded}; reliable evaluation requires "
                        "finite, nonnegative, strictly increasing decoder timestamps"
                    )
                if origin is None:
                    origin = stamp
                previous = stamp
                self.decoded += 1
                yield stamp - origin, frame
        finally:
            capture.release()


def at_cadence[T](frames: Iterable[tuple[float, T]], every_s: float) -> Iterator[tuple[float, T]]:
    """Historical fixture sampler: each frame at least `every_s` after the last taken.

    On footage just faster than the cadence that is one frame further apart: four
    frames at 20.04 fps span 0.1996 s, so every fifth is taken, 0.25 s apart.
    """
    due = 0.0
    for stamp, frame in frames:
        if stamp + 1e-6 >= due:
            due = stamp + every_s
            yield stamp, frame


def anchored_frames[T](
    frames: Iterable[tuple[float, T]], every_s: float
) -> Iterator[tuple[float, T]]:
    """Take the first available frame at each anchored deadline, without catch-up copies."""
    if not math.isfinite(every_s) or every_s <= 0:
        raise ValueError("input cadence must be finite and positive")
    origin: float | None = None
    previous: float | None = None
    due = 0.0
    for t, frame in frames:
        if not math.isfinite(t) or (previous is not None and t < previous):
            raise ValueError("input frame timestamps must be finite and nondecreasing")
        if t == previous:
            continue
        previous = t
        if origin is None:
            origin = due = t
        if t + 1e-9 < due:
            continue
        yield t, frame
        due = origin + (math.floor((t - origin + 1e-9) / every_s) + 1) * every_s


def live_frames(path: Path, every_s: float) -> Iterator[tuple[float, np.ndarray]]:
    """Recorded frames selected at the cloud runtime's anchored input cadence."""
    return anchored_frames(Footage(path), every_s)


@dataclass(frozen=True)
class ClipRun:
    detections: list[Detected]
    #: Per detection, the arm the pipeline acted on; None when it could not tell.
    arms: list[int | None]
    samples: list[PoseSample]
    milliseconds: list[float]
    #: (entry, exit, arm) of each reach dropped as a product held up to the lens.
    held_to_lens: list[tuple[float, float, int]] = field(default_factory=list)
    #: How many detections the shelf-change trigger made (no palm reach behind them).
    shelf_reads: int = 0


#: A run's reported reaches as (entry, exit, arm).
Reaches = list[tuple[float, float, int | None]]


def reaches(run: ClipRun) -> Reaches:
    """The run's reported reaches as (entry, exit, arm), as a palm record keeps them."""
    return [(d.entry_s, d.exit_s, arm) for d, arm in zip(run.detections, run.arms, strict=True)]


def reproduces(run: ClipRun, recorded: Sequence[Sequence[Any]] | None) -> bool:
    """Whether the run reports exactly the reaches a record holds; a record of none fails."""
    return recorded is not None and reaches(run) == [tuple(reach) for reach in recorded]


@dataclass
class ReplayCamera:
    """One setup's current scene and receipt totals from scenes it has left."""

    zone: tuple[float, float, float, float]
    fallback: LensFallback
    previous: dict[str, int] = field(default_factory=dict)

    def summary(self) -> dict[str, int]:
        current = self.fallback.summary()
        return {
            key: max(value, self.previous.get(key, 0))
            if key == "peak_window_held"
            else value + self.previous.get(key, 0)
            for key, value in current.items()
        }


def camera_for(cameras: dict[str, ReplayCamera], labels: ClipLabels) -> LensFallback:
    """Keep fallback across recordings of the current scene, as runtime does.

    A changed watched area discards its decision state; returning to an old area
    starts fresh rather than resurrecting its fallback. Receipt counters survive.
    """
    current = cameras.get(labels.setup)
    config = PipelineConfig().lens_fallback
    if current is None or current.zone != labels.zone or current.fallback.config != config:
        current = ReplayCamera(
            labels.zone, LensFallback(config), {} if current is None else current.summary()
        )
        cameras[labels.setup] = current
    return current.fallback


def replay(
    path: Path,
    labels: ClipLabels,
    sampler: PoseSampler,
    reach: ReachConfig,
    *,
    every_s: float,
    lens_fallback: LensFallback | None = None,
    pipeline_config: PipelineConfig | None = None,
) -> ClipRun:
    return replay_frames(
        live_frames(path, every_s),
        labels,
        sampler,
        reach,
        every_s=every_s,
        pipeline_config=pipeline_config,
        lens_fallback=lens_fallback,
    )


def replay_frames(
    frames: Iterable[tuple[float, np.ndarray]],
    labels: ClipLabels,
    sampler: PoseSampler,
    reach: ReachConfig,
    *,
    every_s: float,
    pipeline_config: PipelineConfig | None = None,
    lens_fallback: LensFallback | None = None,
) -> ClipRun:
    """The pipeline's run over `frames` (t, picture), one every `every_s`.

    ``pipeline_config`` replaces the shipped pipeline settings for `reach`; its
    reach must be `reach`. ``lens_fallback`` is the camera's, shared with the
    clips replayed before this one; without it the clip is a camera of its own.
    """
    config = PipelineConfig(reach=reach) if pipeline_config is None else pipeline_config
    if config.reach != reach:
        raise ValueError("pipeline_config must carry the reach rules the run is given")
    recording = Recording(sampler)
    stamp = 0.0
    results: list[dict[str, object]] = []
    pipeline = ObservedPipeline(
        camera_id="evaluation",
        room_id="evaluation",
        config_revision="evaluation",
        monitoring_box=NormalizedBox(*labels.zone),
        pose_sampler=recording,
        result_sink=results.append,
        config=config,
        monotonic=lambda: stamp,
        wall_clock=lambda: EPOCH + timedelta(seconds=stamp),
        lens_fallback=lens_fallback,
    )
    # With no recognizer attached nothing reads the look-back, so it stays empty
    # rather than encoding every frame into it.
    buffer = RollingFrameBuffer(clock=lambda: stamp)
    #: (exit instant, (arm, entry instant) or None) per result, in emission order
    emitted: list[tuple[float, tuple[int, float] | None]] = []

    def process(frame: np.ndarray, t: float) -> None:
        logged, returned = len(pipeline.acted), len(results)
        pipeline.process_frame(frame, t=t, buffer=buffer)
        acted = pipeline.acted[logged:]
        for result in results[returned:]:
            exit_s = (datetime.fromisoformat(str(result["captured_at"])) - EPOCH).total_seconds()
            match = next((i for i, (t_, _, _) in enumerate(acted) if abs(t_ - exit_s) < 1e-6), None)
            if match is None:
                emitted.append((exit_s, None))
                continue
            # The timestamp keeps whole microseconds; the reach keeps the sample's
            # own instant, which a reach one sample long must end on.
            exact, arm, entry = acted.pop(match)
            emitted.append((exact, (arm, entry)))

    blank: np.ndarray | None = None
    for stamp, frame in frames:
        process(frame, stamp)
        blank = np.zeros_like(frame) if blank is None else blank
    timed = len(recording.milliseconds)
    # Let a reach still open at the end of the recording close, as it would live:
    # empty frames.
    if blank is not None:
        end = stamp
        for step in range(1, 16):
            stamp = end + step * every_s
            process(blank, stamp)
    # A result the pipeline could not give to one hand (arm reaches tied in
    # depth) names only the instant the body's reach ended; its start is
    # recovered from the body's collapsed reach ending then.
    area = NormalizedBox(*labels.zone)
    samples = [sample for frame_samples in recording.frames for sample in frame_samples]
    body_reaches = segment_reaches(
        [
            sample
            for frame_samples in recording.frames
            for sample in _collapse_arms(
                frame_samples, area, reach.sustain_visibility, reach.picture_edge_margin
            )
        ],
        area,
        config.reach,
    )
    detections: list[Detected] = []
    arms: list[int | None] = []
    for exit_s, acted in sorted(emitted, key=lambda result: result[0]):
        if acted is None:
            entry_s = min(
                (r.entry_t for r in body_reaches if abs(r.exit_t - exit_s) < 1e-6),
                default=exit_s,
            )
        else:
            entry_s = acted[1]
        detections.append(Detected(entry_s=entry_s, exit_s=exit_s))
        arms.append(None if acted is None or acted[0] == SHELF_ARM else acted[0])
    return ClipRun(
        detections,
        arms,
        samples,
        recording.milliseconds[:timed],
        list(pipeline.held),
        pipeline.shelf_reads,
    )


def crop_box(sample: PoseSample, crop: HandCropConfig, aspect: float) -> Box | None:
    """The wrist-centred view hand_crop would cut at this sample (frame-relative)."""
    if sample.wrist is None:
        return None
    short = min(1.0, aspect)  # the short edge, in units of frame height
    measured = (
        crop.body_fraction * sample.body_scale
        if sample.body_scale is not None and sample.body_scale > 0
        else crop.edge_fraction * short
    )
    edge_h = min(1.0, crop.max_edge_fraction * short, max(measured, 0.0))
    edge_w = edge_h / aspect
    x = min(max(sample.wrist[0] - edge_w / 2, 0.0), 1 - edge_w)
    y = min(max(sample.wrist[1] - edge_h / 2, 0.0), 1 - edge_h)
    return x, y, edge_w, edge_h


def contact_reach_windows(event: LabelledEvent, detections: Iterable[Detected]) -> int:
    """How many reported reaches' windows hold the action's moment of contact.

    What the cloud clip reader could report, found or not: the reader keeps a
    movement within window_slack_s of a reach. Two or more windows holding one
    contact is a take that could be read twice.
    """
    return sum(
        detection.entry_s - READ_SLACK_S <= event.contact_s <= detection.exit_s + READ_SLACK_S
        for detection in detections
    )


def evaluate_clip(
    labels: ClipLabels,
    run: ClipRun,
    *,
    aspect: float,
    slack_s: float,
    reach: ReachConfig = HANDS.reach,
) -> dict[str, object]:
    """One clip's scores, each action's cause (``reach``: the rules the run used)."""
    score = score_clip(labels, run.detections, slack_s=slack_s)
    crop = HandCropConfig()
    events: list[dict[str, object]] = []
    matched = dict(score.matches)
    area = NormalizedBox(*labels.zone)
    held = [(entry, exit_s) for entry, exit_s, _ in run.held_to_lens]
    for index, event in enumerate(labels.events):
        cause = classify_event(
            event,
            matched=index in matched,
            detections=run.detections,
            held_to_lens=held,
            samples=run.samples,
            area=area,
            config=reach,
            slack_s=slack_s,
        )
        row: dict[str, object] = {
            "kind": event.kind,
            "start_s": event.start_s,
            "end_s": event.end_s,
            "contact_reach_windows": contact_reach_windows(event, run.detections),
            "miss_cause": cause.name,
            "miss_detail": cause.detail,
        }
        if index in matched:
            detection = run.detections[matched[index]]
            arm = run.arms[matched[index]]
            clip_start = detection.entry_s - CLIP_LEAD_S
            clip_end = detection.exit_s + CLIP_TRAIL_S
            row.update(
                detected=True,
                entry_error_s=round(detection.entry_s - event.start_s, 2),
                exit_error_s=round(detection.exit_s - event.end_s, 2),
                clip_covers_action=clip_start <= event.start_s and event.end_s <= clip_end,
                clip_covers_best_view=(
                    None
                    if event.best_view_s is None
                    else clip_start <= event.best_view_s <= clip_end
                ),
            )
            # Localization: a crop around the hand the pipeline acted on, near
            # the moment of contact. An action it could not give to one hand
            # gets no crop.
            boxes = [
                box
                for sample in run.samples
                if arm is not None
                and sample.person == arm
                and abs(sample.t - event.contact_s) <= 0.3
                and (box := crop_box(sample, crop, aspect)) is not None
            ]
            row["contact_crop_containment"] = (
                round(max(containment(box, event.hand_box) for box in boxes), 3) if boxes else 0.0
            )
        else:
            row["detected"] = False
        events.append(row)
    return {
        "clip": labels.clip,
        "setup": labels.setup,
        "body_visibility": labels.body_visibility,
        "split": labels.split,
        "events": events,
        "detections": [
            {"entry_s": round(d.entry_s, 2), "exit_s": round(d.exit_s, 2)} for d in run.detections
        ],
        **({"shelf_reads": run.shelf_reads} if run.shelf_reads else {}),
        "duplicates": score.duplicates,
        "false_alarms": [
            {
                "entry_s": round(run.detections[i].entry_s, 2),
                "cause": cause,
                "overlaps": list(whats),
                "category": false_alarm_category(whats),
            }
            for (i, cause), whats in zip(
                score.false_alarm_causes, score.false_alarm_distractors, strict=True
            )
        ],
        "score": score,
    }


def _rate(values: list[bool]) -> float | None:
    return round(sum(values) / len(values), 4) if values else None


def _cause_counts(events: Iterable[dict[str, object]]) -> dict[str, int]:
    """Every cause, in decision order, with how many of these actions it explains."""
    found = Counter(str(event["miss_cause"]) for event in events)
    return {name: found[name] for name in CAUSES}


def _emitted_outside(event: dict[str, Any]) -> bool:
    """Matched by the scoring (T0), yet its moment of contact lies in no reach window."""
    return event["miss_cause"] == "emitted" and int(event["contact_reach_windows"]) == 0


def aggregate(rows: list[dict[str, object]]) -> dict[str, object]:
    events = [event for row in rows for event in row["events"]]  # type: ignore[attr-defined]
    detected = [event for event in events if event.get("detected")]
    categories = Counter(
        str(alarm["category"])
        for row in rows
        for alarm in row["false_alarms"]  # type: ignore[attr-defined]
    )
    return {
        **summarize(row["score"] for row in rows).to_dict(),  # type: ignore[misc]
        "contact_in_a_reach_window": _rate([int(e["contact_reach_windows"]) >= 1 for e in events]),
        "contact_in_two_reach_windows": sum(int(e["contact_reach_windows"]) >= 2 for e in events),
        "clip_covers_action": _rate([bool(e["clip_covers_action"]) for e in detected]),
        "clip_covers_best_view": _rate(
            [
                bool(e["clip_covers_best_view"])
                for e in detected
                if e["clip_covers_best_view"] is not None
            ]
        ),
        "contact_crop_contains_hand": _rate(
            [float(e["contact_crop_containment"]) >= 0.8 for e in detected]
        ),
        "median_entry_error_s": (
            round(statistics.median(abs(float(e["entry_error_s"])) for e in detected), 2)
            if detected
            else None
        ),
        # Takes and put-backs decide trigger work; every labelled action is listed too.
        "miss_causes": {
            "take_putback": _cause_counts(e for e in events if e["kind"] in STOCK_KINDS),
            "all_events": _cause_counts(events),
        },
        # T0 is the scoring's match, which forgives half a second past a label's
        # edges; it does not need the contact inside a reach window, which
        # contact_in_a_reach_window measures and which decides trigger work.
        "emitted_contact_outside_reach_window": {
            "take_putback": sum(_emitted_outside(e) for e in events if e["kind"] in STOCK_KINDS),
            "all_events": sum(_emitted_outside(e) for e in events),
        },
        "false_alarm_categories": {name: categories[name] for name in FALSE_ALARM_CATEGORIES},
    }


def _by_category(rows: list[dict[str, object]], labels: Path) -> dict[str, object]:
    """``by_category``: the aggregates of each scripted block category, read from the
    labels lines' ``category`` (labels-template writes it; blocks are category-pure, so
    this is the two-person and back-to-back recall). Empty for labels without one."""
    category_of: dict[str, str] = {}
    for text in labels.read_text(encoding="utf-8-sig").splitlines():
        line = json.loads(text) if text.strip() else None
        if isinstance(line, dict) and isinstance(line.get("category"), str):
            category_of[str(line["clip"])] = line["category"]
    found = sorted({category_of[str(row["clip"])] for row in rows if row["clip"] in category_of})
    if not found:
        return {}
    return {
        "by_category": {
            category: aggregate(
                [row for row in rows if category_of.get(str(row["clip"])) == category]
            )
            for category in found
        }
    }


#: What a public receipt keeps: numbers and settings, never a clip's rows or label text.
PUBLIC_KEYS = (
    "evaluation_only",
    "trigger",
    "trigger_settings",
    "pose_inference",
    "input_source",
    "input_sampler",
    "input_timestamps",
    "palm_state_lifetime",
    "lens_fallback_state_lifetime",
    "every_seconds",
    "slack_seconds",
    "labels_sha256",
    "git_head",
    "git_dirty",
    "pins",
    "scoring_files",
    "environment",
    "overall",
    "by_setup",
    "by_split",
    "by_category",
    "lens_fallback",
    "recorded_reaches_reproduced",
    "relaxed_candidates",
    "trigger_ms",
    "images_saved",
    "images_uploaded",
    "inventory_writes",
    "limitation",
)


def public_receipt(receipt: dict[str, object]) -> dict[str, object]:
    """The aggregates of a full receipt, by allowlist: what may be committed."""
    return {key: receipt[key] for key in PUBLIC_KEYS if key in receipt}


def environment() -> dict[str, str | None]:
    """The interpreter and the packages that decode, detect and compute: for exact reruns."""

    def installed(name: str) -> str | None:
        try:
            return importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            return None

    return {
        "python": platform.python_version(),
        "platform": sys.platform,
        "cv2": str(cv2.__version__),
        "opencv-python-headless": installed("opencv-python-headless"),
        "opencv-python": installed("opencv-python"),
        "onnxruntime": installed("onnxruntime"),
        "numpy": np.__version__,
    }


def git_head() -> str | None:
    """The commit the evaluator ran from; None outside a git checkout."""
    try:
        found = subprocess.run(
            ["git", "-C", str(AGENT), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    head = found.stdout.strip()
    return head if found.returncode == 0 and head else None


def git_dirty() -> bool | None:
    """Whether tracked files of the helper, its scripts or the labels differ from
    the commit; None outside a git checkout. Untracked files do not count."""
    try:
        found = subprocess.run(
            [
                "git",
                "-C",
                str(AGENT),
                "status",
                "--porcelain",
                "--untracked-files=no",
                "--",
                ".",
                "../fixtures/camera",
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return bool(found.stdout.strip()) if found.returncode == 0 else None


def scoring_files() -> dict[str, str]:
    """Each scoring script's LF sha256, keyed by its path under ``agent/``."""
    return {f"scripts/{name}": file_sha(AGENT / "scripts" / name) for name in SCORING_FILES}


def trigger_name(trigger: str, labels: ClipLabels) -> str:
    """Historical recorded-output routing; fresh production inference uses only hands."""
    return trigger if trigger != "auto" else choose_trigger(NormalizedBox(*labels.zone)).name


def build_sampler(
    name: str,
    labels: ClipLabels,
    *,
    pose: Callable[[], RecordedPoseModel],
    palms: Callable[[], HandDetector],
) -> tuple[PoseSampler, ReachConfig]:
    """Trigger `name`'s sampler and reach rules over the given models."""
    area = NormalizedBox(*labels.zone)
    region = hand_search_region(area)
    if name == "hands":
        return HandSampler(palms(), region=region), HANDS.reach
    movenet = MoveNetPoseSampler(pose())
    if name == "pose-plain":
        return movenet, POSE.reach
    backed = PalmBackedPoseSampler(
        movenet,
        palms(),
        area=area,
        region=region,
        open_visibility=POSE.reach.open_visibility,
    )
    return backed, POSE.reach


def trigger_profile(args: argparse.Namespace) -> Trigger:
    """The shipped palm trigger (``HANDS``), with one setting changed when a flag asks."""
    trigger = HANDS
    if getattr(args, "no_palm_tiles", False):
        trigger = dataclasses.replace(trigger, palm_tiles=None)
    else:
        tiles = trigger.palm_tiles or PalmTileConfig()
        flags = {
            "tile_px": "tile_px",
            "zoom_below": "tile_zoom_below",
            "min_hand_share": "tile_min_hand_share",
            "max_hand_px": "tile_max_hand_px",
            "tiles_per_frame": "tiles_per_frame",
        }
        overrides: dict[str, object] = {
            field_name: value
            for field_name, flag in flags.items()
            if (value := getattr(args, flag, None)) is not None
        }
        if getattr(args, "tile_ungated", False):
            overrides["gate_on_activity"] = False
        if "tile_px" in overrides:
            # A region already read as finely as a tile needs no tiles.
            overrides["min_region_px"] = max(tiles.min_region_px, int(args.tile_px))
        if overrides:
            trigger = dataclasses.replace(
                trigger,
                palm_tiles=dataclasses.replace(tiles, **overrides),  # type: ignore[arg-type]
            )
    steady = getattr(args, "steady_open", None)
    if steady is not None:
        trigger = dataclasses.replace(
            trigger, reach=dataclasses.replace(trigger.reach, steady_open_visibility=steady)
        )
    return trigger


def build_trigger(
    args: argparse.Namespace,
    labels: ClipLabels,
) -> tuple[str, PoseSampler, ReachConfig]:
    """Fresh inference uses the production palm trigger at every placement.

    The palms are the shipped ones (``trigger.shipped_palms``: tiled for far palms);
    the flags change one setting for a comparison, never the default. Each
    independent recording starts a new runtime generation: tracking, tile
    activity and palm calibration all start together, including for the same ROI.
    """
    if args.trigger != "hands":
        raise ValueError("Fresh detection uses hands; pose comparisons require saved-output replay")
    trigger = trigger_profile(args)
    palms = shipped_palms(load_bundled_hand_model(), trigger)
    return (
        "hands",
        HandSampler(palms, region=hand_search_region(NormalizedBox(*labels.zone))),
        trigger.reach,
    )


def trigger_settings(args: argparse.Namespace) -> dict[str, object]:
    """What the run's trigger looked with, for the receipt: tiles, shelf, steady opener.

    A replay of recorded palms has only the whole-region pass's palms and no frames,
    so it measures neither tiles nor shelf changes.
    """
    if args.model_outputs is not None or args.record_model_outputs is not None:
        return {"palm_tiles": None, "shelf_change": None, "steady_open_visibility": None}
    trigger = trigger_profile(args)
    shelf = shelf_setting(args)
    return {
        "palm_tiles": None if trigger.palm_tiles is None else trigger.palm_tiles.tag,
        "shelf_change": None if shelf is None else shelf.tag,
        "steady_open_visibility": trigger.reach.steady_open_visibility,
    }


def shelf_setting(args: argparse.Namespace) -> ShelfChangeConfig | None:
    """The shelf-change trigger a fresh run uses: the shipped one unless a flag says."""
    if getattr(args, "no_shelf_change", False):
        return None
    if getattr(args, "shelf_change", False):
        return PipelineConfig().shelf_change or ShelfChangeConfig()
    return PipelineConfig().shelf_change


def frame_aspect(video: Path) -> float:
    capture = cv2.VideoCapture(str(video))
    try:
        width = capture.get(cv2.CAP_PROP_FRAME_WIDTH)
        height = capture.get(cv2.CAP_PROP_FRAME_HEIGHT)
    finally:
        capture.release()
    if not width or not height:
        raise ValueError(f"{video.name} reports no frame size")
    return float(width / height)


def find_video(footage: Path, clip: str) -> Path:
    """The clip's recording, by the registry's one rule (never a ``(1)`` copy)."""
    video = recording_for(footage, clip)
    if video is None:
        raise FileNotFoundError(f"no recording for {clip} in {footage}")
    return video


def record_clip(
    args: argparse.Namespace,
    labels: ClipLabels,
    video: Path,
    source_sha256: str | None = None,
    lens_fallback: LensFallback | None = None,
) -> tuple[str, ClipRun]:
    """Score one clip with fresh palms; pose output is explicitly marked not-run.

    The record also holds the reaches the run reported, so a replay of it can
    be checked against the video, the recording's frame rate and length, so
    the frames it holds can be checked against the cadence, and the recording's
    sha256 (hashed here unless given), so its consent can be found again.
    """
    recorder = OutputRecorder(
        NoPoseInference(),
        load_bundled_hand_model(),
        region=hand_search_region(NormalizedBox(*labels.zone)),
    )
    trigger = trigger_name(args.trigger, labels)
    sampler, reach = build_sampler(
        trigger, labels, pose=lambda: recorder.pose, palms=lambda: recorder.palms
    )
    footage = Footage(video)
    frames = recorder.frames(anchored_frames(footage, args.every_seconds))
    run = replay_frames(
        frames, labels, sampler, reach, every_s=args.every_seconds, lens_fallback=lens_fallback
    )
    record = to_json(
        recorder.outputs(
            labels.clip,
            every_s=args.every_seconds,
            source_fps=footage.fps,
            source_frames=footage.decoded,
        )
    )
    record["input_sampler"] = INPUT_SAMPLER
    record["input_timestamps"] = INPUT_TIMESTAMPS
    record["source_sha256"] = source_sha256 or file_sha256(video)
    record["video_run"] = {"trigger": trigger, "reaches": reaches(run)}
    with (args.record_model_outputs / f"{labels.clip}.json").open("x", encoding="utf-8") as out:
        json.dump(record, out)
    return trigger, run


def recorded_source(path: Path) -> str | None:
    """The sha256 of the recording a palm record was taken from; ``None`` for a record
    kept before records carried it, or one that cannot be read (its replay fails later)."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    value = raw.get("source_sha256") if isinstance(raw, dict) else None
    return value if isinstance(value, str) else None


def read_recording(path: Path, *, every_s: float) -> tuple[ClipOutputs, list[Any] | None]:
    """Palms ``--record-model-outputs`` wrote, and the reaches its video run reported.

    Refused unless taken with this harness's sampler, timestamps and cadence: a
    replay cannot take other frames than were recorded.
    """
    raw = json.loads(path.read_text(encoding="utf-8"))
    if raw.get("input_sampler") != INPUT_SAMPLER or raw.get("input_timestamps") != INPUT_TIMESTAMPS:
        raise ValueError(
            f"{path.name} was not recorded with the {INPUT_SAMPLER} sampler on "
            f"{INPUT_TIMESTAMPS} timestamps; record the footage again"
        )
    outputs = from_json(raw)
    if not math.isclose(outputs.every_s, every_s, rel_tol=0, abs_tol=1e-9):
        raise ValueError(f"{path.name} was recorded every {outputs.every_s} s, not {every_s} s")
    video_run = raw.get("video_run")
    return outputs, video_run.get("reaches") if isinstance(video_run, dict) else None


def replay_recorded(
    labels: ClipLabels,
    outputs: ClipOutputs,
    *,
    trigger: str = "hands",
    every: int = 1,
    first: int = 0,
    pipeline_config: PipelineConfig | None = None,
    lens_fallback: LensFallback | None = None,
) -> ClipRun:
    """The run over recorded model outputs instead of the footage: no model runs, no
    frame is decoded.

    The one replay of recorded outputs, for the receipt, the candidate windows
    (``reach_features``) and the committed fixture (``labelled_replay``).
    ``trigger`` names the route (fresh records hold palms only; the historical
    fixture also kept pose). ``every`` and ``first`` take every ``every``-th
    recorded frame from ``first``. ``pipeline_config`` replaces the pipeline
    settings of the route, its reach rules included. ``lens_fallback`` is the
    camera's, as ``replay_frames`` takes it.
    """
    if trigger != "hands" and outputs.pose_model == "not-run":
        raise ValueError(
            "No pose inference was recorded; replay this recording with trigger='hands'"
        )
    replayer = OutputReplayer(outputs)
    sampler, reach = build_sampler(
        trigger, labels, pose=lambda: replayer.pose, palms=lambda: replayer.palms
    )
    config = PipelineConfig(reach=reach) if pipeline_config is None else pipeline_config
    return replay_frames(
        replayer.frames(every=every, first=first),
        labels,
        sampler,
        config.reach,
        every_s=outputs.every_s * every,
        pipeline_config=config,
        lens_fallback=lens_fallback,
    )


#: What the receipt counts over the relaxed candidate windows, in this order.
RELAXED_COUNTS = (
    "clips",
    "windows",
    "positive",
    "rule_selected",
    "rule_hits",
    "rule_duplicates",
    "rule_false_alarms",
    "clips_rule_equals_run",
)


def main(argv: Sequence[str] | None = None) -> int:
    # reach_features replays through this module, so it is imported here.
    from scripts import reach_features

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--labels", type=Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--footage", type=Path, help="folder holding the recordings")
    source.add_argument(
        "--model-outputs",
        type=Path,
        help="folder of palms written by --record-model-outputs: replay them instead of the "
        "footage (no model runs and no frame is decoded)",
    )
    parser.add_argument(
        "--trigger",
        choices=("hands",),
        default="hands",
        help="the production palm trigger; historical pose comparisons use saved-output replay",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="the full receipt, with label text (private: refused inside a git checkout)",
    )
    parser.add_argument(
        "--public-receipt",
        type=Path,
        help="also write the aggregates only, as a new file in fixtures/camera/receipts/",
    )
    parser.add_argument(
        "--no-palm-tiles",
        action="store_true",
        help="fresh runs only: the whole-region palm pass alone, without the shipped "
        "native-resolution tiles (inference/palm_tiles.py)",
    )
    parser.add_argument("--tile-px", type=int, help="fresh runs: PalmTileConfig.tile_px")
    parser.add_argument(
        "--tile-zoom-below", type=float, help="fresh runs: PalmTileConfig.zoom_below"
    )
    parser.add_argument(
        "--tile-min-hand-share",
        type=float,
        help="fresh runs: PalmTileConfig.min_hand_share (0 keeps every tile palm)",
    )
    parser.add_argument(
        "--tiles-per-frame",
        type=int,
        help="fresh runs: PalmTileConfig.tiles_per_frame (a per-frame tile budget)",
    )
    parser.add_argument(
        "--tile-max-hand-px",
        type=float,
        help="fresh runs: PalmTileConfig.max_hand_px (tiles stop once hands are this big)",
    )
    parser.add_argument(
        "--tile-ungated",
        action="store_true",
        help="fresh runs: tile every unsure frame, idle or not (gate_on_activity=False)",
    )
    shelf = parser.add_mutually_exclusive_group()
    shelf.add_argument(
        "--shelf-change",
        action="store_true",
        help="fresh runs only: also read shelf changes no palm reach stands for "
        "(inference/shelf_change.py), whether or not it ships",
    )
    shelf.add_argument(
        "--no-shelf-change",
        action="store_true",
        help="fresh runs only: the palm trigger alone, whether or not the shelf trigger ships",
    )
    parser.add_argument(
        "--steady-open",
        type=float,
        help="fresh runs only: also open a reach on a steady, moving palm at or above this "
        "score (ReachConfig.steady_open_visibility)",
    )
    parser.add_argument("--every-seconds", type=float, default=0.2)
    parser.add_argument("--slack-seconds", type=float, default=LABEL_SLACK_S)
    parser.add_argument(
        "--record-model-outputs",
        type=Path,
        help="also write palm outputs on every frame; pose is marked not-run (private)",
    )
    parser.add_argument(
        "--log-candidate-features",
        type=Path,
        help="write each relaxed candidate window's numbers to this private folder; needs "
        "recorded palms, and footage whose consent covers numeric features",
    )
    parser.add_argument("--clips", nargs="*", help="only these clip prefixes")
    parser.add_argument(
        "--split",
        choices=("dev", "holdout", "all"),
        default="dev",
        help="the labelled split to read (default dev)",
    )
    parser.add_argument(
        "--allow-exposed-holdout",
        action="store_true",
        help="include the clips the labels mark holdout: already inspected, so "
        "regression-exposed, never an independent test",
    )
    parser.add_argument(
        "--registry",
        type=Path,
        help="the private registry.jsonl (scripts/dataset_registry.py): needed to record palms "
        "or log features, numeric hand data that every recording's consent must allow, to "
        "read a sealed holdout session, and to read an exposed one (--allow-exposed-holdout)",
    )
    parser.add_argument(
        "--sealed-run",
        help="read a sealed holdout session under its open ledger entry (with --registry): "
        "the id given to dataset_registry ledger open; the trigger layer never closes it",
    )
    args = parser.parse_args(argv)
    if not math.isfinite(args.every_seconds) or not 0.05 <= args.every_seconds <= 2:
        parser.error("--every-seconds must be within 0.05..2")
    if args.model_outputs is not None and args.record_model_outputs is not None:
        parser.error(
            "--record-model-outputs records a video run; --model-outputs replays recorded palms"
        )
    features_folder: Path | None = args.log_candidate_features
    recorded_palms = args.model_outputs is not None or args.record_model_outputs is not None
    if features_folder is not None and not recorded_palms:
        parser.error(
            "--log-candidate-features needs recorded palms: --model-outputs or "
            "--record-model-outputs"
        )
    for flag, path in (
        ("--output", args.output),
        ("--record-model-outputs", args.record_model_outputs),
        ("--log-candidate-features", features_folder),
    ):
        if path is not None:
            try:
                refuse_inside_git(path)
            except ValueError as error:
                parser.error(f"{flag}: {error}")
    if args.public_receipt is not None:
        try:
            public_receipt_path(args.public_receipt)
        except ValueError as error:
            parser.error(f"--public-receipt: {error}")
    if args.output.exists():
        parser.error("output exists; use a new receipt path")
    feature_files = (reach_features.CANDIDATES_FILE, reach_features.REGISTRATION_FILE)
    if features_folder is not None and any((features_folder / n).exists() for n in feature_files):
        parser.error("--log-candidate-features: that folder already holds a feature log")
    clips = select_clips(load_labels(args.labels), args.clips, args.split)
    if not clips:
        parser.error("no clips match the selected labels/split/prefixes")
    if args.record_model_outputs is not None:
        # Refused now, not when the run reaches the clip: a record is never replaced.
        held = [c for c in clips if (args.record_model_outputs / f"{c.clip}.json").exists()]
        if held:
            parser.error(
                f"--record-model-outputs: that folder already holds palms for {len(held)} of "
                f"these {len(clips)} clips; record into a new folder"
            )
    numeric = args.record_model_outputs is not None or features_folder is not None
    if numeric and args.registry is None:
        parser.error(
            "--record-model-outputs and --log-candidate-features keep numeric hand data: pass "
            "--registry, whose consent for every selected recording must allow numeric_features"
        )
    if (
        args.registry is not None
        and not numeric
        and args.sealed_run is None
        and not args.allow_exposed_holdout
    ):
        parser.error(
            "--registry is for runs that keep numeric hand data (--record-model-outputs or "
            "--log-candidate-features), read a sealed holdout session (--sealed-run), or tell "
            "an exposed one apart (--allow-exposed-holdout)"
        )
    if args.sealed_run is not None and args.registry is None:
        parser.error("--sealed-run reads a sealed session under --registry")
    registry: Registry | None = None
    if args.registry is not None:
        try:
            refuse_inside_git(args.registry)
            registry = load_registry(args.registry)
        except (OSError, ValueError) as error:
            parser.error(f"--registry: {' '.join(str(error).split())}")
    unread, sealed = holdout_check(
        clips, registry, sealed_run=args.sealed_run, allow_exposed=args.allow_exposed_holdout
    )
    if unread:
        parser.error("; ".join(unread))
    if sealed is not None:
        refused = sealed_input_refusals(sealed, labels_sha256=file_sha256(args.labels))
        if refused:
            parser.error("; ".join(refused))
    consent: dict[str, object] | None = None
    sources: dict[str, str] = {}
    if numeric:
        assert registry is not None
        try:
            recordings: dict[str, str | None] = {}
            for labels in clips:
                if args.model_outputs is not None:
                    recordings[labels.clip] = recorded_source(
                        args.model_outputs / f"{labels.clip}.json"
                    )
                else:
                    sha256 = file_sha256(find_video(args.footage, labels.clip))
                    recordings[labels.clip] = sources[labels.clip] = sha256
        except (OSError, ValueError) as error:
            parser.error(f"--registry: {' '.join(str(error).split())}")
        today = datetime.now(UTC).date()
        refused = consent_refusals(registry, "numeric_features", recordings, today=today)
        if refused:
            more = f"; and {len(refused) - 5} more" if len(refused) > 5 else ""
            parser.error("--registry: " + "; ".join(refused[:5]) + more)
        consent = consent_record(registry, "numeric_features", recordings)
    if args.record_model_outputs is not None:
        args.record_model_outputs.mkdir(parents=True, exist_ok=True)
    rows: list[dict[str, object]] = []
    milliseconds: dict[str, list[float]] = {}
    reproduced: list[bool] = []
    relaxed: Counter[str] = Counter()
    candidates: list[dict[str, object]] = []
    # Independent stream generations; only the current scene's fallback survives.
    cameras: dict[str, ReplayCamera] = {}
    for labels in clips:
        outputs: ClipOutputs | None = None
        camera = camera_for(cameras, labels)
        if args.model_outputs is not None:
            trigger = "hands"
            outputs, recorded = read_recording(
                args.model_outputs / f"{labels.clip}.json", every_s=args.every_seconds
            )
            run = replay_recorded(labels, outputs, lens_fallback=camera)
            reproduced.append(reproduces(run, recorded))
            height, width = outputs.size
            aspect = width / height
        else:
            video = find_video(args.footage, labels.clip)
            aspect = frame_aspect(video)
            if args.record_model_outputs is None:
                trigger, sampler, reach = build_trigger(args, labels)
                run = replay(
                    video,
                    labels,
                    sampler,
                    reach,
                    every_s=args.every_seconds,
                    lens_fallback=camera,
                    pipeline_config=PipelineConfig(reach=reach, shelf_change=shelf_setting(args)),
                )
            else:
                trigger, run = record_clip(args, labels, video, sources[labels.clip], camera)
                outputs, _ = read_recording(
                    args.record_model_outputs / f"{labels.clip}.json", every_s=args.every_seconds
                )
            milliseconds.setdefault(trigger, []).extend(run.milliseconds)
        row = {
            **evaluate_clip(labels, run, aspect=aspect, slack_s=args.slack_seconds),
            "trigger": trigger,
        }
        if args.model_outputs is not None:
            row["recorded_reaches_reproduced"] = reproduced[-1]
        if outputs is not None:
            windows = reach_features.recorded_candidates(labels, outputs)
            kept = [Detected(w.entry_s, w.exit_s) for w in windows if w.hand_rule]
            kept_score = score_clip(labels, kept, slack_s=args.slack_seconds)
            same = sorted((d.entry_s, d.exit_s) for d in kept) == sorted(
                (d.entry_s, d.exit_s) for d in run.detections
            )
            row["relaxed_candidates"] = {
                "windows": len(windows),
                "rule_selected": len(kept),
                "rule_equals_run": same,
            }
            relaxed.update(
                clips=1,
                windows=len(windows),
                positive=sum(w.positive for w in windows),
                rule_selected=len(kept),
                rule_hits=kept_score.hits,
                rule_duplicates=kept_score.duplicates,
                rule_false_alarms=kept_score.false_alarms,
                clips_rule_equals_run=int(same),
            )
            if features_folder is not None:
                candidates.extend(reach_features.feature_rows(labels, windows))
        rows.append(row)
        score = row["score"]
        print(
            f"{labels.clip} {labels.setup} [{trigger}]: {score.hits}/{score.events} detected, "  # type: ignore[attr-defined]
            f"{score.duplicates} duplicate, {score.false_alarms} false",  # type: ignore[attr-defined]
            flush=True,
        )
    head = git_head()
    dirty = git_dirty()
    labels_sha256 = hashlib.sha256(args.labels.read_bytes()).hexdigest()
    setups = sorted({str(row["setup"]) for row in rows})
    splits = sorted({str(row["split"]) for row in rows})
    receipt: dict[str, object] = {
        "evaluation_only": True,
        "trigger": args.trigger,
        "trigger_settings": trigger_settings(args),
        "pose_inference": "not-run",
        "input_source": "video" if args.model_outputs is None else "recorded-model-outputs",
        "input_sampler": INPUT_SAMPLER,
        "input_timestamps": INPUT_TIMESTAMPS,
        "palm_state_lifetime": "per-recording-generation-v1",
        "lens_fallback_state_lifetime": "current-setup-and-zone-v1",
        "every_seconds": args.every_seconds,
        "slack_seconds": args.slack_seconds,
        "labels_sha256": labels_sha256,
        "git_head": head,
        "git_dirty": dirty,
        "pins": pins(PinSpec(PACKAGE, functions=(*INPUT_FUNCTIONS, *DETECTOR_FUNCTIONS))),
        "scoring_files": scoring_files(),
        "environment": environment(),
        "overall": aggregate(rows),
        "by_setup": {
            setup: aggregate([row for row in rows if row["setup"] == setup]) for setup in setups
        },
        "by_split": {
            split: aggregate([row for row in rows if row["split"] == split]) for split in splits
        },
        **_by_category(rows, args.labels),
        "lens_fallback": {
            "settings": asdict(PipelineConfig().lens_fallback),
            "by_setup": {setup: cameras[setup].summary() for setup in sorted(cameras)},
        },
    }
    if consent is not None:
        # Private: the public receipt's allowlist (PUBLIC_KEYS) leaves it out.
        receipt["consent"] = consent
    if sealed is not None:
        # Private too; the trigger layer reads under the open entry and leaves it open.
        receipt["sealed_run"] = {"run": sealed.run.run, "session": sealed.session}
    if args.model_outputs is not None:
        receipt["recorded_reaches_reproduced"] = {
            "clips": len(reproduced),
            "reproduced": sum(reproduced),
        }
        if sum(reproduced) < len(reproduced):
            print(
                "warning: replaying the recorded palms does not give the recorded run on "
                f"{len(reproduced) - sum(reproduced)} of {len(reproduced)} clips",
                file=sys.stderr,
            )
    if relaxed["clips"]:
        seen = relaxed["clips"]
        differ = seen - relaxed["clips_rule_equals_run"]
        receipt["relaxed_candidates"] = {
            "pipeline": asdict(reach_features.relaxed_config()),
            "label_slack_s": reach_features.LABEL_SLACK_S,
            **{name: relaxed[name] for name in RELAXED_COUNTS},
            # The relaxation also switches off the opener's PM-597 depth guard,
            # so on some footage the rule over the candidates is not the run.
            "rule_reproduces_run": differ == 0,
        }
        if differ:
            print(
                "warning: the hand rule over the relaxed candidates does not give the run "
                f"on {differ} of {seen} clips; these candidate windows are not "
                "the shipped pipeline's",
                file=sys.stderr,
            )
    replayed = "Replayed from recorded palm outputs: no model ran and no frame was decoded. "
    receipt.update(
        {
            "trigger_ms": {
                trigger: {
                    "p50": round(statistics.median(values), 1),
                    "p95": round(float(np.percentile(values, 95)), 1),
                }
                for trigger, values in milliseconds.items()
                if values
            },
            "clips": [{key: value for key, value in row.items() if key != "score"} for row in rows],
            "images_saved": 0,
            "images_uploaded": 0,
            "inventory_writes": 0,
            "limitation": (
                (replayed if args.model_outputs is not None else "")
                + "Synchronous replay at a fixed cadence: live frame dropping, recognition and "
                "the database gate are not exercised."
            ),
        }
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(receipt, output, indent=2)
    if args.public_receipt is not None:
        args.public_receipt.parent.mkdir(parents=True, exist_ok=True)
        with args.public_receipt.open("x", encoding="utf-8") as shared:
            json.dump(public_receipt(receipt), shared, indent=2)
            shared.write("\n")
    if features_folder is not None:
        features_folder.mkdir(parents=True, exist_ok=True)
        with (features_folder / reach_features.CANDIDATES_FILE).open("x", encoding="utf-8") as log:
            for candidate in candidates:
                log.write(json.dumps(candidate) + "\n")
        registered = {
            **reach_features.registration(),
            "labels_sha256": labels_sha256,
            "git_head": head,
            "git_dirty": dirty,
            # Every clip replayed, those without a candidate window too: a trainer
            # counts their takes and put-backs as missed by every window.
            "clips": [labels.clip for labels in clips],
        }
        with (features_folder / reach_features.REGISTRATION_FILE).open(
            "x", encoding="utf-8"
        ) as log:
            json.dump(registered, log, indent=2)
    print(json.dumps(receipt["overall"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
