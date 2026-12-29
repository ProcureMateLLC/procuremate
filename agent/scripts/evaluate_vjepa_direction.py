"""Score V-JEPA 2 on removed vs added through the shipped camera pipeline.

The camera's main job is to notice an item taken from or put back on a shelf.
This replays each labelled dev recording with ``evaluate_gemini_clip._read_recording``,
the function Gemini's run replays with (the shipped palms, cadence, clip cutter and
``CameraReachPipeline``), so every clip V-JEPA sees is the exact clip the Helper
would send Gemini, and scores what it publishes with that evaluator's own
``score_run``. Gemini's direction table and this one therefore come from one
scorer: run ``evaluate_gemini_clip.py`` on the same recordings (``--clips``) and
compare. The receipt's header prints the provenance Gemini's header prints (the
labels' sha256 and its trigger/input and read-and-publish fingerprints), and the
commit, so the two receipts can be checked to have read the same clips.

V-JEPA cannot read a label: it answers each clip removed, added or nothing
(``scripts/vjepa_direction.py``), with a stand-in product of quantity one so the
pipeline publishes a change and the scorer grades its direction; the product-name
and wrong-quantity rows do not apply. Leave-one-day-out: each dev day is scored by
a classifier trained on every other dev day's clips. ``--days`` and ``--clips``
limit which recordings are scored, never which are trained on. The former holdout
is never read.

Two passes over the same deterministic replay: a capture pass records each
clip's reach and V-JEPA features (cached under ``--features`` by frame hashes
and model revision), then each fold's score pass answers from the cache. A clip
V-JEPA could not read is remembered beside the cache (``*.unreadable.json``, bound
the same way), so the score pass and a later rescore answer it as the same failed
read without the model; delete that file to read the clip again.

Consent, from ``--registry``: every recording's session allows
``numeric_features``, ``training`` and ``local_eval`` (each day is training data
for the other days); training refuses sealed, holdout and regression-exposed
recordings. ``--preflight`` counts recordings and folds and replays nothing.
The cache and receipt are refused inside a git checkout.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import statistics
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

from procuremate_agent.inference.clip import ClipRecognition
from procuremate_agent.inference.hands import HAND_MODEL_ID, TOWARD_LENS_RULE
from procuremate_agent.inference.trigger import HANDS, shipped_palm_model_id
from scripts.dataset_registry import (
    Use,
    consent_basis,
    consent_refusals,
    file_sha256,
    load_registry,
)
from scripts.evaluate_concealment import frames_sha256
from scripts.evaluate_event_detection import (
    EPOCH,
    INPUT_TIMESTAMPS,
    find_video,
    git_dirty,
    git_head,
)
from scripts.evaluate_gemini_clip import (
    CADENCES,
    LABELS,
    VERDICTS,
    ClipReads,
    ClipScore,
    Run,
    _Read,
    _read_fingerprint,
    _read_recording,
    _trigger_fingerprint,
    cloud_frames,
    score_run,
)
from scripts.evaluate_vjepa_concealment import (
    FeatureCache,
    LoadedEncoder,
    MissingExtra,
    Unreadable,
    load_encoder,
    training_refusals,
)
from scripts.event_labels import ClipLabels, load_labels, select_clips
from scripts.private_paths import refuse_inside_git
from scripts.reviewer_scorecard import DEPLOYED_UNIT_RULE, placement
from scripts.vjepa_concealment import FRAMES, INPUT_SIZE, MODEL_ID, VJEPA_REVISION
from scripts.vjepa_direction import (
    ANSWER_FLOOR,
    CLASSES,
    answer,
    clip_class,
    day_of,
    folds,
)
from scripts.vjepa_probe import L2, STEPS, ClassProbe, Vector, class_probabilities, fit_classes

EVERY_S = CADENCES[0]  # the live 5 fps cadence Gemini's run reads at
#: The frame source ``_read_recording`` uses; tests replay through it too.
FRAME_SOURCE = cloud_frames
READER = f"vjepa:{MODEL_ID.rsplit('/', 1)[-1]}"
MODEL_DIGEST = "sha256:" + hashlib.sha256(f"vjepa:{MODEL_ID}@{VJEPA_REVISION}".encode()).hexdigest()
POLICY_DIGEST = (
    "sha256:"
    + hashlib.sha256(
        f"vjepa-direction-v1:{MODEL_ID}@{VJEPA_REVISION}:frames={FRAMES}:size={INPUT_SIZE}:"
        f"floor={ANSWER_FLOOR}".encode()
    ).hexdigest()
)
SCORED_KINDS = ("take", "putback")
#: A clip V-JEPA could not read, remembered beside the feature cache so a rescore
#: needs no model: bound, as a cached vector is, to its frames and the model revision.
UNREADABLE_FORMAT = "vjepa-direction-unreadable-v1"
#: Every recording is training data for the other days and scored on its own day.
USES: tuple[Use, ...] = ("numeric_features", "training", "local_eval")

Replay = Callable[[ClipLabels, Path, Any], ClipReads]


@dataclass(frozen=True)
class _Recording:
    """What ``_read_recording`` reads of its task: the labels, the video and the cadence."""

    labels: ClipLabels
    video: Path
    every_s: float


def shipped_replay(labels: ClipLabels, video: Path, recognizer: Any) -> ClipReads:
    """The recording replayed exactly as Gemini's run replays it.

    ``_read_recording`` is called with a stand-in task and recognizer (it reads only
    their documented attributes) so its pinned clip inputs stay Gemini's own and
    ``evaluate_gemini_clip.py`` is not changed.
    """
    return _read_recording(cast(Any, _Recording(labels, video, EVERY_S)), cast(Any, recognizer))


def feature_name(clip: str, start_t: float, exit_t: float) -> str:
    """The cache file of one clip: the recording, the clip's start and its reach's exit,
    in ms. Two arms that enter on one frame share a start; their exits tell them apart."""
    return f"{clip}.direction.{round(start_t * 1000):09d}.{round(exit_t * 1000):09d}.json"


def unreadable_path(folder: Path, name: str) -> Path:
    """Where the clip cached as ``name`` is remembered as unreadable. Delete it to read
    the clip again."""
    return folder / f"{name.removesuffix('.json')}.unreadable.json"


def unreadable_record(hashes: Sequence[str], failure: str) -> dict[str, Any]:
    return {
        "format": UNREADABLE_FORMAT,
        "model_id": MODEL_ID,
        "revision": VJEPA_REVISION,
        "frames": FRAMES,
        "frames_sha256": list(hashes),
        "failure": failure,
    }


def remembered_failure(path: Path, hashes: Sequence[str]) -> str | None:
    """Why the clip could not be read, if ``path`` says so of these frames and this
    model; ``None`` otherwise (the clip is then read again)."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("failure"), str):
        return None
    failure = cast(str, raw["failure"])
    return failure if raw == unreadable_record(hashes, failure) else None


