"""PM-645 step 1: what the shipped clip recorder sends for each labelled action, frame by frame.

Does the choice of frames cause wrong readings? Before anyone changes how a clip is
sampled, this report says, for every labelled take and put-back, what the Helper's
own clip path sends and how each sent frame looks. It costs nothing: no reader is
called, no API key is read, and nothing a model said is created here.

``measure`` replays each recording through the evaluator's read path
(``read_frames`` over ``cloud_frames``, the shipped ``ReachClipRecorder`` and
``encode_clip``) and records, per clip cut:

- frames sampled: the frames the recorder took over the reach, its lead and its
  trail (its 4 Hz deadlines, plus the newest frame it keeps when a reach closes);
- frames halved away: dropped while a long reach records, when the recorder halves
  what it holds and samples half as often (over 64 frames);
- frames thinned away: dropped by ``_thin``, the 32-frame cap (and the 64-frame cap
  when the closing frame is added);
- frames dropped for bytes: handed to the encoder minus sent (the 3 MiB budget);
- frames sent, and whether the reach was thinned at all (halved or thinned).

The counts come from the shipped recorder itself: the pipeline's recorder class is
swapped, for the replay only, for a subclass that calls every shipped method
unchanged and only counts what each call kept.

Each sent frame gets luma, contrast and sharpness exactly as the recognize route
measures them (``apps/web/lib/vision/clip-quality.ts``: Rec. 601 luma, its standard
deviation, and Laplacian variance over luma variance, with the Helper's green
outline left out), so the numbers line up with ``sharpness_p10/p50/p90`` on
production's ``camera clip read`` lines. Production decodes with libvips, this with
OpenCV, so the last digit can differ.

Each action is then joined to what each saved paid run made of it (``--run
R3=<replies>``), scored by this checkout's scorer: correct one tap, wrong SKU or
unit, empty, a question, or not read. A saved read is matched on what the clip was
(its reach, its frame times and the room list), and its frame bytes say whether it
answered exactly these frames. The runs' policy and trigger fingerprints are not
compared: the trigger code has changed since R3 and R4 were bought, which voids
their replies for a fresh evaluation but not for asking what frames they read.

The per-frame CSV, with an empty ``clear_product`` column for a person to fill, is
private (refused inside a git checkout). The public receipt holds aggregates only.
``summarize`` reads the filled CSV: how often an action had a clear frame, accuracy
with and without one, and how well the sharpness number agrees with the person.
Nobody needs a model to look at the frames; a person fills the column.

    python -B -m scripts.clip_frame_report measure --labels ... --footage ... \\
        --exact-truth ... --room-catalog ... --gate-facts ... --clips ... \\
        --run R3=<data>/runs/R3/replies --run R4=<data>/runs/R4/replies \\
        --csv <data>/runs/PM-645/frames.csv --frames-dir <data>/runs/PM-645/frames \\
        --public-receipt ../fixtures/camera/receipts/<date>-clip-frame-report.json
    python -B -m scripts.clip_frame_report summarize --csv <data>/runs/PM-645/frames.csv
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import math
import sys
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from unittest import mock

import cv2
import numpy as np

from procuremate_agent.inference import pipeline as shipped_pipeline
from procuremate_agent.inference.clip import ClipConfig, ReachClipRecorder, encode_clip
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    TOWARD_LENS_RULE,
    HandSampler,
    load_bundled_hand_model,
)
from procuremate_agent.inference.pose import PoseSampler
from procuremate_agent.inference.reach import ReachConfig
from procuremate_agent.inference.rolling_buffer import BufferedFrame
from procuremate_agent.inference.trigger import HANDS, hand_search_region, shipped_palms
from scripts.clip_contract import (
    ROOM_CATALOG_V1,
    FrozenRoomCatalog,
    load_contract,
    load_room_catalog,
)
from scripts.dataset_registry import file_sha256
from scripts.evaluate_event_detection import LABEL_SLACK_S, Footage, find_video
from scripts.evaluate_gemini_clip import (
    EXPECTED,
    FRAMES_SHA256,
    ActionScore,
    ClipReads,
    ContractRecognizer,
    Outcome,
    ReplyBook,
    _frames_sha256,
    _read_fingerprint,
    _trigger_fingerprint,
    attribute,
    cloud_frames,
    read_frames,
    score_reads,
)
from scripts.event_labels import ClipLabels, load_labels, select_clips
from scripts.exact_clip_truth import ExactClipTruth, load_exact_truth
from scripts.private_paths import public_receipt_path, refuse_inside_git
from scripts.reviewer_scorecard import DEPLOYED_UNIT_RULE, GateState
from scripts.room_catalog import gate_state, load_gate_facts

SCHEMA = "clip-frame-report-v1"
#: The route measures at most this many of a clip's frames (``QUALITY_SAMPLE_FRAMES``).
QUALITY_SAMPLE_FRAMES = 12
#: ``clip-quality.ts``: how much greener than red and blue a pixel is to be the
#: Helper's outline, and the square margin left out around it.
OUTLINE_GREENNESS = 60
OUTLINE_MARGIN_PX = 8
#: ``BLURRY_SCORE_THRESHOLD``: the shelf-photo nudge's blur line, the receipt's one cut.
BLURRY_SHARPNESS = 0.02
#: What each saved run made of an action, in the order the receipt prints them.
#: ``unjudged``: a card the scorer could not call right or wrong (no gate facts for its
#: row, no adjudicated target, or a room with more than one camera).
OUTCOMES = (
    "correct",
    "wrong_sku_or_unit",
    "empty",
    "question",
    "unjudged",
    "not_read",
    "no_clip",
)
#: How a saved read matched the clip this checkout cuts.
MATCHES = ("bytes", "times", "missing")
#: A group smaller than this cannot say anything about accuracy with a clear frame.
MIN_GROUP = 5
CLEAR_VALUES = {"yes": True, "y": True, "1": True, "no": False, "n": False, "0": False}

ACTION_COLUMNS = (
    "clip",
    "event_index",
    "kind",
    "reach_entry_s",
    "reach_exit_s",
    "frames_sampled",
    "frames_halved_away",
    "frames_thinned_away",
    "frames_budget_dropped",
    "frames_sent",
    "thinned",
    "clip_b64_bytes",
)
FRAME_COLUMNS = (
    "frame_index",
    "frame_t_s",
    "recording_s",
    "in_quality_sample",
    "luma",
    "contrast",
    "sharpness",
    "frame_file",
)


# --- Frame quality, as the recognize route measures it --------------------------


@dataclass(frozen=True)
class FrameQuality:
    luma: float
    contrast: float
    sharpness: float


def overlay_mask(rgb: np.ndarray) -> np.ndarray:
    """``overlayMask``: the Helper's outline and an 8 px square margin, True to leave out."""
    channels = rgb.astype(np.int16)
    red, green, blue = channels[..., 0], channels[..., 1], channels[..., 2]
    core = (green - np.maximum(red, blue)) >= OUTLINE_GREENNESS
    size = 2 * OUTLINE_MARGIN_PX + 1
    kernel = np.ones((size, size), dtype=np.uint8)
    return np.asarray(cv2.dilate(core.astype(np.uint8), kernel), dtype=bool)


