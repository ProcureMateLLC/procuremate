"""The V-JEPA concealment evaluator: consent per use, the session split, the cache, the receipt."""

from __future__ import annotations

import base64
import json
from collections.abc import Callable, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import cv2
import numpy as np
import pytest

from scripts import dataset_registry as registry
from scripts import evaluate_vjepa_concealment as evaluator
from scripts.concealment import parse_labels, population_sha256

REPO = Path(__file__).resolve().parents[2]
TRAIN_CLIP = "2026-10-20.10-00-00.conceal"
TEST_CLIP = "2026-10-21.10-00-00.conceal"
OTHER_TEST_CLIP = "2026-10-21.11-00-00.conceal"
ALL_USES = ["local_eval", "numeric_features", "training"]
CLASSIFIER = (
    "Classifier: trained on the training sessions' reader windows (in every mode); a "
    "probability of 0.65 or more is possible concealment, below 0.35 no concealment, in "
    "between cannot tell; L2 0.1, 2000 steps; each frame letterboxed to 256 x 256. One test "
    "session shows whether V-JEPA has a signal, not a production accuracy."
)


def _video(path: Path, shade: int, seconds: float = 40.0, fps: int = 10) -> Path:
    """Bright while the bag take is staged (2.5 to 14.5 s), dark otherwise. ``shade``
    makes each recording's bytes, and so its registered hash, its own."""
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), fps, (64, 36))
    try:
        for index in range(int(seconds * fps)):
            bright = 2.5 <= index / fps <= 14.5
            value = (220 if bright else 30) + shade
            writer.write(np.full((36, 64, 3), value, dtype=np.uint8))
    finally:
        writer.release()
    return path


def _line(clip: str, session: str, **overrides: Any) -> dict[str, Any]:
    line: dict[str, Any] = {
        "clip": clip,
        "placement": "wide",
        "session": session,
        "watched_area": [0.25, 0.25, 0.5, 0.5],
        "view": None,
        "duration_s": 39.0,
        "face_visible": False,
        "actions": [
            {"code": "C1", "start_s": 5.0, "end_s": 10.0},
            {"code": "K5", "start_s": 22.0, "end_s": 27.0},
        ],
    }
    line.update(overrides)
    return line


def _session(
    name: str,
    digit: str,
    sources: list[tuple[str, Path]],
    uses: list[str],
    *,
    split: str = "dev",
    source_split: str = "dev",
) -> dict[str, Any]:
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
                    "split": source_split,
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


def _seal(name: str) -> list[dict[str, Any]]:
    """The two lines that seal a session: its validated labels, then the seal on them."""
    labels = {"path": f"labels/{name}.jsonl", "sha256": "1" * 64}
    bound = {"record": "labels", "session": name, "bound_at": "2026-10-21T12:00:00Z"}
    return [
        {**bound, "labels_sha256": labels["sha256"]},
        {
            "record": "sealed",
            "session": name,
            "sealed_at": "2026-10-21T12:00:00Z",
            "labels": labels,
            "truth": {"path": f"truth/{name}.json", "sha256": "2" * 64},
            "room_catalog": {"path": f"catalogs/{name}.json", "sha256": "3" * 64},
            "room_catalog_contents_sha256": "4" * 64,
        },
    ]


def _write_registry(root: Path, *sessions: dict[str, Any]) -> Path:
    path = root / "registry.jsonl"
    path.write_text("".join(json.dumps(session) + "\n" for session in sessions), encoding="utf-8")
    return path


class FakeVJepa:
    """Stands in for V-JEPA: the frames' mean brightness, so the staged take stands out.
    After ``broken_after`` calls it answers NaN, as a failing GPU can."""

    def __init__(self, broken_after: int | None = None) -> None:
        self.calls = 0
        self.broken_after = broken_after

    def __call__(self, frames: Sequence[np.ndarray]) -> np.ndarray:
        assert len(frames) == 16 and frames[0].shape == (256, 256, 3)
        self.calls += 1
        if self.broken_after is not None and self.calls > self.broken_after:
            return np.array([float("nan"), 1.0])
        return np.array([float(np.mean(frames)) / 255.0, 1.0])


