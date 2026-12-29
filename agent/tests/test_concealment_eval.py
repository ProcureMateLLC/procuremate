"""Synthetic, offline checks for the shipped-clip concealment coverage experiment."""

from __future__ import annotations

import base64
import csv
import http.client
import importlib
import io
import json
import os
import stat
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import cv2
import numpy as np
import pytest

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.inference import pipeline as shipped_pipeline
from procuremate_agent.inference.clip import _prepare
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.reach import PoseSample, ReachConfig
from scripts import clip_contract, concealment, dataset_registry
from scripts import concealment_eval as evaluation
from scripts.evaluate_gemini_clip import ReplyBook, _trigger_fingerprint
from scripts.event_labels import ClipLabels


@pytest.mark.parametrize(
    ("area", "shape"),
    [
        ((0.3, 0.3, 0.2, 0.2), (100, 100)),
        ((0.0, 0.9, 0.2, 0.1), (53, 101)),
        ((0.999, 0.001, 0.001, 0.001), (79, 131)),
        ((0.213, 0.178, 0.119, 0.315), (191, 337)),
    ],
)
def test_crop_matches_the_shipped_pixel_rectangle(area, shape) -> None:
    height, width = shape
    yy, xx = np.indices(shape)
    image = np.stack((xx % 256, yy % 256, np.ones(shape)), axis=-1).astype(np.uint8)
    crop = evaluation.crop_box(area, frame_size=(width, height))
    prepared = _prepare(image, NormalizedBox(*area), max_edge=1000)
    left, top, cropped_width, cropped_height = (
        round(crop[0] * width),
        round(crop[1] * height),
        round(crop[2] * width),
        round(crop[3] * height),
    )
    assert prepared.shape[:2] == (cropped_height, cropped_width)
    # Away from the Helper's monitoring-box outline, coordinates retain their origin.
    if cropped_width > 10 and cropped_height > 10:
        assert prepared[1, 1, :2].tolist() == [(left + 1) % 256, (top + 1) % 256]


def test_geometry_and_timing_use_inclusive_thresholds_and_whole_concealment_box() -> None:
    assert evaluation.crop_box((0.2, 0.2, 0.2, 0.2)) == pytest.approx((0.1, 0.1, 0.4, 0.4))
    assert evaluation.time_covered(30.5, (30.0, 31.0))
    assert not evaluation.time_covered(29.9, (30.0, 31.0))
    assert not evaluation.time_covered(31.0, (30.0, 32.0))
    assert not evaluation.time_covered(1, ())
    assert evaluation.space_covered((0.4, 0.4, 0.2, 0.2), (0, 0, 0.5, 1)) == pytest.approx(0.5)
    assert evaluation.evidence_covered(31, 30.5, 35)
    assert not evaluation.evidence_covered(31.01, 30.5, 35)


def test_same_clip_must_supply_both_time_and_space_and_missed_trigger_stays_in_n() -> None:
    trial = evaluation.Trial("private.001", 1, "P7-C1", 30, 35, 34, (0.8, 0.8, 0.1, 0.1))
    time_only = evaluation.CapturedClip((30, 35), (33.5, 34, 34.5), (30, 35), (0, 0, 0.5, 0.5))
    space_only = evaluation.CapturedClip((30, 35), (30, 31), (30, 31), (0, 0, 1, 1))
    result = evaluation.score_trial(trial, evaluation.Replay((time_only, space_only), ((30, 35),)))
    assert result["reach_found"] and result["time_covered"] and result["space_covered"]
    assert not result["both"]
    missed = evaluation.score_trial(trial, evaluation.Replay((), ()))
    no_clip = evaluation.score_trial(trial, evaluation.Replay((), ((31, 31),)))
    assert not missed["reach_found"]
    assert no_clip["reach_found"] and not no_clip["both"]
    report = evaluation.summarize([result, missed, no_clip])
    assert report["positive"]["both"]["n"] == 3
    assert report["positive"]["both"]["k"] == 0
    assert report["positive"]["reach_found"]["k"] == 2


