"""The sealed holdout: seal, its one ledger entry, and the evaluators' guards (M11b).

Synthetic recordings and labels only: a recording is a few bytes or a tiny blank
video, every product is a stand-in, and no request ever leaves the test.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import stat
import sys
from collections.abc import Callable
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.inference.reach import ReachConfig
from scripts import dataset_registry as registry
from scripts import evaluate_event_detection as evaluation
from scripts import evaluate_gemini_clip as harness
from scripts.clip_contract import FrozenRoomCatalog, load_variant
from scripts.evaluate_gemini_clip import ClipReads, ContractRecognizer, read_frames
from scripts.event_labels import ClipLabels, parse_labels
from scripts.exact_clip_truth import parse_exact_truth
from tests.test_event_detection_evaluation import ReachingPalm, video
from tests.test_gemini_clip import THREE_REACHES, FakeProvider, ScriptedArm, _frames, _paid

SESSION = "p4-a"
ITEM = "11111111-1111-4111-8111-111111111111"
OTHER_ITEM = "22222222-2222-4222-8222-222222222222"
HAND = [0.4, 0.4, 0.1, 0.1]
ZONE = [0.2, 0.2, 0.6, 0.6]
PAID = ["local_eval", "numeric_features", "gemini_paid_upload"]


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _refused(capsys: pytest.CaptureFixture[str], call: Callable[[], Any]) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        call()
    assert stopped.value.code == 2
    return capsys.readouterr().err


def _catalog(item: str = ITEM) -> FrozenRoomCatalog:
    return FrozenRoomCatalog.model_validate(
        {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "a" * 64,
            "room_id": "44444444-4444-4444-8444-444444444444",
            "truncated": False,
            "items": [
                {
                    "inventory_item_id": item,
                    "canonical_item_id": None,
                    "display_name": "Synthetic Product 500 ml",
                    "canonical_name": "",
                    "brand": "",
                    "unit_name": "bottle",
                }
            ],
        }
    )


def _bytes(path: Path, seconds: float) -> None:
    path.write_bytes(f"synthetic recording {path.name} {seconds}".encode())


def _video(path: Path, seconds: float) -> None:
    video(path, seconds=seconds)


def _consent(uses: list[str] | None) -> dict[str, Any]:
    return {
        "consent_ref": "consent-test" if uses else None,
        "allowed_uses": uses or ["local_eval", "numeric_features"],
        "people_in_frame_confirmed": bool(uses),
        "retention_until": "2099-12-31",
        "excluded_sources": [],
    }


def _spec(split: str, uses: list[str] | None = None) -> dict[str, Any]:
    return {
        "session": SESSION,
        "group": "synthetic-holdout",
        "split": split,
        "exposed": [],
        "site": "site-a",
        "camera": "camera-b",
        "actors": ["actor-b"],
        "capture": {"path": "native_export", "timing_source": "decoded_pts"},
        "placement": {"setup": "close_shelf", "attested_by": "reviewer_a"},
        "zone_source": "drawn_by_person",
        "protocol": {"name": "holdout-p4", "script_sha256": None},
        "consent": _consent(uses),
    }


def _line(clip: str, split: str, seconds: float) -> dict[str, Any]:
    """A labels line as labels-template writes it and a labeller finishes it."""
    return {
        "clip": clip,
        "session": SESSION,
        "split": split,
        "setup": "close_cabinet_wall",
        "body_visibility": "arm_or_hand_only",
        "zone": ZONE,
        "duration_s": seconds,
        "events": [
            {
                "kind": "take",
                "start_s": 2.5,
                "contact_s": 3.0,
                "end_s": 3.5,
                "product": "",
                "hand_box": HAND,
            }
        ],
        "distractors": [],
    }


def _jsonl(lines: list[dict[str, Any]]) -> str:
    return "".join(json.dumps(line) + "\n" for line in lines)


class Held:
    """A data root with a holdout session taken through the lifecycle up to its seal:
    registered before anyone viewed it, labelled, its labels checked and bound,
    adjudicated (blind) and its room catalog frozen."""

    def __init__(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        *,
        seconds: tuple[float, ...] = (20.0, 18.0),
        record: Callable[[Path, float], None] = _bytes,
        split: str = "holdout",
        uses: list[str] | None = None,
    ) -> None:
        self.tmp = tmp_path
        self.root = tmp_path / "data-root"
        self.root.mkdir()
        self.registry = self.root / "registry.jsonl"
        self.clips = [f"{SESSION}.{at:03d}" for at in range(1, len(seconds) + 1)]
        footage = tmp_path / "exports"
        footage.mkdir()
        for clip, length in zip(self.clips, seconds, strict=True):
            record(footage / f"{clip}.mp4", length)
        spec_path = tmp_path / "spec.json"
        spec_path.write_text(json.dumps(_spec(split, uses)), encoding="utf-8")
        assert self.run("register", "--spec", str(spec_path), "--footage", str(footage)) == 0
        self.sources = self.root / "sources" / SESSION
        lengths = dict(zip(self.clips, seconds, strict=True))
        monkeypatch.setattr(registry, "decoded_duration", lambda path: lengths[path.stem])
        self.labels = self.root / "labels" / SESSION / "labels.jsonl"
        self.labels.parent.mkdir(parents=True)
        self.labels.write_text(_jsonl([_line(c, split, lengths[c]) for c in self.clips]), "utf-8")
        flags = ["--session", SESSION, "--labels", str(self.labels)]
        assert self.run("labels-validate", *flags) == 0
        self.catalog = self.root / "catalogs" / "room.json"
        self.catalog.parent.mkdir()
        self.catalog.write_text(json.dumps(_catalog().wire()), encoding="utf-8")
        self.truth = self.adjudicate("P4")

    def run(self, *argv: str) -> int:
        return registry.main([argv[0], "--registry", str(self.registry), *argv[1:]])

    def adjudicate(
        self, name: str, *clips: str, kind: str | None = "take", catalog: bool = True
    ) -> Path:
        """Truth v2 for ``clips`` (every clip by default), from a filled sheet: each event
        adjudicated ``kind`` (``None``: the sheet as made, nothing adjudicated), each take
        naming its catalog target when ``catalog``."""
        sheet = self.root / "truth" / name / "sheet.csv"
        flags = ["--labels", str(self.labels), "--out", str(sheet), "--split", "all"]
        if clips:
            flags += ["--clips", *clips]
        assert self.run("sheet", *flags) == 0
        with sheet.open(encoding="utf-8", newline="") as opened:
            rows = list(csv.DictReader(opened))
        for row in rows if kind is not None else []:
            row["kind"] = kind
            if kind == "take":
                row.update(
                    quantity="1",
                    sku="synthetic-500",
                    unit="bottle",
                    name="Synthetic Product",
                    brand="Example",
                    size="500 ml",
                    catalog_target=ITEM if catalog else "",
                )
        os.chmod(sheet, stat.S_IREAD | stat.S_IWRITE)
        text = io.StringIO()
        writer = csv.DictWriter(text, fieldnames=registry.SHEET_COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
        sheet.write_text(text.getvalue(), encoding="utf-8")
        flags = ["--labels", str(self.labels), "--sheet", str(sheet), "--adjudicator", "reviewer_b"]
        flags += ["--blind-to-model-outputs", "yes", "--watched-original-video", "yes"]
        bound = ["--room-catalog", str(self.catalog)] if catalog else []
        assert self.run("truth", *flags, *bound) == 0
        return sheet.parent / "truth.json"

    def seal(self, *, labels: Path | None = None, truth: Path | None = None) -> int:
        flags = ["--session", SESSION, "--labels", str(labels or self.labels)]
        flags += ["--truth", str(truth or self.truth), "--room-catalog", str(self.catalog)]
        return self.run("seal", *flags)

    def ledger(self, action: str, *flags: str) -> int:
        return self.run("ledger", action, *flags)

    def loaded(self) -> registry.Registry:
        return registry.load_registry(self.registry)

    def copy(self, change: Callable[[dict[str, Any]], object]) -> Path:
        """A copy of the session's labels with ``change`` made to every line."""
        lines = [json.loads(line) for line in self.labels.read_text("utf-8").splitlines()]
        for line in lines:
            change(line)
        path = self.labels.with_name("labels.copy.jsonl")
        path.write_text(_jsonl(lines), "utf-8")
        return path

    def alike(self) -> Path:
        """A copy of the session's labels that loads the same and differs by a blank line."""
        path = self.labels.with_name("labels.alike.jsonl")
        path.write_bytes(self.labels.read_bytes() + b"\n")
        return path

    def exposed(self) -> None:
        """Sealed, its entry opened, then closed by hand: the session is exposed."""
        assert self.seal() == 0
        assert self.ledger("open", "--session", SESSION, "--run", "R6") == 0
        assert self.ledger("close", "--session", SESSION, "--reason", "viewed_outputs") == 0


