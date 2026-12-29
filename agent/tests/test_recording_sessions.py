"""Recording sessions: the timed trial script, the labelling template and its check (M11b).

Synthetic sessions only: a recording here is a few bytes (or a tiny blank video for
the decoder), never footage, and every product, person and place is a stand-in.
"""

from __future__ import annotations

import codecs
import csv
import hashlib
import io
import json
import os
import stat
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from scripts import dataset_registry as registry
from scripts import evaluate_event_detection as evaluation
from scripts.event_labels import clips_mentioning_faces, load_labels
from scripts.trigger_taxonomy import distractor_category

SESSION = "p3-a"
ZONE = ["0.1", "0.1", "0.8", "0.8"]
CLAP = 3.0
#: Seconds each synthetic recording runs past its block's planned end.
TAIL = 2.0


def _codes(plan: registry.TrialPlan) -> Counter[str]:
    return Counter(trial.code for block in plan.blocks for trial in block.trials)


def _moves(plan: registry.TrialPlan, block_set: str | None = None) -> int:
    return sum(
        action.kind in ("take", "putback")
        for block in plan.blocks
        if block_set is None or block.block_set == block_set
        for trial in block.trials
        for action in trial.actions
    )


# --- The timed script ------------------------------------------------------------


def test_the_controls_script_holds_every_section_5_3_trial() -> None:
    plan = registry.build_trial_plan(SESSION, "controls-p3", seed=7)
    assert _codes(plan) == {
        **{"P1": 6, "P2": 6, "P5": 3, "P6": 3, "P7": 3, "P8": 4, "P9": 2, "P10": 3},
        **{"N5": 3, "N6": 3, "N7": 3, "N8": 3},
        **{"N1": 3, "N2": 3, "N3": 3, "N9": 2, "N10": 2},
        **{"Q1": 5, "Q2": 5, "Q3": 10, "Q4": 10, "Q5": 5, "N4": 2},
    }
    assert sum(_codes(plan).values()) == 92
    # Block set G: 36 takes and put-backs; block set Q, PM-601's: 35, in 37 trials (R5b).
    assert (_moves(plan, "G"), _moves(plan, "Q")) == (36, 35)
    assert sum(len(b.trials) for b in plan.blocks if b.block_set == "Q") == 37
    quantities = Counter(
        (trial.code, action.quantity)
        for block in plan.blocks
        for trial in block.trials
        for action in trial.actions
        if trial.code in ("Q3", "Q4", "Q5")
    )
    assert quantities == {("Q3", 2): 10, ("Q4", 2): 10, ("Q5", 2): 5}


def test_the_holdout_script_meets_the_section_5_3_minimums_with_mirrors_covered() -> None:
    plan = registry.build_trial_plan("p4-a", "holdout-p4", seed=11)
    codes = _codes(plan)
    # Block set M is reported on its own lines, so the bars' 61 come from the rest.
    assert _moves(plan) - _moves(plan, "M") >= 61 and codes["Q3"] >= 10 and codes["Q4"] >= 10
    assert sum(codes[code] for code in ("N5", "N6", "N7", "N8")) >= 20
    assert sum(codes[code] for code in ("N1", "N2", "N3", "N9", "N10")) == 15
    assert {block.mirror for block in plan.blocks} == {"covered"}
    # D-WS13-14 (a): the sealed holdout also scripts block set M's 15 trials.
    assert {code: codes[code] for code in ("M1", "M2", "M3", "B1", "B2")} == dict.fromkeys(
        ("M1", "M2", "M3", "B1", "B2"), 3
    )
    # PM-600: three takes of a product left off the room's list.
    assert codes["P10"] == 3
    assert sum(codes.values()) == 109


#: sha256 over the 25 plans of seeds 0-24, by protocol. Block set M, appended after
#: the others, left controls-p3 as origin/main b07cdc1c had it (2c759417...): appending
#: categories never changes a protocol that uses none. P10 (PM-600) joined the positive
#: trials of controls-p3 and holdout-p4, so their new plans differ from every plan
#: scripted before it, while multi-p3 is still origin/main e2c305160's: the P3M session
#: scripted after P10 follows the same plans.
PLANS_SHA256 = {
    "controls-p3": "6e410b138d40e68f005a40fb10749a825ccd1a63852cfee1a714afc4551dc16e",
    "multi-p3": "543feafb846573acac67e6da0223271adcb725571d761757d2dd69447824a326",
}