def test_controls_and_negatives_are_never_positive_coverage() -> None:
    trials = [
        evaluation.Trial("private.001", 1, code, 1, 5, 4, (0, 0, 1, 1))
        for code in ("P7-C1", "P7-C4", "P7-C5", "P7-C6", "P7-C7")
    ]
    replay = evaluation.Replay(
        (evaluation.CapturedClip((1, 5), (3.5, 4, 4.5), (1, 4), (0, 0, 1, 1)),), ((1, 5),)
    )
    report = evaluation.summarize([evaluation.score_trial(trial, replay) for trial in trials])
    assert report["positive"]["both"]["n"] == 1
    assert report["negative_controls"]["P7-C6"]["reaches_triggered"] == 1
    assert report["negative_controls"]["P7-C7"]["reaches_triggered"] == 1
    assert not report["complete_protocol"]
    assert report["gate_passed"] is None


def test_seeded_plan_is_new_namespace_category_pure_and_two_to_four_minutes() -> None:
    first = evaluation.build_plan("synthetic-session", 17)
    assert first == evaluation.build_plan("synthetic-session", 17)
    assert first != evaluation.build_plan("synthetic-session", 18)
    assert first["protocol"] == "concealment-p7"
    totals: dict[str, int] = {}
    for block in first["blocks"]:
        assert 120 <= block["length_s"] <= 240
        codes = {trial["code"] for trial in block["trials"]}
        assert len(codes) == 1
        code = codes.pop()
        totals[code] = totals.get(code, 0) + len(block["trials"])
        assert [trial["offset_s"] for trial in block["trials"]] == [
            15 + 45 * i for i in range(len(block["trials"]))
        ]
    assert totals == {
        "P7-C1": 8,
        "P7-C2": 8,
        "P7-C3": 6,
        "P7-C4": 6,
        "P7-C5": 4,
        "P7-C6": 6,
        "P7-C7": 4,
    }
    assert evaluation.CONCEALMENT_TRIALS["P7-C1"]["container"] == "pocket"
    assert evaluation.CONCEALMENT_TRIALS["P7-C2"]["container"] == "bag"


def test_codes_never_equal_another_protocols_codes() -> None:
    codes = set(evaluation.CONCEALMENT_TRIALS)
    assert all(code.startswith("P7-") for code in codes)
    # #995's reader evaluation means bag by C1 and pocket by C2.
    assert codes.isdisjoint(concealment.BEHAVIOURS)
    assert codes.isdisjoint(dataset_registry.TRIAL_TYPES)
    plan = evaluation.build_plan("synthetic-session", 17)
    planned = {trial["code"] for block in plan["blocks"] for trial in block["trials"]}
    assert planned == codes


def test_script_is_write_once_and_refuses_git_before_creating_anything(tmp_path: Path) -> None:
    registry = tmp_path / "private" / "registry.jsonl"
    assert (
        evaluation.main(
            ["script", "--registry", str(registry), "--session", "synthetic", "--seed", "7"]
        )
        == 0
    )
    plan = registry.parent / "protocols" / "synthetic" / "concealment_plan.json"
    before = plan.read_bytes()
    assert not plan.stat().st_mode & stat.S_IWUSR
    assert not (plan.parent / "checklist.csv").stat().st_mode & stat.S_IWUSR
    with pytest.raises(SystemExit):
        evaluation.main(
            ["script", "--registry", str(registry), "--session", "synthetic", "--seed", "8"]
        )
    assert plan.read_bytes() == before
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    (checkout / ".git").write_text("gitdir: elsewhere", encoding="utf-8")
    with pytest.raises(SystemExit):
        evaluation.main(
            [
                "script",
                "--registry",
                str(checkout / "new" / "registry.jsonl"),
                "--session",
                "synthetic",
                "--seed",
                "7",
            ]
        )
    assert not (checkout / "new").exists()


def test_import_does_not_change_the_shipped_trigger_fingerprint() -> None:
    before = _trigger_fingerprint()
    importlib.reload(evaluation)
    assert _trigger_fingerprint() == before