def frame_quality(rgb: np.ndarray) -> FrameQuality | None:
    """``frameQuality``: None when the outline mask leaves nothing of the picture."""
    if rgb.ndim != 3 or rgb.shape[2] != 3:
        raise ValueError("frame_quality takes an RGB picture")
    excluded = overlay_mask(rgb)
    kept = ~excluded
    pixels = int(kept.sum())
    if pixels == 0:
        return None
    # Float32Array in the route: each luma is rounded to single precision, then
    # summed in double precision.
    data = rgb.astype(np.float64)
    luma = (0.299 * data[..., 0] + 0.587 * data[..., 1] + 0.114 * data[..., 2]).astype(np.float32)
    wide = luma.astype(np.float64)
    mean = float(wide[kept].sum() / pixels)
    variance = float(((wide[kept] - mean) ** 2).sum() / pixels)
    height, width = luma.shape
    sharpness = 0.0
    if width >= 3 and height >= 3 and variance >= 1:
        centre = wide[1:-1, 1:-1]
        laplacian = 4 * centre - wide[1:-1, :-2] - wide[1:-1, 2:] - wide[:-2, 1:-1] - wide[2:, 1:-1]
        sampled = (
            kept[1:-1, 1:-1] & kept[1:-1, :-2] & kept[1:-1, 2:] & kept[:-2, 1:-1] & kept[2:, 1:-1]
        )
        count = int(sampled.sum())
        if count:
            sharpness = float((laplacian[sampled] ** 2).sum() / count / variance)
    return FrameQuality(mean, math.sqrt(variance), sharpness)


def decode_part(jpeg_b64: str) -> np.ndarray:
    """A sent frame as RGB, decoded as the route decodes it (it never enlarges)."""
    image = cv2.imdecode(
        np.frombuffer(base64.b64decode(jpeg_b64), dtype=np.uint8), cv2.IMREAD_COLOR
    )
    if image is None:
        raise ValueError("a sent frame could not be decoded")
    return np.asarray(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))


def quality_sample(count: int, limit: int = QUALITY_SAMPLE_FRAMES) -> list[int]:
    """``sampleEvenly``'s indices: JavaScript's ``Math.round`` rounds a half up."""
    if count <= limit:
        return list(range(count))
    step = (count - 1) / (limit - 1)
    return [math.floor(index * step + 0.5) for index in range(limit)]


def percentiles(values: Sequence[float], decimals: int) -> dict[str, float] | None:
    """p10, p50 and p90 as ``numpy.percentile`` interpolates, rounded like the route."""
    if not values:
        return None
    at = np.percentile(np.asarray(values, dtype=np.float64), [10, 50, 90])
    return {
        f"p{rank}": round(float(value), decimals)
        for rank, value in zip((10, 50, 90), at, strict=True)
    }


# --- What the recorder sent ------------------------------------------------------


@dataclass(frozen=True)
class CutClip:
    """One clip the Helper's pipeline cut and sent, in recording seconds."""

    reach: tuple[float, float]
    #: Frames the recorder took within the clip (its deadlines and its closing frame).
    sampled: int
    #: Dropped by the recorder's halving while a long reach recorded.
    halved_away: int
    #: Dropped by ``_thin`` (the 32-frame cap, or 64 when the closing frame was added).
    thinned_away: int
    #: The frames handed to the encoder.
    kept_t: tuple[float, ...]
    parts: tuple[dict[str, Any], ...]

    @property
    def start_t(self) -> float:
        return self.kept_t[0]

    @property
    def sent_t(self) -> tuple[float, ...]:
        return tuple(self.start_t + float(part["t"]) for part in self.parts)

    @property
    def budget_dropped(self) -> int:
        return len(self.kept_t) - len(self.parts)

    @property
    def thinned(self) -> bool:
        return self.halved_away + self.thinned_away > 0

    @property
    def b64_bytes(self) -> int:
        return sum(len(str(part["jpeg_b64"])) for part in self.parts)

    @property
    def frames_sha256(self) -> list[str]:
        return _frames_sha256(self.parts)