def _clips(path: Path) -> list[ClipLabels]:
    return parse_labels(path.read_text("utf-8"))


def _drop_session(line: dict[str, Any]) -> None:
    line.pop("session")


def _relabel_dev(line: dict[str, Any]) -> None:
    line["split"] = "dev"


def _other_session(line: dict[str, Any]) -> None:
    line["session"] = "p4-b"


# --- Registering and sealing -------------------------------------------------------------


def test_a_holdout_nobody_has_viewed_is_registered_before_anyone_labels_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    root.mkdir()
    footage = tmp_path / "exports"
    footage.mkdir()
    clip = f"{SESSION}.001"
    _bytes(footage / f"{clip}.mp4", 20.0)
    labels = tmp_path / "labels.jsonl"
    # Labels naming no session, bound at registration, once let a seal skip their check.
    line = _line(clip, "holdout", 20.0)
    line.pop("session")
    labels.write_text(_jsonl([line]), "utf-8")
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps(_spec("holdout")), encoding="utf-8")
    flags = ["--registry", str(root / "registry.jsonl"), "--spec", str(spec)]
    flags += ["--footage", str(footage), "--labels", str(labels)]
    said = _refused(capsys, lambda: registry.main(["register", *flags]))
    assert "without --labels" in said
    assert not (root / "registry.jsonl").exists() and not (root / "sources").exists()


def test_seal_records_the_hashes_of_labels_truth_and_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    capsys.readouterr()
    assert held.seal() == 0
    out = capsys.readouterr().out
    for path in (held.labels, held.truth, held.catalog):
        assert _sha(path) in out
    seal = held.loaded().seals[SESSION]
    assert (seal.labels.path, seal.labels.sha256) == ("labels/p4-a/labels.jsonl", _sha(held.labels))
    assert (seal.truth.path, seal.truth.sha256) == ("truth/P4/truth.json", _sha(held.truth))
    assert seal.room_catalog.sha256 == _sha(held.catalog)
    assert seal.room_catalog_contents_sha256 == _catalog().sha256
    assert held.run("verify") == 0
    # Verify re-hashes what was sealed.
    os.chmod(held.truth, stat.S_IREAD | stat.S_IWRITE)
    held.truth.write_text(held.truth.read_text(encoding="utf-8") + " ", encoding="utf-8")
    capsys.readouterr()
    assert held.run("verify") == 1
    assert "sealed truth" in capsys.readouterr().out