def test_wilson_interval_has_expected_bounds() -> None:
    metric = evaluation.metric(18, 22)
    assert metric["rate"] == pytest.approx(18 / 22)
    assert metric["wilson95"] == pytest.approx([0.6148, 0.9269], abs=0.001)
    assert evaluation.metric(0, 0)["wilson95"] is None


class ScriptedArm:
    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        return [
            PoseSample(
                t=t,
                person=2,
                wrist=(0.5, 0.5) if 30 <= t <= 32 else (0.95, 0.95),
                wrist_visibility=0.95,
            )
        ]


@pytest.fixture
def deny_external(monkeypatch: pytest.MonkeyPatch) -> None:
    def forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("offline capture touched a provider, network, or reply book")

    monkeypatch.setattr(urllib.request, "urlopen", forbidden)
    monkeypatch.setattr(http.client.HTTPConnection, "connect", forbidden)
    monkeypatch.setattr(http.client.HTTPSConnection, "connect", forbidden)
    monkeypatch.setattr(clip_contract.GeminiClient, "__init__", forbidden)
    monkeypatch.setattr(ReplyBook, "take", forbidden)
    monkeypatch.setattr(ReplyBook, "add", forbidden)
    original = os.environ.__class__.__getitem__

    def lookup(self: Any, key: str) -> str:
        if "GEMINI" in key or key.endswith("API_KEY"):
            forbidden()
        return original(self, key)

    monkeypatch.setattr(os.environ.__class__, "__getitem__", lookup)


def test_real_harness_offsets_recording_clock_and_never_retains_blank_tail(
    deny_external: None,
) -> None:
    labels = ClipLabels(
        "synthetic.001", "close_shelf", "arm_or_hand_only", (0.2, 0.2, 0.6, 0.6), 35, ()
    )
    picture = np.full((120, 160, 3), 110, dtype=np.uint8)
    frames = [(round(i * 0.2, 3), picture) for i in range(175)]
    replay = evaluation.capture_frames(frames, labels, ScriptedArm(), ReachConfig())
    assert len(replay.clips) == 1
    captured = replay.clips[0]
    assert captured.reach[0] >= 30
    assert min(captured.frame_times) >= 28
    assert max(captured.frame_times) <= frames[-1][0]
    assert min(captured.evidence_times) >= 30
    assert evaluation.time_covered(34, captured.frame_times)
    assert not evaluation.time_covered(34, tuple(t - 28 for t in captured.frame_times))
    assert evaluation.score_trial(
        evaluation.Trial("synthetic.001", 1, "P7-C1", 28, 32, 34, (0.4, 0.4, 0.1, 0.1)), replay
    )["both"]


def test_capture_uses_payload_clamped_reach_and_exact_shipped_evidence_times(
    tmp_path: Path, deny_external: None
) -> None:
    contract = clip_contract.load_contract()
    recognizer = evaluation.CoverageRecognizer(
        contract,
        model=contract.model,
        book=ReplyBook(tmp_path / "never-created.json", source_sha256="0" * 64),
        client=None,
    )
    recognizer.captures = []
    recognizer.crop = (0, 0, 1, 1)
    recognizer.pipeline = SimpleNamespace(
        _reading=SimpleNamespace(entry_t=29.0, exit_t=31.0004, clip=SimpleNamespace(start_t=30.0))
    )
    encoded = base64.b64encode(encode_jpeg(np.zeros((10, 10, 3), dtype=np.uint8))).decode()
    parts = [{"t": t, "jpeg_b64": encoded} for t in (0.0, 1.0, 1.2, 2.0)]
    answer = recognizer.recognize(
        {
            "frames": parts,
            "reach": {"entry_s": 0.0, "exit_s": 1.0},
            "sampling": {"every_s": 0.25, "max_edge": 768, "jpeg_quality": 80},
        }
    )
    assert answer["movements"] == []
    captured = recognizer.captures[0]
    assert captured.reach == (30.0, 31.0)
    assert captured.trigger_reach == (29.0, 31.0004)
    assert captured.evidence_times == (30.0, 31.2)
    assert not (tmp_path / "never-created.json").exists()