class _Reader:
    """What ``read_frames`` and ``ReadingPipeline`` read from a recognizer besides
    ``recognize`` (``ContractRecognizer``'s duck type): no counted contract, no room
    catalog, no provider reads."""

    counted = False
    quantity_unchecked = 0
    room_catalog = None

    def __init__(self, cache: FeatureCache, clip: str) -> None:
        self._cache = cache
        self._clip = clip
        self.read: _Read | None = None
        self.fault: Exception | None = None
        self.served: set[str] = set()
        self.fresh_reads = 0
        self.saved_reads = 0
        self.provider_reads: list[Any] = []

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        read = self.read = _Read(frames=list(payload["frames"]))
        try:
            # The payload's times are clip-relative; its capture instant is the reach's exit.
            clip_reach = (float(payload["reach"]["entry_s"]), float(payload["reach"]["exit_s"]))
            exit_t = (datetime.fromisoformat(str(payload["captured_at"])) - EPOCH).total_seconds()
            start_t = exit_t - clip_reach[1]
            reach = (start_t + clip_reach[0], exit_t)
            name = feature_name(self._clip, start_t, exit_t)
            vector = self._features(name, payload["frames"])
            movements = self._movements(vector, clip_reach, reach)
            result: dict[str, Any] = {
                "movements": movements,
                "model_id": MODEL_DIGEST,
                "policy_id": POLICY_DIGEST,
            }
            recognition = ClipRecognition.model_validate(result)
        except Unreadable as failed:
            read.failure = str(failed)
            self._unreadable(reach, name, str(failed))
            raise ValueError(str(failed)) from failed
        except Exception as error:
            # The pipeline would ask a person about anything raised here; a fault in
            # the evaluation (no torch, a broken model or classifier) must stop the
            # run instead: ``read_frames`` raises it once the recording is replayed.
            self.fault = self.fault or error
            raise
        read.recognition = recognition
        read.movements_read = len(movements)
        read.sent = 1
        self.served.add(READER)
        return result

    def _features(self, name: str, frames: Sequence[dict[str, Any]]) -> Vector:
        return self._cache.features_named(name, frames)

    def _movements(
        self, vector: Vector, clip_reach: tuple[float, float], reach: tuple[float, float]
    ) -> list[dict[str, object]]:
        raise NotImplementedError

    def _unreadable(self, reach: tuple[float, float], name: str, failure: str) -> None:
        raise NotImplementedError


