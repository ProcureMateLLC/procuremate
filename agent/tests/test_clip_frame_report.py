"""PM-645 step 1: the per-frame clip report, offline, on synthetic footage only."""

from __future__ import annotations

import base64
import csv
import importlib
import io
import json
import math
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.inference import clip as shipped_clip
from procuremate_agent.inference import pipeline as shipped_pipeline
from procuremate_agent.inference.clip import ClipConfig
from procuremate_agent.inference.reach import PoseSample
from procuremate_agent.inference.rolling_buffer import BufferedFrame
from procuremate_agent.inference.trigger import HANDS
from scripts import clip_frame_report as report
from scripts.clip_contract import ROOM_CATALOG_CONTRACT, FrozenRoomCatalog, Reply, load_contract
from scripts.dataset_registry import file_sha256
from scripts.evaluate_event_detection import Footage
from scripts.evaluate_gemini_clip import (
    ActionScore,
    ContractRecognizer,
    Movement,
    Outcome,
    ReplyBook,
    _trigger_fingerprint,
    cloud_frames,
    read_frames,
)
from scripts.event_labels import ClipLabels, LabelledEvent
from scripts.exact_clip_truth import ExactAction, ExactClipTruth
from scripts.reviewer_scorecard import ReviewerOutcome
from scripts.room_catalog import FactRow, bind_gate_facts, gate_state

CONTRACT = load_contract()
ZONE = (0.2, 0.2, 0.6, 0.6)
CLIP = "2026-10-01.10-00-00"
EVERY_S = 0.2
SYRUP = "33333333-3333-4333-8333-333333333333"


def _catalog() -> FrozenRoomCatalog:
    fixture = json.loads(ROOM_CATALOG_CONTRACT.read_text(encoding="utf-8"))
    return FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])


def _facts() -> Any:
    return bind_gate_facts(
        _catalog(),
        (
            FactRow(
                inventory_item_id=SYRUP,
                canonical_item_id="44444444-4444-4444-8444-444444444444",
                canonical_unit="bottle",
                room_unit=None,
                quantity_on_hand=5,
            ),
            FactRow(
                inventory_item_id="22222222-2222-4222-8222-222222222222",
                canonical_item_id=None,
                canonical_unit=None,
                room_unit=None,
                quantity_on_hand=5,
            ),
        ),
        profile="clean",
    )


def _gate() -> Any:
    return gate_state(_catalog(), _facts())


class ScriptedArm:
    """One arm whose wrist is in the watched area during ``inside``."""

    def __init__(self, inside: tuple[float, float]) -> None:
        self._inside = inside

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        start, end = self._inside
        within = start - 1e-6 <= t <= end + 1e-6
        wrist = (0.5, 0.5) if within else (0.95, 0.95)
        return [PoseSample(t=t, person=2, wrist=wrist, wrist_visibility=0.95)]


def _labels(*events: LabelledEvent, duration: float = 14.0) -> ClipLabels:
    return ClipLabels(CLIP, "test_shelf", "arms", ZONE, duration, events)


def _take(start: float, contact: float, end: float) -> LabelledEvent:
    return LabelledEvent("take", start, contact, end, "syrup", (0.4, 0.4, 0.1, 0.1), None, None)


def _write_mp4(folder: Path, seconds: float = 14.0) -> Path:
    """A synthetic recording, as test_concealment_eval.py writes one: a textured grey frame."""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{CLIP}.mp4"
    video = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), 5, (160, 120))
    assert video.isOpened()
    yy, xx = np.indices((120, 160))
    picture = np.stack(((xx * 3) % 256, (yy * 5) % 256, np.full((120, 160), 110)), axis=-1)
    for _ in range(round(seconds * 5)):
        video.write(picture.astype(np.uint8))
    video.release()
    return path


def _truth(video: Path, labels: ClipLabels) -> ExactClipTruth:
    return ExactClipTruth.model_validate(
        {
            "clip": labels.clip,
            "source_sha256": file_sha256(video),
            "adjudicated_by": "test fixture",
            "adjudicated_at": "2026-10-01T12:00:00Z",
            "complete": True,
            "room_catalog_sha256": _catalog().sha256,
            "actions": [
                {
                    "event_index": 0,
                    "sku": "syrup-500",
                    "quantity": 1,
                    "unit": "bottle",
                    "identities": [
                        {"name": "Cough Syrup", "brand": "A & B", "variant": "", "size": ""}
                    ],
                    "catalog_target": {"inventory_item_id": SYRUP},
                }
            ],
        }
    )