@pytest.mark.parametrize(
    "error", [ValueError("a clip needs at least two frames"), RuntimeError("encoder broke")]
)
def test_shipped_encode_refusal_keeps_reach_and_unexpected_fault_stops(
    monkeypatch: pytest.MonkeyPatch, deny_external: None, error: Exception
) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise error

    monkeypatch.setattr(shipped_pipeline, "encode_clip", refuse)
    labels = ClipLabels(
        "synthetic.001", "close_shelf", "arm_or_hand_only", (0.2, 0.2, 0.6, 0.6), 35, ()
    )
    frame = np.full((120, 160, 3), 110, dtype=np.uint8)
    frames = [(round(i * 0.2, 3), frame) for i in range(175)]
    if isinstance(error, RuntimeError):
        with pytest.raises(RuntimeError, match="encoder broke"):
            evaluation.capture_frames(frames, labels, ScriptedArm(), ReachConfig())
    else:
        replay = evaluation.capture_frames(frames, labels, ScriptedArm(), ReachConfig())
        assert not replay.clips and len(replay.reaches) == 1
        result = evaluation.score_trial(
            evaluation.Trial("synthetic.001", 1, "P7-C1", 28, 32, 34, (0, 0, 1, 1)), replay
        )
        assert result["reach_found"] and not result["both"]


def test_recording_end_closes_reach_without_synthetic_evidence_frames(deny_external: None) -> None:
    labels = ClipLabels(
        "synthetic.001", "close_shelf", "arm_or_hand_only", (0.2, 0.2, 0.6, 0.6), 32, ()
    )
    frame = np.full((120, 160, 3), 110, dtype=np.uint8)
    frames = [(round(i * 0.2, 3), frame) for i in range(160)]
    replay = evaluation.capture_frames(frames, labels, ScriptedArm(), ReachConfig())
    assert replay.reaches
    assert replay.clips
    assert all(
        t <= 31.8 for clip in replay.clips for t in (*clip.frame_times, *clip.evidence_times)
    )


def test_operator_log_preserves_unclear_and_rejects_unlogged_recordings(tmp_path: Path) -> None:
    session = SessionFixture(tmp_path)
    session.log.write_text(
        session.log.read_text().replace(",done\n", ",unclear\n"), encoding="utf-8"
    )
    session.call(
        "labels-template",
        "--operator-log",
        str(session.log),
        "--setup",
        "close_shelf",
        "--zone",
        "0.2",
        "0.2",
        "0.6",
        "0.6",
        "--out",
        str(session.labels),
    )
    raw = json.loads(session.labels.read_text())
    assert raw["events"][0]["kind"] == "unclear"
    raw["events"][0]["hand_box"] = [0.4, 0.4, 0.1, 0.1]
    session.labels.write_text(json.dumps(raw), encoding="utf-8")
    session.sidecar.write_text("", encoding="utf-8")
    with pytest.raises(SystemExit):
        session.validate()