def test_a_sealed_session_is_sealed_once_and_its_labels_and_truth_are_frozen(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    assert held.seal() == 0
    assert "already sealed" in _refused(capsys, held.seal)
    flags = ["--session", SESSION, "--labels", str(held.labels)]
    assert "sealed" in _refused(capsys, lambda: held.run("labels-validate", *flags))
    sheet = held.root / "truth" / "again" / "sheet.csv"
    flags = ["--labels", str(held.labels), "--out", str(sheet), "--split", "holdout"]
    assert "sealed" in _refused(capsys, lambda: held.run("sheet", *flags))


@pytest.mark.parametrize(
    "case,said",
    [
        ("a dev session", "holdout"),
        ("labels other than the checked ones", "labels"),
        ("truth for part of the session", "truth"),
        ("truth with nothing adjudicated", "not adjudicated"),
        ("truth that adjudicates no recording", "adjudicates no recording"),
        ("truth bound to no catalog", "no room catalog"),
        ("another catalog", "catalog"),
        ("truth outside the data root", "data root"),
    ],
)
def test_only_a_holdout_with_its_checked_labels_and_whole_truth_is_sealed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: str,
    said: str,
) -> None:
    held = Held(tmp_path, monkeypatch, split="dev" if case == "a dev session" else "holdout")
    labels, truth = held.labels, held.truth
    if case == "labels other than the checked ones":
        labels = held.labels.with_name("labels.copy.jsonl")
        labels.write_bytes(held.labels.read_bytes() + b"\n")
    elif case == "truth for part of the session":
        truth = held.adjudicate("part", held.clips[0])
    elif case == "truth with nothing adjudicated":
        # The sheet as made: every recording left out as not adjudicated, a gap, not a decision.
        truth = held.adjudicate("blank", kind=None)
    elif case == "truth that adjudicates no recording":
        # Every recording disputed: decided exclusions, but nothing left to measure.
        truth = held.adjudicate("disputed", kind="touch_no_change")
    elif case == "truth bound to no catalog":
        truth = held.adjudicate("bare", catalog=False)
    elif case == "another catalog":
        os.chmod(held.catalog, stat.S_IREAD | stat.S_IWRITE)
        held.catalog.write_text(json.dumps(_catalog(OTHER_ITEM).wire()), encoding="utf-8")
    elif case == "truth outside the data root":
        truth = tmp_path / "truth.json"
        truth.write_bytes(held.truth.read_bytes())
    before = held.registry.read_bytes()
    assert said in _refused(capsys, lambda: held.seal(labels=labels, truth=truth))
    assert held.registry.read_bytes() == before


def test_a_holdout_is_sealed_only_on_the_labels_labels_validate_bound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    lines = held.registry.read_text(encoding="utf-8").splitlines()
    # As if the labels had come with the registration: bound, but never checked.
    session = json.loads(lines[0])
    session["labels_sha256"] = _sha(held.labels)
    kept = [json.dumps(session), *(line for line in lines[1:] if '"record": "labels"' not in line)]
    held.registry.write_text("\n".join(kept) + "\n", encoding="utf-8")
    assert held.loaded().bound_labels[SESSION] == _sha(held.labels)
    before = held.registry.read_bytes()
    assert "is not the labels labels-validate last checked" in _refused(capsys, held.seal)
    assert held.registry.read_bytes() == before


def test_a_holdout_whose_truth_adjudicates_no_take_or_put_back_is_never_sealed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Every recording adjudicated as quiet: decided, but G1 would size it at nothing.
    held = Held(tmp_path, monkeypatch)
    session = held.loaded().sessions[SESSION]
    quiet = held.copy(lambda line: line.update(events=[]))
    sources = {source.clip: source.sha256 for source in session.entry.sources}
    manifest = {
        "version": 2,
        "labels_sha256": _sha(quiet),
        "clips": [
            {
                "clip": clip,
                "source_sha256": sources[clip],
                "adjudicated_by": "reviewer_b",
                "adjudicated_at": "2026-10-11T12:00:00Z",
                "complete": True,
                "actions": [],
                "room_catalog_sha256": _catalog().sha256,
                "blind_to_model_outputs": True,
                "watched_original_video": True,
                "shelf_count": "not_recorded",
            }
            for clip in held.clips
        ],
        "excluded": [],
    }
    truth = parse_exact_truth(json.dumps(manifest), _sha(quiet), _clips(quiet))
    [said] = registry.seal_refusals(session, _clips(quiet), truth, _catalog())
    assert "adjudicates no take or put-back" in said


def test_a_holdout_is_sealed_on_labels_that_name_its_session_on_every_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    held = Held(tmp_path, monkeypatch)
    session = held.loaded().sessions[SESSION]
    truth = parse_exact_truth(held.truth.read_text("utf-8"), _sha(held.labels), _clips(held.labels))
    assert registry.seal_refusals(session, _clips(held.labels), truth, _catalog()) == []
    for change in (_drop_session, _relabel_dev):
        [said] = registry.seal_refusals(session, _clips(held.copy(change)), truth, _catalog())
        assert "names its session" in said


@pytest.mark.parametrize(
    "case,said",
    [
        ("labels bound after the seal", "fixed"),
        ("a seal on labels never bound", "labels-validate"),
    ],
)
def test_a_registry_whose_seal_and_labels_disagree_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str, said: str
) -> None:
    held = Held(tmp_path, monkeypatch)
    assert held.seal() == 0
    lines = held.registry.read_text(encoding="utf-8").splitlines()
    if case == "labels bound after the seal":
        bound = {"record": "labels", "session": SESSION, "bound_at": "t", "labels_sha256": "c" * 64}
        lines.append(json.dumps(bound))
    else:
        sealed = json.loads(lines[-1])
        sealed["labels"]["sha256"] = "c" * 64
        lines[-1] = json.dumps(sealed)
    held.registry.write_text("\n".join(lines) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match=said):
        held.loaded()


# --- The ledger ---------------------------------------------------------------------------


def test_a_sealed_session_gets_one_ledger_entry_open_then_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    opening = ["--session", SESSION, "--run", "R6"]
    assert "seal" in _refused(capsys, lambda: held.ledger("open", *opening))
    assert held.seal() == 0
    capsys.readouterr()
    assert held.ledger("status") == 0
    assert f"{SESSION}: sealed, no ledger entry" in capsys.readouterr().out
    assert held.ledger("open", *opening) == 0
    run = held.loaded().ledger[SESSION]
    assert (run.run, run.state, run.binding) == ("R6", "open", None)
    assert "one entry" in _refused(
        capsys, lambda: held.ledger("open", "--session", SESSION, "--run", "R7")
    )
    assert held.ledger("status", "--session", SESSION) == 0
    assert f"{SESSION}: open (run R6)" in capsys.readouterr().out
    closing = ["--session", SESSION, "--reason", "viewed_outputs"]
    assert held.ledger("close", *closing) == 0
    run = held.loaded().ledger[SESSION]
    assert (run.state, run.reason) == ("closed", "viewed_outputs")
    assert held.ledger("status") == 0
    assert "closed (exposed: viewed_outputs)" in capsys.readouterr().out
    assert "closed" in _refused(capsys, lambda: held.ledger("close", *closing))
    assert "one entry" in _refused(capsys, lambda: held.ledger("open", *opening))


