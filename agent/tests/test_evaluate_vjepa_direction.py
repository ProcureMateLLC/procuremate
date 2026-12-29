"""The V-JEPA direction evaluator: Gemini's clips and scorer, folds, consent, the cache."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.reach import PoseSample, ReachConfig
from scripts import dataset_registry as registry
from scripts import evaluate_vjepa_concealment as concealment
from scripts import evaluate_vjepa_direction as evaluator
from scripts.evaluate_event_detection import EPOCH, Footage
from scripts.evaluate_gemini_clip import read_frames

REPO = Path(__file__).resolve().parents[2]
DAY_A, DAY_B, DAY_C = "2026-09-23", "2026-09-26", "2026-09-27"
ZONE = [0.2, 0.2, 0.6, 0.6]
EVERY_S = 0.2
ALL_USES = ["local_eval", "numeric_features", "training"]


class ScriptedArm:
    """A wrist in the watched area during the take (2-4 s) and the put-back (8-10 s)."""

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        inside = 2.0 - 1e-6 <= t <= 4.0 + 1e-6 or 8.0 - 1e-6 <= t <= 10.0 + 1e-6
        wrist = (0.5, 0.5) if inside else (0.95, 0.95)
        return [PoseSample(t=t, person=2, wrist=wrist, wrist_visibility=0.95)]


def _replay(labels: Any, video: Path, recognizer: Any) -> Any:
    frames = evaluator.FRAME_SOURCE(Footage(video), EVERY_S)
    return read_frames(
        frames, labels, ScriptedArm(), ReachConfig(), every_s=EVERY_S, recognizer=recognizer
    )


class Recording:
    """``_replay``, noting each clip the recognizer is sent by its start and its reach's
    exit, in recording seconds: the exit is the capture instant, the start that less
    the clip-relative exit."""

    def __init__(self) -> None:
        self.sent: dict[str, list[tuple[float, float]]] = {}

    def __call__(self, labels: Any, video: Path, recognizer: Any) -> Any:
        sent = self.sent.setdefault(labels.clip, [])
        recognize = recognizer.recognize

        def noting(payload: dict[str, Any]) -> dict[str, Any]:
            exit_t = (datetime.fromisoformat(payload["captured_at"]) - EPOCH).total_seconds()
            sent.append((exit_t - float(payload["reach"]["exit_s"]), exit_t))
            return dict(recognize(payload))

        recognizer.recognize = noting
        return _replay(labels, video, recognizer)


def _video(path: Path, shade: int, dark: int = 30) -> Path:
    """Bright while the item is taken (2-4 s), dark while it is put back (8-10 s)."""
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), 10, (128, 72))
    try:
        for index in range(140):
            t = index / 10
            value = 220 if 2.0 <= t <= 4.0 else dark if 8.0 <= t <= 10.0 else 110
            writer.write(np.full((72, 128, 3), value + shade, dtype=np.uint8))
    finally:
        writer.release()
    return path


def _line(clip: str) -> dict[str, Any]:
    def event(kind: str, start: float, contact: float, end: float) -> dict[str, Any]:
        return {
            "kind": kind,
            "start_s": start,
            "contact_s": contact,
            "end_s": end,
            "product": "a bottle",
            "hand_box": [0.45, 0.45, 0.1, 0.1],
            "best_view_s": contact,
            "best_view_box": [0.4, 0.4, 0.2, 0.2],
            "confidence": "high",
        }

    return {
        "clip": clip,
        "split": "dev",
        "setup": "close_cabinet_wall",
        "body_visibility": "upper_body_with_arms",
        "zone": ZONE,
        "duration_s": 14.0,
        "events": [event("take", 2.0, 3.0, 4.0), event("putback", 8.0, 9.0, 10.0)],
        "distractors": [],
    }


def _session(
    name: str, digit: str, sources: list[tuple[str, Path]], uses: list[str], split: str = "dev"
) -> dict[str, Any]:
    """As ``test_evaluate_vjepa_concealment._session``; ``split`` is the session's and
    its recordings'."""
    entry = registry.SessionEntry.model_validate(
        {
            "record": "session",
            "session": name,
            "session_sha256": digit * 64,
            "registered_at": "2026-10-20T12:00:00Z",
            "group": name,
            "split": split,
            "labels_sha256": None,
            "sources": [
                {
                    "name": video.name,
                    "clip": clip,
                    "sha256": registry.file_sha256(video),
                    "bytes": video.stat().st_size,
                    "split": split,
                }
                for clip, video in sources
            ],
            "consent": {
                "consent_ref": "consent-ref-1",
                "allowed_uses": uses,
                "people_in_frame_confirmed": True,
                "retention_until": "2099-12-31",
                "excluded_sources": [],
            },
            "origin": "synthetic",
        }
    )
    return entry.model_dump(mode="json")