@dataclass
class CountingRecorder(ReachClipRecorder):
    """The shipped recorder, counting what each of its own calls kept and dropped.

    Every method runs the shipped code unchanged; the counts are read from the frame
    list before and after it. Swapped in for the pipeline's recorder during a replay
    only (``observe_clips``).
    """

    taken: int = field(default=0, init=False)
    halved: int = field(default=0, init=False)
    thinned: int = field(default=0, init=False)
    trimmed: int = field(default=0, init=False)
    _closing_from: int | None = field(default=None, init=False, repr=False)
    _after_last_seen: int = field(default=0, init=False, repr=False)

    def __post_init__(self) -> None:
        super().__post_init__()
        _LIVE.append(self)

    def offer(self, frame: BufferedFrame) -> None:
        before = len(self._frames)
        held = any(kept is frame for kept in self._frames)
        super().offer(frame)
        if not held and any(kept is frame for kept in self._frames):
            self.taken += 1
            self.halved += before + 1 - len(self._frames)

    def close(self, *, exit_t: float) -> None:
        self._closing_from = len(self._frames)
        super().close(exit_t=exit_t)

    def _keep_last_seen(self) -> None:
        if self._closing_from is not None:
            # close() trims frames past the reach's trail first: never part of the clip.
            self.trimmed += self._closing_from - len(self._frames)
            self._closing_from = None
        last, frames = self._last_seen, self._frames
        adds = last is not None and bool(frames) and last.t > frames[-1].t
        before = len(frames)
        super()._keep_last_seen()
        if adds:
            self.taken += 1
            self.thinned += before + 1 - len(self._frames)
        self._after_last_seen = len(self._frames)

    def finish(self) -> None:
        super().finish()  # _keep_last_seen, then the 32-frame _thin
        self.thinned += self._after_last_seen - len(self._frames)


#: The recorders the current replay made, so a cut can be traced to its recorder.
_LIVE: list[CountingRecorder] = []


@dataclass
class _Encoded:
    frames: list[BufferedFrame]
    parts: list[dict[str, Any]]
    recorder: CountingRecorder


@contextmanager
def observe_clips() -> Iterator[list[_Encoded]]:
    """Every clip the shipped pipeline cuts, with the recorder that held its frames.

    The pipeline cuts a clip from ``recorder.frames()`` and then lets those frames
    go, so the frames the encoder was handed are seen only here. Both swaps call the
    shipped code with the shipped arguments, and both end with the replay.
    """
    seen: list[_Encoded] = []
    _LIVE.clear()

    def encode(
        frames: list[BufferedFrame], *, area: NormalizedBox | None, config: ClipConfig
    ) -> list[dict[str, Any]]:
        parts = encode_clip(frames, area=area, config=config)
        owners = [
            recorder
            for recorder in _LIVE
            if recorder._frames
            and recorder._frames[0] is frames[0]
            and recorder._frames[-1] is frames[-1]
        ]
        if len(owners) != 1:
            raise RuntimeError("a cut clip must come from exactly one recorder")
        seen.append(_Encoded(list(frames), parts, owners[0]))
        return parts

    # The pipeline module looks both names up each time it opens or cuts a clip.
    with (
        mock.patch.object(shipped_pipeline, "encode_clip", encode),
        mock.patch.object(shipped_pipeline, "ReachClipRecorder", CountingRecorder),
    ):
        try:
            yield seen
        finally:
            _LIVE.clear()


class InputMatchedBook(ReplyBook):
    """A paid run's saved reads, matched on the clip itself: reach, frame times, room list.

    The policy and trigger fingerprints in the book are those of the commit the run
    was bought at. This report asks which frames a reply answered, not whether the
    reply is valid for a fresh evaluation, so it compares only the clip's inputs and
    records whether the frame bytes are the ones the reply answered.
    """

    def __init__(self, path: Path, **kwargs: Any) -> None:
        super().__init__(path, **kwargs)
        #: One entry per send: "bytes", "times" or "missing".
        self.matches: list[str] = []

    def take(
        self, key: dict[str, Any], frames_sha256: Sequence[str] = ()
    ) -> Any:  # the parent's private return type
        fields = ("reach", "frames_t", "room_catalog_sha256")
        found = next(
            (
                entry
                for index, entry in enumerate(self._entries)
                if index not in self._used
                and all(entry["clip"].get(name) == key.get(name) for name in fields)
            ),
            None,
        )
        if found is None:
            self.matches.append("missing")
            return None
        same = list(found["clip"].get(FRAMES_SHA256) or ()) == list(frames_sha256)
        self.matches.append("bytes" if same else "times")
        for entry in self._entries:
            entry["clip"] = {
                **entry["clip"],
                "policy_id": key["policy_id"],
                "trigger_fingerprint": key["trigger_fingerprint"],
            }
        return super().take(key, frames_sha256)


