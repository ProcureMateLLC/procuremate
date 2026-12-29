"""Score V-JEPA 2 as a possible-concealment reader on labelled footage (PM-620).

The second reader beside Gemini (``evaluate_concealment.py``), judged on the
same windows by the same scorer. For each recording it builds the same windows
(``reader_windows``, or ``system_windows`` from the shipped palm trigger) and cuts
the same JPEG frames Gemini is sent. V-JEPA 2 turns each window into one feature
vector on this computer, each frame letterboxed whole to the model's input size;
``scripts/vjepa_concealment.py``'s classifier, trained on the ``--train-sessions``
reader windows, makes the call on ``--test-sessions`` (only the ``--clips`` given,
when Gemini read only those). Nothing is uploaded and nothing is bought.

Consent, from ``--registry``: every recording's session allows
``numeric_features`` (its features are cached under ``--features``), a training
recording's allows ``training`` with the people in frame confirmed, and a test
recording's allows ``local_eval``. A label line's ``session`` must be the session
the registry holds its recording under, so the split cannot leak, and a sealed or
holdout session, or an already-viewed recording, is never trained on. Testing
also refuses these protected recordings: this evaluator has no authorization
through the existing sealed-run ledger and supports development sessions only.

Features are cached per window and reused while the frames and model revision
are unchanged, so a rescore needs no model. ``torch``, ``transformers``,
``torchvision`` and ``pillow`` (``scripts/vjepa-requirements.txt``) are imported
only when a window must be extracted. ``--preflight`` counts windows and extracts
nothing. The cache, the receipt and ``--summary-json`` are refused inside a git
checkout.
"""

from __future__ import annotations

import argparse
import base64
import importlib
import json
import statistics
import time
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, cast

import cv2
import numpy as np
import numpy.typing as npt

from scripts.concealment import (
    ConcealmentLabels,
    Mode,
    Read,
    RecordingScore,
    load_labels,
    population_sha256,
    receipt_lines,
    score_recording,
    summarize,
    summary_record,
)
from scripts.dataset_registry import (
    Registry,
    consent_basis,
    consent_refusals,
    file_sha256,
    load_registry,
)
from scripts.evaluate_concealment import (
    EVERY_S,
    Trigger,
    Window,
    clip_frames,
    frames_sha256,
    input_record,
    input_sha256,
    reader_windows,
    recording_lines,
    reply_path,
    system_windows,
)
from scripts.evaluate_event_detection import Footage, anchored_frames, find_video
from scripts.private_paths import refuse_inside_git
from scripts.vjepa_concealment import (
    CLEAR_BELOW,
    FLAG_AT,
    FRAMES,
    INPUT_SIZE,
    MODEL_ID,
    VJEPA_REVISION,
    Example,
    Probe,
    as_reading,
    check_split,
    examples_for,
    feature_record,
    fit_probe,
    parse_feature_record,
    predict,
    sessions_of,
    spread,
)
from scripts.vjepa_probe import L2, STEPS, Vector

Frame = npt.NDArray[np.uint8]
#: RGB frames (height x width x 3) in, one feature vector out.
Encoder = Callable[[Sequence[Frame]], Vector]
READER = f"vjepa:{MODEL_ID.rsplit('/', 1)[-1]}"
READ_WITH = "V-JEPA and its trained classifier"
#: From ``agent/``, like every path the README's commands give.
REQUIREMENTS = "scripts/vjepa-requirements.txt"


class MissingExtra(RuntimeError):
    """V-JEPA's packages are not installed on this computer."""


class Unreadable(Exception):
    """A window V-JEPA cannot read: too short, or its features came back unusable."""


@dataclass(frozen=True)
class LoadedEncoder:
    """V-JEPA ready to encode, and the device it runs on: latency differs several
    times over between Apple's GPU and a CPU, so the receipt names it."""

    encode: Encoder
    device: str


