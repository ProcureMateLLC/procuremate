"""The private dataset registry: sessions, consent, splits, adjudication sheets and truth v2.

Synthetic recordings and labels only: a recording here is a few bytes, never footage.
"""

from __future__ import annotations

import codecs
import csv
import hashlib
import io
import json
import os
import stat
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from scripts import dataset_registry as registry
from scripts.clip_contract import FrozenRoomCatalog
from scripts.event_labels import load_labels
from scripts.exact_clip_truth import load_exact_truth

DEV = "2026-01-01.10-00-00"
SECOND = "2026-01-01.10-05-00"
HELD = "2026-01-01.20-00-00"
HAND = [0.4, 0.4, 0.1, 0.1]


def _event(kind: str, start: float, product: str = "Synthetic Product 500 ml") -> dict[str, Any]:
    return {
        "kind": kind,
        "start_s": start,
        "contact_s": start + 0.5,
        "end_s": start + 1.0,
        "product": product,
        "hand_box": HAND,
    }


def _line(clip: str, events: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {
        "clip": clip,
        "split": "dev",
        "setup": "close_cabinet_wall",
        "body_visibility": "arm_or_hand_only",
        "zone": [0.1, 0.1, 0.8, 0.8],
        "duration_s": 20.0,
        "events": events,
        "distractors": [],
        **extra,
    }


def _labels(folder: Path) -> Path:
    """Three clips: two dev (take/put-back/touch; one take), one exposed former holdout."""
    folder.mkdir(parents=True, exist_ok=True)
    lines = [
        # The raw order is not time order: the loader sorts events by start.
        _line(DEV, [_event("putback", 8.0), _event("take", 2.0), _event("touch_no_change", 12.0)]),
        _line(SECOND, [_event("take", 3.0)]),
        _line(HELD, [_event("take", 4.0)], split="holdout"),
    ]
    path = folder / "labels.jsonl"
    path.write_text("".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8")
    return path


def _footage(folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    for clip in (DEV, SECOND, HELD):
        (folder / f"{clip}.mp4").write_bytes(f"synthetic recording {clip}".encode())
    # A browser's second download of a file is never registered.
    (folder / f"{DEV}(1).mp4").write_bytes(b"a duplicate download")
    return folder


def _consent(**changes: Any) -> dict[str, Any]:
    consent: dict[str, Any] = {
        "consent_ref": None,
        "allowed_uses": ["local_eval", "numeric_features"],
        "people_in_frame_confirmed": False,
        "retention_until": "2099-12-31",
        "excluded_sources": [],
    }
    consent.update(changes)
    return consent


def _spec(**changes: Any) -> dict[str, Any]:
    spec: dict[str, Any] = {
        "session": "synthetic-session",
        "group": "synthetic-group",
        "split": "dev",
        "exposed": [HELD],
        "site": "site-a",
        "camera": "camera-a",
        "actors": ["actor-a"],
        "capture": {"path": "native_export", "timing_source": "decoded_pts"},
        "placement": {"setup": "close_shelf", "attested_by": None},
        "zone_source": "labels",
        "protocol": {"name": "unscripted", "script_sha256": None},
        "consent": _consent(),
    }
    spec.update(changes)
    return spec


def _json(path: Path, value: object) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")
    return path


class Root:
    """A private data root in a temporary folder, with labelled synthetic footage."""

    def __init__(self, tmp_path: Path) -> None:
        self.tmp = tmp_path
        self.root = tmp_path / "data-root"
        self.root.mkdir()
        self.registry = self.root / "registry.jsonl"
        self.labels = _labels(tmp_path / "labels")
        self.footage = _footage(tmp_path / "downloads")

    def run(self, *argv: str) -> int:
        return registry.main([argv[0], "--registry", str(self.registry), *argv[1:]])

    def register(self, **spec: Any) -> int:
        path = _json(self.tmp / "specs" / "spec.json", _spec(**spec))
        flags = ["--spec", str(path), "--footage", str(self.footage), "--labels", str(self.labels)]
        return self.run("register", *flags)

    def loaded(self) -> registry.Registry:
        return registry.load_registry(self.registry)


def _refused(capsys: pytest.CaptureFixture[str], call: Any) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        call()
    assert stopped.value.code == 2
    return capsys.readouterr().err


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


# --- Registering a session --------------------------------------------------------


def test_register_writes_an_immutable_session_and_hardlinks_each_labelled_source(
    tmp_path: Path,
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    session = data.root / "sessions" / "synthetic-session" / "session.json"
    assert not os.stat(session).st_mode & stat.S_IWRITE
    recorded = json.loads(session.read_text(encoding="utf-8"))
    assert recorded["format"] == "cv-session-v1" and recorded["spec"] == _spec()
    sources = data.root / "sources" / "synthetic-session"
    # One per labelled clip, under its original name; never the duplicate download.
    names = sorted(path.name for path in sources.iterdir())
    assert names == [f"{clip}.mp4" for clip in (DEV, SECOND, HELD)]
    for clip in (DEV, SECOND, HELD):
        assert os.path.samefile(sources / f"{clip}.mp4", data.footage / f"{clip}.mp4")
    [line] = data.registry.read_text(encoding="utf-8").splitlines()
    entry = json.loads(line)
    assert entry["record"] == "session" and entry["session_sha256"] == _sha(session)
    assert entry["labels_sha256"] == _sha(data.labels)
    assert {s["clip"]: (s["sha256"], s["split"]) for s in entry["sources"]} == {
        DEV: (_sha(data.footage / f"{DEV}.mp4"), "dev"),
        SECOND: (_sha(data.footage / f"{SECOND}.mp4"), "dev"),
        # Already inspected before registration: regression-exposed, never a holdout again.
        HELD: (_sha(data.footage / f"{HELD}.mp4"), "regression-exposed"),
    }
    assert entry["consent"] == _consent()
    found = data.loaded().source(_sha(data.footage / f"{DEV}.mp4"))
    assert found is not None and found[0].name == "synthetic-session" and found[1].clip == DEV


def test_a_session_is_registered_once_and_a_recording_belongs_to_one_session(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    before = data.registry.read_bytes()
    assert "already registered" in _refused(capsys, data.register)
    said = _refused(capsys, lambda: data.register(session="another-session"))
    assert "already registered in session synthetic-session" in said
    assert data.registry.read_bytes() == before
    assert not (data.root / "sessions" / "another-session").exists()
    assert not (data.root / "sources" / "another-session").exists()


@pytest.mark.parametrize(
    "changes,said",
    [
        ({"exposed": []}, "holdout"),  # the labels' former holdout registered as dev
        # A dev-labelled clip registered exposed: the evaluators would still call it dev.
        ({"exposed": [HELD, DEV]}, "exposure from its labels"),
        ({"exposed": [HELD, "2027"]}, "matches no recording"),
        ({"consent": _consent(excluded_sources=[f"{DEV}.MP4"])}, "excluded_sources"),
        ({"actors": ["reviewer_b"]}, "actors"),
        ({"site": "a named place"}, "site"),
        ({"session": "Bad Name"}, "session"),
        ({"split": "regression-exposed"}, "split"),
        ({"consent": _consent(allowed_uses=["local_eval", "local_eval"])}, "allowed_uses"),
        ({"consent": _consent(allowed_uses=["cloud_upload"])}, "allowed_uses"),
        ({"consent": _consent(retention_until="next year")}, "retention_until"),
        ({"unexpected": True}, "unexpected"),
    ],
)
def test_a_spec_is_strict_and_assigns_splits_before_anyone_views_the_video(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], changes: dict[str, Any], said: str
) -> None:
    data = Root(tmp_path)
    assert said in _refused(capsys, lambda: data.register(**changes))
    assert not data.registry.exists()
    assert not (data.root / "sources").exists() and not (data.root / "sessions").exists()


def test_a_two_person_session_is_registered_only_under_two_actors(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    flags = ["--session", "synthetic-session", "--protocol", "multi-p3", "--seed", "1"]
    assert data.run("script", *flags) == 0
    said = _refused(capsys, data.register)
    assert (
        "protocols/synthetic-session/trial_plan.json has two-person blocks, but the spec names "
        "one actor: add the second person's pseudonym to actors"
    ) in said
    assert not data.registry.exists()
    assert not (data.root / "sources").exists() and not (data.root / "sessions").exists()
    # One pseudonym twice is still one person.
    assert "names one actor" in _refused(capsys, lambda: data.register(actors=["actor-a"] * 2))
    assert data.register(actors=["actor-a", "actor-c"]) == 0


def test_a_one_person_plan_needs_one_actor(tmp_path: Path) -> None:
    data = Root(tmp_path)
    flags = ["--session", "synthetic-session", "--protocol", "controls-p3", "--seed", "1"]
    assert data.run("script", *flags) == 0
    assert data.register() == 0


def test_a_registry_that_lists_a_recording_twice_is_refused(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    [line] = data.registry.read_text(encoding="utf-8").splitlines()
    twin = json.loads(line)
    twin["session"] = "twin-session"
    data.registry.write_text(line + "\n" + json.dumps(twin) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="registered twice"):
        data.loaded()
    # Another recording under a clip name already taken is refused too: consent and
    # truth find a recording by its clip name when they have no hash.
    for source in twin["sources"]:
        source["sha256"] = hashlib.sha256(source["sha256"].encode()).hexdigest()
    data.registry.write_text(line + "\n" + json.dumps(twin) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="a clip is registered twice"):
        data.loaded()


def _register_unlabelled(data: Root, session: str, *recordings: str) -> Path:
    """A session registered without labels: each recording is the clip named by its stem."""
    footage = data.tmp / f"footage-{session}"
    footage.mkdir()
    for name in recordings:
        (footage / name).write_bytes(f"synthetic recording {session} {name}".encode())
    spec = _json(data.tmp / "specs" / f"{session}.json", _spec(session=session, exposed=[]))
    assert data.run("register", "--spec", str(spec), "--footage", str(footage)) == 0
    return footage


def test_a_clip_name_belongs_to_one_session(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    before = data.registry.read_bytes()
    footage = tmp_path / "footage-other"
    footage.mkdir()
    (footage / f"{DEV}.mp4").write_bytes(b"another recording with the same name")
    spec = _json(tmp_path / "specs" / "other.json", _spec(session="other-session", exposed=[]))
    flags = ["register", "--spec", str(spec), "--footage", str(footage)]
    said = _refused(capsys, lambda: data.run(*flags))
    assert f"{DEV}: a clip of that name is already registered in session synthetic-session" in said
    assert data.registry.read_bytes() == before


def test_a_data_root_inside_a_git_checkout_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    (data.root / ".git").mkdir()
    assert "inside the git checkout" in _refused(capsys, data.register)
    assert sorted(path.name for path in data.root.iterdir()) == [".git"]


def test_a_missing_labelled_recording_is_refused_before_anything_is_linked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    (data.footage / f"{SECOND}.mp4").unlink()
    assert SECOND in _refused(capsys, data.register)
    assert not (data.root / "sources").exists() and not data.registry.exists()


# --- An unscripted overnight session's labels (P5, PM-488) -------------------------------

#: Three 150-second segments of one overnight recording, named as the camera exports them.
OVERNIGHT = ("2026-10-25.22-00-00", "2026-10-25.22-02-30", "2026-10-25.22-05-00")
#: The operator's notes, out of time order, with a blank row: codes only.
NOTES = [
    ("2026-10-25 22:06:00", "ir_switch"),
    ("2026-10-25 22:02:45", "positive_take"),
    ("2026-10-25 22:00:20", "walked_past"),
    ("", ""),
    ("2026-10-25 22:04:50", "positive_putback"),
    ("2026-10-25 22:07:20", "door"),
    ("2026-10-25 22:05:55", "light_off"),
]
OPERATOR = "the operator at the shelf (operator note)"


def _blank_video(path: Path, shade: int, frames: int = 750) -> None:
    """A tiny one-shade recording, five frames a second: ``frames`` / 5 seconds long.
    Each shade makes another file, as each segment of a real export is."""
    import cv2
    import numpy as np

    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), 5, (64, 36))
    for _ in range(frames):
        writer.write(np.full((36, 64, 3), shade, dtype=np.uint8))
    writer.release()


def _notes(
    path: Path, rows: list[tuple[str, str]] = NOTES, header: str = "local_time,code"
) -> Path:
    path.write_text(
        header + "\n" + "".join(f"{when},{code}\n" for when, code in rows), encoding="utf-8"
    )
    return path


class Overnight(Root):
    """A data root holding an unscripted overnight session, registered before anyone
    views it: three blank 150-second segments named by their start times."""

    session = "p5-night-a"

    def __init__(self, tmp_path: Path, names: tuple[str, ...] = OVERNIGHT, **spec: Any) -> None:
        super().__init__(tmp_path)
        footage = tmp_path / "overnight-export"
        footage.mkdir()
        for shade, name in enumerate(names):
            _blank_video(footage / f"{name}.mp4", 40 * shade)
        changes = {"session": self.session, "exposed": [], "zone_source": "drawn_by_person"}
        path = _json(tmp_path / "specs" / "overnight.json", _spec(**{**changes, **spec}))
        assert self.run("register", "--spec", str(path), "--footage", str(footage)) == 0
        self.out = self.root / "labels" / self.session / "labels.template.jsonl"

    def template(self, notes: Path, *extra: str, out: Path | None = None) -> int:
        flags = ["--session", self.session, "--setup", "close_cabinet_wall"]
        flags += ["--notes", str(notes), "--out", str(out or self.out), *extra]
        if "--helper-box" not in extra:
            flags += ["--zone", "0.1", "0.1", "0.8", "0.8"]
        return self.run("labels-idle-template", *flags)

    def lines(self) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.out.read_text(encoding="utf-8").splitlines()]


def test_an_overnight_export_and_its_notes_become_one_labels_line_per_recording(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Overnight(tmp_path)
    capsys.readouterr()
    assert data.template(_notes(tmp_path / "notes.csv")) == 0
    said = capsys.readouterr().out
    assert "3 recordings, " in said and "2 positive controls, 6 presence windows" in said
    assert "2 light or infrared changes (environment, kept in idle time)" in said
    assert "2 events still need a hand box" in said
    first, second, third = data.lines()
    assert [line["clip"] for line in (first, second, third)] == list(OVERNIGHT)
    for line in (first, second, third):
        assert line["duration_s"] == pytest.approx(150.0, abs=0.3)
        assert (line["session"], line["split"], line["setup"]) == (
            data.session,
            "dev",
            "close_cabinet_wall",
        )
        assert (line["zone"], line["body_visibility"]) == ([0.1, 0.1, 0.8, 0.8], "none")
    end = first["duration_s"]
    # Someone walked past 20 seconds in: a minute either side, cut at the file's start.
    # The operator coming for the take 15 seconds into the next file reaches back into
    # this one, so its last 45 seconds are not idle either.
    assert first["events"] == [] and first["environment"] == []
    assert first["distractors"] == [
        {"start_s": 0.0, "end_s": 80.0, "what": "walked_past (operator note)"},
        {"start_s": 105.0, "end_s": end, "what": f"positive_take: {OPERATOR}"},
    ]
    # The positive controls, in the second file at their offsets, for the labeller to box,
    # each inside the operator's own minute either side.
    assert second["events"] == [
        {
            "kind": "take",
            "start_s": 13.0,
            "contact_s": 15.0,
            "end_s": 17.0,
            "product": "",
            "hand_box": None,
        },
        {
            "kind": "putback",
            "start_s": 138.0,
            "contact_s": 140.0,
            "end_s": 142.0,
            "product": "",
            "hand_box": None,
        },
    ]
    assert second["distractors"] == [
        {"start_s": 0.0, "end_s": 75.0, "what": f"positive_take: {OPERATOR}"},
        {"start_s": 80.0, "end_s": second["duration_s"], "what": f"positive_putback: {OPERATOR}"},
    ]
    assert second["environment"] == []
    # The put-back's operator window runs on into the third file; the door's is cut at
    # its end. The infrared switch and the light change stay in idle time.
    assert third["distractors"] == [
        {"start_s": 0.0, "end_s": 50.0, "what": f"positive_putback: {OPERATOR}"},
        {"start_s": 80.0, "end_s": third["duration_s"], "what": "door (operator note)"},
    ]
    assert third["environment"] == [
        {"t": 55.0, "code": "light_off"},
        {"t": 60.0, "code": "ir_switch"},
    ]
    assert third["events"] == []


def test_notes_are_codes_inside_a_recording(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Overnight(tmp_path)
    outside = _notes(tmp_path / "late.csv", [("2026-10-25 22:08:00", "door")])
    said = _refused(capsys, lambda: data.template(outside))
    assert "notes line 2: 2026-10-25 22:08:00 falls in no recording of session p5-night-a" in said
    words = _notes(tmp_path / "words.csv", [("2026-10-25 22:00:05", "a neighbour walked past")])
    assert "line 2: code is one of walked_past" in _refused(capsys, lambda: data.template(words))
    clock = _notes(tmp_path / "clock.csv", [("about 22:00", "door")])
    assert "local_time is YYYY-MM-DD HH:MM:SS" in _refused(capsys, lambda: data.template(clock))
    extra = _notes(tmp_path / "extra.csv", [], header="local_time,code,note")
    assert "its columns are local_time, code exactly" in _refused(
        capsys, lambda: data.template(extra)
    )
    assert not data.out.exists()


def test_the_idle_template_is_written_only_in_the_data_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Overnight(tmp_path)
    notes = _notes(tmp_path / "notes.csv")
    inside_git = Path(__file__).resolve().parent / "idle-labels.template.jsonl"
    said = _refused(capsys, lambda: data.template(notes, out=inside_git))
    assert "inside the git checkout" in said and not inside_git.exists()
    elsewhere = tmp_path / "elsewhere" / "labels.jsonl"
    assert "belongs inside the data root" in _refused(
        capsys, lambda: data.template(notes, out=elsewhere)
    )
    assert data.template(notes) == 0
    assert "never overwritten" in _refused(capsys, lambda: data.template(notes))


def test_the_idle_template_refuses_what_it_cannot_time(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    notes = _notes(tmp_path / "notes.csv")
    for name in ("renamed", "boxed", "scripted"):
        (tmp_path / name).mkdir()
    renamed = Overnight(tmp_path / "renamed", names=("overnight-part-1",))
    said = _refused(capsys, lambda: renamed.template(notes))
    assert "carries no start time YYYY-MM-DD.HH-MM-SS" in said
    boxed = Overnight(tmp_path / "boxed", zone_source="helper_saved_box")
    assert "--helper-box" in _refused(capsys, lambda: boxed.template(notes))
    box = ["--helper-box", "0.2", "0.2", "0.5", "0.5"]
    assert boxed.template(notes, *box) == 0
    assert {tuple(line["zone"]) for line in boxed.lines()} == {(0.2, 0.2, 0.5, 0.5)}
    scripted = Root(tmp_path / "scripted")
    flags = ["--session", "synthetic-session", "--protocol", "controls-p3", "--seed", "1"]
    assert scripted.run("script", *flags) == 0
    plan = scripted.root / "protocols" / "synthetic-session" / "trial_plan.json"
    assert scripted.register(protocol={"name": "controls-p3", "script_sha256": _sha(plan)}) == 0
    out = scripted.root / "labels" / "idle.jsonl"
    flags = ["--session", "synthetic-session", "--setup", "close_cabinet_wall", "--zone"]
    flags += ["0.1", "0.1", "0.8", "0.8", "--notes", str(notes), "--out", str(out)]
    assert "use labels-template" in _refused(
        capsys, lambda: scripted.run("labels-idle-template", *flags)
    )


def test_boxed_idle_labels_validate_and_load_where_the_evaluators_read_them(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from scripts import evaluate_event_detection
    from scripts.event_labels import parse_labels

    data = Overnight(tmp_path)
    assert data.template(_notes(tmp_path / "notes.csv")) == 0
    lines = data.lines()
    labels = data.root / "labels" / data.session / "labels.jsonl"
    # The labeller has not boxed the positive controls yet: nothing is bound.
    labels.write_text(data.out.read_text(encoding="utf-8"), encoding="utf-8")
    capsys.readouterr()
    assert data.run("labels-validate", "--session", data.session, "--labels", str(labels)) == 1
    assert "2 events have no hand_box" in capsys.readouterr().out
    for line in lines:
        for event in line["events"]:
            event["hand_box"] = HAND
    text = "".join(json.dumps(line) + "\n" for line in lines)
    labels.write_text(text, encoding="utf-8")
    assert data.run("labels-validate", "--session", data.session, "--labels", str(labels)) == 0
    assert data.loaded().validated_labels[data.session] == _sha(labels)
    # Both evaluators' loaders read the lines as they are, the environment key ignored.
    for clips in (parse_labels(text), evaluate_event_detection.load_labels(labels)):
        assert [clip.clip for clip in clips] == list(OVERNIGHT)
        assert [len(clip.events) for clip in clips] == [0, 2, 0]
        assert [len(clip.distractors) for clip in clips] == [2, 2, 2]


def test_an_unscripted_sessions_names_carry_their_start_time(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Overnight(tmp_path, names=("overnight-part-1",))
    line = _line("overnight-part-1", [], session=data.session, duration_s=20.0)
    labels = _json(data.root / "labels" / "named.jsonl", line)
    capsys.readouterr()
    assert data.run("labels-validate", "--session", data.session, "--labels", str(labels)) == 1
    said = capsys.readouterr().out
    assert "overnight-part-1: the name is not p5-night-a.<NNN> and carries no start time" in said


def test_an_infrared_switch_never_shrinks_the_idle_time(tmp_path: Path) -> None:
    from scripts.reviewer_scorecard import false_cards_near_environment, idle_intervals

    data = Overnight(tmp_path)
    notes = [("2026-10-25 22:06:00", "ir_switch")]
    assert data.template(_notes(tmp_path / "notes.csv", notes)) == 0
    [*_, line] = data.lines()
    assert line["environment"] == [{"t": 60.0, "code": "ir_switch"}]
    assert idle_intervals(line) == [(0.0, line["duration_s"])]
    assert idle_intervals({**line, "environment": []}) == idle_intervals(line)
    # A false card at the switch counts against the idle bar, and is shown beside it.
    assert false_cards_near_environment(line, [60.5]) == 1
    # As a distractor, the same note would have hidden that time from the idle bar.
    hidden = {**line, "distractors": [{"start_s": 59.0, "end_s": 61.0, "what": "ir_switch"}]}
    assert idle_intervals(hidden) == [(121.0, line["duration_s"])]


def test_a_recording_across_a_daylight_saving_change_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # US clocks fall back at 02:00 on 2026-11-01: 01:59 to 02:01:30 local is not one span.
    data = Overnight(tmp_path, names=("2026-11-01.01-59-00",))
    notes = _notes(tmp_path / "notes.csv", [("2026-11-01 01:59:30", "walked_past")])
    said = _refused(capsys, lambda: data.template(notes))
    assert "session p5-night-a's recordings: the recordings run across the daylight" in said
    assert "change at 2026-11-01 02:00" in said and "--notes" not in said
    assert not data.out.exists()
    assert registry.us_clock_changes(2027) == (
        registry.datetime(2027, 3, 14, 2),
        registry.datetime(2027, 11, 7, 2),
    )


def test_recordings_whose_clock_times_overlap_are_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A clock that fell back names the second segment inside the first one's span.
    names = ("2026-10-25.22-00-00", "2026-10-25.22-01-00")
    data = Overnight(tmp_path, names=names)
    said = _refused(capsys, lambda: data.template(_notes(tmp_path / "notes.csv", [])))
    assert f"{names[0]} and {names[1]} overlap by 90 s on the camera's clock" in said
    assert "session p5-night-a's recordings:" in said and not data.out.exists()
    # A second's slack, as in a recording's duration, is not an overlap.
    assert registry.idle_clock_problem([(names[0], 61.0), (names[1], 150.0)]) is None


# --- Installations: the reach judge's groups ----------------------------------------


def _mount(name: str = "install-a", **changes: Any) -> dict[str, Any]:
    """An installation as a spec names it: an internal mount, attested, and the first
    day of its recordings."""
    mount: dict[str, Any] = {
        "name": name,
        "kind": "internal_mount",
        "recorded_from": "2026-10-09",
        "attested_by": "reviewer_a",
    }
    mount.update(changes)
    return mount


def test_an_installation_is_an_optional_camera_mount_read_back_from_the_session(
    tmp_path: Path,
) -> None:
    data = Root(tmp_path)
    assert data.register(installation=_mount()) == 0
    session = data.loaded().sessions["synthetic-session"]
    record = registry.read_session(data.root, session)
    mount = record.spec.installation
    assert mount is not None
    assert (mount.name, mount.kind, mount.attested_by) == (
        "install-a",
        "internal_mount",
        "reviewer_a",
    )
    assert mount.first_day == date(2026, 10, 9)
    path = data.root / "sessions" / "synthetic-session" / "session.json"
    assert json.loads(path.read_text(encoding="utf-8"))["spec"]["installation"] == _mount()


def test_a_session_without_an_installation_is_written_as_given(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    path = data.root / "sessions" / "synthetic-session" / "session.json"
    # The same bytes as before installations existed: the key is not invented.
    assert "installation" not in json.loads(path.read_text(encoding="utf-8"))["spec"]
    session = data.loaded().sessions["synthetic-session"]
    assert registry.read_session(data.root, session).spec.installation is None


@pytest.mark.parametrize(
    "changes,said",
    [
        # A customer site is never an installation: a mount is named install-<x>.
        ({"installation": _mount("site-a")}, "installation"),
        ({"installation": _mount("Pantry Shelf")}, "installation"),
        ({"installation": _mount("install-")}, "installation"),
        # A bare name says nothing about whose mount it is, or when it was recorded.
        ({"installation": "install-a"}, "installation"),
        # Only an internal mount, attested by an allowlisted adjudicator, is one:
        # facility footage never trains anything (plan section 3.2).
        ({"installation": _mount(kind="customer_site")}, "internal_mount"),
        ({"installation": _mount(attested_by=None)}, "attested_by"),
        ({"installation": _mount(attested_by="someone")}, "attested_by"),
        ({"installation": {k: v for k, v in _mount().items() if k != "kind"}}, "kind"),
        # When it was recorded decides which feature registration it may test.
        ({"installation": _mount(recorded_from="2026-13-01")}, "recorded_from"),
        ({"installation": _mount(recorded_from="12 Oct 2026")}, "recorded_from"),
        ({"installation": {k: v for k, v in _mount().items() if k != "recorded_from"}}, "recorded"),
        ({"installation": _mount(recorded_from="2099-01-01")}, "after today"),
        # One mount at one position: a mixed placement spans several.
        (
            {"installation": _mount(), "placement": {"setup": "mixed", "attested_by": None}},
            "one mount",
        ),
    ],
)
def test_an_installation_names_one_mount_by_pseudonym(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], changes: dict[str, Any], said: str
) -> None:
    data = Root(tmp_path)
    assert said in _refused(capsys, lambda: data.register(**changes))
    assert not data.registry.exists()


def test_training_is_a_use_a_session_is_given_explicitly_never_by_default(tmp_path: Path) -> None:
    assert "training" in registry.USES and "training" in registry.CONSENTED_USES
    data = Root(tmp_path)
    assert data.register() == 0
    recordings = {DEV: _sha(data.footage / f"{DEV}.mp4")}
    [refused] = registry.consent_refusals(data.loaded(), "training", recordings, today=TODAY)
    assert "does not allow training" in refused


def test_a_session_record_is_read_only_at_its_registered_hash(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register(installation=_mount()) == 0
    session = data.loaded().sessions["synthetic-session"]
    path = data.root / "sessions" / "synthetic-session" / "session.json"
    os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
    path.write_text(path.read_text(encoding="utf-8").replace("install-a", "install-b"), "utf-8")
    with pytest.raises(ValueError, match="sha256"):
        registry.read_session(data.root, session)
    path.unlink()
    with pytest.raises(ValueError, match="session.json"):
        registry.read_session(data.root, session)


# --- Consent ----------------------------------------------------------------------

PAID = ["local_eval", "numeric_features", "gemini_paid_upload"]
TODAY = date(2026, 10, 9)


def _recordings(data: Root, *clips: str) -> dict[str, str | None]:
    return {clip: _sha(data.footage / f"{clip}.mp4") for clip in clips}


def _with_consent(data: Root, **changes: Any) -> registry.Registry:
    path = _json(data.tmp / "consent.json", _consent(**changes))
    assert data.run("consent", "--session", "synthetic-session", "--consent", str(path)) == 0
    return data.loaded()


def test_consent_is_recorded_later_without_touching_the_immutable_session(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    session = data.root / "sessions" / "synthetic-session" / "session.json"
    before = _sha(session)
    answer = {"consent_ref": "consent-2026-10-09", "allowed_uses": PAID}
    loaded = _with_consent(data, **answer, people_in_frame_confirmed=True)
    assert _sha(session) == before
    assert loaded.sessions["synthetic-session"].consent.consent_ref == "consent-2026-10-09"
    assert len(data.registry.read_text(encoding="utf-8").splitlines()) == 2
    path = data.tmp / "consent.json"
    flags = ["consent", "--session", "nobody", "--consent", str(path)]
    assert "nobody" in _refused(capsys, lambda: data.run(*flags))
    # An exclusion names one of the session's recordings exactly, or it would exclude nothing.
    before = data.registry.read_bytes()
    typo = _json(data.tmp / "typo.json", _consent(excluded_sources=[f"{SECOND}.mp"]))
    flags = ["consent", "--session", "synthetic-session", "--consent", str(typo)]
    said = _refused(capsys, lambda: data.run(*flags))
    assert "excluded_sources" in said and f"{SECOND}.mp" in said
    assert data.registry.read_bytes() == before


def test_paid_upload_needs_the_use_a_consent_ref_and_confirmed_people(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    use: registry.Use = "gemini_paid_upload"
    recordings = _recordings(data, DEV, SECOND)
    # As registered: local evaluation and numeric features only (D12).
    refused = registry.consent_refusals(data.loaded(), use, recordings, today=TODAY)
    assert len(refused) == 2 and all("does not allow gemini_paid_upload" in r for r in refused)
    # The use without a consent reference is still refused.
    loaded = _with_consent(data, allowed_uses=PAID, people_in_frame_confirmed=True)
    refused = registry.consent_refusals(loaded, use, recordings, today=TODAY)
    assert refused and all("consent_ref" in r for r in refused)
    loaded = _with_consent(data, allowed_uses=PAID, consent_ref="ref-1")
    refused = registry.consent_refusals(loaded, use, recordings, today=TODAY)
    assert refused and all("people in frame" in r for r in refused)
    loaded = _with_consent(
        data, allowed_uses=PAID, consent_ref="ref-1", people_in_frame_confirmed=True
    )
    assert registry.consent_refusals(loaded, use, recordings, today=TODAY) == []


def test_paid_upload_never_sends_an_excluded_recording_or_a_clip_whose_labels_mention_faces(
    tmp_path: Path,
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    loaded = _with_consent(
        data,
        allowed_uses=PAID,
        consent_ref="ref-1",
        people_in_frame_confirmed=True,
        excluded_sources=[f"{SECOND}.mp4"],
    )
    use: registry.Use = "gemini_paid_upload"
    recordings = _recordings(data, DEV, SECOND)
    [refused] = registry.consent_refusals(loaded, use, recordings, today=TODAY)
    assert SECOND in refused and "leaves it out" in refused
    faces = frozenset({DEV})
    both = registry.consent_refusals(loaded, use, recordings, faces=faces, today=TODAY)
    assert any(DEV in said and "face" in said for said in both)
    # Faces bar paid upload only; numeric features stay on this machine.
    local = registry.consent_refusals(
        loaded, "numeric_features", recordings, faces=faces, today=TODAY
    )
    assert local == []


def test_numeric_features_need_the_use_but_no_consent_ref(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    recordings = _recordings(data, DEV)
    use: registry.Use = "numeric_features"
    assert registry.consent_refusals(data.loaded(), use, recordings, today=TODAY) == []
    loaded = _with_consent(data, allowed_uses=["local_eval"])
    [refused] = registry.consent_refusals(loaded, use, recordings, today=TODAY)
    assert "does not allow numeric_features" in refused


def test_an_unregistered_recording_and_a_lapsed_retention_are_refused(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    loaded = data.loaded()
    use: registry.Use = "numeric_features"
    stranger: dict[str, str | None] = {"2026-02-02.00-00-00": "0" * 64}
    [unknown] = registry.consent_refusals(loaded, use, stranger, today=TODAY)
    assert "no registered session" in unknown
    recordings = _recordings(data, DEV)
    [lapsed] = registry.consent_refusals(loaded, use, recordings, today=date(2100, 1, 1))
    assert "retention" in lapsed
    # A palm record kept before recordings were hashed is found by its registered clip.
    assert registry.consent_refusals(loaded, use, {DEV: None}, today=TODAY) == []


def test_the_consent_basis_names_each_session_once(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    recordings = _recordings(data, DEV, SECOND)
    lines = registry.consent_basis(data.loaded(), "numeric_features", recordings)
    assert lines[0].startswith("Consent basis (numeric_features): registry sha256 ")
    [session] = lines[1:]
    assert "synthetic-session: 2 clips; consent_ref none" in session
    assert "people in frame confirmed: no" in session and "retention until 2099-12-31" in session


# --- Verifying and forgetting ------------------------------------------------------


def test_verify_rehashes_everything_and_flags_a_lapsed_retention(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    root = data.root
    assert registry.verify_registry(root, data.loaded(), today=TODAY) == []
    lapsed = registry.verify_registry(root, data.loaded(), today=date(2100, 1, 1))
    assert len(lapsed) == 1 and "retention_until 2099-12-31 has passed" in lapsed[0]
    link = root / "sources" / "synthetic-session" / f"{SECOND}.mp4"
    link.unlink()
    link.write_bytes(b"another recording under the same name")
    [changed] = registry.verify_registry(root, data.loaded(), today=TODAY)
    assert SECOND in changed and "sha256" in changed
    assert data.run("verify") == 1


def test_forget_is_a_dry_run_until_told_and_then_removes_every_link(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    root = data.root
    run = root / "runs" / "R1"
    (run / "replies").mkdir(parents=True)
    (run / "replies" / f"{DEV}.every-0.2s.json").write_text("{}", encoding="utf-8")
    (run / "receipt.txt").write_text(f"... {SECOND} ...", encoding="utf-8")
    (run / "outcomes.json").write_text("no clip of the session", encoding="utf-8")
    features = root / "runs" / "features"
    features.mkdir()
    (features / "candidate-features.jsonl").write_text(
        json.dumps({"clip": HELD, "entry_s": 1.0}) + "\n", encoding="utf-8"
    )
    (root / "PROGRESS.md").write_text(f"notes about {DEV}", encoding="utf-8")
    (root / "plan").mkdir()
    (root / "plan" / "plan.md").write_text(f"cohort {DEV}", encoding="utf-8")
    capsys.readouterr()
    assert data.run("forget", "synthetic-session") == 0
    assert "dry run" in capsys.readouterr().out
    assert (root / "sources" / "synthetic-session").exists()

    assert data.run("forget", "synthetic-session", "--yes") == 0
    out = capsys.readouterr().out
    assert not (root / "sources" / "synthetic-session").exists()
    assert not (root / "sessions" / "synthetic-session").exists()
    # The data root's own folders stay, emptied or not.
    assert (root / "sources").is_dir() and (root / "sessions").is_dir()
    assert not (run / "replies" / f"{DEV}.every-0.2s.json").exists()
    assert not (run / "receipt.txt").exists()
    assert not (features / "candidate-features.jsonl").exists()
    # Files naming none of its clips, the operator's notes and the plan stay.
    assert (run / "outcomes.json").exists()
    assert (root / "PROGRESS.md").exists() and (root / "plan" / "plan.md").exists()
    # The data root's names are gone; the originals it linked are named, never deleted.
    for clip in (DEV, SECOND, HELD):
        original = data.footage / f"{clip}.mp4"
        assert original.exists() and os.stat(original).st_nlink == 1
    assert "3 recordings still have other names outside the data root" in out
    assert str(data.footage.resolve()) in out
    # A hashes-only tombstone, and a registry that no longer names the session's clips.
    tombstone = (root / "tombstones" / "synthetic-session.json").read_text(encoding="utf-8")
    listed = data.registry.read_text(encoding="utf-8")
    for clip in (DEV, SECOND, HELD):
        assert clip not in tombstone and clip not in listed
    assert _sha(data.footage / f"{DEV}.mp4") in tombstone
    [line] = listed.splitlines()
    assert json.loads(line)["record"] == "forgotten"
    loaded = data.loaded()
    assert dict(loaded.sessions) == {} and "synthetic-session" in loaded.forgotten
    assert registry.verify_registry(root, loaded, today=TODAY) == []
    # A forgotten session is never registered again under its name.
    with pytest.raises(SystemExit):
        data.register()


def test_a_forgotten_recording_is_never_registered_again_under_another_name(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    # Forgotten (consent withdrawn, or an exposed holdout): its originals stay in their folder.
    footage = _register_unlabelled(data, "withdrawn", "cab.001.mp4", "cab.002.mp4")
    assert data.run("forget", "withdrawn", "--yes") == 0
    before = data.registry.read_bytes()
    # The same recordings under a new session name would start a second lifecycle.
    spec = _json(tmp_path / "specs" / "again.json", _spec(session="again", exposed=[]))
    flags = ["register", "--spec", str(spec), "--footage", str(footage)]
    said = _refused(capsys, lambda: data.run(*flags))
    assert "cab.001.mp4 was forgotten with session withdrawn" in said
    assert data.registry.read_bytes() == before
    assert not (data.root / "sources" / "again").exists()
    # A tombstone that is gone or changed cannot say what was forgotten: nothing registers.
    tombstone = data.root / "tombstones" / "withdrawn.json"
    os.chmod(tombstone, stat.S_IREAD | stat.S_IWRITE)
    tombstone.write_text("{}", encoding="utf-8")
    other = tmp_path / "footage-new"
    other.mkdir()
    (other / "new.001.mp4").write_bytes(b"a synthetic recording never registered")
    spec = _json(tmp_path / "specs" / "new.json", _spec(session="new", exposed=[]))
    flags = ["register", "--spec", str(spec), "--footage", str(other)]
    said = _refused(capsys, lambda: data.run(*flags))
    assert "tombstones/withdrawn.json is missing or changed" in said
    assert data.registry.read_bytes() == before


def test_forget_takes_whole_names_and_never_another_sessions_files(tmp_path: Path) -> None:
    data = Root(tmp_path)
    # Clip names that overlap as text: one inside another, one extending another past a dot.
    _register_unlabelled(data, "cab", "cab.001.mp4", "clip-1.mp4")
    _register_unlabelled(data, "two-cab", "two-cab.001.mp4", "clip-10.mp4", "cab.001.002.mp4")
    root = data.root
    replies = root / "runs" / "R1" / "replies"
    replies.mkdir(parents=True)
    theirs = [replies / f"{clip}.every-0.2s.json" for clip in ("two-cab.001", "clip-10")]
    theirs += [replies / "cab.001.002.json"]
    for path in [replies / "cab.001.every-0.2s.json", replies / "clip-1.json", *theirs]:
        path.write_text("{}", encoding="utf-8")
    clips = ("two-cab.001", "clip-10", "cab.001.002")
    theirs.append(
        _json(root / "truth" / "T2" / "truth.json", {"clips": [{"clip": c} for c in clips]})
    )
    _json(root / "truth" / "T1" / "truth.json", {"clips": [{"clip": "clip-1"}]})
    (root / "runs" / "R1" / "receipt.txt").write_text("read cab.001.", encoding="utf-8")
    loaded = data.loaded()
    targets = registry.forget_targets(root, loaded, loaded.sessions["cab"])
    assert sorted(path.relative_to(root).as_posix() for path in targets) == [
        "runs/R1/receipt.txt",
        "runs/R1/replies/cab.001.every-0.2s.json",
        "runs/R1/replies/clip-1.json",
        "sessions/cab/session.json",
        "sources/cab/cab.001.mp4",
        "sources/cab/clip-1.mp4",
        "truth/T1/truth.json",
    ]
    assert data.run("forget", "cab", "--yes") == 0
    assert all(path.exists() for path in theirs)
    left = data.loaded()
    assert set(left.sessions) == {"two-cab"}
    assert registry.verify_registry(root, left, today=TODAY) == []


def test_forget_reads_every_file_whatever_its_suffix_but_media(tmp_path: Path) -> None:
    data = Root(tmp_path)
    _register_unlabelled(data, "cab", "cab.001.mp4", "clip-1.mp4")
    _register_unlabelled(data, "two-cab", "two-cab.001.mp4", "clip-10.mp4")
    root = data.root
    runs = root / "runs" / "trigger-log"
    runs.mkdir(parents=True)
    # Redirected per-clip output, an adjudication page and a rerun script: each names a
    # clip as a whole word, whatever the file's suffix.
    (runs / "run-stdout.log").write_text("clip cab.001: 3 reaches\n", encoding="utf-8")
    page = root / "truth" / "T1" / "adjudicate.html"
    page.parent.mkdir(parents=True)
    page.write_text('<tr data-clip="clip-1"><td>12.4 s</td></tr>', encoding="utf-8")
    (runs / "rescore.ps1").write_text("--clips cab.001 two-cab.001", encoding="utf-8")
    (runs / "notes").write_text("no suffix at all: cab.001", encoding="utf-8")
    # Windows PowerShell's `>` writes UTF-16 with its byte-order mark.
    (runs / "console.log").write_bytes("read clip-1 at 0.2 s\r\n".encode("utf-16"))
    # Undecodable bytes around a name are read past, not a reason to skip the file.
    (runs / "dump.bin").write_bytes(b"\x00\x80 clip-1 \x81\xff")
    # Another session's names only, inside a .log and an .html: never this session's.
    (runs / "theirs.log").write_text("clip-10 two-cab.001", encoding="utf-8")
    (root / "truth" / "T1" / "theirs.html").write_text("<p>clip-10</p>", encoding="utf-8")
    # A picture's bytes are media, never read for names; one named after a clip still goes.
    (runs / "frame.jpg").write_bytes(b"\xff\xd8 cab.001 \xff\xd9")
    (runs / "clip-1.png").write_bytes(b"\x89PNG")
    loaded = data.loaded()
    targets = registry.forget_targets(root, loaded, loaded.sessions["cab"])
    assert sorted(path.relative_to(root).as_posix() for path in targets) == [
        "runs/trigger-log/clip-1.png",
        "runs/trigger-log/console.log",
        "runs/trigger-log/dump.bin",
        "runs/trigger-log/notes",
        "runs/trigger-log/rescore.ps1",
        "runs/trigger-log/run-stdout.log",
        "sessions/cab/session.json",
        "sources/cab/cab.001.mp4",
        "sources/cab/clip-1.mp4",
        "truth/T1/adjudicate.html",
    ]


def test_forget_scans_every_file_below_a_data_root_folder_but_its_own(tmp_path: Path) -> None:
    root = tmp_path / "data-root"
    for inside in ("runs/reach-judge/dataset.json", "runs/x/gates/report.json", "truth/t.json"):
        assert registry.forget_scans(root, root / inside), inside
    # Not the top level, nor the folders forget never touches, nor anywhere else.
    assert not registry.forget_scans(root, root / "dataset.json")
    for kept in ("plan", "budget", "tombstones", "sources", "sessions"):
        assert not registry.forget_scans(root, root / kept / "x" / "dataset.json"), kept
    assert not registry.forget_scans(root, tmp_path / "elsewhere" / "dataset.json")
    assert not registry.forget_scans(root, root / "runs" / ".." / ".." / "dataset.json")


def test_a_forget_that_cannot_delete_everything_says_so_and_keeps_what_it_deleted(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    root = data.root
    replies = root / "runs" / "R1" / "replies"
    replies.mkdir(parents=True)
    held = replies / f"{DEV}.every-0.2s.json"
    held.write_text('{"held open": true}', encoding="utf-8")
    hashes = {_sha(held), _sha(data.footage / f"{SECOND}.mp4")}
    unlink = Path.unlink

    def refuse(path: Path, missing_ok: bool = False) -> None:
        if path.name == held.name:
            raise PermissionError("held open by another program")
        unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", refuse)
    capsys.readouterr()
    assert data.run("forget", "synthetic-session", "--yes") == 1
    out = capsys.readouterr().out
    assert "nothing else changed" not in out
    assert "deleted 4 of 5 files" in out and held.name in out
    # The rest went; the session stays registered until every file is gone.
    assert not (root / "sources" / "synthetic-session").exists()
    assert "synthetic-session" in data.loaded().sessions
    assert not (root / "tombstones" / "synthetic-session.json").exists()
    partial = root / "tombstones" / "synthetic-session.partial.json"
    assert _sha(data.footage / f"{SECOND}.mp4") in partial.read_text(encoding="utf-8")
    monkeypatch.undo()
    assert data.run("forget", "synthetic-session", "--yes") == 0
    tombstone = json.loads((root / "tombstones" / "synthetic-session.json").read_text("utf-8"))
    assert tombstone["deleted_files"] == 5 and hashes <= set(tombstone["deleted_sha256"])
    assert tombstone["other_names_remaining"] == 3
    assert not partial.exists() and not held.exists()
    assert registry.verify_registry(root, data.loaded(), today=TODAY) == []


# --- The adjudication sheet ----------------------------------------------------------


def _sheet(data: Root, *flags: str, name: str = "C1-dev") -> Path:
    out = data.root / "truth" / name / "sheet.csv"
    assert data.run("sheet", "--labels", str(data.labels), "--out", str(out), *flags) == 0
    return out


def _rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as sheet:
        return list(csv.DictReader(sheet))


def test_the_sheet_needs_its_session_registered_first(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    out = data.root / "truth" / "C1-dev" / "sheet.csv"
    flags = ["sheet", "--labels", str(data.labels), "--out", str(out)]
    assert "register" in _refused(capsys, lambda: data.run(*flags))
    assert not out.exists()


def test_the_sheet_lists_every_labelled_event_and_nothing_a_model_said(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    rows = _rows(_sheet(data))
    assert list(rows[0]) == list(registry.SHEET_COLUMNS)
    # Dev clips only by default; events in the loader's (time) order.
    assert [(row["clip"], row["event_index"], row["label_kind"]) for row in rows] == [
        (DEV, "0", "take"),
        (DEV, "1", "putback"),
        (DEV, "2", "touch_no_change"),
        (SECOND, "0", "take"),
    ]
    assert all(row["kind"] == "" and row["quantity"] == "" for row in rows)


def test_the_sheet_binds_to_the_registered_labels_and_guards_the_former_holdout(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    out = data.root / "truth" / "held" / "sheet.csv"
    flags = ["sheet", "--labels", str(data.labels), "--out", str(out), "--split", "holdout"]
    assert "--allow-exposed-holdout" in _refused(capsys, lambda: data.run(*flags))
    assert data.run(*flags, "--allow-exposed-holdout") == 0
    assert [row["clip"] for row in _rows(out)] == [HELD]
    edited = tmp_path / "edited" / "labels.jsonl"
    edited.parent.mkdir()
    edited.write_bytes(data.labels.read_bytes() + b"\n")
    other = data.root / "truth" / "other" / "sheet.csv"
    flags = ["sheet", "--labels", str(edited), "--out", str(other)]
    assert "other labels" in _refused(capsys, lambda: data.run(*flags))
    outside = tmp_path / "outside" / "sheet.csv"
    flags = ["sheet", "--labels", str(data.labels), "--out", str(outside)]
    assert "data root" in _refused(capsys, lambda: data.run(*flags))


# --- Truth v2 from a filled sheet -----------------------------------------------------


def _fill(path: Path, fills: dict[tuple[str, str], dict[str, str]], *extra: dict[str, str]) -> None:
    rows = _rows(path)
    for row in rows:
        row.update(fills.get((row["clip"], row["event_index"]), {}))
    for added in extra:
        rows.append({column: added.get(column, "") for column in registry.SHEET_COLUMNS})
    os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
    text = io.StringIO()
    writer = csv.DictWriter(text, fieldnames=registry.SHEET_COLUMNS)
    writer.writeheader()
    writer.writerows(rows)
    path.write_text(text.getvalue(), encoding="utf-8", newline="")


def _product(sku: str = "synthetic-500", quantity: str = "1") -> dict[str, str]:
    return {
        "quantity": quantity,
        "sku": sku,
        "unit": "bottle",
        "name": "Synthetic Product",
        "brand": "Example",
        "variant": "",
        "size": "500 ml",
    }


FILLED = {
    (DEV, "0"): {"kind": "take", **_product(), "pair_id": "p1"},
    (DEV, "1"): {"kind": "putback", **_product(), "pair_id": "p1"},
    (DEV, "2"): {"kind": "touch_no_change"},
    (SECOND, "0"): {
        "kind": "take",
        **_product(quantity="unresolved"),
        "unresolved_reason": "physical_count_pending",
    },
}


def _truth(data: Root, sheet: Path, *flags: str, blind: str = "yes", watched: str = "yes") -> int:
    return data.run(
        "truth",
        "--labels",
        str(data.labels),
        "--sheet",
        str(sheet),
        "--adjudicator",
        "reviewer_a",
        "--blind-to-model-outputs",
        blind,
        "--watched-original-video",
        watched,
        *flags,
    )


def _loaded(data: Root, folder: Path) -> Any:
    return load_exact_truth(folder / "truth.json", data.labels, load_labels(data.labels))


def test_a_filled_sheet_becomes_truth_v2_that_loads_for_scoring(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    _fill(sheet, FILLED)
    assert _truth(data, sheet) == 0
    folder = sheet.parent
    truth = _loaded(data, folder)
    assert truth.version == 2 and set(truth) == {DEV, SECOND} and truth.excluded == ()
    dev = truth[DEV]
    assert dev.adjudicated_by == "reviewer_a"
    assert dev.source_sha256 == _sha(data.footage / f"{DEV}.mp4")
    assert [(a.event_index, a.quantity, a.pair_id) for a in dev.actions] == [
        (0, 1, "p1"),
        (1, 1, "p1"),
    ]
    [unresolved] = truth[SECOND].actions
    assert (unresolved.quantity, unresolved.quantity_status) == (None, "unresolved")
    assert unresolved.unresolved_reason == "physical_count_pending"
    attested = (dev.blind_to_model_outputs, dev.watched_original_video, dev.shelf_count)
    assert attested == (True, True, "not_recorded")
    assert (folder / "disputes.jsonl").read_text(encoding="utf-8") == ""
    assert not (folder / "labels.v2.jsonl").exists()
    for written in ("truth.json", "disputes.jsonl"):
        assert not os.stat(folder / written).st_mode & stat.S_IWRITE


def test_attestations_are_recorded_never_refused(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    _fill(sheet, FILLED)
    assert _truth(data, sheet, blind="no", watched="no") == 0
    dev = _loaded(data, sheet.parent)[DEV]
    assert (dev.blind_to_model_outputs, dev.watched_original_video) == (False, False)


@pytest.mark.parametrize("adjudicator", ["claude", "Reviewer_A", "synthetic test fixture"])
def test_the_adjudicator_is_on_the_allowlist(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], adjudicator: str
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    _fill(sheet, FILLED)
    flags = ["truth", "--labels", str(data.labels), "--sheet", str(sheet)]
    flags += ["--blind-to-model-outputs", "yes", "--watched-original-video", "yes"]
    _refused(capsys, lambda: data.run(*flags, "--adjudicator", adjudicator))
    assert not (sheet.parent / "truth.json").exists()


def _counts(tmp_path: Path, **counts: tuple[int, int]) -> Path:
    rows = [{"sku": sku, "start": start, "end": end} for sku, (start, end) in counts.items()]
    return _json(tmp_path / "counts.json", {"format": "cv-shelf-counts-v1", "counts": rows})


#: The whole session on one sheet: shelf counts span every recording of it.
WHOLE = ("--split", "all", "--allow-exposed-holdout")
SETTLED = {
    **FILLED,
    (SECOND, "0"): {"kind": "take", **_product()},
    (HELD, "0"): {"kind": "take", **_product()},
}


def test_shelf_counts_are_reconciled_and_a_mismatch_is_flagged_not_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data, *WHOLE)
    _fill(sheet, SETTLED)
    # Two taken, and one taken and put back: the shelf ends two down.
    balanced = _counts(tmp_path, **{"synthetic-500": (3, 1)})
    assert _truth(data, sheet, "--shelf-counts", str(balanced)) == 0
    assert _loaded(data, sheet.parent)[DEV].shelf_count == "reconciled"
    capsys.readouterr()
    mismatch = _sheet(data, *WHOLE, name="mismatch")
    _fill(mismatch, SETTLED)
    counts = _counts(tmp_path, **{"synthetic-500": (3, 3)})
    assert _truth(data, mismatch, "--shelf-counts", str(counts)) == 0
    assert "shelf counts do not reconcile for 1 product" in capsys.readouterr().out
    assert _loaded(data, mismatch.parent)[DEV].shelf_count == "mismatch"
    unresolved = _sheet(data, *WHOLE, name="unresolved")
    _fill(unresolved, {**SETTLED, (SECOND, "0"): FILLED[(SECOND, "0")]})
    assert _truth(data, unresolved, "--shelf-counts", str(counts)) == 0
    assert _loaded(data, unresolved.parent)[SECOND].shelf_count == "unresolved"


def test_an_off_list_product_is_counted_under_its_own_sku_and_targets_no_listed_item(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """P10 (PM-600): a product on the shelf but not on the room's list. The shelf-count
    sheet counts it under its own SKU, and its takes name no catalog item."""
    data = Root(tmp_path)
    assert data.register() == 0
    item = "11111111-1111-4111-8111-111111111111"
    catalog = FrozenRoomCatalog.model_validate(
        {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "b" * 64,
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
    room = _json(tmp_path / "room.json", catalog.wire())
    off_list = {
        **_product(sku="off-list-200"),
        "name": "Other Product",
        "size": "200 ml",
        "catalog_target": "not_on_list",
    }
    listed = {key: {**fill, "catalog_target": item} for key, fill in SETTLED.items()}
    listed[(DEV, "2")] = SETTLED[(DEV, "2")]  # a touch names no product
    fills = {**listed, (SECOND, "0"): {"kind": "take", **off_list}}
    sheet = _sheet(data, *WHOLE)
    _fill(sheet, fills)
    # Three of each at the start; the listed product's take and the off-list take each
    # leave two.
    counts = _counts(tmp_path, **{"synthetic-500": (3, 2), "off-list-200": (3, 2)})
    assert _truth(data, sheet, "--shelf-counts", str(counts), "--room-catalog", str(room)) == 0
    truth = _loaded(data, sheet.parent)
    assert truth[SECOND].shelf_count == "reconciled"
    [taken] = truth[SECOND].actions
    assert taken.sku == "off-list-200"
    assert taken.catalog_target is not None and taken.catalog_target.inventory_item_id is None
    # Left off the shelf-count sheet, the session's counts could never reconcile.
    uncounted = _sheet(data, *WHOLE, name="uncounted")
    _fill(uncounted, fills)
    listed_only = _counts(tmp_path, **{"synthetic-500": (3, 2)})
    flags = ["--shelf-counts", str(listed_only), "--room-catalog", str(room)]
    assert _truth(data, uncounted, *flags) == 0
    assert _loaded(data, uncounted.parent)[SECOND].shelf_count == "mismatch"


@pytest.mark.parametrize("case", ["a clip left blank", "a clip disputed", "part of the session"])
def test_shelf_counts_stay_unresolved_until_every_recording_of_the_session_is_adjudicated(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: str
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    fills = dict(SETTLED)
    if case == "part of the session":
        sheet = _sheet(data, "--clips", DEV)
        start_end = (3, 3)  # the one clip on the sheet balances
    else:
        sheet = _sheet(data, *WHOLE)
        if case == "a clip left blank":
            fills.pop((SECOND, "0"))
        else:
            fills[(SECOND, "0")] = {**SETTLED[(SECOND, "0")], "kind": "putback"}
        start_end = (3, 2)  # the moves without the second clip balance
    _fill(sheet, fills)
    counts = _counts(tmp_path, **{"synthetic-500": start_end})
    capsys.readouterr()
    assert _truth(data, sheet, "--shelf-counts", str(counts)) == 0
    assert _loaded(data, sheet.parent)[DEV].shelf_count == "unresolved"
    assert "every recording of one session" in capsys.readouterr().out


def test_disputed_labels_exclude_the_clip_and_are_written_as_labels_v2(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    fills = dict(FILLED)
    # The touch was a take: the label is disputed and the clip left out of this truth.
    fills[(DEV, "2")] = {"kind": "take", **_product()}
    # A small refinement of a time is recorded but excludes nothing.
    fills[(SECOND, "0")] = {**FILLED[(SECOND, "0")], "contact_s": "3.7"}
    _fill(sheet, fills)
    assert _truth(data, sheet) == 0
    folder = sheet.parent
    truth = _loaded(data, folder)
    assert set(truth) == {SECOND}
    assert [(item.clip, item.reason) for item in truth.excluded] == [(DEV, "label_disputed")]
    text = (folder / "disputes.jsonl").read_text("utf-8")
    disputes = [json.loads(line) for line in text.splitlines()]
    assert [(d["clip"], d["event_index"], d["field"], d["excludes_clip"]) for d in disputes] == [
        (DEV, 2, "kind", True),
        (SECOND, 0, "contact_s", False),
    ]
    assert "Synthetic Product" not in text
    corrected = folder / "labels.v2.jsonl"
    lines = [json.loads(line) for line in corrected.read_text("utf-8").splitlines()]
    assert {line["supersedes"] for line in lines} == {_sha(data.labels)}
    relabelled = {clip.clip: clip for clip in load_labels(corrected)}
    assert [event.kind for event in relabelled[DEV].events] == ["take", "putback", "take"]
    assert relabelled[SECOND].events[0].contact_s == 3.7


def test_unadjudicated_and_unlabelled_clips_are_listed_as_excluded(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    fills = {key: value for key, value in FILLED.items() if key[0] == DEV}
    missed = {"clip": DEV, "kind": "take", "contact_s": "15.0"}
    _fill(sheet, fills, missed)
    assert _truth(data, sheet) == 0
    folder = sheet.parent
    truth = _loaded(data, folder)
    assert {item.clip: item.reason for item in truth.excluded} == {
        DEV: "unlabelled_action",
        SECOND: "not_adjudicated",
    }
    text = (folder / "disputes.jsonl").read_text("utf-8")
    [dispute] = [json.loads(line) for line in text.splitlines()]
    assert (dispute["event_index"], dispute["field"]) == (None, "unlabelled_action")
    # The corrected labels carry the missed take as a new event, its kind and contact
    # from the sheet, and no hand box until a labeller draws one.
    lines = {
        line["clip"]: line
        for line in map(json.loads, (folder / "labels.v2.jsonl").read_text("utf-8").splitlines())
    }
    assert set(lines) == {DEV, SECOND}
    [added] = [event for event in lines[DEV]["events"] if event["hand_box"] is None]
    assert added == {
        "kind": "take",
        "start_s": 15.0,
        "contact_s": 15.0,
        "end_s": 15.0,
        "product": "",
        "hand_box": None,
    }
    assert len(lines[DEV]["events"]) == len(_loaded_labels(data)[DEV].events) + 1


def _loaded_labels(data: Root) -> dict[str, Any]:
    return {clip.clip: clip for clip in load_labels(data.labels)}


@pytest.mark.parametrize("bom", [False, True], ids=["plain", "excel-csv-utf-8"])
def test_a_missed_action_alone_still_writes_the_corrected_labels_to_label_again(
    tmp_path: Path, bom: bool
) -> None:
    # The only dispute is a take the labels missed: the clip is left out, and the
    # corrected labels it can be labelled and adjudicated again from are written.
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data, "--clips", DEV)
    fills = {key: value for key, value in FILLED.items() if key[0] == DEV}
    missed = {"clip": DEV, "kind": "putback", "start_s": "14.5", "contact_s": "15.0"}
    _fill(sheet, fills, {**missed, "end_s": "15.5"})
    if bom:
        # Saved from Excel as "CSV UTF-8": the sheet starts with a byte-order mark.
        sheet.write_bytes(codecs.BOM_UTF8 + sheet.read_bytes())
    assert _truth(data, sheet) == 0
    folder = sheet.parent
    truth = _loaded(data, folder)
    assert [(item.clip, item.reason) for item in truth.excluded] == [(DEV, "unlabelled_action")]
    [line] = map(json.loads, (folder / "labels.v2.jsonl").read_text("utf-8").splitlines())
    assert line["clip"] == DEV and line["supersedes"] == _sha(data.labels)
    assert {
        (event["kind"], event["start_s"], event["contact_s"], event["end_s"])
        for event in line["events"]
        if event["hand_box"] is None
    } == {("putback", 14.5, 15.0, 15.5)}


def test_a_missed_action_out_of_order_in_time_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data, "--clips", DEV)
    fills = {key: value for key, value in FILLED.items() if key[0] == DEV}
    _fill(sheet, fills, {"clip": DEV, "kind": "take", "contact_s": "15.0", "end_s": "14.0"})
    assert "start_s <= contact_s <= end_s" in _refused(capsys, lambda: _truth(data, sheet))
    assert not (sheet.parent / "truth.json").exists()


QUIET = "2026-01-01.11-00-00"


def _with_a_clip_without_events(data: Root) -> None:
    with data.labels.open("a", encoding="utf-8") as labels:
        labels.write(json.dumps(_line(QUIET, [])) + "\n")
    (data.footage / f"{QUIET}.mp4").write_bytes(b"synthetic recording with no labelled event")


MISSED = {"clip": QUIET, "kind": "take", "contact_s": "5.0"}


@pytest.mark.parametrize(
    "fill,missed,expected",
    [
        ({"kind": "no_action"}, None, "confirmed"),
        ({}, None, "not_adjudicated"),
        ({}, MISSED, "unlabelled_action"),
    ],
    ids=["confirmed", "left blank", "an action the labels missed"],
)
def test_a_clip_without_labelled_events_gets_a_row_to_confirm(
    tmp_path: Path, fill: dict[str, str], missed: dict[str, str] | None, expected: str
) -> None:
    data = Root(tmp_path)
    _with_a_clip_without_events(data)
    assert data.register() == 0
    sheet = _sheet(data)
    [row] = [row for row in _rows(sheet) if row["clip"] == QUIET]
    assert (row["event_index"], row["label_kind"]) == ("", "no_events")
    extra = [missed] if missed else []
    _fill(sheet, {**FILLED, (QUIET, ""): fill}, *extra)
    assert _truth(data, sheet) == 0
    truth = _loaded(data, sheet.parent)
    if expected == "confirmed":
        assert truth[QUIET].actions == [] and truth.excluded == ()
    else:
        assert QUIET not in truth
        assert [(item.clip, item.reason) for item in truth.excluded] == [(QUIET, expected)]


@pytest.mark.parametrize(
    "fill,extra,said",
    [
        ({"kind": "take"}, None, "no_action"),
        ({"kind": "no_action", "quantity": "1"}, None, "no_action"),
        ({"kind": "no_action"}, MISSED, "missed"),
        # Only a clip with no labelled events has that row.
        ({}, {"clip": DEV, "label_kind": "no_events", "kind": "no_action"}, "label columns"),
    ],
)
def test_a_clip_without_labelled_events_is_confirmed_one_way(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    fill: dict[str, str],
    extra: dict[str, str] | None,
    said: str,
) -> None:
    data = Root(tmp_path)
    _with_a_clip_without_events(data)
    assert data.register() == 0
    sheet = _sheet(data)
    added = [extra] if extra else []
    _fill(sheet, {**FILLED, (QUIET, ""): fill}, *added)
    assert said in _refused(capsys, lambda: _truth(data, sheet))
    assert sorted(path.name for path in sheet.parent.iterdir()) == ["sheet.csv"]


@pytest.mark.parametrize(
    "fills,said",
    [
        ({(DEV, "0"): {"kind": "take"}}, "line 2"),  # a take without its quantity and SKU
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "quantity": "two"}}, "quantity"),
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "quantity": "\u00b2"}}, "quantity"),
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "unit": "case"}}, "unit"),
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "label_kind": "putback"}}, "label columns"),
        ({(DEV, "2"): {"kind": "touch_no_change", "quantity": "1"}}, "line 4"),
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "kind": ""}}, "kind"),
        ({(SECOND, "0"): {**FILLED[(SECOND, "0")], "unresolved_reason": ""}}, "unresolved"),
        ({(DEV, "0"): {**FILLED[(DEV, "0")], "catalog_target": "not_on_list"}}, "--room-catalog"),
    ],
)
def test_a_malformed_sheet_is_refused_with_its_line(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    fills: dict[tuple[str, str], dict[str, str]],
    said: str,
) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    sheet = _sheet(data)
    _fill(sheet, {**FILLED, **fills})
    assert said in _refused(capsys, lambda: _truth(data, sheet))
    assert sorted(path.name for path in sheet.parent.iterdir()) == ["sheet.csv"]


def test_catalog_targets_bind_the_frozen_room_catalog(tmp_path: Path) -> None:
    data = Root(tmp_path)
    assert data.register() == 0
    item = "11111111-1111-4111-8111-111111111111"
    catalog = FrozenRoomCatalog.model_validate(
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
    path = _json(tmp_path / "room.json", catalog.wire())
    sheet = _sheet(data, "--clips", DEV)
    fills = dict(FILLED)
    for key in ((DEV, "0"), (DEV, "1")):
        fills[key] = {**FILLED[key], "catalog_target": item}
    _fill(sheet, fills)
    assert _truth(data, sheet, "--room-catalog", str(path)) == 0
    dev = _loaded(data, sheet.parent)[DEV]
    assert dev.room_catalog_sha256 == catalog.sha256
    target = dev.actions[0].catalog_target
    assert target is not None and target.inventory_item_id == item


# --- Run plans ---------------------------------------------------------------------


def _plan(**changes: Any) -> dict[str, Any]:
    plan: dict[str, Any] = {
        "format": "cv-run-plan-v1",
        "run_id": "R1",
        "commit": "a" * 40,
        "hypothesis": "the catalog baseline on C1-dev",
        "primary_metric": "reviewer outcome per action",
        "guards": ["silent_miss", "one_tap_wrong"],
        "clips": [DEV, SECOND],
        "cadences": [0.2],
        "preflight_reads": 36,
        "max_usd": "1.90",
        "max_attempts": 43,
        "labels_sha256": "b" * 64,
        "room_catalog_sha256": None,
    }
    plan.update(changes)
    return plan


def _planned(**changes: Any) -> registry.PlannedRun:
    facts: dict[str, Any] = {
        "clips": (SECOND, DEV),
        "cadences": (0.2,),
        "max_usd": Decimal("1.90"),
        "max_attempts": 43,
        "labels_sha256": "b" * 64,
        "room_catalog_sha256": None,
        "commit": "a" * 40,
        "dirty": False,
    }
    facts.update(changes)
    return registry.PlannedRun(**facts)


def test_a_run_plan_matches_the_run_it_plans(tmp_path: Path) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan())
    plan = registry.load_run_plan(path)
    assert registry.run_plan_refusals(plan, path, _planned()) == []


@pytest.mark.parametrize(
    "changes,said",
    [
        ({"clips": (DEV,)}, "clips"),
        ({"cadences": (0.2, 0.4)}, "cadences"),
        ({"max_usd": Decimal("2.00")}, "--max-usd"),
        ({"max_attempts": 44}, "--max-attempts"),
        ({"labels_sha256": "c" * 64}, "labels"),
        ({"room_catalog_sha256": "d" * 64}, "room catalog"),
        ({"commit": "e" * 40}, "commit"),
        ({"commit": None}, "commit"),
        ({"dirty": True}, "clean"),
        ({"dirty": None}, "clean"),
    ],
)
def test_a_run_plan_that_does_not_match_the_run_is_refused(
    tmp_path: Path, changes: dict[str, Any], said: str
) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan())
    plan = registry.load_run_plan(path)
    [refused] = registry.run_plan_refusals(plan, path, _planned(**changes))
    assert said in refused


def test_a_run_plan_lives_in_its_own_run_folder(tmp_path: Path) -> None:
    path = _json(tmp_path / "runs" / "R2" / "plan.json", _plan())
    [refused] = registry.run_plan_refusals(registry.load_run_plan(path), path, _planned())
    assert "runs/R1/plan.json" in refused
    (tmp_path / ".git").mkdir()
    with pytest.raises(ValueError, match="inside the git checkout"):
        registry.load_run_plan(path)


def test_a_prompt_variant_run_is_planned_as_one(tmp_path: Path) -> None:
    # A variant reads under its own policy (PR-7): its plan names it, a production
    # plan never covers a variant run, and a variant's plan never a production one.
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan(contract_variant="mirror-rule"))
    plan = registry.load_run_plan(path)
    assert registry.run_plan_refusals(plan, path, _planned(contract_variant="mirror-rule")) == []
    [refused] = registry.run_plan_refusals(plan, path, _planned())
    assert "prompt variant" in refused
    [refused] = registry.run_plan_refusals(plan, path, _planned(contract_variant="mirror"))
    assert "prompt variant" in refused
    production = registry.load_run_plan(_json(path, _plan()))
    assert production.contract_variant is None
    [refused] = registry.run_plan_refusals(
        production, path, _planned(contract_variant="mirror-rule")
    )
    assert "prompt variant" in refused


def test_a_counted_run_is_planned_as_one(tmp_path: Path) -> None:
    # Helpers 0.3.16+ read room-catalog-v2 first; 0.3.15 Helpers room-catalog-v1. The
    # two readings answer under different policies, so a plan names the one it buys.
    catalog = "d" * 64
    path = _json(
        tmp_path / "runs" / "R1" / "plan.json",
        _plan(room_catalog_sha256=catalog, clip_contract="room-catalog-v2"),
    )
    plan = registry.load_run_plan(path)
    counted = _planned(room_catalog_sha256=catalog, clip_contract="room-catalog-v2")
    assert registry.run_plan_refusals(plan, path, counted) == []
    legacy = _planned(room_catalog_sha256=catalog, clip_contract="room-catalog-v1")
    [refused] = registry.run_plan_refusals(plan, path, legacy)
    assert "the plan reads room-catalog-v2, not --clip-contract room-catalog-v1" in refused
    # A plan written before plans named it reads room-catalog-v1, as those runs did.
    older = registry.load_run_plan(_json(path, _plan(room_catalog_sha256=catalog)))
    assert older.clip_contract is None
    assert registry.run_plan_refusals(older, path, legacy) == []
    [refused] = registry.run_plan_refusals(older, path, counted)
    assert "the plan reads room-catalog-v1, not --clip-contract room-catalog-v2" in refused


def test_a_baseline_plan_reads_no_room_catalog_contract(tmp_path: Path) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan())
    plan = registry.load_run_plan(path)
    assert registry.run_plan_refusals(plan, path, _planned(clip_contract=None)) == []
    for contract in ("room-catalog-v1", "room-catalog-v2"):
        with pytest.raises(ValueError, match="room catalog"):
            registry.load_run_plan(_json(path, _plan(clip_contract=contract)))


@pytest.mark.parametrize(
    ("name", "run_id", "placed"),
    [
        ("plan.json", "R5", True),
        ("plan-v1.json", "R5-v1", True),
        ("plan-v1.json", "R5", False),
        ("plan-v1.json", "R5-v2", False),
        ("plan.json", "R5-v1", False),
        ("other.json", "R5", False),
    ],
)
def test_a_run_folder_holds_its_plan_and_named_sibling_plans(
    tmp_path: Path, name: str, run_id: str, placed: bool
) -> None:
    # runs/R5/plan-v1.json is run R5-v1: a paired run beside R5 under its own cap.
    path = _json(tmp_path / "runs" / "R5" / name, _plan(run_id=run_id))
    refusals = registry.run_plan_refusals(registry.load_run_plan(path), path, _planned())
    assert (refusals == []) == placed
    if not placed:
        assert f"run plan {run_id} belongs at runs/" in refusals[0]


PRICED = {
    "model": "gemini-3.8-flash",
    "input_usd_per_million": "0.75",
    "output_usd_per_million": "3.75",
}


def _paid_run(**changes: Any) -> registry.PlannedRun:
    facts: dict[str, Any] = {
        "model": "gemini-3.8-flash",
        "input_usd_per_million": Decimal("0.75"),
        "output_usd_per_million": Decimal("3.75"),
    }
    facts.update(changes)
    return _planned(**facts)


@pytest.mark.parametrize("paid", [False, True])
def test_a_catalog_plan_without_a_contract_is_only_read_offline(tmp_path: Path, paid: bool) -> None:
    catalog = "d" * 64
    path = _json(
        tmp_path / "runs" / "R1" / "plan.json",
        _plan(**PRICED, room_catalog_sha256=catalog),
    )
    plan = registry.load_run_plan(path)
    run = (_paid_run if paid else _planned)(
        room_catalog_sha256=catalog, clip_contract="room-catalog-v1"
    )
    assert registry.run_plan_refusals(plan, path, run) == (
        [
            "the plan reads a room catalog but names no clip_contract: "
            'add "clip_contract": "room-catalog-v2" (or room-catalog-v1) to the plan'
        ]
        if paid
        else []
    )


def test_a_paid_runs_plan_names_its_model_and_token_rates(tmp_path: Path) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan(**PRICED))
    plan = registry.load_run_plan(path)
    assert registry.run_plan_refusals(plan, path, _paid_run()) == []
    # Rates are compared as amounts, not as text.
    assert (
        registry.run_plan_refusals(plan, path, _paid_run(input_usd_per_million=Decimal("0.750")))
        == []
    )


@pytest.mark.parametrize(
    "changes,said",
    [
        ({"model": "gemini-3.8-pro"}, "reads with model gemini-3.8-flash, not gemini-3.8-pro"),
        ({"input_usd_per_million": Decimal("0.075")}, "not --input-usd-per-million 0.075"),
        ({"output_usd_per_million": Decimal("37.5")}, "not --output-usd-per-million 37.5"),
    ],
)
def test_a_paid_run_at_another_model_or_rate_than_planned_is_refused(
    tmp_path: Path, changes: dict[str, Any], said: str
) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan(**PRICED))
    [refused] = registry.run_plan_refusals(registry.load_run_plan(path), path, _paid_run(**changes))
    assert said in refused


def test_a_plan_from_before_model_and_rates_still_reads_offline_but_never_buys(
    tmp_path: Path,
) -> None:
    # The E0, R1, R2 and V1-V3 plans name no model or rates: they load, and a sealed
    # run's offline reading (no caps, no model) passes as it did; a paid run does not.
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan())
    plan = registry.load_run_plan(path)
    assert (plan.model, plan.input_usd_per_million, plan.output_usd_per_million) == (None,) * 3
    offline = _planned(max_usd=None, max_attempts=None)
    assert registry.run_plan_refusals(plan, path, offline) == []
    [refused] = registry.run_plan_refusals(plan, path, _paid_run())
    assert "add model, input_usd_per_million and output_usd_per_million" in refused


@pytest.mark.parametrize(
    "changes",
    [
        {"max_usd": 1.9},
        {"commit": "short"},
        {"guards": []},
        {"surprise": 1},
        {"clips": []},
        {"contract_variant": "../clip-recognition-contract"},
        {"contract_variant": ""},
        {"clip_contract": "room-catalog-v3", "room_catalog_sha256": "d" * 64},
        {"model": "gemini-3.8-flash"},
        {**PRICED, "input_usd_per_million": None},
        {**PRICED, "input_usd_per_million": "0"},
        {**PRICED, "output_usd_per_million": "0.000"},
        {**PRICED, "output_usd_per_million": 3.75},
        {**PRICED, "input_usd_per_million": "-1"},
        {**PRICED, "model": ""},
    ],
)
def test_a_run_plan_is_strict(tmp_path: Path, changes: dict[str, Any]) -> None:
    path = _json(tmp_path / "runs" / "R1" / "plan.json", _plan(**changes))
    with pytest.raises(ValueError):
        registry.load_run_plan(path)