def _entry(event: str, **fields: Any) -> str:
    return json.dumps(
        {"record": "ledger", "session": SESSION, "run": "R6", "event": event, "at": "t", **fields}
    )


#: Where a reader run began: its commit, fingerprint, replies folder, cadences and plan.
STARTED: dict[str, Any] = {
    "commit": "0" * 40,
    "fingerprint": "f" * 64,
    "replies": "/replies",
    "cadences": [0.2],
    "run_plan_sha256": "c" * 64,
}


@pytest.mark.parametrize(
    "events,said",
    [
        ([("open", {})], "sealed"),
        ([("started", STARTED)], "open"),
        ([("open", {}), ("open", {})], "one entry"),
        ([("open", {}), ("interrupted", {"reason": "spend_cap"})], "running"),
        ([("open", {}), ("closed", {"reason": "viewed_outputs"}), ("started", STARTED)], "closed"),
        ([("open", {}), ("started", {**STARTED, "commit": None})], "commit"),
        ([("open", {}), ("started", {**STARTED, "run_plan_sha256": None})], "run plan"),
        ([("open", {}), ("started", {**STARTED, "cadences": None})], "cadences"),
        (
            [("open", {}), ("closed", {"reason": "receipt_written", "receipt_sha256": "a" * 64})],
            "only a running run writes",
        ),
        ([("open", {}), ("closed", {"reason": "receipt_written"})], "receipt's sha256"),
        (
            [("open", {}), ("started", STARTED), ("started", {**STARTED, "replies": "/other"})],
            "resume",
        ),
        (
            [("open", {}), ("started", STARTED), ("started", {**STARTED, "cadences": [0.4]})],
            "resume",
        ),
    ],
)
def test_a_registry_whose_ledger_breaks_the_lifecycle_is_refused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    events: list[tuple[str, dict[str, Any]]],
    said: str,
) -> None:
    held = Held(tmp_path, monkeypatch)
    sealed = said != "sealed"
    if sealed:
        assert held.seal() == 0
    text = held.registry.read_text(encoding="utf-8")
    text += "".join(_entry(event, **fields) + "\n" for event, fields in events)
    held.registry.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError, match=said):
        held.loaded()


def _selection(held: Held) -> registry.SealedSelection:
    loaded = held.loaded()
    return registry.SealedSelection(SESSION, loaded.ledger[SESSION], loaded.seals[SESSION])


def test_a_run_step_after_its_entry_was_closed_by_hand_records_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    assert held.seal() == 0
    assert held.ledger("open", "--session", SESSION, "--run", "R6") == 0
    selection = _selection(held)
    assert registry.record_ledger(held.registry, selection, "started", **STARTED) is True
    # Someone views the outputs mid-run and records it, as the README asks.
    assert held.ledger("close", "--session", SESSION, "--reason", "viewed_outputs") == 0
    before = held.registry.read_bytes()
    capsys.readouterr()
    steps: list[tuple[registry.LedgerEvent, dict[str, Any]]] = [
        ("interrupted", {"reason": "error"}),
        ("closed", {"reason": "receipt_written", "receipt_sha256": "a" * 64}),
    ]
    for event, fields in steps:
        assert registry.record_ledger(held.registry, selection, event, **fields) is False
    assert "viewed_outputs" in capsys.readouterr().err
    # The registry still loads, and every command reads it.
    assert held.registry.read_bytes() == before
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("closed", "viewed_outputs")
    assert held.run("verify") == 0
    # A run never starts again under a closed entry.
    with pytest.raises(ValueError, match="closed"):
        registry.record_ledger(held.registry, selection, "started", **STARTED)
    assert held.registry.read_bytes() == before


def test_nothing_is_appended_that_would_break_the_registry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    held = Held(tmp_path, monkeypatch)
    held.exposed()
    before = held.registry.read_bytes()
    again = registry.LedgerEntry(
        record="ledger", session=SESSION, run="R6", event="closed", at="t", reason="other"
    )
    with pytest.raises(ValueError, match="closed"):
        registry._append(held.registry, again)
    assert held.registry.read_bytes() == before


def test_registry_writes_take_turns_and_a_held_lock_is_named(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    consent = tmp_path / "consent.json"
    consent.write_text(json.dumps(_consent(None)), encoding="utf-8")
    recording = ["--session", SESSION, "--consent", str(consent)]
    lock = held.registry.with_name("registry.jsonl.lock")
    lock.write_bytes(b"")
    monkeypatch.setattr(registry, "LOCK_WAIT_S", 0.1)
    before = held.registry.read_bytes()
    assert "registry.jsonl.lock" in _refused(capsys, lambda: held.run("consent", *recording))
    assert held.registry.read_bytes() == before
    lock.unlink()
    assert held.run("consent", *recording) == 0
    assert not lock.exists() and held.registry.read_bytes() != before


@pytest.mark.parametrize(
    "field,said",
    [
        ("commit", "commit"),
        ("fingerprint", "fingerprint"),
        ("replies", "replies folder"),
        ("cadences", "cadences"),
        ("run_plan_sha256", "run plan"),
    ],
)
def test_an_interrupted_run_resumes_only_as_it_began(field: str, said: str) -> None:
    began = registry.LedgerBinding("0" * 40, "f" * 64, "/replies", (0.2,), "c" * 64)
    run = registry.LedgerRun(SESSION, "R6", "t", "interrupted", began, "spend_cap")
    assert registry.resume_refusals(run, began, missing_only=True, replies_empty=False) == []
    other: dict[str, Any] = {
        "commit": "1" * 40,
        "fingerprint": "e" * 64,
        "replies": "/other",
        "cadences": (0.2, 0.4),
        "run_plan_sha256": "d" * 64,
    }
    moved = replace(began, **{field: other[field]})
    [refused] = registry.resume_refusals(run, moved, missing_only=True, replies_empty=False)
    assert said in refused
    [fresh] = registry.resume_refusals(run, began, missing_only=False, replies_empty=False)
    assert "missing-only" in fresh
    first = replace(run, state="open", binding=None)
    [refused] = registry.resume_refusals(first, began, missing_only=False, replies_empty=False)
    assert "new or empty" in refused


# --- Which clips a run may read ------------------------------------------------------------


@pytest.mark.parametrize("change", [_drop_session, _relabel_dev, _other_session])
@pytest.mark.parametrize("sealed", [False, True])
def test_with_a_registry_a_clip_is_read_as_its_recording_is_registered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: Any, sealed: bool
) -> None:
    held = Held(tmp_path, monkeypatch)
    if sealed:
        assert held.seal() == 0
        assert held.ledger("open", "--session", SESSION, "--run", "R6") == 0
    copied = _clips(held.copy(change))
    for allow in (False, True):
        refusals, selection = registry.holdout_check(
            copied, held.loaded(), sealed_run="R6" if sealed else None, allow_exposed=allow
        )
        assert selection is None and any("disagree" in said for said in refusals)