def _write_registry(root: Path, *sessions: dict[str, Any]) -> Path:
    path = root / "registry.jsonl"
    path.write_text("".join(json.dumps(session) + "\n" for session in sessions), encoding="utf-8")
    return path


class FakeVJepa:
    """V-JEPA's stand-in: the frames' brightness. NaN for a clip whose darkest frame is
    darker than `nan_below`."""

    def __init__(self, nan_below: float | None = None) -> None:
        self.calls = 0
        self.nan_below = nan_below

    def __call__(self, frames: Sequence[np.ndarray]) -> np.ndarray:
        assert len(frames) == 16 and frames[0].shape == (256, 256, 3)
        self.calls += 1
        brightness = float(np.mean(frames)) / 255.0
        darkest = min(float(frame.mean()) for frame in frames) / 255.0
        if self.nan_below is not None and darkest < self.nan_below:
            return np.array([float("nan"), 1.0])
        return np.array([brightness, 1.0])


def _factory(fake: FakeVJepa) -> Callable[[], concealment.LoadedEncoder]:
    return lambda: concealment.LoadedEncoder(fake, "fake")


def _no_model() -> concealment.LoadedEncoder:
    raise concealment.MissingExtra(
        "V-JEPA needs torch and transformers: pip install -r scripts/vjepa-requirements.txt"
    )


@pytest.fixture
def setup(tmp_path: Path) -> dict[str, Any]:
    footage = tmp_path / "footage"
    footage.mkdir()
    clips = {day: f"{day}.10-00-00" for day in (DAY_A, DAY_B)}
    videos = {
        day: _video(footage / f"{clips[day]}.mp4", shade=i * 2)
        for i, day in enumerate((DAY_A, DAY_B))
    }
    labels = tmp_path / "labels.jsonl"
    labels.write_text(
        "".join(json.dumps(_line(clips[day])) + "\n" for day in (DAY_A, DAY_B)), encoding="utf-8"
    )
    registry_path = _write_registry(
        tmp_path,
        *(
            _session(f"day-{i}", str(9 - i), [(clips[day], videos[day])], ALL_USES)
            for i, day in enumerate((DAY_A, DAY_B))
        ),
    )
    return {
        "root": tmp_path,
        "footage": footage,
        "labels": labels,
        "registry": registry_path,
        "clips": clips,
        "videos": videos,
        "features": tmp_path / "features",
        "output": tmp_path / "receipt.txt",
    }


def _argv(paths: dict[str, Any], *extra: str) -> list[str]:
    return [
        "--labels",
        str(paths["labels"]),
        "--footage",
        str(paths["footage"]),
        "--features",
        str(paths["features"]),
        "--registry",
        str(paths["registry"]),
        "--output",
        str(paths["output"]),
        *extra,
    ]


def _refusal(capsys: pytest.CaptureFixture[str], argv: list[str], **kwargs: Any) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        evaluator.main(argv, **kwargs)
    assert stopped.value.code == 2
    return " ".join(capsys.readouterr().err.split())


def test_every_action_is_scored_by_a_classifier_that_never_saw_its_day(
    setup: dict[str, Any],
) -> None:
    fake = FakeVJepa()
    assert evaluator.main(_argv(setup), encoder_factory=_factory(fake), replay=_replay) == 0
    assert (
        fake.calls == 4
    )  # two clips per recording, extracted once; the score pass reads the cache
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "close shelf: 4 takes and put-backs" in receipt
    assert "right: 4 of 4" in receipt
    assert "wrong direction: 0 of 4" in receipt
    assert "product: does not apply" in receipt
    # V-JEPA always answers one: it can never be wrong on quantity, so no count is shown.
    assert (
        "wrong quantity: does not apply (V-JEPA always answers one, the labels' assumed "
        "quantity)" in receipt
    )
    assert "wrong quantity: 0 of" not in receipt
    assert "questions for a person in all, on any event or none: 0" in receipt
    assert "Scored: 2 recordings, 4 takes and put-backs" in receipt
    assert "the close shelf has 4 labelled takes and put-backs scored, on 2 days" in receipt
    assert f"{DAY_A}: trained on 1 other day, removed 1, added 1, nothing 0 clips" in receipt
    assert "Cost $0.00." in receipt


