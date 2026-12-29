"""The numbers that describe a candidate reach window: a reach judge's inputs, fixed in advance.

Evaluation only, and numbers only. No learned model ships: the camera model
workflow plan's verdict on a learned reach judge is no-go (section 3 of
docs/superpowers/specs/2026-10-08-camera-model-workflow-plan.md). This module
fixes, before any new footage is recorded, what such a judge would be shown, so
a later fit cannot choose its inputs after seeing its holdout.
``fixtures/camera/reach-judge-preregistration.md`` records the names below,
the field mapping and this file's LF sha256, and a test keeps the two in step.
The registration is valid only on data recorded after it.

Candidate windows (``relaxed_candidates``) are what the shipped pipeline
reports with its two reach gates (minimum depth and duration) set to zero and
its held-to-lens drop switched off: every window the hand rule could keep, plus
the shallow, brief and lens-facing ones it drops. ``min_peak_depth`` is not
only a gate: the PM-597 opener bridges a lost palm only after a sample that
deep, and the sample after the gap must be that deep too. At zero that guard is
off as well, so a candidate can open on a shallow palm before a dropout,
earlier than the shipped run's reach. ``hand_rule`` is the shipped rule over
the same numbers, so a judge is compared with it window for window. It gives
the shipped run only where the relaxed opener opened as the shipped one did;
the receipt's ``rule_reproduces_run`` says whether it did (on the labelled
footage, all 101 clips agreed). A window is positive when a take or put-back's
moment of contact lies within the second the clip reader keeps either side of
a reach (``label_windows``).

How the palm trigger fills a ``PoseSample`` (``hands.HandSampler.sample``):

- ``wrist`` is the FINGER POINT, just past the middle knuckle
  (``hands.fingers``): the point measured against the watched area.
- ``elbow`` is the hand's WRIST keypoint.
- ``wrist_visibility`` and ``elbow_visibility`` are both the palm's detector score.
- ``body_scale`` is the palm box's height times ``hand_to_body`` (10.0).
- ``toward_lens`` is ``hands.palm_turned_to_lens``.

So ``peak_depth`` and the other depths measure the finger point,
``wrist_peak_depth`` the hand's wrist keypoint, and ``box_h_*`` the palm box
(``body_scale / HAND_TO_BODY``).
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from itertools import pairwise
from pathlib import Path

import numpy as np

from procuremate_agent.inference.clip import ClipConfig
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import FINGER_REACH
from procuremate_agent.inference.pipeline import PipelineConfig
from procuremate_agent.inference.pose import PoseSampler
from procuremate_agent.inference.reach import _TIME_EPSILON_S, PoseSample, ReachConfig, depth_in
from procuremate_agent.inference.trigger import HANDS
from scripts import evaluate_event_detection as harness
from scripts.event_labels import ClipLabels, Detected, LabelledEvent
from scripts.model_outputs import ClipOutputs
from scripts.source_pins import file_sha
from scripts.trigger_taxonomy import STOCK_KINDS

#: ``HandSampler``'s default ``hand_to_body``: ``body_scale`` is the palm box height times this.
HAND_TO_BODY = 10.0

#: The eight numbers a reach judge may use, registered in advance.
COMPACT_8 = (
    "peak_depth",
    "dur",
    "lens_frac",
    "depth_auc",
    "palm_len_ratio_mean",
    "box_h_rel_zone",
    "score_mean",
    "x_range_rel",
)

#: Every number logged per candidate window, in this order.
FEATURES = (
    "dur",
    "n_samples",
    "n_present",
    "frac_missing",
    "peak_depth",
    "mean_depth",
    "entry_depth",
    "exit_depth",
    "wrist_peak_depth",
    "frac_inside",
    "t_above_half_peak",
    "depth_auc",
    "peak_time_frac",
    "peak_rel_x",
    "peak_rel_y",
    "score_max",
    "score_mean",
    "score_min",
    "frac_strong",
    "box_h_mean",
    "box_h_max",
    "box_h_rel_zone",
    "box_growth",
    "n_judged",
    "lens_frac",
    "palm_len_ratio_mean",
    "palm_len_ratio_min",
    "speed_mean",
    "speed_max",
    "path_len",
    "straightness",
    "x_range_rel",
    "y_range_rel",
    "palms_max",
    "palms_mean",
    "strong_palms_max",
    "other_arms",
    "arm_resolved",
)

#: A window is positive when a take or put-back's contact lies within this of it:
#: the clip reader keeps a movement this far either side of its reach.
LABEL_SLACK_S = ClipConfig().window_slack_s

#: The shipped pipeline settings, which ``hand_rule`` applies.
SHIPPED = PipelineConfig(reach=HANDS.reach)

#: Where ``--log-candidate-features`` writes, inside the folder it is given.
CANDIDATES_FILE = "candidate-features.jsonl"
REGISTRATION_FILE = "candidate-features.meta.json"


def relaxed_config(reach: ReachConfig = HANDS.reach) -> PipelineConfig:
    """The shipped pipeline with both reach gates at zero and the held-to-lens drop off.

    At zero depth the opener's PM-597 dropout guard is off too (module docstring).
    """
    return PipelineConfig(
        reach=replace(reach, min_peak_depth=0, min_duration_s=0),
        toward_lens_min_judged=10**9,
    )


def relaxed_candidates(
    frames: Iterable[tuple[float, np.ndarray]],
    labels: ClipLabels,
    sampler: PoseSampler,
    *,
    every_s: float,
    reach: ReachConfig = HANDS.reach,
) -> harness.ClipRun:
    """Every candidate window: ``replay_frames`` with ``relaxed_config(reach)``."""
    config = relaxed_config(reach)
    return harness.replay_frames(
        frames, labels, sampler, config.reach, every_s=every_s, pipeline_config=config
    )


def palm_counts(
    outputs: ClipOutputs, open_visibility: float = HANDS.reach.open_visibility
) -> dict[float, tuple[int, int]]:
    """Per recorded frame time: the palms the detector returned, and how many could open a reach."""
    return {
        frame.t: (len(frame.palms), sum(palm.score >= open_visibility for palm in frame.palms))
        for frame in outputs.frames
    }


def _window_samples(
    samples: Sequence[PoseSample],
    entry_s: float,
    exit_s: float,
    arm: int | None,
    area: NormalizedBox,
    margin: float,
) -> list[PoseSample]:
    """The acted-on arm's samples in the window, or, with no arm, the deepest hand per instant."""
    inside = [s for s in samples if entry_s - _TIME_EPSILON_S <= s.t <= exit_s + _TIME_EPSILON_S]
    if arm is not None:
        return [s for s in inside if s.person == arm]
    deepest: dict[float, tuple[float, PoseSample]] = {}
    for sample in inside:
        depth = (
            depth_in(area, sample.wrist, picture_edge_margin=margin)
            if sample.wrist is not None
            else -1.0
        )
        if sample.t not in deepest or depth > deepest[sample.t][0]:
            deepest[sample.t] = (depth, sample)
    return [deepest[t][1] for t in sorted(deepest)]