def test_a_labels_copy_that_hides_a_holdout_session_is_refused_by_the_registry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    copy = held.copy(_drop_session)
    flags = ["--labels", str(copy), "--footage", str(held.sources), "--split", "holdout"]
    flags += ["--output", str(tmp_path / "trigger.json"), "--allow-exposed-holdout"]
    guarded = ["--registry", str(held.registry)]
    numeric = [*guarded, "--record-model-outputs", str(tmp_path / "palms")]
    for extra in (guarded, numeric):
        assert "disagree" in _refused(capsys, partial(evaluation.main, [*flags, *extra]))
    assert not (tmp_path / "trigger.json").exists() and not (tmp_path / "palms").exists()


def test_a_closed_entry_leaves_its_session_exposed_never_a_holdout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    held = Held(tmp_path, monkeypatch)
    held.exposed()
    clips = _clips(held.labels)
    [said], _ = registry.holdout_check(clips, held.loaded(), sealed_run=None, allow_exposed=False)
    assert "exposed" in said and "--allow-exposed-holdout" in said
    assert registry.holdout_check(clips, held.loaded(), sealed_run=None, allow_exposed=True) == (
        [],
        None,
    )
    [said], _ = registry.holdout_check(clips, held.loaded(), sealed_run="R6", allow_exposed=True)
    assert "closed" in said


# --- The trigger layer under the ledger --------------------------------------------------


def test_the_trigger_layer_reads_a_sealed_session_only_under_its_open_entry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", ReachingPalm)
    held = Held(tmp_path, monkeypatch, seconds=(6.0, 5.0), record=_video)
    common = ["--labels", str(held.labels), "--footage", str(held.sources)]
    common += ["--split", "holdout"]
    output = ["--output", str(tmp_path / "trigger.json")]
    guarded = ["--registry", str(held.registry)]

    def refused(*flags: str) -> str:
        return _refused(capsys, lambda: evaluation.main([*common, *output, *flags]))

    # Before the seal, and with no registry, nothing may read the holdout.
    assert "--sealed-run" in refused()
    assert "--sealed-run" in refused("--allow-exposed-holdout")
    assert "not sealed" in refused(*guarded, "--sealed-run", "R6")
    assert held.seal() == 0
    assert "--sealed-run" in refused(*guarded)
    assert "no open ledger entry" in refused(*guarded, "--sealed-run", "R6")
    assert held.ledger("open", "--session", SESSION, "--run", "R6") == 0
    assert "R7" in refused(*guarded, "--sealed-run", "R7")
    assert "every clip" in refused(*guarded, "--sealed-run", "R6", "--clips", held.clips[0])
    # Only on the sealed labels: a copy, however alike, is not them.
    copied = ["--labels", str(held.alike()), "--footage", str(held.sources), "--split", "holdout"]
    said = _refused(
        capsys, lambda: evaluation.main([*copied, *output, *guarded, "--sealed-run", "R6"])
    )
    assert "sealed labels" in said
    before = held.registry.read_bytes()
    assert evaluation.main([*common, *output, *guarded, "--sealed-run", "R6"]) == 0
    receipt = json.loads((tmp_path / "trigger.json").read_text(encoding="utf-8"))
    assert receipt["sealed_run"] == {"run": "R6", "session": SESSION}
    # The trigger layer runs under the open entry and never closes it.
    assert held.registry.read_bytes() == before
    assert held.loaded().ledger[SESSION].state == "open"


def test_an_exposed_session_is_read_again_with_the_registry_as_regression_exposed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", ReachingPalm)
    held = Held(tmp_path, monkeypatch, seconds=(6.0, 5.0), record=_video)
    held.exposed()
    common = ["--labels", str(held.labels), "--footage", str(held.sources)]
    common += ["--split", "holdout", "--output", str(tmp_path / "trigger.json")]
    guarded = ["--registry", str(held.registry)]

    def refused(*flags: str) -> str:
        return _refused(capsys, lambda: evaluation.main([*common, *flags]))

    # Only the registry tells an exposed session from a sealed or an unsealed one.
    said = refused("--allow-exposed-holdout")
    assert "only a registry" in said and "--registry" in said
    assert "closed" in refused(*guarded, "--allow-exposed-holdout", "--sealed-run", "R6")
    before = held.registry.read_bytes()
    assert evaluation.main([*common, *guarded, "--allow-exposed-holdout"]) == 0
    receipt = json.loads((tmp_path / "trigger.json").read_text(encoding="utf-8"))
    assert "sealed_run" not in receipt
    assert held.registry.read_bytes() == before


# --- The reader run under the ledger ------------------------------------------------------