class FrameRecognizer(ContractRecognizer):
    """The evaluator's recognizer, noting which cut each send carried and how it matched."""

    encoded: list[_Encoded]
    sends: list[tuple[_Encoded, dict[str, Any], str]]

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        cut = next((item for item in self.encoded if item.parts is payload["frames"]), None)
        if cut is None:
            raise RuntimeError("a clip was sent that the encoder did not cut")
        book = self._book
        matches = book.matches if isinstance(book, InputMatchedBook) else []
        before = len(matches)
        try:
            return super().recognize(payload)
        finally:
            # A route that refuses before the book is read counts as not matched.
            self.sends.append(
                (cut, payload, matches[before] if len(matches) > before else "missing")
            )


@dataclass(frozen=True)
class Replay:
    clips: tuple[CutClip, ...]
    reads: ClipReads
    #: How each clip's first send matched the saved run, in clip order.
    matches: tuple[str, ...]


def _cut(encoded: _Encoded, payload: Mapping[str, Any]) -> CutClip:
    kept = tuple(frame.t for frame in encoded.frames)
    reach = payload["reach"]
    recorder = encoded.recorder
    clip = CutClip(
        (round(kept[0] + float(reach["entry_s"]), 3), round(kept[0] + float(reach["exit_s"]), 3)),
        recorder.taken - recorder.trimmed,
        recorder.halved,
        recorder.thinned,
        kept,
        tuple(encoded.parts),
    )
    if clip.sampled - clip.halved_away - clip.thinned_away != len(kept):
        raise RuntimeError("the recorder's counts do not add up to the frames it kept")
    return clip


def replay_recording(
    frames: Iterable[tuple[float, np.ndarray]],
    labels: ClipLabels,
    sampler: PoseSampler,
    reach: ReachConfig,
    *,
    every_s: float,
    recognizer: FrameRecognizer,
    trigger_model_id: str,
) -> Replay:
    """``read_frames`` unchanged, watching what the recorder kept and the encoder sent."""
    recognizer.sends = []
    with observe_clips() as encoded:
        recognizer.encoded = encoded
        reads = read_frames(
            frames,
            labels,
            sampler,
            reach,
            every_s=every_s,
            recognizer=recognizer,
            trigger_model_id=trigger_model_id,
        )
    clips: list[CutClip] = []
    matches: list[str] = []
    sent: set[int] = set()
    for cut, payload, matched in recognizer.sends:
        if id(cut) in sent:
            continue  # the same clip sent again after a failed read
        sent.add(id(cut))
        clips.append(_cut(cut, payload))
        matches.append(matched)
    return Replay(tuple(clips), reads, tuple(matches))


def _sampler(labels: ClipLabels) -> tuple[PoseSampler, str]:
    """The Helper's palm sampler around the watched area, as ``_read_recording`` builds it."""
    hands = shipped_palms(load_bundled_hand_model())
    sampler = HandSampler(hands, region=hand_search_region(NormalizedBox(*labels.zone)))
    return sampler, f"{hands.model_id}#{TOWARD_LENS_RULE}"


# --- Joining actions to what each saved run made of them -------------------------


#: Reviewer buckets whose one card named the right row and direction, and those that
#: named a wrong one. ``count_asked`` cards (reviewer-outcomes-v2, WS4-T3) ask the
#: person how many instead of offering the model's count; their reading is judged
#: the same way, since the count is not what this report asks about.
_RIGHT_CARD = frozenset({"one_tap_correct", "count_asked"})
_WRONG_CARD = frozenset({"one_tap_wrong", "count_asked_wrong"})
#: Buckets with no verdict on the card: never a question, never correct.
_UNJUDGED_CARD = frozenset({"gate_unknown", "one_tap_unverified", "count_asked_unverified", "held"})


def outcome_class(action: ActionScore) -> str:
    """Correct one tap, wrong SKU or unit, empty, a question, or unjudged.

    A wrong row, a wrong package unit or a wrong catalog target is ``wrong_sku_or_unit``;
    so is the rarer one tap that would write a wrong direction or count, which a
    receipt reads from the reviewer bucket's ``wrong`` list if it ever matters. A
    reading shown wrong by the truth stays wrong whatever the card's gate; a card the
    scorer could not judge otherwise is ``unjudged``, never a question.
    """
    bucket = action.reviewer.bucket if action.reviewer is not None else None
    if (
        bucket in _WRONG_CARD
        or action.catalog_verdict == "wrong target"
        or (len(action.changes) == 1 and action.verdict == "wrong unit")
    ):
        return "wrong_sku_or_unit"
    if bucket in _RIGHT_CARD:
        return "correct"
    if bucket in _UNJUDGED_CARD:
        return "unjudged"
    if bucket == "silent_miss":
        return "empty"
    return "question"


def clip_action(labels: ClipLabels, clip: CutClip, truth: ExactClipTruth | None) -> int | None:
    """The labelled event a clip is about, as the scorer attributes a card on it."""
    return attribute(labels, Outcome(clip.reach, "clip"), LABEL_SLACK_S, taken={}, truth=truth)


@dataclass(frozen=True)
class ActionRow:
    clip: str
    event_index: int
    kind: str
    clips: tuple[CutClip, ...]
    #: Run name: (outcome class, how its first clip matched the saved read).
    runs: Mapping[str, tuple[str, str]]