def window_features(
    samples: Sequence[PoseSample],
    *,
    entry_s: float,
    exit_s: float,
    arm: int | None,
    area: NormalizedBox,
    aspect: float,
    palms: Mapping[float, tuple[int, int]],
    reach: ReachConfig = HANDS.reach,
) -> dict[str, float] | None:
    """One window's numbers, in ``FEATURES`` order; None when no hand is seen in it.

    ``samples`` are every arm sample of the run. The window's are the acted-on
    arm's between entry and exit, or, when the pipeline could not give the reach
    to one arm (``arm`` None), the deepest hand at each instant. ``aspect`` is
    the frame's width / height. ``palms`` holds, per frame time, how many palms
    the detector returned and how many could open a reach (``palm_counts``).
    """
    margin = reach.picture_edge_margin
    window = _window_samples(samples, entry_s, exit_s, arm, area, margin)
    seen = [(sample, sample.wrist) for sample in window if sample.wrist is not None]
    if not seen:
        return None

    def span(dx: float, dy: float) -> float:
        return math.hypot(dx * aspect, dy)

    f: dict[str, float] = {}
    duration = exit_s - entry_s
    f["dur"] = duration
    f["n_samples"] = len(window)
    f["n_present"] = len(seen)
    f["frac_missing"] = 1 - len(seen) / len(window)
    depths = [depth_in(area, point, picture_edge_margin=margin) for _, point in seen]
    peak_index = max(range(len(depths)), key=depths.__getitem__)
    peak = depths[peak_index]
    f["peak_depth"] = peak
    f["mean_depth"] = sum(depths) / len(depths)
    f["entry_depth"] = depths[0]
    f["exit_depth"] = depths[-1]
    f["wrist_peak_depth"] = max(
        depth_in(area, s.elbow, picture_edge_margin=margin) if s.elbow is not None else 0.0
        for s, _ in seen
    )
    f["frac_inside"] = sum(depth > 0 for depth in depths) / len(depths)
    f["t_above_half_peak"] = (
        sum(depth >= 0.5 * peak for depth in depths) / len(depths) if peak > 0 else 0.0
    )
    f["depth_auc"] = sum(
        0.5 * (depths[i] + depths[i - 1]) * (seen[i][0].t - seen[i - 1][0].t)
        for i in range(1, len(seen))
    )
    f["peak_time_frac"] = (seen[peak_index][0].t - entry_s) / duration if duration > 0 else 0.0
    peak_x, peak_y = seen[peak_index][1]
    f["peak_rel_x"] = (peak_x - area.x) / area.width
    f["peak_rel_y"] = (peak_y - area.y) / area.height
    scores = [s.wrist_visibility for s, _ in seen]
    f["score_max"] = max(scores)
    f["score_mean"] = sum(scores) / len(scores)
    f["score_min"] = min(scores)
    f["frac_strong"] = sum(score >= reach.open_visibility for score in scores) / len(scores)
    boxes = [(s.body_scale or 0.0) / HAND_TO_BODY for s, _ in seen]
    f["box_h_mean"] = sum(boxes) / len(boxes)
    f["box_h_max"] = max(boxes)
    f["box_h_rel_zone"] = f["box_h_mean"] / area.height
    f["box_growth"] = (boxes[peak_index] - boxes[0]) / boxes[0] if boxes[0] > 0 else 0.0
    judged = [
        s.toward_lens
        for s, _ in seen
        if s.wrist_visibility >= reach.sustain_visibility and s.toward_lens is not None
    ]
    f["n_judged"] = len(judged)
    f["lens_frac"] = sum(judged) / len(judged) if judged else 0.0
    # Knuckle-to-wrist length over palm box height: the finger point lies
    # FINGER_REACH past the knuckle, so the knuckle is 1 / (1 + FINGER_REACH) of
    # the way from the wrist. Short (foreshortened) means knuckles toward the lens.
    ratios = [
        span((x - s.elbow[0]) / (1 + FINGER_REACH), (y - s.elbow[1]) / (1 + FINGER_REACH))
        / (s.body_scale / HAND_TO_BODY)
        for s, (x, y) in seen
        if s.elbow is not None and s.body_scale
    ]
    f["palm_len_ratio_mean"] = sum(ratios) / len(ratios) if ratios else 1.0
    f["palm_len_ratio_min"] = min(ratios) if ratios else 1.0
    speeds: list[float] = []
    path = 0.0
    for (before, (x0, y0)), (after, (x1, y1)) in pairwise(seen):
        step = span(x1 - x0, y1 - y0)
        path += step
        if after.t > before.t:
            speeds.append(step / (after.t - before.t))
    f["speed_mean"] = sum(speeds) / len(speeds) if speeds else 0.0
    f["speed_max"] = max(speeds) if speeds else 0.0
    f["path_len"] = path
    (first_x, first_y), (last_x, last_y) = seen[0][1], seen[-1][1]
    f["straightness"] = span(last_x - first_x, last_y - first_y) / path if path > 0 else 0.0
    xs = [x for _, (x, _) in seen]
    ys = [y for _, (_, y) in seen]
    f["x_range_rel"] = (max(xs) - min(xs)) / area.width
    f["y_range_rel"] = (max(ys) - min(ys)) / area.height
    counts = [palms.get(sample.t, (0, 0)) for sample in window]
    f["palms_max"] = max(found for found, _ in counts)
    f["palms_mean"] = sum(found for found, _ in counts) / len(counts)
    f["strong_palms_max"] = max(strong for _, strong in counts)
    around = [s for s in samples if entry_s - _TIME_EPSILON_S <= s.t <= exit_s + _TIME_EPSILON_S]
    others = {s.person for s in around if s.wrist is not None} - (
        {arm} if arm is not None else set()
    )
    f["other_arms"] = len(others) if arm is not None else max(0, len(others) - 1)
    f["arm_resolved"] = 1.0 if arm is not None else 0.0
    return {name: f[name] for name in FEATURES}