class _Client:
    """A scripted reader: takes one bottle of the listed syrup at the reach's end."""

    def __init__(self, item: str = SYRUP) -> None:
        self.item = item
        self.attempts: list[Any] = []
        self.images_uploaded = 0
        self.payload: dict[str, Any] | None = None

    def complete(self, _body: dict[str, Any]) -> Reply:
        assert self.payload is not None
        movement = {
            "seconds": self.payload["reach"]["exit_s"],
            "direction": "removed",
            "product": {
                "name": "Cough Syrup",
                "brand": "A & B",
                "variant": "",
                "size": "",
                "package_type": "bottle",
                "visible_text": "A & B COUGH SYRUP",
                "identity_readable": True,
                "quantity": 1,
            },
            "selection": {"status": "matched", "inventory_item_id": self.item},
        }
        return Reply(model="gemini-3.8-flash-001", text=json.dumps({"movements": [movement]}))


class _Paid(ContractRecognizer):
    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        assert isinstance(self._client, _Client)
        self._client.payload = payload
        return super().recognize(payload)


def _save_replies(video: Path, labels: ClipLabels, folder: Path, item: str = SYRUP) -> Path:
    """A run's reply book, written the way a paid run writes one (with a scripted reader)."""
    folder.mkdir(parents=True, exist_ok=True)
    catalog = _catalog()
    book = ReplyBook(
        folder / f"{labels.clip}.every-{EVERY_S:g}s.json",
        source_sha256=file_sha256(video),
        room_catalog_sha256=catalog.sha256,
    )
    recognizer = _Paid(
        CONTRACT,
        model=CONTRACT.model,
        book=book,
        client=_Client(item),  # type: ignore[arg-type]
        room_catalog=catalog,
        trigger_fingerprint=_trigger_fingerprint(labels.zone),
    )
    read_frames(
        cloud_frames(Footage(video), EVERY_S),
        labels,
        ScriptedArm((5.0, 6.0)),
        HANDS.reach,
        every_s=EVERY_S,
        recognizer=recognizer,
    )
    assert recognizer.fresh_reads >= 1
    return folder


def _measure(tmp_path: Path, runs: dict[str, Path], footage: Path) -> report.Measured:
    labels = _labels(_take(4.8, 5.4, 6.2))
    video = footage / f"{CLIP}.mp4"
    return report.measure(
        [labels],
        {CLIP: _truth(video, labels)},
        footage=footage,
        runs=runs,
        room_catalog=_catalog(),
        gate=_gate(),
        every_s=EVERY_S,
        sampler=lambda _labels: (ScriptedArm((5.0, 6.0)), "synthetic"),
    )


@pytest.fixture
def recording(tmp_path: Path) -> tuple[Path, ClipLabels]:
    labels = _labels(_take(4.8, 5.4, 6.2))
    return _write_mp4(tmp_path / "footage"), labels


# --- Frame quality --------------------------------------------------------------