def action_rows(
    labels: ClipLabels,
    truth: ExactClipTruth | None,
    replays: Mapping[str, Replay],
    gate: GateState | None,
) -> list[ActionRow]:
    """Each adjudicated take and put-back with the clips cut for it and each run's outcome.

    An action the truth leaves out (a disputed clip) has no outcome to join, so it
    has no row; ``unadjudicated`` counts them.
    """
    first = next(iter(replays.values()))
    owned: dict[int, list[int]] = {}
    for position, clip in enumerate(first.clips):
        index = clip_action(labels, clip, truth)
        if index is not None:
            owned.setdefault(index, []).append(position)
    scores = {
        name: score_reads(labels, replay.reads, truth=truth, gate=gate, rule=DEPLOYED_UNIT_RULE)
        for name, replay in replays.items()
    }
    rows: list[ActionRow] = []
    for index, event in enumerate(labels.events):
        if event.kind not in EXPECTED or truth is None or truth.for_event(index) is None:
            continue
        positions = owned.get(index, [])
        runs: dict[str, tuple[str, str]] = {}
        for name, replay in replays.items():
            if not positions:
                runs[name] = ("no_clip", "missing")
                continue
            matched = [replay.matches[position] for position in positions]
            if "missing" in matched:
                runs[name] = ("not_read", "missing")
                continue
            matched_as = "bytes" if all(match == "bytes" for match in matched) else "times"
            runs[name] = (outcome_class(scores[name].actions[index]), matched_as)
        rows.append(
            ActionRow(
                labels.clip,
                index,
                event.kind,
                tuple(first.clips[position] for position in positions),
                runs,
            )
        )
    return rows


# --- Measuring ---------------------------------------------------------------------


@dataclass
class Measured:
    rows: list[ActionRow] = field(default_factory=list)
    #: Clips cut for no adjudicated take or put-back (touches, browsing).
    other_clips: list[CutClip] = field(default_factory=list)
    #: Takes and put-backs the exact truth leaves out: no row.
    unadjudicated: int = 0
    trigger_fingerprints: set[str] = field(default_factory=set)
    #: Each run's sends, by how they matched.
    sends: dict[str, Counter[str]] = field(default_factory=dict)
    deterministic: bool = True


def _run_spec(text: str) -> tuple[str, Path]:
    name, separator, folder = text.partition("=")
    if not separator or not name or not folder:
        raise argparse.ArgumentTypeError("--run takes NAME=<replies folder>")
    return name, Path(folder)


def measure(
    clips: Sequence[ClipLabels],
    truth: Mapping[str, ExactClipTruth],
    *,
    footage: Path,
    runs: Mapping[str, Path],
    room_catalog: FrozenRoomCatalog,
    gate: GateState | None,
    every_s: float,
    sampler: Callable[[ClipLabels], tuple[PoseSampler, str]] = _sampler,
) -> Measured:
    if gate is None or gate.rows is None:
        # Without the room's rows no card can be judged, and every outcome would be
        # "unjudged": refuse rather than print a receipt with nothing correct in it.
        raise ValueError("the report needs the room's gate facts (--gate-facts)")
    unsealed = [labels.clip for labels in clips if labels.session is not None]
    if unsealed:
        # A registered session may be a sealed holdout: those are read only through the
        # evaluator's sealed lifecycle (--sealed-run), never by this report.
        raise ValueError(
            "this report reads the historical labels only, not registered sessions: "
            + ", ".join(sorted(unsealed))
        )
    contract = load_contract()
    result = Measured(sends={name: Counter() for name in runs})
    for labels in clips:
        video = find_video(footage, labels.clip)
        source = file_sha256(video)
        exact = truth.get(labels.clip)
        if exact is not None and exact.source_sha256 != source:
            raise ValueError(f"{labels.clip}: exact truth source_sha256 does not match the video")
        fingerprint = _trigger_fingerprint(labels.zone)
        result.trigger_fingerprints.add(fingerprint)
        replays: dict[str, Replay] = {}
        for name, folder in runs.items():
            book = InputMatchedBook(
                folder / f"{labels.clip}.every-{every_s:g}s.json",
                source_sha256=source,
                room_catalog_sha256=room_catalog.sha256,
            )
            recognizer = FrameRecognizer(
                contract,
                model=contract.model,
                book=book,
                client=None,
                room_catalog=room_catalog,
                trigger_fingerprint=fingerprint,
                clip_contract=ROOM_CATALOG_V1,
            )
            pose, model_id = sampler(labels)
            replay = replay_recording(
                cloud_frames(Footage(video), every_s),
                labels,
                pose,
                HANDS.reach,
                every_s=every_s,
                recognizer=recognizer,
                trigger_model_id=model_id,
            )
            replays[name] = replay
            result.sends[name].update(replay.matches)
        cuts = [
            [(clip.sent_t, clip.frames_sha256) for clip in replay.clips]
            for replay in replays.values()
        ]
        result.deterministic &= all(cut == cuts[0] for cut in cuts)
        rows = action_rows(labels, exact, replays, gate)
        result.rows.extend(rows)
        result.unadjudicated += sum(event.kind in EXPECTED for event in labels.events) - len(rows)
        owned = {id(clip) for row in rows for clip in row.clips}
        result.other_clips.extend(
            clip for clip in next(iter(replays.values())).clips if id(clip) not in owned
        )
    return result


def _frame_name(row: ActionRow, clip_number: int, frame_index: int) -> str:
    return f"{row.clip}/event-{row.event_index}-clip-{clip_number}-frame-{frame_index:02d}.jpg"