def label_windows(
    windows: Sequence[Detected],
    events: Sequence[LabelledEvent],
    *,
    slack_s: float = LABEL_SLACK_S,
) -> list[bool]:
    """Per window: a take or put-back's contact lies within ``slack_s`` of it."""
    return [
        any(
            event.kind in STOCK_KINDS
            and window.entry_s - slack_s <= event.contact_s <= window.exit_s + slack_s
            for event in events
        )
        for window in windows
    ]


def hand_rule(features: Mapping[str, float] | None, config: PipelineConfig = SHIPPED) -> bool:
    """Whether the shipped pipeline keeps a window: its two reach gates, then its lens drop.

    As in the pipeline, the lens drop judges only a reach given to one arm, and
    float clock subtraction gets the segmenter's allowance. A window with no hand
    in it is not kept.
    """
    if features is None:
        return False
    reach = config.reach
    judged = round(features["n_judged"])
    toward = round(features["lens_frac"] * judged)
    held = (
        features["arm_resolved"] > 0
        and judged >= config.toward_lens_min_judged
        and toward >= config.toward_lens_share * judged
    )
    return (
        features["peak_depth"] >= reach.min_peak_depth
        and features["dur"] + _TIME_EPSILON_S >= reach.min_duration_s
        and not held
    )