def _reference(rgb: np.ndarray) -> report.FrameQuality | None:
    """``frameQuality`` from clip-quality.ts and sharpness.ts, written as its loops."""
    height, width = rgb.shape[:2]
    core = [
        [int(rgb[y, x, 1]) - max(int(rgb[y, x, 0]), int(rgb[y, x, 2])) >= 60 for x in range(width)]
        for y in range(height)
    ]
    margin = report.OUTLINE_MARGIN_PX
    excluded = [
        [
            any(
                core[yy][xx]
                for yy in range(max(0, y - margin), min(height, y + margin + 1))
                for xx in range(max(0, x - margin), min(width, x + margin + 1))
            )
            for x in range(width)
        ]
        for y in range(height)
    ]
    luma = [
        [
            float(
                np.float32(
                    0.299 * float(rgb[y, x, 0])
                    + 0.587 * float(rgb[y, x, 1])
                    + 0.114 * float(rgb[y, x, 2])
                )
            )
            for x in range(width)
        ]
        for y in range(height)
    ]
    kept = [(y, x) for y in range(height) for x in range(width) if not excluded[y][x]]
    if not kept:
        return None
    mean = sum(luma[y][x] for y, x in kept) / len(kept)
    variance = sum((luma[y][x] - mean) ** 2 for y, x in kept) / len(kept)
    sharpness = 0.0
    if width >= 3 and height >= 3 and variance >= 1:
        total, count = 0.0, 0
        for y in range(1, height - 1):
            for x in range(1, width - 1):
                if any(
                    excluded[a][b]
                    for a, b in ((y, x), (y, x - 1), (y, x + 1), (y - 1, x), (y + 1, x))
                ):
                    continue
                value = (
                    4 * luma[y][x]
                    - luma[y][x - 1]
                    - luma[y][x + 1]
                    - luma[y - 1][x]
                    - luma[y + 1][x]
                )
                total += value * value
                count += 1
        if count:
            sharpness = total / count / variance
    return report.FrameQuality(mean, math.sqrt(variance), sharpness)


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_frame_quality_is_the_routes_measure_outline_left_out(seed: int) -> None:
    rng = np.random.default_rng(seed)
    # A textured grey picture: no pixel of its own is green enough to be taken for
    # the outline, which is then the only thing the mask leaves out.
    grey = rng.integers(20, 220, size=(40, 50, 1))
    rgb = np.clip(grey + rng.integers(-20, 21, size=(40, 50, 3)), 0, 255).astype(np.uint8)
    # The Helper's outline, as JPEG leaves it: strongly green, one pixel wide.
    rgb[10, 5:35] = (70, 205, 70)
    assert 0 < int(report.overlay_mask(rgb).sum()) < rgb.shape[0] * rgb.shape[1]
    expected = _reference(rgb)
    measured = report.frame_quality(rgb)
    assert expected is not None and measured is not None
    assert measured.luma == pytest.approx(expected.luma, rel=1e-12)
    assert measured.contrast == pytest.approx(expected.contrast, rel=1e-12)
    assert measured.sharpness == pytest.approx(expected.sharpness, rel=1e-12)


def test_the_outline_margin_is_eight_pixels_square() -> None:
    rgb = np.full((40, 40, 3), 100, dtype=np.uint8)
    rgb[20, 20] = (0, 255, 0)
    mask = report.overlay_mask(rgb)
    assert mask[12, 12] and mask[28, 28] and mask[20, 28]
    assert not mask[11, 20] and not mask[20, 29]
    assert int(mask.sum()) == 17 * 17


def test_a_frame_that_is_all_outline_is_not_measured_and_a_flat_one_scores_zero() -> None:
    assert report.frame_quality(np.full((20, 20, 3), (0, 255, 0), dtype=np.uint8)) is None
    flat = report.frame_quality(np.full((20, 20, 3), 90, dtype=np.uint8))
    assert flat is not None
    assert flat.contrast == 0 and flat.sharpness == 0
    assert flat.luma == pytest.approx(90, abs=1e-4)


def test_the_quality_sample_is_the_routes_twelve_evenly_spread_frames() -> None:
    assert report.quality_sample(5) == [0, 1, 2, 3, 4]
    assert report.quality_sample(32) == [0, 3, 6, 8, 11, 14, 17, 20, 23, 25, 28, 31]
    # Math.round rounds a half up, where Python's round() would go to the even side.
    assert report.quality_sample(6, limit=3) == [0, 3, 5]


def test_percentiles_interpolate_as_numpy_does_and_round_like_the_route() -> None:
    assert report.percentiles([], 1) is None
    assert report.percentiles([1.0, 2.0], 1) == {"p10": 1.1, "p50": 1.5, "p90": 1.9}
    assert report.percentiles([0.123456, 0.2], 4) == {"p10": 0.1311, "p50": 0.1617, "p90": 0.1923}


# --- What the recorder kept ----------------------------------------------------------


def _frame(t: float) -> BufferedFrame:
    return BufferedFrame(t, b"")


def test_the_counting_recorder_accounts_for_every_frame_of_a_long_reach() -> None:
    recorder = report.CountingRecorder(entry_t=2.0, config=ClipConfig())
    for step in range(200):  # 40 s at 5 fps: a browse far over 64 frames
        recorder.offer(_frame(round(step * 0.2, 3)))
    recorder.close(exit_t=30.0)
    recorder.finish()
    kept = len(recorder.frames())
    assert kept == ClipConfig().max_frames
    assert recorder.halved > 0 and recorder.thinned > 0
    assert recorder.trimmed > 0  # frames past the 3 s trail never count as sampled
    assert recorder.taken - recorder.trimmed - recorder.halved - recorder.thinned == kept