def test_the_receipt_names_the_labels_and_the_code_it_ran(
    setup: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(evaluator, "git_head", lambda: "a" * 40)
    monkeypatch.setattr(evaluator, "git_dirty", lambda: True)
    assert evaluator.main(_argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    # The header lines Gemini's receipt prints, so the two can be checked line for line.
    assert f"Labels: sha256 {registry.file_sha256(setup['labels'])}, 2 clips" in receipt
    assert re.search(r"^Trigger/input implementation fingerprint: [0-9a-f]{64}$", receipt, re.M)
    assert re.search(
        r"^Read-and-publish implementation \(receipt only, never a reply key\): [0-9a-f]{64}$",
        receipt,
        re.M,
    )
    assert f"Commit: {'a' * 40} (dirty: tracked agent/ or fixtures/camera/ files differ" in receipt


def test_clips_limit_scoring_but_not_training(setup: dict[str, Any]) -> None:
    fake = FakeVJepa()
    argv = _argv(setup, "--clips", setup["clips"][DAY_A])
    assert evaluator.main(argv, encoder_factory=_factory(fake), replay=_replay) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert fake.calls == 4  # day B's recording is still captured: it trains day A's fold
    assert f"{DAY_A}: trained on 1 other day, removed 1, added 1, nothing 0 clips" in receipt
    assert f"{DAY_B}: trained on" not in receipt
    assert "Scored: 1 recording, 2 takes and put-backs" in receipt
    assert "close shelf: 2 takes and put-backs" in receipt and "right: 2 of 2" in receipt


@pytest.mark.parametrize(
    ("extra", "said"),
    [
        (["--clips", "2026-01-01"], "no dev recordings match --clips 2026-01-01"),
        (
            ["--days", DAY_B, "--clips", f"{DAY_A}.10"],
            "no dev recording matches both --days and --clips",
        ),
    ],
)
def test_clips_that_score_nothing_are_refused(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str], extra: list[str], said: str
) -> None:
    argv = _argv(setup, *extra)
    assert said in _refusal(capsys, argv, encoder_factory=_factory(FakeVJepa()), replay=_replay)


def test_far_views_are_informational(setup: dict[str, Any]) -> None:
    lines = [json.loads(line) for line in setup["labels"].read_text(encoding="utf-8").splitlines()]
    lines[1]["setup"] = "far_bathroom_cabinet"
    setup["labels"].write_text("".join(json.dumps(line) + "\n" for line in lines), "utf-8")
    assert evaluator.main(_argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "close shelf: 2 takes and put-backs" in receipt
    assert "far views (informational): 2 takes and put-backs" in receipt
    assert "the close shelf has 2 labelled takes and put-backs scored, on 1 day," in receipt


def test_an_unreadable_recording_is_refused(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    def unreadable(path: Path) -> str:
        raise PermissionError(f"[Errno 13] Permission denied: '{path.name}'")

    monkeypatch.setattr(evaluator, "file_sha256", unreadable)
    said = _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay)
    assert "Permission denied" in said


def test_a_rescore_needs_no_model(setup: dict[str, Any]) -> None:
    assert evaluator.main(_argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay) == 0
    first = setup["output"].read_text(encoding="utf-8")
    assert evaluator.main(_argv(setup), encoder_factory=_no_model, replay=_replay) == 0
    assert (
        "right: 4 of 4" in setup["output"].read_text(encoding="utf-8") and "right: 4 of 4" in first
    )


def test_missing_packages_are_named(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    real = concealment.importlib.import_module

    def refuse(name: str, *args: Any) -> Any:
        if name == "torch":
            raise ImportError("no torch")
        return real(name, *args)

    monkeypatch.setattr(concealment.importlib, "import_module", refuse)
    said = _refusal(capsys, _argv(setup), encoder_factory=concealment.load_encoder, replay=_replay)
    assert "vjepa-requirements.txt" in said


@pytest.mark.parametrize("missing", ["numeric_features", "training", "local_eval"])
def test_each_use_needs_its_own_consent(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str], missing: str
) -> None:
    uses = [use for use in ALL_USES if use != missing]
    clips, videos = setup["clips"], setup["videos"]
    _write_registry(
        setup["root"],
        _session("day-0", "9", [(clips[DAY_A], videos[DAY_A])], uses),
        _session("day-1", "8", [(clips[DAY_B], videos[DAY_B])], ALL_USES),
    )
    said = _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay)
    assert f"does not allow {missing}" in said


def test_a_holdout_session_is_never_trained_on(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    clips, videos = setup["clips"], setup["videos"]
    _write_registry(
        setup["root"],
        _session("day-0", "9", [(clips[DAY_A], videos[DAY_A])], ALL_USES, split="holdout"),
        _session("day-1", "8", [(clips[DAY_B], videos[DAY_B])], ALL_USES),
    )
    said = _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay)
    assert "holdout" in said


def test_one_day_alone_is_refused(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    setup["labels"].write_text(json.dumps(_line(setup["clips"][DAY_A])) + "\n", encoding="utf-8")
    said = _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()), replay=_replay)
    assert "at least two days" in said