def load_encoder() -> LoadedEncoder:
    """V-JEPA 2 at its pinned revision, on Apple's GPU when there is one. Loaded
    through ``importlib`` so the Helper's checks never need ``torch``."""
    try:
        torch = importlib.import_module("torch")
        transformers = importlib.import_module("transformers")
        # The video processor needs both, and fails late without them.
        importlib.import_module("torchvision")
        importlib.import_module("PIL")
    except ImportError as error:
        raise MissingExtra(
            "V-JEPA needs torch, transformers, torchvision and pillow: from agent/, in the "
            f'evaluation venv, python -m pip install -e ".[dev]" -r {REQUIREMENTS}'
        ) from error
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    processor = transformers.AutoVideoProcessor.from_pretrained(MODEL_ID, revision=VJEPA_REVISION)
    model = transformers.AutoModel.from_pretrained(MODEL_ID, revision=VJEPA_REVISION)
    model = model.to(device).eval()

    def encode(frames: Sequence[Frame]) -> Vector:
        video = torch.from_numpy(np.stack(frames)).permute(0, 3, 1, 2)  # T x C x H x W
        # Frames arrive letterboxed: the processor only rescales and normalises them.
        inputs = processor(video, return_tensors="pt", do_resize=False, do_center_crop=False)
        inputs = inputs.to(device)
        with torch.no_grad():
            tokens = model.get_vision_features(**inputs)
        return np.asarray(tokens.mean(dim=1)[0].float().cpu().numpy(), dtype=np.float64)

    return LoadedEncoder(encode, device)


def letterbox(frame: Frame, size: int = INPUT_SIZE) -> Frame:
    """The whole frame, its long edge scaled to ``size``, centred on a black
    ``size`` x ``size`` square: V-JEPA sees every pixel Gemini is sent."""
    height, width = frame.shape[:2]
    scale = size / max(height, width)
    scaled_w = min(size, max(1, round(width * scale)))
    scaled_h = min(size, max(1, round(height * scale)))
    scaled = np.asarray(
        cv2.resize(frame, (scaled_w, scaled_h), interpolation=cv2.INTER_AREA), dtype=np.uint8
    )
    boxed = np.zeros((size, size, 3), dtype=np.uint8)
    top, left = (size - scaled_h) // 2, (size - scaled_w) // 2
    boxed[top : top + scaled_h, left : left + scaled_w] = scaled
    return boxed


def decode(jpeg_b64: str) -> Frame:
    """A wire frame back to RGB pixels: exactly the JPEG Gemini is sent."""
    data = np.frombuffer(base64.b64decode(jpeg_b64), dtype=np.uint8)
    frame = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if frame is None:
        raise Unreadable("a wire frame could not be decoded")
    return cast(Frame, cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))


class FeatureCache:
    """Each window's V-JEPA features: from ``folder`` while its frames are unchanged,
    otherwise extracted once (loading the model only then) and saved there."""

    def __init__(self, folder: Path, encoder_factory: Callable[[], LoadedEncoder]) -> None:
        self._folder = folder
        self._factory = encoder_factory
        self._loaded: LoadedEncoder | None = None
        self.extracted = 0
        self.elapsed_s: list[float] = []

    @property
    def device(self) -> str | None:
        """Where this run extracted features; ``None`` while the model is not loaded."""
        return None if self._loaded is None else self._loaded.device

    def features(
        self, clip: str, mode: Mode, window: Window, frames: Sequence[dict[str, Any]]
    ) -> Vector:
        return self.features_named(reply_path(self._folder, clip, mode, window).name, frames)

    def features_named(self, name: str, frames: Sequence[dict[str, Any]]) -> Vector:
        """The features cached as ``name`` in the folder (a bare file name)."""
        if "/" in name or "\\" in name or ".." in name:
            raise ValueError(f"{name!r} is not a file name")
        if len(frames) < 2:
            raise Unreadable("the window holds fewer than two frames")
        hashes = frames_sha256(frames)
        path = self._folder / name
        if path.exists():
            try:
                cached = parse_feature_record(json.loads(path.read_text(encoding="utf-8")), hashes)
            except ValueError:
                cached = None
            if cached is not None:
                self.elapsed_s.append(cached.elapsed_s)
                return cached.features
        if self._loaded is None:
            self._loaded = self._factory()
        pixels = [letterbox(decode(str(frame["jpeg_b64"]))) for frame in spread(frames, FRAMES)]
        began = time.perf_counter()
        vector = np.asarray(self._loaded.encode(pixels), dtype=np.float64).reshape(-1)
        elapsed = time.perf_counter() - began
        if vector.size == 0 or not bool(np.all(np.isfinite(vector))):
            raise Unreadable("V-JEPA returned no usable features")
        path.parent.mkdir(parents=True, exist_ok=True)
        record = feature_record(hashes, vector, elapsed)
        path.write_text(json.dumps(record) + "\n", encoding="utf-8")
        self.extracted += 1
        self.elapsed_s.append(elapsed)
        return vector