def test_the_counting_recorder_keeps_exactly_what_the_shipped_one_keeps() -> None:
    shipped = shipped_clip.ReachClipRecorder(entry_t=2.0, config=ClipConfig())
    counting = report.CountingRecorder(entry_t=2.0, config=ClipConfig())
    stamps = [round(step * 0.2 + (0.05 if step % 7 == 0 else 0), 3) for step in range(120)]
    for recorder in (shipped, counting):
        for stamp in stamps[:40]:
            recorder.offer(_frame(stamp))
        recorder.close(exit_t=6.0)
        for stamp in stamps[40:]:
            recorder.offer(_frame(stamp))
        recorder.finish()
    assert [f.t for f in counting.frames()] == [f.t for f in shipped.frames()]
    kept = len(counting.frames())
    assert counting.taken - counting.trimmed - counting.halved - counting.thinned == kept


# --- Replaying a recording and joining saved runs ------------------------------------


def test_import_does_not_change_the_shipped_trigger_fingerprint() -> None:
    # A process that never imports the report holds the reference fingerprint.
    untouched = subprocess.run(
        [
            sys.executable,
            "-B",
            "-c",
            "from scripts.evaluate_gemini_clip import _trigger_fingerprint as f; print(f())",
        ],
        cwd=Path(report.__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    importlib.reload(report)
    assert _trigger_fingerprint() == untouched
    # Importing swaps nothing in the shipped pipeline: only a replay does, and undoes it.
    assert shipped_pipeline.ReachClipRecorder is shipped_clip.ReachClipRecorder
    assert shipped_pipeline.encode_clip is shipped_clip.encode_clip


def test_a_replay_counts_the_clip_and_joins_each_run_by_the_clip_it_read(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, labels = recording
    paid = _save_replies(video, labels, tmp_path / "runs" / "A")
    # The same reads under another policy and trigger: a run bought at an older commit.
    older = tmp_path / "runs" / "B"
    older.mkdir()
    book = json.loads((paid / f"{CLIP}.every-0.2s.json").read_text(encoding="utf-8"))
    for read in book["reads"]:
        read["clip"]["policy_id"] = "an older policy"
        read["clip"]["trigger_fingerprint"] = "an older trigger"
    (older / f"{CLIP}.every-0.2s.json").write_text(json.dumps(book), encoding="utf-8")
    empty = tmp_path / "runs" / "C"
    empty.mkdir()
    measured = _measure(tmp_path, {"A": paid, "B": older, "C": empty}, video.parent)
    [row] = measured.rows
    assert row.runs == {
        "A": ("correct", "bytes"),
        "B": ("correct", "bytes"),
        "C": ("not_read", "missing"),
    }
    [clip] = row.clips
    assert clip.reach[0] <= 5.0 <= clip.reach[1]
    assert clip.sampled - clip.halved_away - clip.thinned_away == len(clip.kept_t)
    assert len(clip.parts) == len(clip.kept_t) and clip.budget_dropped == 0
    assert not clip.thinned
    assert clip.sent_t[0] == pytest.approx(clip.kept_t[0])
    assert measured.deterministic
    assert measured.sends == {"A": {"bytes": 1}, "B": {"bytes": 1}, "C": {"missing": 1}}
    # The swaps end with the replay.
    assert shipped_pipeline.encode_clip is shipped_clip.encode_clip
    assert shipped_pipeline.ReachClipRecorder is shipped_clip.ReachClipRecorder


def test_a_wrong_row_is_a_wrong_sku_and_frames_that_differ_are_matched_by_time(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, labels = recording
    wrong = _save_replies(
        video, labels, tmp_path / "runs" / "W", item="22222222-2222-4222-8222-222222222222"
    )
    path = wrong / f"{CLIP}.every-0.2s.json"
    book = json.loads(path.read_text(encoding="utf-8"))
    book["reads"][0]["clip"]["frames_sha256"][0] = "0" * 64  # another OpenCV build
    path.write_text(json.dumps(book), encoding="utf-8")
    with pytest.warns(UserWarning, match="frame bytes differ"):
        measured = _measure(tmp_path, {"W": wrong}, video.parent)
    [row] = measured.rows
    assert row.runs == {"W": ("wrong_sku_or_unit", "times")}


def test_an_action_without_a_clip_and_one_without_truth_are_kept_apart(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, _ = recording
    labels = _labels(_take(4.8, 5.4, 6.2), _take(10.0, 10.4, 10.8))
    truth = ExactClipTruth.model_validate(
        {
            **_truth(video, labels).model_dump(mode="json"),
            "actions": [
                {**_truth(video, labels).model_dump(mode="json")["actions"][0]},
                {
                    **_truth(video, labels).model_dump(mode="json")["actions"][0],
                    "event_index": 1,
                },
            ],
        }
    )
    measured = report.measure(
        [labels],
        {CLIP: truth},
        footage=video.parent,
        runs={"A": tmp_path / "none"},
        room_catalog=_catalog(),
        gate=_gate(),
        every_s=EVERY_S,
        sampler=lambda _labels: (ScriptedArm((5.0, 6.0)), "synthetic"),
    )
    assert [(row.event_index, row.runs["A"][0]) for row in measured.rows] == [
        (0, "not_read"),
        (1, "no_clip"),
    ]
    untold = report.measure(
        [labels],
        {},
        footage=video.parent,
        runs={"A": tmp_path / "none"},
        room_catalog=_catalog(),
        gate=_gate(),
        every_s=EVERY_S,
        sampler=lambda _labels: (ScriptedArm((5.0, 6.0)), "synthetic"),
    )
    assert untold.rows == [] and untold.unadjudicated == 2


def test_the_csv_has_a_row_per_sent_frame_and_the_receipt_only_aggregates(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, labels = recording
    paid = _save_replies(video, labels, tmp_path / "runs" / "A")
    measured = _measure(tmp_path, {"A": paid}, video.parent)
    rows = report.csv_rows(measured, ["A"])
    [clip] = measured.rows[0].clips
    assert len(rows) == len(clip.parts)
    assert [row["frame_index"] for row in rows] == list(range(len(clip.parts)))
    assert all(row["clear_product"] == "" for row in rows)
    assert sum(row["in_quality_sample"] == "yes" for row in rows) == min(12, len(rows))
    assert rows[0]["A_outcome"] == "correct" and rows[0]["A_frames_as_read"] == "bytes"
    first = report.frame_quality(report.decode_part(clip.parts[0]["jpeg_b64"]))
    assert first is not None and rows[0]["sharpness"] == round(first.sharpness, 4)
    assert set(rows[0]) <= set(report.csv_columns(["A"]))
    document = report.receipt(measured, ["A"], inputs={"recordings": 1}, every_s=EVERY_S)
    text = json.dumps(document)
    assert CLIP not in text and "Cough" not in text and "jpeg_b64" not in text
    assert document["actions"]["takes_and_putbacks"] == 1
    assert document["clips"]["frames"]["sent"] == len(clip.parts)
    assert document["runs"]["A"]["outcomes"]["correct"] == 1
    assert document["sent_frame_quality"]["frames"] == len(clip.parts)


def test_the_cli_refuses_a_csv_inside_the_checkout_before_reading_footage(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    inside = Path(report.__file__).resolve().parents[1] / "frames.csv"
    with pytest.raises(SystemExit):
        report.main(
            [
                "measure",
                "--labels",
                str(tmp_path / "missing.jsonl"),
                "--footage",
                str(tmp_path / "no-footage"),
                "--exact-truth",
                str(tmp_path / "missing.json"),
                "--room-catalog",
                str(tmp_path / "missing.json"),
                "--gate-facts",
                str(tmp_path / "missing.json"),
                "--clips",
                CLIP,
                "--run",
                f"A={tmp_path}",
                "--csv",
                str(inside),
            ]
        )
    assert "inside the git checkout" in capsys.readouterr().err
    assert not inside.exists()


def test_the_cli_writes_the_private_csv_frames_and_a_new_public_receipt(
    tmp_path: Path, recording: tuple[Path, ClipLabels], monkeypatch: pytest.MonkeyPatch
) -> None:
    video, labels = recording
    paid = _save_replies(video, labels, tmp_path / "runs" / "A")
    labels_path = tmp_path / "labels.jsonl"
    labels_path.write_text("{}\n", encoding="utf-8")
    truth = _truth(video, labels)
    monkeypatch.setattr(report, "load_labels", lambda _path: [labels])
    monkeypatch.setattr(report, "load_exact_truth", lambda *_args: {CLIP: truth})
    monkeypatch.setattr(report, "load_room_catalog", lambda _path: _catalog())
    monkeypatch.setattr(report, "load_gate_facts", lambda _path, _catalog: _facts())
    monkeypatch.setattr(report, "_sampler", lambda _labels: (ScriptedArm((5.0, 6.0)), "s"))
    checkout = tmp_path / "checkout"
    (checkout / ".git").mkdir(parents=True)
    receipts = checkout / "fixtures" / "camera" / "receipts"
    receipts.mkdir(parents=True)
    out = tmp_path / "private"
    argv = [
        "measure",
        "--labels",
        str(labels_path),
        "--footage",
        str(video.parent),
        "--exact-truth",
        str(labels_path),
        "--room-catalog",
        str(labels_path),
        "--gate-facts",
        str(labels_path),
        "--clips",
        CLIP,
        "--run",
        f"A={paid}",
        "--csv",
        str(out / "frames.csv"),
        "--frames-dir",
        str(out / "frames"),
        "--public-receipt",
        str(receipts / "synthetic.json"),
    ]
    original = report.measure

    def scripted(*args: Any, **kwargs: Any) -> report.Measured:
        return original(*args, **kwargs, sampler=lambda _labels: (ScriptedArm((5.0, 6.0)), "s"))

    monkeypatch.setattr(report, "measure", scripted)
    assert report.main(argv) == 0
    rows = list(csv.DictReader((out / "frames.csv").open(encoding="utf-8", newline="")))
    assert rows and all(row["clear_product"] == "" for row in rows)
    for row in rows:
        jpeg = (out / "frames" / row["frame_file"]).read_bytes()
        assert jpeg.startswith(b"\xff\xd8")
    document = json.loads((receipts / "synthetic.json").read_text(encoding="utf-8"))
    assert document["schema"] == report.SCHEMA
    # Write-once: a second run refuses every output before it decodes anything.
    with pytest.raises(SystemExit):
        report.main(argv)


# --- Summarizing a filled CSV ----------------------------------------------------------


def test_fisher_exact_and_auc_match_known_values() -> None:
    assert report.fisher_exact(3, 1, 1, 3) == pytest.approx(0.4857142857)
    assert report.fisher_exact(8, 2, 1, 5) == pytest.approx(0.0349650350)
    assert report.fisher_exact(1, 0, 0, 1) == pytest.approx(1.0)
    assert report.auc([2.0, 3.0], [1.0]) == 1.0
    assert report.auc([1.0], [1.0, 2.0]) == 0.25
    assert report.auc([], [1.0]) is None


def _filled(actions: list[tuple[str, list[tuple[str, float]]]]) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for index, (outcome, frames) in enumerate(actions):
        for frame_index, (clear, sharpness) in enumerate(frames):
            rows.append(
                {
                    "clip": "c",
                    "event_index": str(index),
                    "frame_index": str(frame_index),
                    "sharpness": str(sharpness),
                    "R3_outcome": outcome,
                    "R3_frames_as_read": "bytes",
                    "clear_product": clear,
                }
            )
    return rows


def test_summarize_reports_clear_frames_accuracy_and_the_sharpness_proxy() -> None:
    rows = _filled(
        [
            ("correct", [("yes", 0.9), ("no", 0.01)]),
            ("correct", [("Y", 0.5)]),
            ("wrong_sku_or_unit", [("no", 0.015), ("no", 0.3)]),
            ("question", [("", 0.4)]),
            ("not_read", [("yes", 0.8)]),
        ]
    )
    summary = report.summarize(rows)
    assert summary["actions"] == 5
    assert summary["actions_judged"] == 4
    assert summary["actions_with_a_clear_frame"] == 3
    assert summary["clear_frame_rate"] == 0.75
    assert summary["frames_unjudged"] == 1
    run = summary["runs"]["R3"]
    assert run["with_a_clear_frame"] == {"correct": 2, "read": 2}
    assert run["without"] == {"correct": 0, "read": 1}
    assert run["verdict"].startswith("inconclusive: a group has fewer than 5")
    proxy = summary["sharpness_proxy"]
    assert proxy["frames"] == 6
    assert proxy["auc"] == 1.0  # every clear frame scored above every unclear one
    assert proxy[f"agrees_at_{report.BLURRY_SHARPNESS}"] == 5
    text = report._summary_text(summary)
    assert "R3: correct with a clear frame 2/2, without 0/1" in text


def test_summarize_refuses_a_clear_value_it_cannot_read(tmp_path: Path) -> None:
    rows = _filled([("correct", [("maybe", 0.9)])])
    with pytest.raises(ValueError, match="clear_product is yes or no"):
        report.summarize(rows)
    path = tmp_path / "filled.csv"
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=list(_filled([("correct", [("yes", 0.9)])])[0]))
    writer.writeheader()
    writer.writerows(_filled([("correct", [("yes", 0.9)]), ("question", [("no", 0.01)])]))
    path.write_text(stream.getvalue(), encoding="utf-8")
    assert report.main(["summarize", "--csv", str(path)]) == 0


def test_the_sent_frames_decode_as_the_shipped_encoder_wrote_them() -> None:
    picture = np.zeros((48, 64, 3), dtype=np.uint8)
    picture[:, :, 2] = 200  # BGR red
    encoded = base64.b64encode(encode_jpeg(picture, quality=90)).decode("ascii")
    rgb = report.decode_part(encoded)
    assert rgb.shape == (48, 64, 3)
    assert rgb[24, 32, 0] > 150 and rgb[24, 32, 2] < 50  # red stays red after the swap


@pytest.mark.parametrize(
    ("bucket", "expected"),
    [
        ("one_tap_correct", "correct"),
        ("count_asked", "correct"),
        ("one_tap_wrong", "wrong_sku_or_unit"),
        ("count_asked_wrong", "wrong_sku_or_unit"),
        ("silent_miss", "empty"),
        ("needs_a_pick", "question"),
        ("duplicate", "question"),
        # No verdict on the card: its own outcome, never a question.
        ("gate_unknown", "unjudged"),
        ("one_tap_unverified", "unjudged"),
        ("count_asked_unverified", "unjudged"),
        ("held", "unjudged"),
    ],
)
def test_each_reviewer_bucket_maps_to_one_outcome(bucket: str, expected: str) -> None:
    action = ActionScore(_take(1.0, 1.2, 1.4), (), (), None, ReviewerOutcome(bucket))
    assert report.outcome_class(action) == expected


def test_a_held_card_is_unjudged_unless_the_truth_shows_its_reading_wrong() -> None:
    held = ReviewerOutcome("held", held=True)
    action = ActionScore(_take(1.0, 1.2, 1.4), (), (), None, held)
    assert report.outcome_class(action) == "unjudged"
    assert "unjudged" in report.OUTCOMES
    # A reading the truth shows in the wrong unit stays wrong whatever its gate.
    truth = ExactAction.model_validate(
        {
            "event_index": 0,
            "sku": "syrup-500",
            "quantity": 1,
            "unit": "bottle",
            "identities": [{"name": "Cough Syrup", "brand": "A & B", "variant": "", "size": ""}],
        }
    )
    case = Movement(1.3, "removed", 1, "Cough Syrup", "A & B", unit="case")
    change = Outcome((1.0, 1.4), "change", case)
    wrong = ActionScore(_take(1.0, 1.2, 1.4), (change,), (), truth, held)
    assert wrong.verdict == "wrong unit"
    assert report.outcome_class(wrong) == "wrong_sku_or_unit"


def test_measure_refuses_a_room_without_gate_facts_or_a_registered_session(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, labels = recording
    common: dict[str, Any] = {
        "footage": video.parent,
        "runs": {"A": tmp_path / "none"},
        "room_catalog": _catalog(),
        "every_s": EVERY_S,
        "sampler": lambda _labels: (ScriptedArm((5.0, 6.0)), "synthetic"),
    }
    truth = {CLIP: _truth(video, labels)}
    for gate in (None, gate_state(_catalog(), None)):
        with pytest.raises(ValueError, match="gate facts"):
            report.measure([labels], truth, gate=gate, **common)
    with pytest.raises(ValueError, match="registered sessions"):
        report.measure([replace(labels, session="s")], truth, gate=_gate(), **common)


def test_the_receipt_counts_unjudged_actions_in_their_own_column(
    tmp_path: Path, recording: tuple[Path, ClipLabels]
) -> None:
    video, labels = recording
    measured = _measure(tmp_path, {"A": tmp_path / "none"}, video.parent)
    document = report.receipt(measured, ["A"], inputs={}, every_s=EVERY_S)
    assert set(document["runs"]["A"]["outcomes"]) == set(report.OUTCOMES)