class SessionFixture:
    def __init__(
        self, root: Path, *, consent: dict[str, Any] | None = None, split: str = "dev"
    ) -> None:
        self.registry = root / "private" / "registry.jsonl"
        self.session = "synthetic-p7"
        plan_path = evaluation.write_script(self.registry, self.session, 7)
        self.plan = json.loads(plan_path.read_text(encoding="utf-8"))
        chosen = next(
            block for block in self.plan["blocks"] if block["trials"][0]["code"] == "P7-C1"
        )
        self.clip = Path(chosen["file"]).stem
        self.footage = root / "footage"
        self.footage.mkdir()
        video = cv2.VideoWriter(
            str(self.footage / chosen["file"]), cv2.VideoWriter_fourcc(*"mp4v"), 5, (160, 120)
        )
        assert video.isOpened()
        for _ in range(225):
            video.write(np.full((120, 160, 3), 110, dtype=np.uint8))
        video.release()
        rows = evaluation.checklist_rows(self.plan)
        for row in rows:
            if row["row"] == "clap":
                row["log"] = "15" if row["file"] == chosen["file"] else "skipped"
            elif row["row"] != "end":
                row["log"] = (
                    "done"
                    if row["file"] == chosen["file"]
                    and row["row"] == str(chosen["trials"][0]["trial"])
                    else "skipped"
                )
        buffer = io.StringIO(newline="")
        writer = csv.DictWriter(buffer, fieldnames=dataset_registry.CHECKLIST_COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
        self.log = root / "operator-log.csv"
        self.log.write_text(buffer.getvalue(), encoding="utf-8")
        spec = {
            "session": self.session,
            "group": "synthetic-group",
            "split": split,
            "site": "site-a",
            "camera": "camera-a",
            "actors": ["actor-a"],
            "capture": {"path": "native_export", "timing_source": "decoded_pts"},
            "placement": {"setup": "close_shelf", "attested_by": None},
            "zone_source": "labels",
            "protocol": {
                "name": evaluation.PROTOCOL,
                "script_sha256": dataset_registry.file_sha256(plan_path),
            },
            "consent": consent
            or {
                "consent_ref": "private/actor-and-facility-consent",
                "allowed_uses": ["local_eval"],
                "people_in_frame_confirmed": True,
                "retention_until": "2099-12-31",
                "excluded_sources": [],
            },
        }
        spec_path = root / "spec.json"
        spec_path.write_text(json.dumps(spec), encoding="utf-8")
        assert (
            dataset_registry.main(
                [
                    "register",
                    "--registry",
                    str(self.registry),
                    "--spec",
                    str(spec_path),
                    "--footage",
                    str(self.footage),
                ]
            )
            == 0
        )
        self.labels = root / "labels.jsonl"
        self.sidecar = root / "concealment.jsonl"
        self.output = root / "coverage.json"

    def call(self, command: str, *extra: str) -> int:
        return evaluation.main(
            [command, "--registry", str(self.registry), "--session", self.session, *extra]
        )

    def template(self) -> None:
        assert (
            self.call(
                "labels-template",
                "--operator-log",
                str(self.log),
                "--setup",
                "close_shelf",
                "--zone",
                "0.2",
                "0.2",
                "0.6",
                "0.6",
                "--out",
                str(self.labels),
            )
            == 0
        )
        rows = [json.loads(line) for line in self.labels.read_text().splitlines()]
        rows[0]["events"][0]["hand_box"] = [0.4, 0.4, 0.1, 0.1]
        self.labels.write_text(evaluation._jsonl(rows), encoding="utf-8")
        side = json.loads((self.labels.parent / "concealment.template.jsonl").read_text())
        side["conceal_box"] = [0.4, 0.4, 0.1, 0.1]
        self.sidecar.write_text(json.dumps(side) + "\n", encoding="utf-8")

    def validate(self) -> int:
        return self.call(
            "labels-validate",
            "--operator-log",
            str(self.log),
            "--labels",
            str(self.labels),
            "--concealment",
            str(self.sidecar),
            "--footage",
            str(self.footage),
        )

    def coverage(self, *extra: str) -> int:
        return self.call(
            "coverage",
            "--labels",
            str(self.labels),
            "--concealment",
            str(self.sidecar),
            "--footage",
            str(self.footage),
            "--output",
            str(self.output),
            *extra,
        )


def test_synthetic_session_roundtrip_and_public_aggregate_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, deny_external: None
) -> None:
    session = SessionFixture(tmp_path)
    session.template()
    assert session.validate() == 0
    receipt = json.loads(session.labels.with_suffix(".concealment-validation.json").read_text())
    assert receipt["labels_sha256"] == dataset_registry.file_sha256(session.labels)
    assert receipt["concealment_sha256"] == dataset_registry.file_sha256(session.sidecar)
    assert receipt["operator_log_sha256"] == dataset_registry.file_sha256(session.log)
    monkeypatch.setattr(
        evaluation, "_sampler", lambda _labels: (ScriptedArm(), ReachConfig(), "synthetic")
    )
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    (checkout / ".git").mkdir()
    public = checkout / "fixtures" / "camera" / "receipts" / "new.json"
    assert session.coverage("--public-receipt", str(public)) == 0
    reported = json.loads(public.read_text())
    assert reported["images_uploaded"] == reported["inventory_writes"] == 0
    assert reported["positive"]["both"]["n"] == reported["positive"]["both"]["k"] == 1
    assert session.clip not in public.read_text()
    assert "trials" in json.loads(session.output.read_text())