def _reader(
    monkeypatch: pytest.MonkeyPatch,
    held: Held,
    *flags: str,
    provider: FakeProvider,
    registered: bool = True,
    labels: Path | None = None,
    catalog: Path | None = None,
) -> None:
    """``main``'s arguments for a run over the sealed session's one recording."""
    monkeypatch.setattr(harness, "http_post", provider)

    def recording(task: harness._Task, recognizer: ContractRecognizer) -> ClipReads:
        return read_frames(
            _frames(14.0),
            task.labels,
            ScriptedArm(*THREE_REACHES),
            ReachConfig(),
            every_s=task.every_s,
            recognizer=recognizer,
        )

    monkeypatch.setattr(harness, "_read_recording", recording)
    monkeypatch.setattr(harness, "git_head", lambda: "0" * 40)
    monkeypatch.setattr(harness, "git_dirty", lambda: False)
    selection = ["--labels", str(labels or held.labels), "--footage", str(held.sources)]
    selection += ["--split", "holdout", "--clips", f"{SESSION}.", "--cadences", "0.2"]
    selection += ["--room-catalog", str(catalog or held.catalog)]
    selection += ["--clip-contract", "room-catalog-v1"]
    if registered:
        selection += ["--registry", str(held.registry)]
    monkeypatch.setattr(sys, "argv", ["evaluation", *selection, *flags])


def _plan(held: Held, max_attempts: str = "3", *, run_id: str = "R6", priced: bool = True) -> Path:
    """The sealed run's plan; ``priced`` false writes one from before plans named the
    model and token rates a paid run reads with."""
    plan: dict[str, Any] = {
        "format": "cv-run-plan-v1",
        "run_id": run_id,
        "commit": "0" * 40,
        "hypothesis": "the sealed holdout, once",
        "primary_metric": "reviewer outcome per action",
        "guards": ["silent_miss", "one_tap_wrong"],
        "clips": held.clips,
        "cadences": [0.2],
        "preflight_reads": 3,
        "max_usd": "1.00",
        "max_attempts": int(max_attempts),
        "labels_sha256": _sha(held.labels),
        "room_catalog_sha256": _catalog().sha256,
        "clip_contract": "room-catalog-v1",
    }
    if priced:
        # ``_paid``'s rates, at the contract's own model.
        plan["model"] = harness.load_contract().model
        plan["input_usd_per_million"] = "1"
        plan["output_usd_per_million"] = "2"
    path = held.root / "runs" / run_id / "plan.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(plan), encoding="utf-8")
    return path


def _sealed_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Held:
    """One recording, consented for paid upload, sealed with its entry open (R6)."""
    held = Held(tmp_path, monkeypatch, seconds=(14.0,), uses=PAID)
    assert held.seal() == 0
    assert held.ledger("open", "--session", SESSION, "--run", "R6") == 0
    return held


def test_the_one_sealed_run_resumes_after_a_guard_stop_and_closes_on_its_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    provider = FakeProvider()
    sealed = ["--sealed-run", "R6"]
    run = held.root / "runs" / "R6"
    replies, receipt = run / "replies", run / "receipt.txt"
    outputs = ["--replies", str(replies), "--output", str(receipt)]
    truth = ["--exact-truth", str(held.truth)]
    plan = _plan(held, "2")
    planned = ["--run-plan", str(plan)]
    paid = [*_paid(tmp_path, max_attempts="2"), *planned]

    # The preflight counts the reads under the open entry and leaves it open.
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    _reader(monkeypatch, held, *sealed, "--preflight", provider=provider)
    before = held.registry.read_bytes()
    assert harness.main() == 0
    assert "3 reads" in capsys.readouterr().out
    assert held.registry.read_bytes() == before

    # The run is stopped by its cap before any receipt: interrupted, resumable.
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _reader(monkeypatch, held, *sealed, *truth, *outputs, "--fresh", *paid, provider=provider)
    assert harness.main() == harness.BUDGET_EXIT
    assert len(provider.bodies) == 2 and not receipt.exists()
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("interrupted", "spend_cap")
    assert entry.binding is not None and entry.binding.commit == "0" * 40
    assert entry.binding.replies == str(replies.resolve())
    assert (entry.binding.cadences, entry.binding.run_plan_sha256) == ((0.2,), _sha(plan))

    # It resumes only as it began: the same replies folder, commit and inputs, missing only.
    others = ["--replies", str(run / "other-replies"), "--output", str(receipt)]
    (run / "other-replies").mkdir()
    for flags, said in [
        ([*outputs, "--allow-paid-missing"], "--exact-truth"),
        ([*truth, *others, "--allow-paid-missing"], "replies folder"),
        ([*truth, "--replies", str(run / "fresh"), "--output", str(receipt), "--fresh"], "missing"),
    ]:
        _reader(monkeypatch, held, *sealed, *flags, *paid, provider=provider)
        assert said in _refused(capsys, harness.main)
    monkeypatch.delenv("GEMINI_API_KEY")
    # Every reading invocation names the run's plan, offline too.
    _reader(monkeypatch, held, *sealed, *truth, *outputs, provider=provider)
    assert "--run-plan" in _refused(capsys, harness.main)
    _reader(monkeypatch, held, *sealed, *truth, *outputs, *planned, provider=provider)
    monkeypatch.setattr(harness, "git_head", lambda: "1" * 40)
    assert "commit" in _refused(capsys, harness.main)
    _reader(monkeypatch, held, *sealed, *truth, *outputs, *planned, provider=provider)
    pinned = harness._trigger_fingerprint
    monkeypatch.setattr(harness, "_trigger_fingerprint", lambda *_args: "e" * 64)
    assert "fingerprint" in _refused(capsys, harness.main)
    monkeypatch.setattr(harness, "_trigger_fingerprint", pinned)
    # A plan edited since the run began is not the plan it runs under.
    original = plan.read_bytes()
    plan.write_text(json.dumps({**json.loads(original), "hypothesis": "edited"}), "utf-8")
    _reader(monkeypatch, held, *sealed, *truth, *outputs, *planned, provider=provider)
    assert "run plan" in _refused(capsys, harness.main)
    plan.write_bytes(original)
    assert len(provider.bodies) == 2

    # Offline, a reply is missing: interrupted again, still resumable, nothing written.
    _reader(monkeypatch, held, *sealed, *truth, *outputs, *planned, provider=provider)
    assert harness.main() == 1
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("interrupted", "missing_replies")
    assert len(provider.bodies) == 2 and not receipt.exists()

    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _reader(
        monkeypatch,
        held,
        *sealed,
        *truth,
        *outputs,
        "--allow-paid-missing",
        *paid,
        provider=provider,
    )
    assert harness.main() == 0
    out = capsys.readouterr().out
    # Only the missing read was bought, and the receipt closed the entry: exposed.
    assert len(provider.bodies) == 3 and receipt.exists()
    assert f"sealed session {SESSION} is now exposed" in out
    text = receipt.read_text(encoding="utf-8")
    assert f"Sealed run: R6 on session {SESSION}" in text
    # Its numbers rest on the sealed holdout, never on an exposed one.
    assert "Truth basis: sealed holdout; human-adjudicated (blind: yes" in text
    assert "regression-exposed" not in text and "former holdout" not in text
    outcomes = json.loads((run / "receipt.outcomes.json").read_text(encoding="utf-8"))
    assert "sealed holdout" in json.dumps(outcomes)
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason, entry.receipt_sha256) == (
        "closed",
        "receipt_written",
        _sha(receipt),
    )
    assert sorted(path.name for path in run.iterdir()) == [
        "other-replies",
        "plan.json",
        "receipt.outcomes.json",
        "receipt.txt",
        "replies",
    ]

    # A second completed run is refused.
    again = ["--replies", str(replies), "--output", str(run / "second.txt")]
    _reader(
        monkeypatch, held, *sealed, *truth, *again, "--allow-paid-missing", *paid, provider=provider
    )
    assert "closed" in _refused(capsys, harness.main)
    assert len(provider.bodies) == 3