@dataclass(frozen=True)
class CapturedClip:
    #: The reach's entry and exit, in recording seconds.
    reach: tuple[float, float]
    #: ``None`` when V-JEPA could not read the clip.
    features: Vector | None


class CaptureRecognizer(_Reader):
    """The capture pass: records every clip's reach and features; answers no movement.

    A clip V-JEPA cannot read is remembered in ``folder`` (``unreadable_path``), so a
    later run answers it as the same failed read without the model."""

    def __init__(self, cache: FeatureCache, clip: str, folder: Path) -> None:
        super().__init__(cache, clip)
        self._folder = folder
        self.captured: list[CapturedClip] = []
        #: The clips V-JEPA could not read, by feature name, with why.
        self.failed: dict[str, str] = {}

    def _features(self, name: str, frames: Sequence[dict[str, Any]]) -> Vector:
        path, hashes = unreadable_path(self._folder, name), frames_sha256(frames)
        failure = remembered_failure(path, hashes)
        if failure is not None:
            raise Unreadable(failure)
        try:
            return super()._features(name, frames)
        except Unreadable as failed:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(unreadable_record(hashes, str(failed))) + "\n", "utf-8")
            raise

    def _movements(
        self, vector: Vector, clip_reach: tuple[float, float], reach: tuple[float, float]
    ) -> list[dict[str, object]]:
        self.captured.append(CapturedClip(reach, vector))
        return []

    def _unreadable(self, reach: tuple[float, float], name: str, failure: str) -> None:
        self.captured.append(CapturedClip(reach, None))
        self.failed[name] = failure


class DirectionRecognizer(_Reader):
    """A fold's score pass: answers each clip from the fold's classifier, and a clip
    the capture pass could not read (``failed``, by feature name) as that same failed
    read, without the cache or the model."""

    def __init__(
        self, cache: FeatureCache, clip: str, probe: ClassProbe, failed: Mapping[str, str]
    ) -> None:
        super().__init__(cache, clip)
        self._probe = probe
        self._failed = failed

    def _features(self, name: str, frames: Sequence[dict[str, Any]]) -> Vector:
        failure = self._failed.get(name)
        if failure is not None:
            raise Unreadable(failure)
        return super()._features(name, frames)

    def _movements(
        self, vector: Vector, clip_reach: tuple[float, float], reach: tuple[float, float]
    ) -> list[dict[str, object]]:
        return answer(class_probabilities(self._probe, vector), clip_reach)

    def _unreadable(self, reach: tuple[float, float], name: str, failure: str) -> None:
        return None