@pytest.mark.parametrize("protocol", sorted(PLANS_SHA256))
def test_the_plans_change_only_where_a_trial_was_added(protocol: str) -> None:
    text = "".join(
        registry._json_text(
            registry.build_trial_plan("matrix-a", protocol, seed).model_dump(mode="json")
        )
        for seed in range(25)
    )
    assert hashlib.sha256(text.encode("utf-8")).hexdigest() == PLANS_SHA256[protocol]


def test_the_two_hands_script() -> None:
    plan = registry.build_trial_plan("p3m-a", "multi-p3", seed=3)
    assert _codes(plan) == {"M1": 3, "M2": 3, "M3": 3, "B1": 3, "B2": 3}
    assert _moves(plan) == _moves(plan, "M") == 30
    assert len(plan.blocks) == 4
    assert {block.block_set for block in plan.blocks} == {"M"}
    assert {block.mirror for block in plan.blocks} == {"covered"}
    assert {block.category for block in plan.blocks} == {"two_person", "no_withdrawal"}
    for block in plan.blocks:
        for trial in block.trials:
            after = [action.at_s - trial.offset_s for action in trial.actions]
            assert (
                after
                == {"M1": [0, 0], "M2": [0, 0], "M3": [0, 3], "B1": [0, 4], "B2": [0, 4]}[
                    trial.code
                ]
            )
            kinds = [action.kind for action in trial.actions]
            assert kinds == (["putback", "take"] if trial.code in ("M2", "B2") else ["take"] * 2)


#: Recording minutes per plan, by protocol.
MINUTES = {"controls-p3": (60, 75), "holdout-p4": (60, 85), "multi-p3": (10, 16)}


@pytest.mark.parametrize("protocol", registry.PROTOCOLS)
@pytest.mark.parametrize("seed", [1, 7, 2026])
def test_blocks_are_category_pure_timed_and_two_to_four_minutes(protocol: str, seed: int) -> None:
    plan = registry.build_trial_plan(SESSION, protocol, seed=seed)
    assert [block.block for block in plan.blocks] == list(range(1, len(plan.blocks) + 1))
    for block in plan.blocks:
        assert block.clip == f"{SESSION}.{block.block:03d}"
        assert block.file == f"{block.clip}.mp4"
        kinds = {registry.TRIAL_TYPES[trial.code] for trial in block.trials}
        assert {kind.category for kind in kinds} == {block.category}
        assert {kind.mirror for kind in kinds} == {block.mirror}
        assert registry.BLOCK_MIN_S <= block.length_s <= registry.BLOCK_MAX_S
        assert [trial.trial for trial in block.trials] == list(range(1, len(block.trials) + 1))
        # Each trial at a fixed offset from the clap: one slot after the last.
        due = registry.LEAD_S
        for trial in block.trials:
            assert trial.offset_s == due
            due += registry.TRIAL_TYPES[trial.code].slot_s
        assert block.length_s == due
        # At least five quiet seconds between one trial's last window and the next cue.
        for before, after in zip(block.trials, block.trials[1:], strict=False):
            last = max([before.offset_s, *(action.at_s for action in before.actions)])
            assert after.offset_s - (last + registry.WINDOW_S) >= registry.QUIET_S
    minutes = sum(block.length_s for block in plan.blocks) / 60
    low, high = MINUTES[protocol]
    assert low <= minutes <= high


def test_the_script_is_seeded() -> None:
    first = registry.build_trial_plan(SESSION, "controls-p3", seed=7)
    assert registry.build_trial_plan(SESSION, "controls-p3", seed=7) == first
    other = registry.build_trial_plan(SESSION, "controls-p3", seed=8)
    order = [[trial.code for trial in block.trials] for block in first.blocks]
    assert [[trial.code for trial in block.trials] for block in other.blocks] != order