def csv_rows(measured: Measured, runs: Sequence[str]) -> list[dict[str, Any]]:
    """One row per sent frame; an action with no clip keeps one row with no frame."""
    rows: list[dict[str, Any]] = []
    for row in measured.rows:
        outcome_columns: dict[str, Any] = {}
        for name in runs:
            outcome, matched = row.runs[name]
            outcome_columns[f"{name}_outcome"] = outcome
            outcome_columns[f"{name}_frames_as_read"] = matched
        base = {"clip": row.clip, "event_index": row.event_index, "kind": row.kind}
        if not row.clips:
            rows.append({**base, **outcome_columns, "clear_product": ""})
            continue
        for number, clip in enumerate(row.clips):
            sample = set(quality_sample(len(clip.parts)))
            for index, (part, recording_s) in enumerate(zip(clip.parts, clip.sent_t, strict=True)):
                quality = frame_quality(decode_part(str(part["jpeg_b64"])))
                rows.append(
                    {
                        **base,
                        "reach_entry_s": clip.reach[0],
                        "reach_exit_s": clip.reach[1],
                        "frames_sampled": clip.sampled,
                        "frames_halved_away": clip.halved_away,
                        "frames_thinned_away": clip.thinned_away,
                        "frames_budget_dropped": clip.budget_dropped,
                        "frames_sent": len(clip.parts),
                        "thinned": "yes" if clip.thinned else "no",
                        "clip_b64_bytes": clip.b64_bytes,
                        "frame_index": index,
                        "frame_t_s": part["t"],
                        "recording_s": round(recording_s, 3),
                        "in_quality_sample": "yes" if index in sample else "no",
                        "luma": "" if quality is None else round(quality.luma, 1),
                        "contrast": "" if quality is None else round(quality.contrast, 1),
                        "sharpness": "" if quality is None else round(quality.sharpness, 4),
                        "frame_file": _frame_name(row, number, index),
                        **outcome_columns,
                        "clear_product": "",
                    }
                )
    return rows


def csv_columns(runs: Sequence[str]) -> list[str]:
    outcome = [f"{name}_{suffix}" for name in runs for suffix in ("outcome", "frames_as_read")]
    return [*ACTION_COLUMNS, *FRAME_COLUMNS, *outcome, "clear_product"]


def _spread(values: Sequence[int]) -> dict[str, int] | None:
    if not values:
        return None
    ordered = sorted(values)
    return {"min": ordered[0], "p50": int(np.median(ordered)), "max": ordered[-1]}


def receipt(
    measured: Measured,
    runs: Sequence[str],
    *,
    inputs: Mapping[str, Any],
    every_s: float,
) -> dict[str, Any]:
    """Aggregates only: counts, rates and percentiles; no clip name, label or reply."""
    clips = [clip for row in measured.rows for clip in row.clips]
    every_clip = clips + measured.other_clips
    qualities = [
        quality
        for clip in clips
        for part in clip.parts
        if (quality := frame_quality(decode_part(str(part["jpeg_b64"])))) is not None
    ]
    actions_with_clip = [row for row in measured.rows if row.clips]
    thinned_actions = [row for row in actions_with_clip if any(c.thinned for c in row.clips)]
    by_run: dict[str, Any] = {}
    for name in runs:
        outcomes = Counter(row.runs[name][0] for row in measured.rows)
        as_read = Counter(row.runs[name][1] for row in measured.rows if row.clips)
        thinned = Counter(row.runs[name][0] for row in thinned_actions)
        by_run[name] = {
            "outcomes": {outcome: outcomes.get(outcome, 0) for outcome in OUTCOMES},
            "actions_frames_as_read": {match: as_read.get(match, 0) for match in MATCHES},
            "sends": {match: measured.sends[name].get(match, 0) for match in MATCHES},
            "thinned_action_outcomes": {outcome: thinned.get(outcome, 0) for outcome in OUTCOMES},
        }
    blurry = sum(quality.sharpness < BLURRY_SHARPNESS for quality in qualities)
    return {
        "schema": SCHEMA,
        "ticket": "PM-645",
        "cost_usd": 0,
        "every_s": every_s,
        "clip_config": asdict(ClipConfig()),
        "trigger_fingerprints": sorted(measured.trigger_fingerprints),
        "read_fingerprint": _read_fingerprint(),
        "unit_rule": DEPLOYED_UNIT_RULE,
        "inputs": dict(inputs),
        "replay_deterministic_across_runs": measured.deterministic,
        "actions": {
            "takes_and_putbacks": len(measured.rows),
            "unadjudicated_left_out": measured.unadjudicated,
            "with_a_clip": len(actions_with_clip),
            "without_a_clip": len(measured.rows) - len(actions_with_clip),
            "thinned": len(thinned_actions),
            "budget_dropped": sum(
                any(clip.budget_dropped > 0 for clip in row.clips) for row in actions_with_clip
            ),
        },
        "clips": {
            "cut": len(every_clip),
            "for_an_action": len(clips),
            "for_no_action": len(measured.other_clips),
            "thinned": sum(clip.thinned for clip in every_clip),
            "budget_dropped": sum(clip.budget_dropped > 0 for clip in every_clip),
            "frames": {
                "sampled": sum(clip.sampled for clip in every_clip),
                "halved_away": sum(clip.halved_away for clip in every_clip),
                "thinned_away": sum(clip.thinned_away for clip in every_clip),
                "budget_dropped": sum(clip.budget_dropped for clip in every_clip),
                "sent": sum(len(clip.parts) for clip in every_clip),
            },
            "sampled_per_clip": _spread([clip.sampled for clip in every_clip]),
            "sent_per_clip": _spread([len(clip.parts) for clip in every_clip]),
            "seconds_per_clip": _spread(
                [round(clip.sent_t[-1] - clip.sent_t[0]) for clip in every_clip if clip.parts]
            ),
        },
        "sent_frame_quality": {
            "frames": len(qualities),
            "masked": sum(len(clip.parts) for clip in clips) - len(qualities),
            "luma": percentiles([q.luma for q in qualities], 1),
            "contrast": percentiles([q.contrast for q in qualities], 1),
            "sharpness": percentiles([q.sharpness for q in qualities], 4),
            f"sharpness_below_{BLURRY_SHARPNESS}": blurry,
        },
        "runs": by_run,
    }