def _factory(fake: FakeVJepa) -> Callable[[], evaluator.LoadedEncoder]:
    return lambda: evaluator.LoadedEncoder(fake, "fake")


def _no_model() -> evaluator.LoadedEncoder:
    raise AssertionError("the model was loaded, but every feature was cached")


@pytest.fixture
def setup(tmp_path: Path) -> dict[str, Path]:
    footage = tmp_path / "footage"
    footage.mkdir()
    train = _video(footage / f"{TRAIN_CLIP}.mp4", shade=0)
    test = _video(footage / f"{TEST_CLIP}.mp4", shade=2)
    labels = tmp_path / "labels.jsonl"
    labels.write_text(
        json.dumps(_line(TRAIN_CLIP, "conceal-a"))
        + "\n"
        + json.dumps(_line(TEST_CLIP, "conceal-b"))
        + "\n",
        encoding="utf-8",
    )
    registry_path = _write_registry(
        tmp_path,
        _session("conceal-a", "9", [(TRAIN_CLIP, train)], ALL_USES),
        _session("conceal-b", "8", [(TEST_CLIP, test)], ALL_USES),
    )
    return {
        "root": tmp_path,
        "footage": footage,
        "train": train,
        "test": test,
        "labels": labels,
        "registry": registry_path,
        "features": tmp_path / "features",
        "output": tmp_path / "receipt.txt",
        "summary": tmp_path / "summary.json",
    }


def _argv(paths: dict[str, Path], mode: str = "reader") -> list[str]:
    return [
        "--labels",
        str(paths["labels"]),
        "--footage",
        str(paths["footage"]),
        "--features",
        str(paths["features"]),
        "--registry",
        str(paths["registry"]),
        "--train-sessions",
        "conceal-a",
        "--test-sessions",
        "conceal-b",
        "--mode",
        mode,
        "--output",
        str(paths["output"]),
        "--summary-json",
        str(paths["summary"]),
    ]


def _scored(receipt: str) -> list[str]:
    starts = ("Possible concealment detected", "On a concealment", "False alerts")
    return [line for line in receipt.splitlines() if line.startswith(starts)]


def _refusal(capsys: pytest.CaptureFixture[str], argv: list[str], **kwargs: Any) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        evaluator.main(argv, **kwargs)
    assert stopped.value.code == 2
    return " ".join(capsys.readouterr().err.split())


def test_letterbox_gives_v_jepa_the_whole_frame_on_a_black_square() -> None:
    frame = np.full((432, 768, 3), 120, dtype=np.uint8)
    # The outermost columns: what the processor's own centre crop would cut away.
    frame[:, :3] = 255
    frame[:, -3:] = 255
    boxed = evaluator.letterbox(frame)
    assert boxed.shape == (256, 256, 3) and boxed.dtype == np.uint8
    top, bottom = 56, 200  # 432 x 768 scales to 144 x 256, centred
    assert (boxed[:top] == 0).all() and (boxed[bottom:] == 0).all()
    assert (boxed[top:bottom, 0] == 255).all() and (boxed[top:bottom, -1] == 255).all()
    assert (boxed[top:bottom, 1:-1] == 120).all()


def test_letterbox_pads_a_portrait_frame_left_and_right() -> None:
    boxed = evaluator.letterbox(np.full((768, 432, 3), 200, dtype=np.uint8))
    assert boxed.shape == (256, 256, 3)
    assert (boxed[:, :56] == 0).all() and (boxed[:, 200:] == 0).all()
    assert (boxed[:, 56:200] == 200).all()