def training_set(
    days: Sequence[str],
    by_day: Mapping[str, Sequence[ClipLabels]],
    captured: Mapping[str, Sequence[CapturedClip]],
) -> tuple[list[Vector], list[str]]:
    """Every readable, classifiable captured clip of ``days``, with its class."""
    features: list[Vector] = []
    classes: list[str] = []
    for day in days:
        for labels in by_day[day]:
            for clip in captured[labels.clip]:
                kind = clip_class(clip.reach, labels.events)
                if clip.features is not None and kind is not None:
                    features.append(clip.features)
                    classes.append(kind)
    return features, classes


def scored_recordings(
    recordings: Sequence[ClipLabels], days: Sequence[str] | None, prefixes: Sequence[str] | None
) -> frozenset[str]:
    """The recordings scored: those on ``days`` whose names start with one of
    ``prefixes``, each when given. Training is never limited by either."""
    if days:
        unknown = sorted(set(days) - {day_of(labels.clip) for labels in recordings})
        if unknown:
            raise ValueError(f"no dev recordings on {', '.join(unknown)}")
    if prefixes:
        unmatched = [prefix for prefix in prefixes if not select_clips(recordings, [prefix], "dev")]
        if unmatched:
            raise ValueError(f"no dev recordings match --clips {', '.join(unmatched)}")
    chosen = frozenset(
        labels.clip
        for labels in select_clips(recordings, prefixes, "dev")
        if not days or day_of(labels.clip) in days
    )
    if not chosen:
        raise ValueError("no dev recording matches both --days and --clips")
    return chosen


def commit_line(head: str | None, dirty: bool | None) -> str:
    """The commit the run's code came from (``git_head``), and whether its tracked
    files differed from it (``git_dirty``), as Gemini's run plan binds them."""
    state = (
        "dirty state unknown"
        if dirty is None
        else "dirty: tracked agent/ or fixtures/camera/ files differ from it"
        if dirty
        else "clean"
    )
    return f"Commit: {head or 'unknown'} ({state})"