# --- Summarizing a filled CSV --------------------------------------------------------


def fisher_exact(a: int, b: int, c: int, d: int) -> float:
    """Two-sided Fisher exact p for [[a, b], [c, d]] (rows: clear frame or not)."""
    row1, row2, col1 = a + b, c + d, a + c
    total = row1 + row2

    def probability(x: int) -> float:
        return math.comb(row1, x) * math.comb(row2, col1 - x) / math.comb(total, col1)

    observed = probability(a)
    low, high = max(0, col1 - row2), min(row1, col1)
    return min(
        1.0,
        sum(p for x in range(low, high + 1) if (p := probability(x)) <= observed * (1 + 1e-9)),
    )


def auc(positives: Sequence[float], negatives: Sequence[float]) -> float | None:
    """How often a clear frame scores higher than an unclear one (ties count half)."""
    if not positives or not negatives:
        return None
    wins = sum(1.0 if p > n else 0.5 if p == n else 0.0 for p in positives for n in negatives)
    return wins / (len(positives) * len(negatives))


def _clear(value: str, where: str) -> bool | None:
    text = value.strip().lower()
    if not text:
        return None
    if text not in CLEAR_VALUES:
        raise ValueError(f"{where}: clear_product is yes or no, not {value!r}")
    return CLEAR_VALUES[text]


def summarize(rows: Sequence[Mapping[str, str]]) -> dict[str, Any]:
    """Clear-frame rate, accuracy with and without a clear frame, and the sharpness proxy."""
    runs = (
        sorted(column[: -len("_outcome")] for column in rows[0] if column.endswith("_outcome"))
        if rows
        else []
    )
    actions: dict[tuple[str, str], dict[str, Any]] = {}
    labelled: list[tuple[bool, float]] = []
    unlabelled = 0
    for number, row in enumerate(rows, start=2):
        key = (row["clip"], row["event_index"])
        action = actions.setdefault(
            key, {"clear": [], "outcomes": {name: row[f"{name}_outcome"] for name in runs}}
        )
        if not row.get("frame_index"):
            continue
        clear = _clear(row.get("clear_product", ""), f"row {number}")
        if clear is None:
            unlabelled += 1
            continue
        action["clear"].append(clear)
        if row.get("sharpness"):
            labelled.append((clear, float(row["sharpness"])))
    judged = {key: value for key, value in actions.items() if value["clear"]}
    with_clear = {key for key, value in judged.items() if any(value["clear"])}
    result: dict[str, Any] = {
        "actions": len(actions),
        "actions_judged": len(judged),
        "actions_with_a_clear_frame": len(with_clear),
        "clear_frame_rate": round(len(with_clear) / len(judged), 4) if judged else None,
        "frames_judged": len(labelled),
        "frames_unjudged": unlabelled,
        "runs": {},
    }
    for name in runs:
        groups = {"with": [0, 0], "without": [0, 0]}  # [correct, read]
        for key, value in judged.items():
            outcome = value["outcomes"][name]
            if outcome in ("not_read", "no_clip"):
                continue
            group = groups["with" if key in with_clear else "without"]
            group[1] += 1
            group[0] += outcome == "correct"
        (a, n1), (c, n2) = groups["with"], groups["without"]
        small = min(n1, n2) < MIN_GROUP
        p = fisher_exact(a, n1 - a, c, n2 - c) if n1 and n2 else None
        result["runs"][name] = {
            "with_a_clear_frame": {"correct": a, "read": n1},
            "without": {"correct": c, "read": n2},
            "fisher_p": None if p is None else round(p, 4),
            "verdict": (
                f"inconclusive: a group has fewer than {MIN_GROUP} read actions"
                if small or p is None
                else "inconclusive: no difference at p < 0.05"
                if p >= 0.05
                else "accuracy differs with a clear frame (p < 0.05)"
            ),
        }
    clear_scores = [score for clear, score in labelled if clear]
    unclear_scores = [score for clear, score in labelled if not clear]
    agree = sum((score >= BLURRY_SHARPNESS) == clear for clear, score in labelled)
    area = auc(clear_scores, unclear_scores)
    result["sharpness_proxy"] = {
        "auc": None if area is None else round(area, 4),
        f"agrees_at_{BLURRY_SHARPNESS}": agree,
        "frames": len(labelled),
        "median_clear": round(float(np.median(clear_scores)), 4) if clear_scores else None,
        "median_unclear": round(float(np.median(unclear_scores)), 4) if unclear_scores else None,
    }
    return result