def test_trained_on_one_session_it_scores_another_with_gemini_s_scorer(
    setup: dict[str, Path],
) -> None:
    fake = FakeVJepa()
    assert evaluator.main(_argv(setup), encoder_factory=_factory(fake)) == 0
    assert fake.calls == 4
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "Possible concealment detected: 1 of 1 (100%); destination right on 1 of 1." in receipt
    assert "False alerts on ordinary activity: 0 of 1 (0%)" in receipt
    assert "trained on session conceal-a: 1 concealment and 1 ordinary windows" in receipt
    assert "Cost $0.00." in receipt
    assert "window was read with V-JEPA and its trained classifier." in receipt
    assert CLASSIFIER in receipt.splitlines()
    summary_text = setup["summary"].read_text(encoding="utf-8")
    record = json.loads(summary_text)
    assert (record["reader"], record["detected"], record["false_alerts"]) == (
        "vjepa:vjepa2-vitl-fpc64-256",
        1,
        0,
    )
    assert record["cost_per_read_usd"] == "0.0000"
    # The test recordings scored, as Gemini's summary fingerprints its own.
    scored = (registry.file_sha256(setup["test"]), parse_labels(_line(TEST_CLIP, "conceal-b")))
    assert record["population_sha256"] == population_sha256([scored])
    assert TEST_CLIP not in summary_text


def test_clips_limit_the_test_recordings_to_the_ones_gemini_read(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    other = _video(setup["footage"] / f"{OTHER_TEST_CLIP}.mp4", shade=4)
    with setup["labels"].open("a", encoding="utf-8") as labels:
        labels.write(json.dumps(_line(OTHER_TEST_CLIP, "conceal-b")) + "\n")
    _write_registry(
        setup["root"],
        _session("conceal-a", "9", [(TRAIN_CLIP, setup["train"])], ALL_USES),
        _session(
            "conceal-b", "8", [(TEST_CLIP, setup["test"]), (OTHER_TEST_CLIP, other)], ALL_USES
        ),
    )
    fake = FakeVJepa()
    argv = [*_argv(setup), "--clips", TEST_CLIP]
    assert evaluator.main(argv, encoder_factory=_factory(fake)) == 0
    assert fake.calls == 4  # two training windows and the one test recording's two
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "Possible concealment detected: 1 of 1" in receipt
    assert OTHER_TEST_CLIP not in receipt
    record = json.loads(setup["summary"].read_text(encoding="utf-8"))
    scored = (registry.file_sha256(setup["test"]), parse_labels(_line(TEST_CLIP, "conceal-b")))
    assert record["population_sha256"] == population_sha256([scored])

    for clip in ("2026-10-22.10-00-00.unknown", TRAIN_CLIP):
        said = _refusal(
            capsys, [*_argv(setup), "--clips", clip], encoder_factory=_factory(FakeVJepa())
        )
        assert f"--clips {clip}: not a labelled recording of the test sessions" in said


def test_cached_features_need_no_model_and_changed_frames_are_extracted_again(
    setup: dict[str, Path],
) -> None:
    assert evaluator.main(_argv(setup), encoder_factory=_factory(FakeVJepa())) == 0
    first = _scored(setup["output"].read_text(encoding="utf-8"))
    assert evaluator.main(_argv(setup), encoder_factory=_no_model) == 0
    rescored = setup["output"].read_text(encoding="utf-8")
    assert _scored(rescored) == first
    assert "2 windows read on this computer, 0 extracted in this run and the rest" in rescored
    lines = setup["labels"].read_text(encoding="utf-8").splitlines()
    lines[1] = json.dumps(_line(TEST_CLIP, "conceal-b", view=[0.0, 0.0, 0.5, 1.0]))
    setup["labels"].write_text("\n".join(lines) + "\n", encoding="utf-8")
    fake = FakeVJepa()
    assert evaluator.main(_argv(setup), encoder_factory=_factory(fake)) == 0
    assert fake.calls == 2  # only the test windows, whose frames the new view changed


def test_the_receipt_counts_and_times_only_the_test_windows(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [0.0]
    monkeypatch.setattr(evaluator, "time", SimpleNamespace(perf_counter=lambda: clock[0]))
    fake = FakeVJepa()

    def timed(frames: Sequence[np.ndarray]) -> np.ndarray:
        clock[0] += 10.0 if fake.calls < 2 else 1.0  # the training windows are the slow ones
        return fake(frames)

    loaded = evaluator.LoadedEncoder(timed, "fake")
    assert evaluator.main(_argv(setup), encoder_factory=lambda: loaded) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "2 windows read on this computer, 2 extracted in this run on fake" in receipt
    assert "median 1.00 s of V-JEPA time per window" in receipt
    assert json.loads(setup["summary"].read_text(encoding="utf-8"))["median_latency_s"] == 1.0


@pytest.mark.parametrize("missing", ["torch", "transformers", "torchvision", "PIL"])
def test_missing_packages_are_named_when_a_feature_must_be_extracted(
    setup: dict[str, Path],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    missing: str,
) -> None:
    def import_module(name: str) -> object:
        if name == missing:
            raise ImportError(f"No module named {name!r}")
        return SimpleNamespace()

    monkeypatch.setattr(evaluator, "importlib", SimpleNamespace(import_module=import_module))
    said = _refusal(capsys, _argv(setup), encoder_factory=evaluator.load_encoder)
    assert "torch, transformers, torchvision and pillow" in said
    assert "scripts/vjepa-requirements.txt" in said


@pytest.mark.parametrize(
    ("train_uses", "test_uses", "refusal"),
    [
        (
            ["local_eval", "numeric_features"],
            ALL_USES,
            "conceal-a's consent does not allow training",
        ),
        (
            ALL_USES,
            ["numeric_features", "training"],
            "conceal-b's consent does not allow local_eval",
        ),
        (
            ["local_eval", "training"],
            ALL_USES,
            "conceal-a's consent does not allow numeric_features",
        ),
    ],
)
def test_each_use_needs_its_own_consent(
    setup: dict[str, Path],
    capsys: pytest.CaptureFixture[str],
    train_uses: list[str],
    test_uses: list[str],
    refusal: str,
) -> None:
    _write_registry(
        setup["root"],
        _session("conceal-a", "9", [(TRAIN_CLIP, setup["train"])], train_uses),
        _session("conceal-b", "8", [(TEST_CLIP, setup["test"])], test_uses),
    )
    assert refusal in _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()))