# --- Consent --------------------------------------------------------------------


def _hashes(clips: Sequence[ConcealmentLabels], hashes: Mapping[str, str]) -> dict[str, str | None]:
    return {labels.clip: hashes[labels.clip] for labels in clips}


def registered_session(registry: Registry, sha256: str) -> str | None:
    """The registry session that holds this recording, found by its hash."""
    found = registry.source(sha256)
    return None if found is None else found[0].name


def training_refusals(
    registry: Registry, clips: Sequence[str], hashes: Mapping[str, str]
) -> list[str]:
    """Why a training recording may never be trained on, as ``reach_judge`` refuses
    its own training: a sealed or holdout session (the planned test set), or a
    recording someone already viewed (regression-exposed)."""
    refusals: list[str] = []
    for clip in clips:
        found = registry.source(hashes[clip])
        if found is None:
            continue  # consent_refusals says it is in no registered session
        session, source = found
        name = session.name
        if name in registry.seals:
            refusals.append(f"session {name} is a sealed holdout: never trained on")
        elif session.entry.split == "holdout":
            refusals.append(f"session {name} is a holdout session: never trained on")
        if source.split == "regression-exposed":
            refusals.append(
                f"recordings of session {name} listed as already viewed are "
                "regression-exposed: never trained on"
            )
    return refusals


def consent_problems(
    registry: Registry,
    train: Sequence[ConcealmentLabels],
    test: Sequence[ConcealmentLabels],
    hashes: Mapping[str, str],
    *,
    today: date,
) -> list[str]:
    """Why these recordings may not be used: a label's session the registry
    contradicts, a training recording that must never be trained on, then each
    use's consent (features for all, training and local evaluation by split)."""
    problems: list[str] = []
    for labels in [*train, *test]:
        held = registered_session(registry, hashes[labels.clip])
        if held is not None and held != labels.session:
            problems.append(
                f"{labels.clip}: labelled as session {labels.session} but registered under {held}"
            )
    for labels in test:
        found = registry.source(hashes[labels.clip])
        if found is not None:
            session, source = found
            if (
                session.name in registry.seals
                or session.entry.split == "holdout"
                or source.split != "dev"
            ):
                problems.append(
                    f"session {session.name}: this evaluator cannot authorize sealed, holdout or "
                    "regression-exposed test recordings; use the existing sealed-run workflow, "
                    "or select an independent development session"
                )
    problems += training_refusals(registry, [labels.clip for labels in train], hashes)
    every = _hashes([*train, *test], hashes)
    problems += consent_refusals(registry, "numeric_features", every, today=today)
    problems += consent_refusals(registry, "training", _hashes(train, hashes), today=today)
    problems += consent_refusals(registry, "local_eval", _hashes(test, hashes), today=today)
    return list(dict.fromkeys(problems))


# --- Windows, training and scoring ----------------------------------------------


def scored_windows(
    labels: ConcealmentLabels, mode: Mode, video: Path, trigger: Trigger
) -> list[Window]:
    if mode == "reader":
        return reader_windows(labels)
    return system_windows(trigger.reaches(video, labels), duration_s=labels.duration_s)