def _summary_text(summary: Mapping[str, Any]) -> str:
    lines = [
        f"Actions: {summary['actions']}; judged (a frame labelled): {summary['actions_judged']}",
        f"Frames judged: {summary['frames_judged']}; not yet: {summary['frames_unjudged']}",
        f"Actions with a clear frame: {summary['actions_with_a_clear_frame']} "
        f"(rate {summary['clear_frame_rate']})",
    ]
    for name, run in summary["runs"].items():
        lines.append(
            f"{name}: correct with a clear frame {run['with_a_clear_frame']['correct']}/"
            f"{run['with_a_clear_frame']['read']}, without {run['without']['correct']}/"
            f"{run['without']['read']}; Fisher p {run['fisher_p']}; {run['verdict']}"
        )
    proxy = summary["sharpness_proxy"]
    lines.append(
        f"Sharpness proxy: AUC {proxy['auc']}; agrees with the person on "
        f"{proxy[f'agrees_at_{BLURRY_SHARPNESS}']}/{proxy['frames']} frames at "
        f"{BLURRY_SHARPNESS}; median clear {proxy['median_clear']}, unclear "
        f"{proxy['median_unclear']}"
    )
    return "\n".join(lines) + "\n"


# --- Command line --------------------------------------------------------------------


def _new_private(path: Path) -> Path:
    result = refuse_inside_git(path)
    if result.exists():
        raise ValueError(f"{result}: write-once output exists; choose a new name")
    return result


def _json(value: object) -> str:
    return json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n"


def _write_frames(measured: Measured, folder: Path) -> int:
    written = 0
    for row in measured.rows:
        for number, clip in enumerate(row.clips):
            for index, part in enumerate(clip.parts):
                path = folder / _frame_name(row, number, index)
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as stream:
                    stream.write(base64.b64decode(str(part["jpeg_b64"])))
                written += 1
    return written


def _measure_command(args: argparse.Namespace) -> int:
    # Every destination is checked before any footage is decoded.
    csv_path = _new_private(args.csv)
    frames_dir = _new_private(args.frames_dir) if args.frames_dir else None
    public = public_receipt_path(args.public_receipt) if args.public_receipt else None
    runs = dict(args.run)
    for name, folder in runs.items():
        refuse_inside_git(folder)
        if not folder.is_dir():
            raise ValueError(f"--run {name}: {folder} is not a folder of saved replies")
    all_labels = load_labels(args.labels)
    truth = load_exact_truth(args.exact_truth, args.labels, all_labels)
    clips = select_clips(all_labels, args.clips, args.split)
    if not clips:
        raise ValueError("no clips match the selected labels, split and prefixes")
    room_catalog = load_room_catalog(args.room_catalog)
    gate = gate_state(room_catalog, load_gate_facts(args.gate_facts, room_catalog))
    measured = measure(
        clips,
        truth,
        footage=args.footage,
        runs=runs,
        room_catalog=room_catalog,
        gate=gate,
        every_s=args.every_s,
    )
    names = list(runs)
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=csv_columns(names), lineterminator="\n")
    writer.writeheader()
    writer.writerows(csv_rows(measured, names))
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("x", encoding="utf-8", newline="") as handle:
        handle.write(stream.getvalue())
    if frames_dir is not None:
        _write_frames(measured, frames_dir)
    inputs = {
        "labels_sha256": file_sha256(args.labels),
        "exact_truth_sha256": file_sha256(args.exact_truth),
        "room_catalog_sha256": room_catalog.sha256,
        "gate_facts_sha256": file_sha256(args.gate_facts),
        "recordings": len(clips),
        "runs": names,
    }
    document = receipt(measured, names, inputs=inputs, every_s=args.every_s)
    if public is not None:
        with public.open("x", encoding="utf-8", newline="\n") as handle:
            handle.write(_json(document))
    sys.stdout.write(_json(document))
    sys.stdout.write(f"Per-frame CSV (private): {csv_path}\n")
    return 0


def _summarize_command(args: argparse.Namespace) -> int:
    path = refuse_inside_git(args.csv)
    with path.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    summary = summarize(rows)
    if args.public_receipt:
        target = public_receipt_path(args.public_receipt)
        with target.open("x", encoding="utf-8", newline="\n") as handle:
            handle.write(
                _json(
                    {
                        "schema": f"{SCHEMA}-summary",
                        "ticket": "PM-645",
                        "csv_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                        **summary,
                    }
                )
            )
    sys.stdout.write(_summary_text(summary))
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0] if __doc__ else None)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("measure", help="replay the recordings and write the CSV")
    run.add_argument("--labels", type=Path, required=True)
    run.add_argument("--footage", type=Path, required=True)
    run.add_argument("--exact-truth", type=Path, required=True)
    run.add_argument("--room-catalog", type=Path, required=True)
    run.add_argument(
        "--gate-facts", type=Path, required=True, help="the room's rows, so cards can be judged"
    )
    run.add_argument("--clips", nargs="+", required=True, help="clip name prefixes")
    run.add_argument("--split", default="dev")
    run.add_argument("--every-s", type=float, default=0.2, help="the footage's frame spacing")
    run.add_argument(
        "--run", type=_run_spec, action="append", required=True, help="NAME=<replies folder>"
    )
    run.add_argument("--csv", type=Path, required=True, help="private per-frame CSV (new)")
    run.add_argument("--frames-dir", type=Path, help="private folder for the sent JPEGs (new)")
    run.add_argument("--public-receipt", type=Path, help="aggregates-only receipt (new)")
    summary = commands.add_parser("summarize", help="read a CSV a person has filled")
    summary.add_argument("--csv", type=Path, required=True)
    summary.add_argument("--public-receipt", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "measure":
            return _measure_command(args)
        return _summarize_command(args)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    return 2


if __name__ == "__main__":
    sys.exit(main())