@pytest.mark.parametrize("field", ["labels", "sidecar", "log", "source"])
def test_coverage_refuses_changed_bound_inputs_before_sampling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    session = SessionFixture(tmp_path)
    session.template()
    session.validate()
    path = {
        "labels": session.labels,
        "sidecar": session.sidecar,
        "log": session.log,
        "source": session.footage / f"{session.clip}.mp4",
    }[field]
    with path.open("ab") as stream:
        stream.write(b"\n")
    monkeypatch.setattr(
        evaluation, "_sampler", lambda _: pytest.fail("changed input reached the sampler")
    )
    with pytest.raises(SystemExit):
        session.coverage()
    assert not session.output.exists()


@pytest.mark.parametrize(
    "change",
    [
        "duplicate",
        "missing",
        "event_index",
        "trial",
        "container",
        "nan",
        "outside",
        "box",
        "missing_event",
    ],
)
def test_validation_rejects_invalid_or_omitted_trial_sidecar(tmp_path: Path, change: str) -> None:
    session = SessionFixture(tmp_path)
    session.template()
    side = json.loads(session.sidecar.read_text())
    if change == "duplicate":
        session.sidecar.write_text(json.dumps(side) + "\n" + json.dumps(side), encoding="utf-8")
    elif change == "missing":
        session.sidecar.write_text("", encoding="utf-8")
    elif change == "missing_event":
        raw = json.loads(session.labels.read_text())
        raw["events"] = []
        session.labels.write_text(json.dumps(raw), encoding="utf-8")
        session.sidecar.write_text("", encoding="utf-8")
    else:
        key, value = {
            "event_index": ("event_index", 99),
            "trial": ("trial", 999),
            "container": ("container", "bag"),
            "nan": ("conceal_s", float("nan")),
            "outside": ("conceal_s", 50),
            "box": ("conceal_box", [0.9, 0.9, 0.5, 0.5]),
        }[change]
        side[key] = value
        session.sidecar.write_text(json.dumps(side), encoding="utf-8")
    with pytest.raises(SystemExit):
        session.validate()
    assert not session.labels.with_suffix(".concealment-validation.json").exists()


@pytest.mark.parametrize(
    "case", ["holdout", "consent_ref", "people", "use", "retention", "excluded", "duplicate_source"]
)
def test_session_preflight_refuses_unapproved_or_ambiguous_footage(
    tmp_path: Path, case: str
) -> None:
    consent = {
        "consent_ref": "private/consent",
        "allowed_uses": ["local_eval"],
        "people_in_frame_confirmed": True,
        "retention_until": "2099-12-31",
        "excluded_sources": [],
    }
    if case in {"consent_ref", "people", "use", "retention"}:
        key, value = {
            "consent_ref": ("consent_ref", None),
            "people": ("people_in_frame_confirmed", False),
            "use": ("allowed_uses", ["training"]),
            "retention": ("retention_until", "2000-01-01"),
        }[case]
        consent[key] = value
    session = SessionFixture(
        tmp_path, consent=consent, split="holdout" if case == "holdout" else "dev"
    )
    if case == "excluded":
        consent["excluded_sources"] = [f"{session.clip}.mp4"]
        path = tmp_path / "consent.json"
        path.write_text(json.dumps(consent), encoding="utf-8")
        assert (
            dataset_registry.main(
                [
                    "consent",
                    "--registry",
                    str(session.registry),
                    "--session",
                    session.session,
                    "--consent",
                    str(path),
                ]
            )
            == 0
        )
    if case == "duplicate_source":
        sources = session.registry.parent / "sources" / session.session
        (sources / f"{session.clip}(1).mp4").write_bytes(b"ambiguous")
    with pytest.raises(SystemExit):
        session.template()
    assert not session.labels.exists()