def test_gesture_negatives_are_labelled_under_their_own_false_alarm_category() -> None:
    expected = {
        "N1": "door",
        "N2": "wave",
        "N3": "held_up_shown",
        "N4": "reflection",
        "N9": "other",
        "N10": "walk_by",
    }
    for code, category in expected.items():
        kind = registry.TRIAL_TYPES[code]
        assert kind.actions == () and kind.distractor is not None
        assert distractor_category(kind.distractor) == category
    # Reach negatives are reaches that move no stock: events, never distractors.
    for code in ("N5", "N6", "N7", "N8"):
        kind = registry.TRIAL_TYPES[code]
        assert kind.distractor is None
        assert [action[0] for action in kind.actions] in (["touch_no_change"], ["rearrange"])


def test_the_checklist_has_a_clap_every_trial_and_an_end_with_a_blank_log() -> None:
    plan = registry.build_trial_plan(SESSION, "controls-p3", seed=7)
    rows = registry.checklist_rows(plan)
    assert all(list(row) == list(registry.CHECKLIST_COLUMNS) for row in rows)
    assert all(row["log"] == "" for row in rows)
    expected: list[tuple[str, str, str]] = []
    for block in plan.blocks:
        expected.append((str(block.block), "clap", "00:00"))
        for trial in block.trials:
            minutes, seconds = divmod(int(trial.offset_s), 60)
            expected.append((str(block.block), str(trial.trial), f"{minutes:02d}:{seconds:02d}"))
        minutes, seconds = divmod(int(block.length_s), 60)
        expected.append((str(block.block), "end", f"{minutes:02d}:{seconds:02d}"))
    assert [(row["block"], row["row"], row["at"]) for row in rows] == expected
    trial_rows = [row for row in rows if row["row"] not in ("clap", "end")]
    assert all(row["do"] == registry.TRIAL_TYPES[row["code"]].do for row in trial_rows)
    assert {row["file"] for row in rows} == {block.file for block in plan.blocks}
    text = json.dumps(rows).lower()
    assert "face" not in text


# --- The script command ---------------------------------------------------------------


def _spec(
    session: str,
    split: str,
    protocol: str,
    script_sha: str,
    zone_source: str,
    actors: tuple[str, ...] = ("actor-a",),
) -> dict[str, Any]:
    return {
        "session": session,
        "group": "synthetic-group",
        "split": split,
        "exposed": [],
        "site": "site-a",
        "camera": "camera-a",
        "actors": list(actors),
        "capture": {"path": "native_export", "timing_source": "decoded_pts"},
        "placement": {"setup": "close_shelf", "attested_by": None},
        "zone_source": zone_source,
        "protocol": {"name": protocol, "script_sha256": script_sha},
        "consent": {
            "consent_ref": None,
            "allowed_uses": ["local_eval", "numeric_features"],
            "people_in_frame_confirmed": False,
            "retention_until": "2099-12-31",
            "excluded_sources": [],
        },
    }


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _refused(capsys: pytest.CaptureFixture[str], call: Any) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        call()
    assert stopped.value.code == 2
    return capsys.readouterr().err