def test_a_sealed_variant_run_binds_its_variant_and_resumes_only_under_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # A variant may be read once on a sealed holdout (plan section 3.1): its ledger
    # entry binds the variant's own input fingerprint, never production's.
    held = _sealed_run(tmp_path, monkeypatch)
    provider = FakeProvider()
    run = held.root / "runs" / "R6"
    outputs = ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    truth = ["--exact-truth", str(held.truth)]
    plan = _plan(held, "2")
    planned = {**json.loads(plan.read_text(encoding="utf-8")), "contract_variant": "mirror-rule"}
    plan.write_text(json.dumps(planned), encoding="utf-8")
    paid = [*_paid(tmp_path, max_attempts="2"), "--run-plan", str(plan)]
    variant = ["--sealed-run", "R6", "--contract-variant", "mirror-rule"]
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _reader(monkeypatch, held, *variant, *truth, *outputs, "--fresh", *paid, provider=provider)
    assert harness.main() == harness.BUDGET_EXIT
    entry = held.loaded().ledger[SESSION]
    assert entry.binding is not None
    mirror = load_variant("mirror-rule")
    assert entry.binding.fingerprint == (
        harness._variant_fingerprint(harness._trigger_fingerprint(), mirror)
    )
    assert entry.binding.fingerprint != harness._trigger_fingerprint()
    # Its replies resume under the variant alone.
    resume = [*truth, *outputs, "--allow-paid-missing", *paid]
    _reader(monkeypatch, held, "--sealed-run", "R6", *resume, provider=provider)
    assert "prompt variant mirror-rule" in _refused(capsys, harness.main)
    assert len(provider.bodies) == 2
    _reader(monkeypatch, held, *variant, *resume, provider=provider)
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    assert held.loaded().ledger[SESSION].state == "closed"
    text = (run / "receipt.txt").read_text(encoding="utf-8")
    assert f"sha256 {mirror.fixture_sha256}" in text and "Contract variant: mirror-rule" in text


def test_a_plan_that_names_no_model_or_rates_still_reads_a_sealed_run_offline_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    provider = FakeProvider()
    run = held.root / "runs" / "R6"
    flags = ["--sealed-run", "R6", "--exact-truth", str(held.truth)]
    flags += ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    flags += ["--run-plan", str(_plan(held, priced=False))]
    # Offline, the plan holds as it always did: the run starts, finds no reply, and stops.
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    _reader(monkeypatch, held, *flags, provider=provider)
    assert harness.main() == 1
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("interrupted", "missing_replies")
    # Buying the missing reads under it is refused before anything is sent.
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    paid = ["--allow-paid-missing", *_paid(tmp_path, max_attempts="3")]
    _reader(monkeypatch, held, *flags, *paid, provider=provider)
    assert "add model, input_usd_per_million" in _refused(capsys, harness.main)
    assert not provider.bodies


def test_a_sealed_run_that_fails_before_any_reply_resumes_into_its_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    run = held.root / "runs" / "R6"
    flags = ["--sealed-run", "R6", "--exact-truth", str(held.truth)]
    flags += ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    paid = [*_paid(tmp_path, max_attempts="3"), "--run-plan", str(_plan(held, "3"))]
    _reader(monkeypatch, held, *flags, "--fresh", *paid, provider=provider)

    def broken(_seconds: float) -> list[Any]:
        raise RuntimeError("the decoder stopped")

    # The recording fails before a frame is read; the pinned inputs stay as they are.
    here = sys.modules[__name__]
    frames = _frames
    monkeypatch.setattr(here, "_frames", broken)
    with pytest.raises(RuntimeError):
        harness.main()
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("interrupted", "error")
    # Nothing was read, but the run's folder exists, so it resumes missing-only.
    assert (run / "replies").is_dir() and not any((run / "replies").iterdir())
    monkeypatch.setattr(here, "_frames", frames)
    _reader(monkeypatch, held, *flags, "--allow-paid-missing", *paid, provider=provider)
    assert harness.main() == 0
    assert held.loaded().ledger[SESSION].state == "closed"