def wire_frames(
    video: Path, labels: ConcealmentLabels, windows: Sequence[Window]
) -> list[list[dict[str, Any]]]:
    """The JPEG frames Gemini is sent for each window."""
    if not windows:
        return []
    return clip_frames(anchored_frames(Footage(video), EVERY_S), windows, view=labels.view)


def training_examples(
    cache: FeatureCache, train: Sequence[ConcealmentLabels], videos: Mapping[str, Path]
) -> tuple[list[Example], int]:
    """Every training recording's reader windows as examples, and how many were unreadable."""
    examples: list[Example] = []
    skipped = 0
    for labels in train:
        windows = reader_windows(labels)
        vectors: list[Vector | None] = []
        cut = wire_frames(videos[labels.clip], labels, windows)
        for window, frames in zip(windows, cut, strict=True):
            try:
                vectors.append(cache.features(labels.clip, "reader", window, frames))
            except Unreadable:
                vectors.append(None)
                skipped += 1
        examples.extend(examples_for(labels, vectors))
    return examples, skipped


def score_sessions(
    cache: FeatureCache,
    probe: Probe,
    test: Sequence[ConcealmentLabels],
    videos: Mapping[str, Path],
    mode: Mode,
    trigger: Trigger,
    input_records: list[dict[str, Any]] | None = None,
) -> tuple[list[RecordingScore], int]:
    """Each test recording scored from the classifier's readings, and the windows read."""
    scores: list[RecordingScore] = []
    windows_read = 0
    for labels in test:
        video = videos[labels.clip]
        windows = scored_windows(labels, mode, video, trigger)
        reads: list[Read] = []
        cut = wire_frames(video, labels, windows)
        if input_records is not None:
            input_records.append(input_record(file_sha256(video), windows, cut))
        for window, frames in zip(windows, cut, strict=True):
            windows_read += 1
            try:
                vector = cache.features(labels.clip, mode, window, frames)
            except Unreadable as failed:
                reads.append(Read(window.anchor_s, window.start_s, None, str(failed)))
                continue
            probability, destination = predict(probe, vector)
            reads.append(
                Read(window.anchor_s, window.start_s, as_reading(probability, destination))
            )
        scores.append(score_recording(labels, reads))
    return scores, windows_read


# --- The run --------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Score V-JEPA 2 possible-concealment reads on labelled footage (PM-620).",
    )
    parser.add_argument("--labels", type=Path, required=True, help="concealment labels (JSONL)")
    parser.add_argument("--footage", type=Path, required=True, help="the recordings' folder")
    parser.add_argument("--features", type=Path, required=True, help="private feature cache")
    parser.add_argument("--registry", type=Path, required=True, help="the private registry.jsonl")
    parser.add_argument("--train-sessions", nargs="+", required=True, help="sessions to train on")
    parser.add_argument("--test-sessions", nargs="+", required=True, help="sessions to score")
    parser.add_argument("--mode", choices=("system", "reader"), default="system")
    parser.add_argument(
        "--clips", nargs="+", help="only these test recordings: the ones Gemini read"
    )
    parser.add_argument("--output", type=Path, help="private receipt to write")
    parser.add_argument("--summary-json", type=Path, help="private summary for the comparison")
    parser.add_argument("--preflight", action="store_true", help="count windows; extract nothing")
    return parser