class Scripted:
    """A data root holding a scripted session: scripted, recorded (a few bytes per
    block) and registered before anyone views it."""

    def __init__(
        self,
        tmp_path: Path,
        *,
        session: str = SESSION,
        protocol: str = "controls-p3",
        split: str = "dev",
        zone_source: str = "drawn_by_person",
        unrecorded: frozenset[int] = frozenset(),
        script_sha: str | None = None,
        actors: tuple[str, ...] = ("actor-a",),
    ) -> None:
        self.tmp = tmp_path
        self.session = session
        self.root = tmp_path / "data-root"
        self.root.mkdir(exist_ok=True)
        self.registry = self.root / "registry.jsonl"
        flags = ["--session", session, "--protocol", protocol, "--seed", "7"]
        assert self.run("script", *flags) == 0
        self.folder = self.root / "protocols" / session
        plan_path = self.folder / "trial_plan.json"
        self.plan = registry.TrialPlan.model_validate_json(plan_path.read_text(encoding="utf-8"))
        self.footage = tmp_path / f"exports-{session}"
        self.footage.mkdir()
        for block in self.plan.blocks:
            if block.block not in unrecorded:
                data = f"synthetic recording {block.file}".encode()
                (self.footage / block.file).write_bytes(data)
        spec = _spec(session, split, protocol, script_sha or _sha(plan_path), zone_source, actors)
        spec_path = tmp_path / f"spec-{session}.json"
        spec_path.write_text(json.dumps(spec), encoding="utf-8")
        flags = ["--spec", str(spec_path), "--footage", str(self.footage)]
        assert self.run("register", *flags) == 0

    def run(self, *argv: str) -> int:
        return registry.main([argv[0], "--registry", str(self.registry), *argv[1:]])

    def log(self, cells: dict[tuple[int, str], str] | None = None, clap: str = str(CLAP)) -> Path:
        """The checklist with its log column filled: every clap time, then ``cells``."""
        with (self.folder / "checklist.csv").open(encoding="utf-8", newline="") as sheet:
            rows = list(csv.DictReader(sheet))
        for row in rows:
            if row["row"] == "clap":
                row["log"] = clap
            row["log"] = (cells or {}).get((int(row["block"]), row["row"]), row["log"])
        path = self.tmp / "operator-log.csv"
        text = io.StringIO()
        writer = csv.DictWriter(text, fieldnames=registry.CHECKLIST_COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
        path.write_text(text.getvalue(), encoding="utf-8")
        return path

    @property
    def template_path(self) -> Path:
        return self.root / "labels" / self.session / "labels.template.jsonl"

    def template(
        self, log: Path, *extra: str, out: Path | None = None, zone: list[str] = ZONE
    ) -> int:
        target = out or self.template_path
        flags = ["--session", self.session, "--operator-log", str(log)]
        flags += ["--setup", "close_cabinet_wall", "--zone", *zone, "--out", str(target), *extra]
        return self.run("labels-template", *flags)

    def durations(self) -> dict[str, float]:
        return {block.file: block.length_s + CLAP + TAIL for block in self.plan.blocks}

    def lines(self, path: Path | None = None) -> list[dict[str, Any]]:
        text = (path or self.template_path).read_text(encoding="utf-8")
        return [json.loads(line) for line in text.splitlines()]


@pytest.fixture
def probed(monkeypatch: pytest.MonkeyPatch) -> dict[str, float]:
    """Decoded durations by recording name, in place of decoding the stand-in bytes."""
    durations: dict[str, float] = {}

    def decoded(path: Path) -> float:
        return durations[path.name]

    monkeypatch.setattr(registry, "decoded_duration", decoded)
    return durations


def test_script_writes_the_plan_and_checklist_read_only_and_prints_its_sha(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    root.mkdir()
    reg = root / "registry.jsonl"
    flags = ["--registry", str(reg), "--session", SESSION, "--protocol", "controls-p3"]
    assert registry.main(["script", *flags, "--seed", "7"]) == 0
    out = capsys.readouterr().out
    folder = root / "protocols" / SESSION
    plan, checklist = folder / "trial_plan.json", folder / "checklist.csv"
    for path in (plan, checklist):
        assert not os.stat(path).st_mode & stat.S_IWRITE
    assert f"sha256 {_sha(plan)}" in out and "92 trials" in out
    built = registry.build_trial_plan(SESSION, "controls-p3", seed=7)
    assert json.loads(plan.read_text(encoding="utf-8")) == built.model_dump(mode="json")
    with checklist.open(encoding="utf-8", newline="") as sheet:
        assert list(csv.DictReader(sheet)) == registry.checklist_rows(built)
    # A script is written once, and only for a session not registered yet.
    assert "already" in _refused(capsys, lambda: registry.main(["script", *flags, "--seed", "8"]))
    assert not reg.exists()


def test_a_script_comes_before_registration_and_stays_out_of_git(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Scripted(tmp_path)
    flags = ["--session", SESSION, "--protocol", "controls-p3", "--seed", "8"]
    for path in data.folder.iterdir():
        path.chmod(stat.S_IREAD | stat.S_IWRITE)
        path.unlink()
    assert "registered" in _refused(capsys, lambda: data.run("script", *flags))
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    inside = ["--registry", str(repo / "registry.jsonl"), "--session", "p3-b"]
    said = _refused(capsys, lambda: registry.main(["script", *inside, *flags[2:]]))
    assert "inside the git checkout" in said
    assert sorted(path.name for path in repo.iterdir()) == [".git"]


# --- The labelling template --------------------------------------------------------------


def _trials(plan: registry.TrialPlan, *, moves: bool) -> list[tuple[int, Any]]:
    """Every trial, in plan order, that has (or has not) actions, with its block."""
    return [
        (block.block, trial)
        for block in plan.blocks
        for trial in block.trials
        if bool(trial.actions) == moves
    ]


def test_the_template_prefills_kind_window_zone_and_duration_from_the_plan(
    tmp_path: Path, probed: dict[str, float]
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    assert data.template(data.log()) == 0
    lines = data.lines()
    assert [line["clip"] for line in lines] == [block.clip for block in data.plan.blocks]
    for line, block in zip(lines, data.plan.blocks, strict=True):
        assert line["session"] == SESSION and line["split"] == "dev"
        assert line["setup"] == "close_cabinet_wall" and line["zone"] == [0.1, 0.1, 0.8, 0.8]
        assert line["duration_s"] == block.length_s + CLAP + TAIL
        expected = sorted(
            (action.kind, CLAP + action.at_s) for trial in block.trials for action in trial.actions
        )
        assert sorted((event["kind"], event["contact_s"]) for event in line["events"]) == expected
        for event in line["events"]:
            assert event["hand_box"] is None and event["product"] == ""
            assert event["start_s"] == event["contact_s"] - registry.WINDOW_S
            assert event["end_s"] == event["contact_s"] + registry.WINDOW_S
        # A gesture's window opens WINDOW_S before its cue and runs GESTURE_S past it.
        gestures = sorted(
            (
                trial.distractor,
                CLAP + trial.offset_s - registry.WINDOW_S,
                CLAP + trial.offset_s + registry.GESTURE_S,
            )
            for trial in block.trials
            if trial.distractor
        )
        distractors = [
            (item["what"], item["start_s"], item["end_s"]) for item in line["distractors"]
        ]
        assert sorted(distractors) == gestures
    # No label text a paid run would refuse (D12), and nothing a model said.
    assert clips_mentioning_faces(data.template_path) == frozenset()


def test_the_two_hands_template_has_two_coded_events_per_trial(
    tmp_path: Path, probed: dict[str, float]
) -> None:
    data = Scripted(tmp_path, session="p3m-a", protocol="multi-p3", actors=("actor-a", "actor-c"))
    probed.update(data.durations())
    assert data.template(data.log()) == 0
    lines = data.lines()
    assert {line["category"] for line in lines} == {"two_person", "no_withdrawal"}
    assert sum(len(line["events"]) for line in lines) == 30
    by_trial = Counter(
        (line["clip"], event["trial"], event["code"]) for line in lines for event in line["events"]
    )
    assert len(by_trial) == 15 and set(by_trial.values()) == {2}
    for line in lines:
        for code in ("M1", "M2"):
            for trial in {e["trial"] for e in line["events"] if e["code"] == code}:
                pair = [e for e in line["events"] if (e["code"], e["trial"]) == (code, trial)]
                # Both people act at one time: identical windows.
                assert len({(e["start_s"], e["contact_s"], e["end_s"]) for e in pair}) == 1
    # The labels loader reads the template (hand boxes still to draw aside).
    for line in lines:
        for event in line["events"]:
            event["hand_box"] = [0.4, 0.4, 0.1, 0.1]
    finished = tmp_path / "finished.jsonl"
    finished.write_text("".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8")
    assert sum(len(labels.events) for labels in load_labels(finished)) == 30


def test_script_tells_the_operator_a_two_person_plan_needs_two_people(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    root.mkdir()
    flags = ["--registry", str(root / "registry.jsonl"), "--session", "p3m-a"]
    assert registry.main(["script", *flags, "--protocol", "multi-p3", "--seed", "3"]) == 0
    out = capsys.readouterr().out
    assert "15 trials, 30 takes and put-backs" in out
    assert "9 two-person trials, 6 back-to-back trials" in out
    assert "two-person blocks: name both people" in out
    assert "Block set M: p3m-a.001 p3m-a.002 p3m-a.003 p3m-a.004" in out
    controls = ["--registry", str(root / "registry.jsonl"), "--session", "p3-z"]
    assert registry.main(["script", *controls, "--protocol", "controls-p3", "--seed", "3"]) == 0
    out = capsys.readouterr().out
    assert "two-person" not in out and "back-to-back" not in out and "Block set M" not in out


def test_the_operator_log_shifts_skips_and_flags_trials(
    tmp_path: Path, probed: dict[str, float]
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    moving = _trials(data.plan, moves=True)
    (shifted, moved), (skipped, gone), (flagged, odd) = moving[0], moving[1], moving[2]
    quiet, gesture = next(
        (block, trial) for block, trial in _trials(data.plan, moves=False) if trial.distractor
    )
    cells = {
        (shifted, str(moved.trial)): "+3",
        (skipped, str(gone.trial)): "skipped",
        (flagged, str(odd.trial)): "unclear",
        (quiet, str(gesture.trial)): "skipped",
    }
    assert data.template(data.log(cells)) == 0
    lines = {line["clip"]: line for line in data.lines()}

    def at(block: int) -> list[tuple[float, str]]:
        return [(e["contact_s"], e["kind"]) for e in lines[f"{SESSION}.{block:03d}"]["events"]]

    for action in moved.actions:
        assert (CLAP + action.at_s + 3, action.kind) in at(shifted)
    for action in gone.actions:
        assert CLAP + action.at_s not in [contact for contact, _ in at(skipped)]
    for action in odd.actions:
        assert (CLAP + action.at_s, "unclear") in at(flagged)
    starts = [item["start_s"] for item in lines[f"{SESSION}.{quiet:03d}"]["distractors"]]
    assert CLAP + gesture.offset_s - registry.WINDOW_S not in starts


def test_the_template_tells_the_labeller_to_resolve_unclear_events_before_adjudication(
    tmp_path: Path, probed: dict[str, float], capsys: pytest.CaptureFixture[str]
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    block, odd = _trials(data.plan, moves=True)[0]
    capsys.readouterr()
    assert data.template(data.log({(block, str(odd.trial)): "unclear"})) == 0
    unclear = sum(e["kind"] == "unclear" for line in data.lines() for e in line["events"])
    assert unclear == len(odd.actions) > 0
    said = " ".join(capsys.readouterr().out.split())
    assert f"{unclear} events are 'unclear'" in said
    assert "before adjudication" in said and "still unclear" in said


def test_an_operator_log_saved_from_excel_with_a_byte_order_mark_is_read(
    tmp_path: Path, probed: dict[str, float]
) -> None:
    # Excel's "CSV UTF-8" starts the file with a byte-order mark; the columns are the same.
    data = Scripted(tmp_path)
    probed.update(data.durations())
    plain = data.log({(1, "clap"): str(CLAP)})
    marked = tmp_path / "operator-log-excel.csv"
    marked.write_bytes(codecs.BOM_UTF8 + plain.read_bytes())
    assert data.template(marked) == 0
    from_excel = data.template_path.read_bytes()
    again = data.root / "labels" / data.session / "labels.plain.jsonl"
    assert data.template(plain, out=again) == 0
    assert from_excel == again.read_bytes()


def test_a_block_never_recorded_is_marked_skipped_on_its_clap_row(
    tmp_path: Path, probed: dict[str, float], capsys: pytest.CaptureFixture[str]
) -> None:
    data = Scripted(tmp_path, unrecorded=frozenset({2}))
    probed.update(data.durations())
    said = _refused(capsys, lambda: data.template(data.log()))
    assert "block 2" in said and "skipped" in said
    assert not data.template_path.exists()
    assert data.template(data.log({(2, "clap"): "skipped"})) == 0
    assert f"{SESSION}.002" not in [line["clip"] for line in data.lines()]


def _change_a_do_cell(path: Path) -> None:
    text = path.read_text(encoding="utf-8")
    first = registry.TRIAL_TYPES["P1"].do
    path.write_text(text.replace(first, first + " Twice.", 1), encoding="utf-8")


@pytest.mark.parametrize(
    "case,said",
    [
        ("a changed checklist", "checklist"),
        ("free text in the log", "code"),
        ("no clap time", "clap"),
        ("a recorded block marked skipped", "registered"),
        ("trials logged in a block never recorded", "never recorded"),
        ("a shift past half a minute", "code"),
        ("another plan", "script_sha256"),
        ("outside the data root", "data root"),
        ("a zone outside the frame", "frame-relative"),
    ],
)
def test_the_template_refuses_a_log_or_plan_it_cannot_trust(
    tmp_path: Path,
    probed: dict[str, float],
    capsys: pytest.CaptureFixture[str],
    case: str,
    said: str,
) -> None:
    data = Scripted(tmp_path, script_sha="0" * 64 if case == "another plan" else None)
    probed.update(data.durations())
    out = None
    zone = ZONE
    log = data.log()
    if case == "a changed checklist":
        _change_a_do_cell(log)
    elif case == "free text in the log":
        block, trial = _trials(data.plan, moves=True)[0]
        log = data.log({(block, str(trial.trial)): "took two by mistake"})
    elif case == "no clap time":
        log = data.log(clap="")
    elif case == "a recorded block marked skipped":
        log = data.log({(1, "clap"): "skipped"})
    elif case == "trials logged in a block never recorded":
        first = data.plan.blocks[0].trials[0]
        log = data.log({(1, "clap"): "skipped", (1, str(first.trial)): "+3"})
    elif case == "a shift past half a minute":
        block, trial = _trials(data.plan, moves=True)[0]
        log = data.log({(block, str(trial.trial)): "+45"})
    elif case == "outside the data root":
        out = tmp_path / "elsewhere" / "labels.jsonl"
    elif case == "a zone outside the frame":
        zone = ["0.5", "0.5", "0", "0.5"]
    assert said in _refused(capsys, lambda: data.template(log, out=out, zone=zone))
    assert not data.template_path.exists() and not (tmp_path / "elsewhere").exists()


# --- Checking the labels ------------------------------------------------------------------

HAND = [0.4, 0.4, 0.1, 0.1]


def _labelled(data: Scripted, change: Any = None) -> Path:
    """The template as a labeller leaves it: a hand box drawn on every event."""
    lines = data.lines()
    for line in lines:
        for event in line["events"]:
            event["hand_box"] = HAND
    if change is not None:
        change(lines)
    path = data.root / "labels" / data.session / "labels.jsonl"
    path.write_text("".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8")
    return path


def _validate(data: Scripted, labels: Path, *extra: str) -> int:
    return data.run("labels-validate", "--session", data.session, "--labels", str(labels), *extra)


def test_valid_labels_bind_to_their_session_and_open_the_adjudication_sheet(
    tmp_path: Path, probed: dict[str, float], capsys: pytest.CaptureFixture[str]
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    assert data.template(data.log()) == 0
    labels = _labelled(data)
    sheet = data.root / "truth" / "P3" / "sheet.csv"
    # Until its labels are checked, the session has none to adjudicate against.
    flags = ["--labels", str(labels), "--out", str(sheet)]
    assert "other labels" in _refused(capsys, lambda: data.run("sheet", *flags))
    capsys.readouterr()
    assert _validate(data, labels) == 0
    assert f"sha256 {_sha(labels)}" in capsys.readouterr().out
    loaded = registry.load_registry(data.registry)
    assert loaded.bound_labels[SESSION] == _sha(labels)
    assert [clip.session for clip in load_labels(labels)] == [SESSION] * len(data.plan.blocks)
    # Checking the same labels again binds nothing new.
    before = data.registry.read_bytes()
    assert _validate(data, labels) == 0
    assert data.registry.read_bytes() == before
    assert data.run("sheet", *flags) == 0


def _drop_a_hand_box(lines: list[dict[str, Any]]) -> None:
    next(line for line in lines if line["events"])["events"][0]["hand_box"] = None


def _longer(lines: list[dict[str, Any]]) -> None:
    lines[0]["duration_s"] += 5.0


def _rename(lines: list[dict[str, Any]]) -> None:
    lines[0]["clip"] = f"{SESSION}.1"


def _unmarked(lines: list[dict[str, Any]]) -> None:
    lines[0].pop("session")


def _held(lines: list[dict[str, Any]]) -> None:
    lines[0]["split"] = "holdout"


def _missing(lines: list[dict[str, Any]]) -> None:
    lines.pop()


def _downloaded_twice(lines: list[dict[str, Any]]) -> None:
    lines[0]["clip"] += "(1)"


@pytest.mark.parametrize(
    "change,extra,said",
    [
        (_drop_a_hand_box, (), "hand_box"),
        (_longer, (), "duration"),
        (_rename, (), "name"),
        (_unmarked, (), "session"),
        (_held, (), "split"),
        (_missing, (), "no labels"),
        (None, ("--helper-box", "0.1", "0.1", "0.8", "0.7"), "Helper's saved box"),
        (_downloaded_twice, (), "a name with '(' is a browser's second download"),
        (None, ("copy",), "(1).mp4 is a browser's second download"),
        (None, ("retake",), "prefix"),
    ],
)
def test_labels_validate_reports_every_problem_and_binds_nothing(
    tmp_path: Path,
    probed: dict[str, float],
    capsys: pytest.CaptureFixture[str],
    change: Any,
    extra: tuple[str, ...],
    said: str,
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    assert data.template(data.log()) == 0
    labels = _labelled(data, change)
    flags = list(extra)
    if extra in (("copy",), ("retake",)):
        first = data.plan.blocks[0]
        name = f"{first.clip}(1).mp4" if extra == ("copy",) else f"{first.clip}-retake.mp4"
        (data.footage / name).write_bytes(b"another export of the block")
        probed[name] = 1.0
        flags = ["--footage", str(data.footage)]
    before = data.registry.read_bytes()
    capsys.readouterr()
    assert _validate(data, labels, *flags) == 1
    assert said in capsys.readouterr().out
    assert data.registry.read_bytes() == before


def test_forget_takes_a_scripted_sessions_plan_log_template_and_labels(
    tmp_path: Path, probed: dict[str, float]
) -> None:
    data = Scripted(tmp_path)
    probed.update(data.durations())
    log = data.log()
    kept_log = data.folder / "operator-log.csv"
    kept_log.write_bytes(log.read_bytes())
    assert data.template(kept_log) == 0
    labels = _labelled(data)
    assert _validate(data, labels) == 0
    assert data.run("forget", SESSION, "--yes") == 0
    assert not data.folder.exists() and (data.root / "protocols").is_dir()
    assert not data.template_path.exists() and not labels.exists()
    loaded = registry.load_registry(data.registry)
    assert SESSION in loaded.forgotten and SESSION not in loaded.bound_labels


def test_a_helper_drawn_zone_must_be_checked_against_the_helpers_box(
    tmp_path: Path, probed: dict[str, float], capsys: pytest.CaptureFixture[str]
) -> None:
    data = Scripted(tmp_path, zone_source="helper_saved_box")
    probed.update(data.durations())
    assert data.template(data.log()) == 0
    labels = _labelled(data)
    capsys.readouterr()
    assert _validate(data, labels) == 1
    assert "--helper-box" in capsys.readouterr().out
    assert _validate(data, labels, "--helper-box", *ZONE) == 0


def test_the_decoded_duration_comes_from_the_recordings_own_timestamps(tmp_path: Path) -> None:
    path = tmp_path / "blank.mp4"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), 10, (64, 36))
    for _ in range(20):
        writer.write(np.zeros((36, 64, 3), dtype=np.uint8))
    writer.release()
    assert registry.decoded_duration(path) == pytest.approx(2.0, abs=0.15)
    (tmp_path / "empty.mp4").write_bytes(b"not a video")
    with pytest.raises(ValueError, match="no valid frame rate"):
        registry.decoded_duration(tmp_path / "empty.mp4")


def test_the_decoded_duration_is_timed_by_the_evaluators_own_footage_reader(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Stamps:
        """Twenty frames a tenth of a second apart, as Footage yields them."""

        fps = 10.0

        def __init__(self, path: Path) -> None:
            self.path = path

        def __iter__(self) -> Iterator[tuple[float, None]]:
            yield from ((index / 10, None) for index in range(20))

    class Unusable(Stamps):
        def __iter__(self) -> Iterator[tuple[float, None]]:
            yield 0.0, None
            raise ValueError("blank.mp4 has unusable presentation timestamps at decoded frame 1")

    monkeypatch.setattr(evaluation, "Footage", Stamps)
    assert registry.decoded_duration(tmp_path / "blank.mp4") == pytest.approx(2.0)
    # A recording the evaluators refuse is never bound to labels the seal then freezes.
    monkeypatch.setattr(evaluation, "Footage", Unusable)
    with pytest.raises(ValueError, match="unusable presentation timestamps"):
        registry.decoded_duration(tmp_path / "blank.mp4")
