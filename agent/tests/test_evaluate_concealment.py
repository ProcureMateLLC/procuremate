"""The concealment evaluator: windows, frames, consent, paid reads, saved replies, receipt."""

from __future__ import annotations

import base64
import json
from decimal import Decimal
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from scripts import dataset_registry as registry
from scripts import evaluate_concealment as evaluator
from scripts.clip_contract import ProviderAttempt
from scripts.clip_measurement import TokenPrices
from scripts.concealment import parse_labels, population_sha256

REPO = Path(__file__).resolve().parents[2]
CLIP = "2026-10-20.10-00-00.conceal"


def _video(path: Path, seconds: float = 40.0, fps: int = 10) -> Path:
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), fps, (64, 36))
    try:
        for index in range(int(seconds * fps)):
            frame = np.full((36, 64, 3), index % 255, dtype=np.uint8)
            writer.write(frame)
    finally:
        writer.release()
    return path


def _labels_line(**overrides: Any) -> dict[str, Any]:
    line: dict[str, Any] = {
        "clip": CLIP,
        "placement": "wide",
        "session": "conceal-a",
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


def _registry(root: Path, video: Path, uses: list[str]) -> Path:
    entry = registry.SessionEntry.model_validate(
        {
            "record": "session",
            "session": "conceal-a",
            "session_sha256": "9" * 64,
            "registered_at": "2026-10-20T12:00:00Z",
            "group": "conceal-a",
            "split": "dev",
            "labels_sha256": None,
            "sources": [
                {
                    "name": video.name,
                    "clip": CLIP,
                    "sha256": registry.file_sha256(video),
                    "bytes": video.stat().st_size,
                    "split": "dev",
                }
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
    path = root / "registry.jsonl"
    path.write_text(json.dumps(entry.model_dump(mode="json")) + "\n", encoding="utf-8")
    return path


class FakeGemini:
    """Answers each request with the next reading, as the OpenAI-compatible endpoint does."""

    def __init__(self, *readings: dict[str, Any]) -> None:
        self.readings = list(readings)
        self.calls = 0

    def __call__(
        self, url: str, headers: dict[str, str], body: bytes, timeout_s: float
    ) -> tuple[int, bytes]:
        request = json.loads(body)
        assert request["response_format"]["json_schema"]["name"] == "concealment_reading"
        reading = self.readings[self.calls]
        self.calls += 1
        payload = {
            "model": "gemini-3.8-flash",
            "choices": [{"finish_reason": "stop", "message": {"content": json.dumps(reading)}}],
            "usage": {"prompt_tokens": 20_000, "completion_tokens": 60, "total_tokens": 20_060},
        }
        return 200, json.dumps(payload).encode()


CONCEALED = {
    "observation": "possible_concealment",
    "destination": "bag",
    "seconds": 6.0,
    "reason": "The product goes from the hand into the open top of a shoulder bag.",
}
CLEAR = {
    "observation": "no_concealment",
    "destination": None,
    "seconds": None,
    "reason": "A phone comes out of a pocket and goes back; no product is taken.",
}


@pytest.fixture
def setup(tmp_path: Path) -> dict[str, Path]:
    footage = tmp_path / "footage"
    footage.mkdir()
    video = _video(footage / f"{CLIP}.mp4")
    labels = tmp_path / "concealment-labels.jsonl"
    labels.write_text(json.dumps(_labels_line()) + "\n", encoding="utf-8")
    return {
        "root": tmp_path,
        "footage": footage,
        "video": video,
        "labels": labels,
        "replies": tmp_path / "replies",
        "output": tmp_path / "receipt.txt",
        "ledger": tmp_path / "ledger.jsonl",
    }


def _offline_argv(paths: dict[str, Path], mode: str = "reader") -> list[str]:
    return [
        "--labels",
        str(paths["labels"]),
        "--footage",
        str(paths["footage"]),
        "--replies",
        str(paths["replies"]),
        "--output",
        str(paths["output"]),
        "--mode",
        mode,
    ]


def _paid_argv(paths: dict[str, Path], registry_path: Path) -> list[str]:
    return [
        *_offline_argv(paths),
        "--allow-paid-missing",
        "--registry",
        str(registry_path),
        "--max-usd",
        "1",
        "--max-attempts",
        "10",
        "--ledger",
        str(paths["ledger"]),
        "--input-usd-per-million",
        "0.50",
        "--output-usd-per-million",
        "3.00",
        "--price-source",
        "test rates",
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


# --- Windows and frames ---------------------------------------------------------


def test_thin_keeps_the_first_and_last_frames_and_spreads_the_rest() -> None:
    frames = [{"t": float(i)} for i in range(40)]
    thinned = evaluator.thin(frames, 5)
    assert [f["t"] for f in thinned] == [0.0, 10.0, 20.0, 29.0, 39.0]
    assert evaluator.thin(frames[:3], 5) == frames[:3]


def test_reader_windows_cover_each_action_inside_the_recording() -> None:
    labels = parse_labels(
        _labels_line(
            actions=[
                {"code": "C1", "start_s": 1.0, "end_s": 6.0},
                {"code": "K5", "start_s": 30.0, "end_s": 37.0},
            ]
        )
    )
    windows = evaluator.reader_windows(labels)
    assert [(w.anchor_s, w.start_s, w.end_s) for w in windows] == [
        (1.0, 0.0, 10.0),
        (30.0, 28.0, 39.0),
    ]


def test_system_windows_follow_each_reach_until_well_after_it_leaves() -> None:
    windows = evaluator.system_windows([(5.0, 7.0), (35.0, 36.0)], duration_s=39.0)
    assert [(w.anchor_s, w.start_s, w.end_s) for w in windows] == [
        (5.0, 3.0, 17.0),
        (35.0, 33.0, 39.0),
    ]


def test_clip_frames_cut_every_window_in_one_pass_and_crop_to_the_view() -> None:
    frames = [(t / 2, np.full((900, 1600, 3), 128, dtype=np.uint8)) for t in range(0, 41)]
    windows = [evaluator.Window(5.0, 3.0, 8.0), evaluator.Window(6.0, 4.0, 6.0)]
    cut = evaluator.clip_frames(frames, windows, view=(0.5, 0.0, 0.5, 1.0))

    assert [f["t"] for f in cut[0]] == [0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0]
    assert [f["t"] for f in cut[1]] == [0.0, 0.5, 1.0, 1.5, 2.0]
    picture = cv2.imdecode(
        np.frombuffer(base64.b64decode(cut[0][0]["jpeg_b64"]), np.uint8), cv2.IMREAD_COLOR
    )
    assert picture is not None
    # The right half of a 1600x900 frame, its long edge brought down to 768.
    assert picture.shape[:2] == (768, 683)


# --- Runs -----------------------------------------------------------------------


def test_a_paid_reader_run_reads_saves_and_scores_then_rescores_offline(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval", "gemini_paid_upload"])
    gemini = FakeGemini(CONCEALED, CLEAR)

    assert evaluator.main(_paid_argv(setup, registry_path), post=gemini) == 0

    assert gemini.calls == 2
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "Possible concealment detected: 1 of 1 (100%)" in receipt
    assert "False alerts on ordinary activity: 0 of 1 (0%)" in receipt
    assert "Consent basis (gemini_paid_upload)" in receipt
    assert "Reads: 2" in receipt
    assert CLIP not in receipt.split("Per recording:")[0]
    assert len(list(setup["replies"].glob("*.json"))) == 2
    ledger = [json.loads(line) for line in setup["ledger"].read_text().splitlines()]
    assert [line["outcome"] for line in ledger] == ["success", "success"]

    # Offline, with no key: the saved replies are scored again and nothing is sent.
    monkeypatch.delenv("GEMINI_API_KEY")
    unused = FakeGemini()
    assert evaluator.main(_offline_argv(setup), post=unused) == 0
    assert unused.calls == 0
    assert _scored(setup["output"].read_text(encoding="utf-8")) == _scored(receipt)


def test_a_saved_reply_read_from_other_frames_is_not_reused(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval", "gemini_paid_upload"])
    assert evaluator.main(_paid_argv(setup, registry_path), post=FakeGemini(CONCEALED, CLEAR)) == 0

    # Another view cuts other frames, so the saved reads no longer describe them.
    setup["labels"].write_text(json.dumps(_labels_line(view=[0.0, 0.0, 0.5, 1.0])) + "\n")
    monkeypatch.delenv("GEMINI_API_KEY")
    message = _refusal(capsys, _offline_argv(setup), post=FakeGemini())

    assert "2 reads have no saved reply" in message


def test_a_paid_run_never_uploads_a_recording_that_shows_a_face(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    setup["labels"].write_text(json.dumps(_labels_line(face_visible=True)) + "\n")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval", "gemini_paid_upload"])
    gemini = FakeGemini(CONCEALED, CLEAR)

    message = _refusal(capsys, _paid_argv(setup, registry_path), post=gemini)

    assert "face" in message
    assert gemini.calls == 0


def test_a_paid_run_needs_consent_to_upload(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval"])
    gemini = FakeGemini(CONCEALED, CLEAR)

    message = _refusal(capsys, _paid_argv(setup, registry_path), post=gemini)

    assert "gemini_paid_upload" in message
    assert gemini.calls == 0


def test_a_paid_run_needs_a_registry_and_caps(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    message = _refusal(capsys, [*_offline_argv(setup), "--allow-paid-missing"], post=FakeGemini())
    assert "--registry" in message


def test_an_offline_run_stops_when_a_reply_is_missing(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    message = _refusal(capsys, _offline_argv(setup), post=FakeGemini())
    assert "no saved reply" in message


def test_private_outputs_are_refused_inside_a_git_checkout(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    argv = _offline_argv(setup)
    argv[argv.index("--replies") + 1] = str(REPO / "agent" / "concealment-replies")
    message = _refusal(capsys, argv, post=FakeGemini())
    assert "git checkout" in message


def test_preflight_counts_reads_and_worst_case_cost_without_sending(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    gemini = FakeGemini()
    assert evaluator.main([*_offline_argv(setup), "--preflight"], post=gemini) == 0
    printed = capsys.readouterr().out
    assert "2 reads" in printed
    assert "worst case" in printed
    assert gemini.calls == 0
    # Without token rates the reserve is the 2026 one, and the line says so.
    assert "worst case $0.35 (at 2026 rates; pass the run's token rates)" in printed
    assert "at $0.0576, the most an attempt can cost" in printed


def test_the_reserve_follows_the_token_rates_in_the_preflight_and_the_paid_ledger(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    doubled = ["--input-usd-per-million", "1.50", "--output-usd-per-million", "7.50"]
    rates = [*doubled, "--price-source", "2027 rates"]
    assert evaluator.main([*_offline_argv(setup), "--preflight", *rates], post=FakeGemini()) == 0
    printed = capsys.readouterr().out
    # 2 reads x 3 attempts x $0.1152.
    assert "worst case $0.69 if every read is sent 3 times at $0.1152" in printed
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval", "gemini_paid_upload"])
    argv = _paid_argv(setup, registry_path)
    for flag, value in zip(doubled[::2], doubled[1::2], strict=True):
        argv[argv.index(flag) + 1] = value
    assert evaluator.main(argv, post=FakeGemini(CONCEALED, CLEAR)) == 0
    ledger = [json.loads(line) for line in setup["ledger"].read_text().splitlines()]
    assert {line["reserved_usd"] for line in ledger} == {"0.115200"}


def test_system_mode_reads_only_what_the_trigger_opened(
    setup: dict[str, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    # A blank recording: the shipped palm trigger opens no reach, so nothing is read
    # and every labelled action counts as one the trigger never opened.
    assert evaluator.main(_offline_argv(setup, mode="system"), post=FakeGemini()) == 0
    receipt = setup["output"].read_text(encoding="utf-8")
    assert "mode system" in receipt
    assert "Possible concealment detected: 0 of 1" in receipt
    assert "no reach from the trigger 1" in receipt
    assert "Reads: 0" in receipt


def test_a_summary_json_carries_the_aggregate_for_the_comparison(
    setup: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    registry_path = _registry(setup["root"], setup["video"], ["local_eval", "gemini_paid_upload"])
    summary = setup["root"] / "summary.json"
    argv = [*_paid_argv(setup, registry_path), "--summary-json", str(summary)]
    assert evaluator.main(argv, post=FakeGemini(CONCEALED, CLEAR)) == 0
    record = json.loads(summary.read_text(encoding="utf-8"))
    assert record["format"] == "concealment-summary-v2"
    assert record["reader"].startswith("gemini:")
    assert (record["mode"], record["positives"], record["detected"]) == ("reader", 1, 1)
    assert (record["negatives"], record["false_alerts"], record["reads"]) == (1, 0, 2)
    assert record["cost_per_read_usd"] is not None
    # The recordings scored, by hash and labelled actions: what the comparison matches.
    scored = (registry.file_sha256(setup["video"]), parse_labels(_labels_line()))
    assert record["population_sha256"] == population_sha256([scored])
    assert CLIP not in summary.read_text(encoding="utf-8")


def test_summary_measures_has_no_latency_or_cost_when_nothing_is_answered_or_priced() -> None:
    attempt = ProviderAttempt("served-model", 200, 1.5, 1000, 200, "success")
    answered = evaluator.SavedRead("Reading", None, (attempt,))
    failed = evaluator.SavedRead(None, "http_error", (attempt,))
    prices = TokenPrices(
        input_usd_per_million=Decimal("1"), output_usd_per_million=Decimal("2"), source="test"
    )
    assert evaluator.summary_measures([failed], prices) == (None, "0.0014")
    assert evaluator.summary_measures([answered], None) == (1.5, None)
    assert evaluator.summary_measures([], prices) == (None, None)


@pytest.mark.parametrize(
    "attempts", [(), (ProviderAttempt("model", 200, 1.5, None, None, "success"),)]
)
def test_summary_keeps_missing_usage_unknown(attempts: tuple[ProviderAttempt, ...]) -> None:
    prices = TokenPrices(Decimal("1"), Decimal("2"), "test")
    answered = evaluator.SavedRead("Reading", None, attempts)
    assert evaluator.summary_measures([answered], prices)[1] is None


def test_input_fingerprint_changes_for_actual_windows_times_and_pixels() -> None:
    window = evaluator.Window(2.0, 0.0, 12.0)
    cut = [[{"t": 0.0, "jpeg_b64": "first"}, {"t": 1.0, "jpeg_b64": "second"}]]
    baseline = evaluator.input_sha256([evaluator.input_record("a" * 64, [window], cut)])
    variants = [
        ([evaluator.Window(3.0, 0.0, 12.0)], cut),
        ([window], [[{"t": 0.5, "jpeg_b64": "first"}, cut[0][1]]]),
        ([window], [[{"t": 0.0, "jpeg_b64": "changed"}, cut[0][1]]]),
    ]
    for windows, frames in variants:
        assert baseline != evaluator.input_sha256(
            [evaluator.input_record("a" * 64, windows, frames)]
        )