def main(
    argv: Sequence[str] | None = None,
    *,
    encoder_factory: Callable[[], LoadedEncoder] = load_encoder,
) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    mode = cast(Mode, args.mode)
    try:
        features_dir = refuse_inside_git(args.features)
        output = None if args.output is None else refuse_inside_git(args.output)
        summary_json = None if args.summary_json is None else refuse_inside_git(args.summary_json)
        sessions = sessions_of(load_labels(args.labels))
        check_split(args.train_sessions, args.test_sessions, sessions)
        train = [labels for name in args.train_sessions for labels in sessions[name]]
        test = [labels for name in args.test_sessions for labels in sessions[name]]
        if args.clips:
            outside = sorted(set(args.clips) - {labels.clip for labels in test})
            if outside:
                raise ValueError(
                    f"--clips {', '.join(outside)}: not "
                    + ("a labelled recording" if len(outside) == 1 else "labelled recordings")
                    + " of the test sessions"
                )
            test = [labels for labels in test if labels.clip in set(args.clips)]
        videos = {labels.clip: find_video(args.footage, labels.clip) for labels in [*train, *test]}
        registry = load_registry(args.registry)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    hashes = {clip: file_sha256(video) for clip, video in videos.items()}
    problems = consent_problems(registry, train, test, hashes, today=datetime.now(UTC).date())
    if problems:
        more = f"; and {len(problems) - 5} more" if len(problems) > 5 else ""
        parser.error("--registry: " + "; ".join(problems[:5]) + more)

    trigger = Trigger()
    if args.preflight:
        trained = sum(len(labels.actions) for labels in train)
        tested = sum(
            len(scored_windows(labels, mode, videos[labels.clip], trigger)) for labels in test
        )
        print(
            f"Preflight ({mode}): {trained} training windows and {tested} test windows; "
            "nothing was extracted."
        )
        return 0

    cache = FeatureCache(features_dir, encoder_factory)
    try:
        examples, skipped = training_examples(cache, train, videos)
        probe = fit_probe(examples)
        # The receipt's counts and latency are the test windows' only.
        extracted_before, timed_before = cache.extracted, len(cache.elapsed_s)
        input_records: list[dict[str, Any]] = []
        scores, windows_read = score_sessions(
            cache, probe, test, videos, mode, trigger, input_records
        )
    except (MissingExtra, ValueError) as error:
        parser.error(str(error))

    summary = summarize(scores)
    extracted = cache.extracted - extracted_before
    timed = cache.elapsed_s[timed_before:]
    median = round(statistics.median(timed), 3) if timed else None
    positives = sum(example.positive for example in examples)
    destinations = Counter(e.destination for e in examples if e.destination is not None)
    lines = [
        *receipt_lines(summary, mode=mode, read_with=READ_WITH),
        f"Reader: V-JEPA 2 ({MODEL_ID} at revision {VJEPA_REVISION}), {FRAMES} frames per "
        f"window, logistic classifier trained on session {', '.join(args.train_sessions)}: "
        f"{positives} concealment and {len(examples) - positives} ordinary windows"
        + (f", {skipped} unreadable" if skipped else "")
        + "; destinations "
        + ", ".join(f"{name} {count}" for name, count in sorted(destinations.items()))
        + ".",
        f"Tested on session {', '.join(args.test_sessions)}: {windows_read} windows read on "
        f"this computer, {extracted} extracted in this run"
        + (f" on {cache.device}" if extracted and cache.device else "")
        + " and the rest from the cache"
        + ("" if median is None else f"; median {median:.2f} s of V-JEPA time per window")
        + ". Cost $0.00.",
        "Classifier: trained on the training sessions' reader windows (in every mode); a "
        f"probability of {FLAG_AT:.2f} or more is possible concealment, below "
        f"{CLEAR_BELOW:.2f} no concealment, in between cannot tell; L2 {L2:g}, {STEPS} "
        f"steps; each frame letterboxed to {INPUT_SIZE} x {INPUT_SIZE}. One test session "
        "shows whether V-JEPA has a signal, not a production accuracy.",
        *consent_basis(registry, "numeric_features", _hashes([*train, *test], hashes)),
        *consent_basis(registry, "training", _hashes(train, hashes)),
        *consent_basis(registry, "local_eval", _hashes(test, hashes)),
        *recording_lines(scores),
    ]
    text = "\n".join(lines) + "\n"
    if output is not None:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(text, encoding="utf-8")
    if summary_json is not None:
        record = summary_record(
            summary,
            mode=mode,
            reader=READER,
            reads=windows_read,
            median_latency_s=median,
            cost_per_read_usd="0.0000",
            input_sha256=input_sha256(input_records),
            population_sha256=population_sha256((hashes[labels.clip], labels) for labels in test),
        )
        summary_json.parent.mkdir(parents=True, exist_ok=True)
        summary_json.write_text(json.dumps(record, indent=1) + "\n", encoding="utf-8")
    print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