def test_a_label_session_the_registry_disagrees_with_is_refused(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    _write_registry(
        setup["root"],
        _session(
            "conceal-a", "9", [(TRAIN_CLIP, setup["train"]), (TEST_CLIP, setup["test"])], ALL_USES
        ),
    )
    said = _refusal(capsys, _argv(setup), encoder_factory=_factory(FakeVJepa()))
    assert f"{TEST_CLIP}: labelled as session conceal-b but registered under conceal-a" in said


@pytest.mark.parametrize(
    ("split", "source_split", "sealed", "refusal"),
    [
        ("holdout", "holdout", False, "session conceal-a is a holdout session: never trained on"),
        ("holdout", "holdout", True, "session conceal-a is a sealed holdout: never trained on"),
        (
            "dev",
            "regression-exposed",
            False,
            "recordings of session conceal-a listed as already viewed are regression-exposed: "
            "never trained on",
        ),
    ],
)
def test_a_holdout_or_already_viewed_recording_is_never_trained_on(
    setup: dict[str, Path],
    capsys: pytest.CaptureFixture[str],
    split: str,
    source_split: str,
    sealed: bool,
    refusal: str,
) -> None:
    trained = _session(
        "conceal-a",
        "9",
        [(TRAIN_CLIP, setup["train"])],
        ALL_USES,
        split=split,
        source_split=source_split,
    )
    _write_registry(
        setup["root"],
        trained,
        *(_seal("conceal-a") if sealed else []),
        _session("conceal-b", "8", [(TEST_CLIP, setup["test"])], ALL_USES),
    )
    fake = FakeVJepa()
    assert refusal in _refusal(capsys, _argv(setup), encoder_factory=_factory(fake))
    assert fake.calls == 0


def test_a_session_is_never_scored_by_a_classifier_trained_on_it(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    argv = _argv(setup)
    argv[argv.index("--test-sessions") + 1] = "conceal-a"
    said = _refusal(capsys, argv, encoder_factory=_factory(FakeVJepa()))
    assert "session conceal-a is in training and test" in said


def test_preflight_counts_windows_and_extracts_nothing(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    assert evaluator.main([*_argv(setup), "--preflight"], encoder_factory=_no_model) == 0
    assert "2 training windows and 2 test windows" in capsys.readouterr().out
    assert not setup["features"].exists()


def test_an_unusable_feature_vector_is_a_failed_read_and_is_not_cached(
    setup: dict[str, Path],
) -> None:
    broken = FakeVJepa(broken_after=2)  # both training windows read, then NaN
    assert evaluator.main(_argv(setup), encoder_factory=_factory(broken)) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "Possible concealment detected: 0 of 1" in receipt
    assert "read failed 1." in receipt
    fixed = FakeVJepa()
    assert evaluator.main(_argv(setup), encoder_factory=_factory(fixed)) == 0
    assert fixed.calls == 2


def test_private_outputs_are_refused_inside_a_git_checkout(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    argv = _argv(setup)
    argv[argv.index("--features") + 1] = str(REPO / ".tmp-vjepa-features")
    said = _refusal(capsys, argv, encoder_factory=_factory(FakeVJepa()))
    assert "inside the git checkout" in said


def test_system_mode_scores_only_the_windows_the_trigger_opened(
    setup: dict[str, Path],
) -> None:
    fake = FakeVJepa()
    assert evaluator.main(_argv(setup, mode="system"), encoder_factory=_factory(fake)) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "mode system" in receipt and "no reach from the trigger 1" in receipt
    assert "reported was read with V-JEPA and its trained classifier" in receipt
    assert CLASSIFIER in receipt.splitlines()
    assert fake.calls == 2  # training only: a blank recording opens no reach


@pytest.mark.parametrize(
    ("split", "source_split", "sealed"),
    [
        ("holdout", "holdout", False),
        ("holdout", "holdout", True),
        ("dev", "regression-exposed", False),
    ],
)
@pytest.mark.parametrize("preflight", [False, True])
def test_protected_test_sessions_are_refused_before_decoding(
    setup: dict[str, Path],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    split: str,
    source_split: str,
    sealed: bool,
    preflight: bool,
) -> None:
    _write_registry(
        setup["root"],
        _session("conceal-a", "9", [(TRAIN_CLIP, setup["train"])], ALL_USES),
        _session(
            "conceal-b",
            "8",
            [(TEST_CLIP, setup["test"])],
            ALL_USES,
            split=split,
            source_split=source_split,
        ),
        *(_seal("conceal-b") if sealed else []),
    )

    def no_decode(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("protected footage was decoded")

    monkeypatch.setattr(evaluator, "wire_frames", no_decode)
    argv = _argv(setup) + (["--preflight"] if preflight else [])
    assert "cannot authorize sealed, holdout" in _refusal(capsys, argv, encoder_factory=_no_model)
    assert not setup["features"].exists()
    assert not setup["summary"].exists()


@pytest.mark.parametrize("mode", ["reader", "system"])
@pytest.mark.parametrize("changed_input", ["crop", "timestamp"])
def test_both_cli_summaries_compare_only_for_identical_inputs(
    setup: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    changed_input: str,
) -> None:
    from scripts import compare_concealment as comparison
    from scripts import evaluate_concealment as gemini
    from tests.test_evaluate_concealment import CLEAR, CONCEALED, FakeGemini, _paid_argv

    # Synthetic video fixture, fake providers and deterministic trigger: no network/model.
    monkeypatch.setenv("GEMINI_API_KEY", "synthetic-test-key")
    monkeypatch.setattr(
        gemini.Trigger, "reaches", lambda self, video, labels: [(5.0, 10.0), (22.0, 27.0)]
    )
    _write_registry(
        setup["root"],
        _session("conceal-a", "9", [(TRAIN_CLIP, setup["train"])], ALL_USES),
        _session("conceal-b", "8", [(TEST_CLIP, setup["test"])], [*ALL_USES, "gemini_paid_upload"]),
    )
    gpaths = {
        **setup,
        "replies": setup["root"] / "gemini-replies",
        "ledger": setup["root"] / "gemini-ledger.jsonl",
        "output": setup["root"] / "gemini-receipt.txt",
    }
    gsummary = setup["root"] / "gemini-summary.json"
    provider = FakeGemini(CONCEALED, CLEAR)
    assert (
        gemini.main(
            [
                *_paid_argv(gpaths, setup["registry"]),
                "--clips",
                TEST_CLIP,
                "--mode",
                mode,
                "--summary-json",
                str(gsummary),
            ],
            post=provider,
        )
        == 0
    )
    assert provider.calls == 2
    assert evaluator.main(_argv(setup, mode), encoder_factory=_factory(FakeVJepa())) == 0
    g = comparison.load_summary(gsummary)
    v = comparison.load_summary(setup["summary"])
    assert g["population_sha256"] == v["population_sha256"]
    assert g["input_sha256"] == v["input_sha256"]
    assert comparison.tables([g, v])

    if changed_input == "crop":
        lines = setup["labels"].read_text(encoding="utf-8").splitlines()
        lines[1] = json.dumps(_line(TEST_CLIP, "conceal-b", view=[0.0, 0.0, 0.5, 1.0]))
        setup["labels"].write_text("\n".join(lines) + "\n", encoding="utf-8")
    else:
        original = evaluator.wire_frames

        def shifted(video: Path, labels: Any, windows: Any) -> Any:
            cut = original(video, labels, windows)
            if labels.clip == TEST_CLIP:
                cut[0][0]["t"] += 0.125
            return cut

        monkeypatch.setattr(evaluator, "wire_frames", shifted)
    assert evaluator.main(_argv(setup, mode), encoder_factory=_factory(FakeVJepa())) == 0
    changed = comparison.load_summary(setup["summary"])
    if changed_input == "timestamp":
        assert changed["population_sha256"] == g["population_sha256"]
        assert changed["input_sha256"] != g["input_sha256"]
    with pytest.raises(ValueError, match="different"):
        comparison.tables([g, changed])


def _wire_frames(count: int) -> list[dict[str, Any]]:
    picture = np.full((72, 128, 3), 128, dtype=np.uint8)
    ok, jpeg = cv2.imencode(".jpg", picture)
    assert ok
    encoded = base64.b64encode(jpeg.tobytes()).decode("ascii")
    return [{"t": index * 0.25, "jpeg_b64": encoded} for index in range(count)]


def test_a_named_feature_is_cached_and_reused(tmp_path: Path) -> None:
    fake = FakeVJepa()
    cache = evaluator.FeatureCache(tmp_path / "features", _factory(fake))
    frames = _wire_frames(4)
    first = cache.features_named("clip.direction.000002000.json", frames)
    again = evaluator.FeatureCache(tmp_path / "features", _no_model).features_named(
        "clip.direction.000002000.json", frames
    )
    assert fake.calls == 1 and again.tolist() == first.tolist()
    with pytest.raises(ValueError, match="file name"):
        cache.features_named("../escape.json", frames)


def test_training_refusals_take_clip_names(setup: dict[str, Path]) -> None:
    registry_ = registry.load_registry(setup["registry"])
    hashes = {TRAIN_CLIP: registry.file_sha256(setup["train"])}
    assert evaluator.training_refusals(registry_, [TRAIN_CLIP], hashes) == []