def test_a_sealed_run_reads_its_sealed_labels_truth_and_catalog_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    preflight = ["--sealed-run", "R6", "--preflight"]
    _reader(monkeypatch, held, *preflight, provider=FakeProvider(), labels=held.alike())
    assert "sealed labels" in _refused(capsys, harness.main)
    other = held.root / "truth" / "copy.json"
    other.write_bytes(held.truth.read_bytes() + b"\n")
    _reader(monkeypatch, held, *preflight, "--exact-truth", str(other), provider=FakeProvider())
    assert "sealed truth" in _refused(capsys, harness.main)
    elsewhere = held.root / "catalogs" / "other.json"
    elsewhere.write_text(json.dumps(_catalog(OTHER_ITEM).wire()), encoding="utf-8")
    run = held.root / "runs" / "R6"
    reading = ["--sealed-run", "R6", "--exact-truth", str(held.truth)]
    reading += ["--run-plan", str(_plan(held))]
    reading += ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    _reader(monkeypatch, held, *reading, provider=FakeProvider(), catalog=elsewhere)
    assert "sealed room catalog" in _refused(capsys, harness.main)
    # The sealed session's clips are never read without the run, offline or not.
    for registered in (True, False):
        _reader(monkeypatch, held, "--preflight", provider=FakeProvider(), registered=registered)
        assert "--sealed-run" in _refused(capsys, harness.main)
    assert held.loaded().ledger[SESSION].state == "open"


@pytest.mark.parametrize(
    "case,said",
    [
        ("no run plan", "--run-plan"),
        ("another run's plan", "not the sealed run's"),
        ("a changed checkout", "clean checkout"),
        ("an unknown commit", "commit is unknown"),
        ("replies already in its folder", "new or empty"),
    ],
)
def test_a_sealed_reading_run_starts_planned_clean_and_from_no_replies(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: str,
    said: str,
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    run = held.root / "runs" / "R6"
    plan = _plan(held, run_id="R7" if case == "another run's plan" else "R6")
    flags = ["--sealed-run", "R6", "--exact-truth", str(held.truth)]
    flags += ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    if case != "no run plan":
        flags += ["--run-plan", str(plan)]
    if case == "replies already in its folder":
        # Replies bought before the run began are never scored as its own.
        (run / "replies").mkdir(parents=True)
        (run / "replies" / "bought-earlier.json").write_text("{}", encoding="utf-8")
    _reader(monkeypatch, held, *flags, provider=FakeProvider())
    if case == "a changed checkout":
        monkeypatch.setattr(harness, "git_dirty", lambda: True)
    elif case == "an unknown commit":
        monkeypatch.setattr(harness, "git_head", lambda: None)
    before = held.registry.read_bytes()
    assert said in _refused(capsys, harness.main)
    assert held.registry.read_bytes() == before
    assert not (run / "receipt.txt").exists()


def _closing(held: Held, run: Path) -> list[str]:
    """A reader run over the whole session that reaches its receipt once paid."""
    flags = ["--sealed-run", "R6", "--exact-truth", str(held.truth)]
    flags += ["--replies", str(run / "replies"), "--output", str(run / "receipt.txt")]
    return [*flags, "--run-plan", str(_plan(held, "3"))]


def test_the_receipt_appears_only_once_the_ledger_has_recorded_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    run = held.root / "runs" / "R6"
    checkout = tmp_path / "checkout"
    (checkout / ".git").mkdir(parents=True)
    public = checkout / "fixtures/camera/receipts/sealed.json"
    public.parent.mkdir(parents=True)
    flags = [*_closing(held, run), "--public-receipt", str(public)]
    recorded = registry.record_ledger

    def unrecordable(
        path: Path, selection: Any, event: registry.LedgerEvent, **fields: Any
    ) -> bool:
        if event == "closed":
            raise OSError("the disk is full")
        return recorded(path, selection, event, **fields)

    monkeypatch.setattr(harness, "record_ledger", unrecordable)
    paid = _paid(tmp_path, max_attempts="3")
    _reader(monkeypatch, held, *flags, "--fresh", *paid, provider=provider)
    capsys.readouterr()
    assert harness.main() == 1
    assert "no receipt" in capsys.readouterr().out
    # No receipt, staged or not: the entry is still running, and resumes as an interrupted one.
    assert sorted(path.name for path in run.iterdir()) == ["plan.json", "replies"]
    assert held.loaded().ledger[SESSION].state == "running"
    assert not public.exists()
    monkeypatch.setattr(harness, "record_ledger", recorded)
    monkeypatch.delenv("GEMINI_API_KEY")
    _reader(monkeypatch, held, *flags, provider=provider)
    assert harness.main() == 0
    assert public.exists()
    assert json.loads(public.read_text())["inventory_writes"] == 0
    receipt = run / "receipt.txt"
    assert receipt.exists() and len(provider.bodies) == 3
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason, entry.receipt_sha256) == (
        "closed",
        "receipt_written",
        _sha(receipt),
    )


def test_forget_finds_a_receipt_staged_but_never_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = Held(tmp_path, monkeypatch)
    staged = held.root / "runs" / "R6" / "receipt.txt.unrecorded"
    staged.parent.mkdir(parents=True)
    staged.write_text(f"Explicit catalog cohort: {held.clips[0]}\n", encoding="utf-8")
    capsys.readouterr()
    assert held.run("forget", SESSION) == 0
    assert "runs/R6/receipt.txt.unrecorded" in capsys.readouterr().out


def test_a_run_whose_entry_was_closed_by_hand_writes_no_sealed_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _sealed_run(tmp_path, monkeypatch)
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    run = held.root / "runs" / "R6"
    recorded = registry.record_ledger

    def closed_meanwhile(
        path: Path, selection: Any, event: registry.LedgerEvent, **fields: Any
    ) -> bool:
        if event == "closed":
            # Someone viewed the outputs while the run went on, and recorded it.
            assert held.ledger("close", "--session", SESSION, "--reason", "viewed_outputs") == 0
        return recorded(path, selection, event, **fields)

    monkeypatch.setattr(harness, "record_ledger", closed_meanwhile)
    paid = _paid(tmp_path, max_attempts="3")
    _reader(monkeypatch, held, *_closing(held, run), "--fresh", *paid, provider=FakeProvider())
    capsys.readouterr()
    assert harness.main() == 1
    said = capsys.readouterr()
    assert "exposed" in said.out and "viewed_outputs" in said.err
    assert sorted(path.name for path in run.iterdir()) == ["plan.json", "replies"]
    entry = held.loaded().ledger[SESSION]
    assert (entry.state, entry.reason) == ("closed", "viewed_outputs")
    assert held.run("verify") == 0