def verdict_lines(scores: Mapping[str, ClipScore]) -> list[str]:
    """Every take and put-back's verdict, per placement, in Gemini's receipt order.

    The close shelf is reported on its own; far views are informational. V-JEPA
    always answers one, the labels' assumed quantity, so it can never be wrong on
    quantity: that row, like the product row, says it does not apply.
    """
    lines: list[str] = []
    for where in ("close shelf", "far"):
        here = [score for score in scores.values() if placement(score.labels.setup) == where]
        actions = [a for score in here for a in score.actions if a.event.kind in SCORED_KINDS]
        if not actions:
            continue
        tally = Counter(action.verdict for action in actions)
        heading = where if where == "close shelf" else "far views (informational)"
        lines.append(f"{heading}: {len(actions)} takes and put-backs")
        for verdict, meaning in VERDICTS:
            if verdict == "product":
                lines.append("  product: does not apply (V-JEPA names no product)")
            elif verdict == "wrong quantity":
                lines.append(
                    "  wrong quantity: does not apply (V-JEPA always answers one, the labels' "
                    "assumed quantity)"
                )
            else:
                lines.append(f"  {verdict}: {tally[verdict]} of {len(actions)} ({meaning})")
        stray = sum(len(score.stray_changes) for score in here)
        asked = sum(len(score.stray_questions) for score in here)
        # Every question published: about takes, put-backs, touches, rearrangements,
        # unclear actions and nothing labelled alike.
        questions = asked + sum(len(a.questions) for score in here for a in score.actions)
        lines.append(
            f"  stock changes with no take or put-back behind them: {stray}; "
            f"questions about no labelled event: {asked}; "
            f"questions for a person in all, on any event or none: {questions}"
        )
    return lines


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Score V-JEPA 2 on removed vs added through the shipped camera pipeline."
    )
    parser.add_argument("--labels", type=Path, default=LABELS, help="event labels (JSONL)")
    parser.add_argument("--footage", type=Path, required=True, help="the recordings' folder")
    parser.add_argument("--features", type=Path, required=True, help="private feature cache")
    parser.add_argument("--registry", type=Path, required=True, help="the private registry.jsonl")
    parser.add_argument("--days", nargs="+", help="score only these days (YYYY-MM-DD)")
    parser.add_argument(
        "--clips",
        nargs="+",
        help="score only the recordings whose names start with these prefixes (as "
        "evaluate_gemini_clip.py's --clips); every fold still trains on all of every other day",
    )
    parser.add_argument("--output", type=Path, help="private receipt to write")
    parser.add_argument("--preflight", action="store_true", help="count; replay nothing")
    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    encoder_factory: Callable[[], LoadedEncoder] = load_encoder,
    replay: Replay = shipped_replay,
) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        features_dir = refuse_inside_git(args.features)
        output = None if args.output is None else refuse_inside_git(args.output)
        recordings = select_clips(load_labels(args.labels), None, "dev")
        by_day: dict[str, list[ClipLabels]] = {}
        for labels in recordings:
            by_day.setdefault(day_of(labels.clip), []).append(labels)
        every_fold = folds(by_day)
        chosen = scored_recordings(recordings, args.days, args.clips)
        scored = [
            fold for fold in every_fold if any(labels.clip in chosen for labels in by_day[fold[0]])
        ]
        videos = {labels.clip: find_video(args.footage, labels.clip) for labels in recordings}
        hashes = {clip: file_sha256(video) for clip, video in videos.items()}
        labels_sha256 = file_sha256(args.labels)
        registry = load_registry(args.registry)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    recorded: dict[str, str | None] = dict(hashes)
    today = datetime.now(UTC).date()
    problems = training_refusals(registry, list(hashes), hashes)
    for use in USES:
        problems += consent_refusals(registry, use, recorded, today=today)
    problems = list(dict.fromkeys(problems))
    if problems:
        more = f"; and {len(problems) - 5} more" if len(problems) > 5 else ""
        parser.error("--registry: " + "; ".join(problems[:5]) + more)
    if args.preflight:
        print(
            f"Preflight: {len(recordings)} dev recordings on {len(by_day)} days; "
            f"{len(chosen)} scored, on {len(scored)} day{'' if len(scored) == 1 else 's'}; "
            "nothing was replayed or extracted."
        )
        return 0

    cache = FeatureCache(features_dir, encoder_factory)
    fold_lines: list[str] = []
    clips: list[tuple[ClipLabels, str, ClipReads]] = []
    try:
        captured: dict[str, list[CapturedClip]] = {}
        failed: dict[str, dict[str, str]] = {}
        for labels in recordings:
            reader = CaptureRecognizer(cache, labels.clip, features_dir)
            replay(labels, videos[labels.clip], reader)
            captured[labels.clip], failed[labels.clip] = reader.captured, reader.failed
        timed_from, extracted_from = len(cache.elapsed_s), cache.extracted
        for test_day, train_days in scored:
            features, classes = training_set(train_days, by_day, captured)
            try:
                probe = fit_classes(features, classes)
            except ValueError as error:
                raise ValueError(f"the fold scoring {test_day}: {error}") from error
            counts = Counter(classes)
            fold_lines.append(
                f"  {test_day}: trained on {len(train_days)} other "
                f"day{'' if len(train_days) == 1 else 's'}, "
                + ", ".join(f"{name} {counts[name]}" for name in CLASSES)
                + " clips"
            )
            for labels in by_day[test_day]:
                if labels.clip not in chosen:
                    continue
                scorer = DirectionRecognizer(cache, labels.clip, probe, failed[labels.clip])
                reads = replay(labels, videos[labels.clip], scorer)
                clips.append((labels, HANDS.name, reads))
    except (MissingExtra, ValueError) as error:
        parser.error(str(error))

    scores = score_run(Run(EVERY_S, tuple(clips)), {}, None, DEPLOYED_UNIT_RULE)
    timed = cache.elapsed_s[timed_from:]
    median = statistics.median(timed) if timed else None
    extracted = cache.extracted - extracted_from
    # The model loads only when a clip is extracted: a rescore from the cache names no device.
    device = (
        f" {cache.extracted} clip{'' if cache.extracted == 1 else 's'} extracted in this "
        f"run, on {cache.device}."
        if cache.extracted and cache.device
        else " No features were extracted in this run."
    )
    actions_scored = sum(
        action.event.kind in SCORED_KINDS for score in scores.values() for action in score.actions
    )
    close = [score for score in scores.values() if placement(score.labels.setup) == "close shelf"]
    close_actions = sum(
        action.event.kind in SCORED_KINDS for score in close for action in score.actions
    )
    close_days = len({day_of(score.labels.clip) for score in close})
    lines = [
        f"V-JEPA 2 on removed vs added: leave-one-day-out over {len(by_day)} dev days, "
        f"{len(recordings)} recordings; days scored: {', '.join(day for day, _ in scored)}. "
        "The former holdout is never read.",
        # Gemini's receipt header, line for line, over the recordings scored.
        f"Labels: sha256 {labels_sha256}, {len(chosen)} clips",
        f"Recording timestamps: {INPUT_TIMESTAMPS}",
        f"Trigger: production cloud palms; "
        f"{shipped_palm_model_id(HAND_MODEL_ID)}#{TOWARD_LENS_RULE}",
        "Trigger/input implementation fingerprint: " + _trigger_fingerprint(),
        "Read-and-publish implementation (receipt only, never a reply key): " + _read_fingerprint(),
        commit_line(git_head(), git_dirty()),
        f"Scored: {len(chosen)} recording{'' if len(chosen) == 1 else 's'}, "
        f"{actions_scored} takes and put-backs"
        + (f" (--clips {' '.join(args.clips)})" if args.clips else "")
        + "; every fold trains on all of every other day's recordings.",
        f"Reader: {MODEL_ID} at revision {VJEPA_REVISION}, {FRAMES} frames per clip "
        f"letterboxed to {INPUT_SIZE}x{INPUT_SIZE}, a softmax classifier over "
        f"{', '.join(CLASSES)} (L2 {L2}, {STEPS} steps); a top probability below "
        f"{ANSWER_FLOOR} is a question for a person.",
        "Every clip is the exact clip the Helper would send Gemini "
        "(evaluate_gemini_clip._read_recording), and the table below is that "
        "evaluator's own scorer (score_run).",
        "Folds (training clips per class):",
        *fold_lines,
        *verdict_lines(scores),
        "V-JEPA names no product and always answers one, the labels' assumed quantity, so "
        "the product and wrong-quantity rows do not apply. Its stand-in product is one "
        "product to the pipeline's repeat rule: duplicate reads of one action merge "
        "(Gemini's can show as read twice), as do two same-direction items within a second, "
        "and V-JEPA answers one class per clip, at the reach's middle.",
        "Compare with evaluate_gemini_clip.py on the same recordings: pass both tools the "
        "same face-free --clips (a paid Gemini read refuses a recording whose labels mention "
        "a face), at the dev split and cadence 0.2 (both tools' defaults), and run Gemini as "
        "production reads, --room-catalog <frozen catalog> --clip-contract room-catalog-v2 "
        "with its --gate-facts and --clips naming one room cohort (--baseline-prompt is a "
        "no-catalog comparison production never sends). The two headers' Labels to "
        "Read-and-publish lines must match. Set V-JEPA's right beside Gemini's right plus "
        "wrong quantity, and read Gemini's asked beside its question reasons: label "
        "unreadable and brand without a name are questions about a direction Gemini read "
        "but a product it could not name, which V-JEPA, with its stand-in product, never "
        "asks.",
        (
            f"V-JEPA time in the score pass: median {median:.2f} s per clip, {extracted} "
            "extracted then and the rest from the cache."
            if median is not None
            else "V-JEPA time: no clip was read."
        )
        + device
        + " Cost $0.00.",
        *consent_basis(registry, "numeric_features", recorded),
        *consent_basis(registry, "training", recorded),
        *consent_basis(registry, "local_eval", recorded),
        f"Small sample: the close shelf has {close_actions} labelled takes and put-backs "
        f"scored, on {close_days} day{'' if close_days == 1 else 's'}, so this shows whether "
        "V-JEPA has a signal, not a production accuracy.",
    ]
    text = "\n".join(lines) + "\n"
    if output is not None:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(text, encoding="utf-8")
    print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