def test_an_unknown_day_is_refused(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    said = _refusal(
        capsys,
        _argv(setup, "--days", "2026-01-01"),
        encoder_factory=_factory(FakeVJepa()),
        replay=_replay,
    )
    assert "no dev recordings on 2026-01-01" in said


def test_preflight_extracts_nothing(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    assert (
        evaluator.main([*_argv(setup), "--preflight"], encoder_factory=_no_model, replay=_replay)
        == 0
    )
    assert "2 dev recordings on 2 days" in capsys.readouterr().out
    assert not setup["features"].exists()


def test_outputs_inside_git_are_refused(
    setup: dict[str, Any], capsys: pytest.CaptureFixture[str]
) -> None:
    argv = _argv(setup)
    argv[argv.index("--features") + 1] = str(REPO / ".tmp-vjepa-direction")
    said = _refusal(capsys, argv, encoder_factory=_factory(FakeVJepa()), replay=_replay)
    assert "inside the git checkout" in said


def test_an_unusable_vector_is_a_question_and_is_not_cached(setup: dict[str, Any]) -> None:
    clip_c = f"{DAY_C}.10-00-00"
    video_c = _video(setup["footage"] / f"{clip_c}.mp4", shade=5, dark=5)
    with setup["labels"].open("a", encoding="utf-8") as labels:
        labels.write(json.dumps(_line(clip_c)) + "\n")
    recordings = [
        (setup["clips"][DAY_A], setup["videos"][DAY_A]),
        (setup["clips"][DAY_B], setup["videos"][DAY_B]),
        (clip_c, video_c),
    ]
    _write_registry(
        setup["root"],
        *(
            _session(f"day-{i}", str(9 - i), [(clip, video)], ALL_USES)
            for i, (clip, video) in enumerate(recordings)
        ),
    )
    # The clips' darkest frames, measured: put-backs 0.071, 0.075 and 0.033 on days A, B
    # and C (day C's is dark 5), takes 0.23 and up. 0.05 sits 4-5 gray levels of the
    # letterboxed mean (8-10 of the picture) from both, where a codec moves flat values 2-3.
    fake = FakeVJepa(nan_below=0.05)
    replay = Recording()
    assert evaluator.main(_argv(setup), encoder_factory=_factory(fake), replay=replay) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "right: 5 of 6" in receipt and "asked: 1 of 6" in receipt
    assert "questions for a person in all, on any event or none: 1" in receipt
    # Each clip is read once: the score pass answers the unreadable one from the capture.
    assert fake.calls == 6
    # The same two clips of each recording in both passes; only day C's put-back has
    # no cache file, and its failure is remembered beside the cache.
    assert all(len(sent) == 4 for sent in replay.sent.values())
    clips = {clip: sorted(set(sent)) for clip, sent in replay.sent.items()}
    assert all(len(sent) == 2 for sent in clips.values())
    folder = setup["features"]
    failed = {path.name for path in folder.glob("*.unreadable.json")}
    cached = {path.name for path in folder.iterdir()} - failed
    named = {
        clip: [evaluator.feature_name(clip, start, exit) for start, exit in sent]
        for clip, sent in clips.items()
    }
    take_c, putback_c = named[clip_c]
    assert take_c in cached and putback_c not in cached
    assert cached == {name for names in named.values() for name in names} - {putback_c}
    assert failed == {evaluator.unreadable_path(folder, putback_c).name}
    # So a rescore needs no model, even for the clip V-JEPA could not read.
    assert evaluator.main(_argv(setup), encoder_factory=_no_model, replay=_replay) == 0
    again = setup["output"].read_text(encoding="utf-8")
    assert "right: 5 of 6" in again and "asked: 1 of 6" in again