@dataclass(frozen=True)
class CandidateWindow:
    """One candidate window: where it is, its numbers, its label and the hand rule's call."""

    entry_s: float
    exit_s: float
    arm: int | None
    features: dict[str, float] | None
    positive: bool
    hand_rule: bool


def candidate_windows(
    run: harness.ClipRun,
    events: Sequence[LabelledEvent],
    *,
    area: NormalizedBox,
    aspect: float,
    palms: Mapping[float, tuple[int, int]],
    config: PipelineConfig = SHIPPED,
) -> list[CandidateWindow]:
    """Each window of a relaxed run, with its numbers, its label and the hand rule's call."""
    positives = label_windows(run.detections, events)
    windows: list[CandidateWindow] = []
    for detection, arm, positive in zip(run.detections, run.arms, positives, strict=True):
        features = window_features(
            run.samples,
            entry_s=detection.entry_s,
            exit_s=detection.exit_s,
            arm=arm,
            area=area,
            aspect=aspect,
            palms=palms,
            reach=config.reach,
        )
        windows.append(
            CandidateWindow(
                entry_s=detection.entry_s,
                exit_s=detection.exit_s,
                arm=arm,
                features=features,
                positive=positive,
                hand_rule=hand_rule(features, config),
            )
        )
    return windows


def recorded_candidates(labels: ClipLabels, outputs: ClipOutputs) -> list[CandidateWindow]:
    """The candidate windows of one recording, replayed from its recorded palms."""
    run = harness.replay_recorded(labels, outputs, pipeline_config=relaxed_config())
    height, width = outputs.size
    return candidate_windows(
        run,
        labels.events,
        area=NormalizedBox(*labels.zone),
        aspect=width / height,
        palms=palm_counts(outputs),
    )


def feature_rows(labels: ClipLabels, windows: Sequence[CandidateWindow]) -> list[dict[str, object]]:
    """One private JSON line per window: numbers and the clip's name, setup and split only."""
    return [
        {
            "clip": labels.clip,
            "setup": labels.setup,
            "split": labels.split,
            "window": index,
            "entry_s": window.entry_s,
            "exit_s": window.exit_s,
            "arm": window.arm,
            "positive": window.positive,
            "hand_rule": window.hand_rule,
            "features": window.features,
        }
        for index, window in enumerate(windows)
    ]


def registration() -> dict[str, object]:
    """What a feature log was made with: this module's hash, the names and the relaxation."""
    return {
        "reach_features_sha256": file_sha(Path(__file__)),
        "features": list(FEATURES),
        "compact_8": list(COMPACT_8),
        "relaxed_pipeline": asdict(relaxed_config()),
        "label_slack_s": LABEL_SLACK_S,
    }
