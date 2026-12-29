from __future__ import annotations

import hashlib
import json
import subprocess
from argparse import Namespace
from dataclasses import asdict, replace
from pathlib import Path

import cv2
import numpy as np
import pytest

import scripts.evaluate_event_detection as evaluation
from procuremate_agent.inference.hands import HandDetection, HandSampler
from procuremate_agent.inference.lens_fallback import LensFallback, LensFallbackConfig
from procuremate_agent.inference.pipeline import PipelineConfig
from procuremate_agent.inference.reach import PoseSample, ReachConfig
from procuremate_agent.inference.trigger import HANDS
from scripts import dataset_registry, reach_features
from scripts.evaluate_event_detection import at_cadence, build_trigger, live_frames, replay
from scripts.event_labels import ClipLabels, Detected, LabelledEvent, load_labels
from scripts.reach_features import FEATURES, relaxed_config
from scripts.source_pins import DETECTOR_FUNCTIONS, INPUT_FUNCTIONS, file_sha
from scripts.trigger_taxonomy import CAUSES, FALSE_ALARM_CATEGORIES


def video(path: Path, *, seconds: float, fps: int = 10) -> Path:
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), fps, (64, 36))
    for _ in range(round(seconds * fps)):
        writer.write(np.zeros((36, 64, 3), dtype=np.uint8))
    writer.release()
    return path


class Scripted:
    """A hand deep in the shelf from 1.0 s to 2.0 s, and nothing otherwise."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        inside = 1.0 <= t <= 2.0
        return [
            PoseSample(
                t=t,
                person=0,
                wrist=(0.25, 0.5) if inside else None,
                wrist_visibility=0.9 if inside else 0.0,
            )
        ]


LABELS = ClipLabels(
    clip="synthetic",
    setup="close_cabinet_wall",
    body_visibility="arm_or_hand_only",
    zone=(0.1, 0.1, 0.5, 0.8),
    duration_s=3.0,
    events=(LabelledEvent("take", 1.0, 1.5, 2.0, "Listerine", (0.2, 0.4, 0.1, 0.2), None, None),),
)


def test_frames_are_replayed_at_the_live_cadence(tmp_path: Path) -> None:
    stamps = [t for t, _ in live_frames(video(tmp_path / "clip.mp4", seconds=2.0), 0.2)]
    assert stamps == pytest.approx([0.2 * i for i in range(10)])


class TimestampCapture:
    def __init__(self, milliseconds: list[float]) -> None:
        self.milliseconds = milliseconds
        self.index = 0
        self.released = False

    def get(self, prop: int) -> float:
        if prop == cv2.CAP_PROP_FPS:
            return 20.0
        assert prop == cv2.CAP_PROP_POS_MSEC
        return self.milliseconds[self.index - 1]

    def read(self) -> tuple[bool, np.ndarray | None]:
        if self.index == len(self.milliseconds):
            return False, None
        frame = np.full((1, 1, 3), self.index, dtype=np.uint8)
        self.index += 1
        return True, frame

    def release(self) -> None:
        self.released = True


def recorded_timestamps(
    monkeypatch: pytest.MonkeyPatch, milliseconds: list[float]
) -> list[TimestampCapture]:
    captures: list[TimestampCapture] = []

    def capture(_path: str) -> TimestampCapture:
        opened = TimestampCapture(milliseconds)
        captures.append(opened)
        return opened

    monkeypatch.setattr(cv2, "VideoCapture", capture)
    return captures


def test_variable_rate_footage_uses_presentation_time_not_average_fps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captures = recorded_timestamps(monkeypatch, [5000, 5025, 5050, 5100, 5250, 5500, 5525, 5750])
    footage = evaluation.Footage(Path("variable-rate.mp4"))
    selected = list(evaluation.anchored_frames(footage, 0.2))
    assert [t for t, _ in selected] == pytest.approx([0, 0.25, 0.5, 0.75])
    assert [int(frame[0, 0, 0]) for _, frame in selected] == [0, 4, 5, 7]
    assert footage.decoded == 8
    assert [t for t, _ in footage] == pytest.approx([0, 0.025, 0.05, 0.1, 0.25, 0.5, 0.525, 0.75])
    assert footage.decoded == 8  # A second pass starts at the beginning.
    assert all(capture.released for capture in captures)


@pytest.mark.parametrize(
    "milliseconds",
    [[0, 0], [0, 50, 25], [0, float("nan")], [0, float("inf")], [-50, 0]],
)
def test_footage_refuses_unusable_timestamps_instead_of_inventing_a_cadence(
    monkeypatch: pytest.MonkeyPatch, milliseconds: list[float]
) -> None:
    captures = recorded_timestamps(monkeypatch, milliseconds)
    with pytest.raises(ValueError, match="presentation timestamps"):
        list(evaluation.Footage(Path("unusable-time.mp4")))
    assert all(capture.released for capture in captures)


def test_live_frames_keep_five_hz_on_fractional_frame_rate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    picture = np.zeros((1, 1, 3), dtype=np.uint8)
    frames = [(5.1 + i / 20.02, picture) for i in range(1202)]
    monkeypatch.setattr(evaluation, "Footage", lambda _path: frames)
    times = [t for t, _ in live_frames(Path("synthetic.mp4"), 0.2)]
    assert len(times) == 300
    for deadline, t in enumerate(times):
        assert 5.1 + deadline * 0.2 - 1e-9 <= t < 5.1 + deadline * 0.2 + 1 / 20.02


def test_live_frames_skip_missed_deadlines_and_duplicate_timestamps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    picture = np.zeros((1, 1, 3), dtype=np.uint8)
    frames = [(t, picture) for t in (0.0, 0.01, 2.0, 2.0, 2.001, 2.21, 2.4)]
    monkeypatch.setattr(evaluation, "Footage", lambda _path: frames)
    assert [t for t, _ in live_frames(Path("synthetic.mp4"), 0.2)] == [0.0, 2.0, 2.21, 2.4]


def test_footage_just_faster_than_the_cadence_is_taken_a_frame_further_apart() -> None:
    # Historical recordings used minimum-gap sampling. Preserve that fixture's
    # provenance: it took every fifth frame at 20.0358 fps, about 4 fps.
    frames = [(index / 20.0358, index) for index in range(21)]
    assert [index for _, index in at_cadence(frames, 0.2)] == [0, 5, 10, 15, 20]


def test_a_reach_ending_as_the_recording_does_is_still_reported(tmp_path: Path) -> None:
    # The recording ends 1 s after the hand leaves: fewer inactive samples than a
    # reach needs to close. The replay must let it close, as the live runtime
    # would, and report it in clip seconds.
    run = replay(
        video(tmp_path / "clip.mp4", seconds=2.4),
        LABELS,
        Scripted(),
        ReachConfig(),
        every_s=0.2,
    )
    [reach] = run.detections
    assert (reach.entry_s, reach.exit_s) == pytest.approx((1.0, 2.0))
    assert len(run.milliseconds) == 12


class LeavesSooner:
    """A hand deep in the shelf from 1.0 s until it leaves before 1.9 s."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        inside = 1.0 <= t <= 1.9
        return [
            PoseSample(
                t=t,
                person=0,
                wrist=(0.25, 0.5) if inside else None,
                wrist_visibility=0.9 if inside else 0.0,
            )
        ]


def test_a_detection_ends_on_the_exact_sample_the_hand_left(tmp_path: Path) -> None:
    # At 7 fps a sample's time is not a whole microsecond. The result's timestamp
    # is, so the detection must take its end from the reach itself, or a reach one
    # sample long would end before it began.
    run = replay(
        video(tmp_path / "clip.mp4", seconds=2.6, fps=7),
        replace(LABELS, duration_s=2.6),
        LeavesSooner(),
        ReachConfig(),
        every_s=0.2,
    )
    [reach] = run.detections
    # Anchored deadlines include the exact 1.0 s frame and the first available
    # frame after 1.8 s. The latter still has a non-microsecond timestamp.
    # Decoder milliseconds can differ from rational seconds by one float ULP;
    # this tolerance still catches the original microsecond truncation bug.
    assert (reach.entry_s, reach.exit_s) == pytest.approx((1.0, 13 / 7), rel=0, abs=1e-12)


def test_each_action_counts_the_reach_windows_holding_its_contact() -> None:
    labels = replace(
        LABELS,
        duration_s=12.0,
        events=(
            LabelledEvent("take", 1.0, 1.5, 2.0, "Listerine", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("add", 2.6, 2.8, 3.0, "Listerine", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("take", 10.0, 10.5, 11.0, "Listerine", (0.2, 0.4, 0.1, 0.2), None, None),
        ),
    )
    run = evaluation.ClipRun(
        detections=[Detected(1.0, 2.0), Detected(2.6, 3.2)],
        arms=[None, None],
        samples=[],
        milliseconds=[],
    )
    row = evaluation.evaluate_clip(labels, run, aspect=16 / 9, slack_s=0.5)
    # The cloud reader keeps a movement within a second of its reach: the add's
    # contact at 2.8 s lies in both reaches' windows, so it could be read twice.
    events = row["events"]
    assert isinstance(events, list)
    assert [event["contact_reach_windows"] for event in events] == [1, 2, 0]
    summary = evaluation.aggregate([row])
    assert summary["contact_in_a_reach_window"] == round(2 / 3, 4)
    assert summary["contact_in_two_reach_windows"] == 1


def test_a_matched_action_whose_contact_lies_outside_every_reach_window_is_counted() -> None:
    # T0 (emitted) is the scoring's match, which forgives half a second past a
    # label's edges; the reader keeps a movement within a second of a reach. So
    # a long action can be matched by a reach that ends well before its contact.
    labels = replace(
        LABELS,
        duration_s=14.0,
        events=(
            LabelledEvent("take", 1.0, 4.0, 5.0, "", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("add", 7.0, 9.5, 10.0, "", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("putback", 12.0, 12.5, 13.0, "", (0.2, 0.4, 0.1, 0.2), None, None),
        ),
    )
    run = evaluation.ClipRun(
        detections=[Detected(0.6, 1.2), Detected(6.6, 7.2), Detected(12.0, 13.0)],
        arms=[0, 0, 0],
        samples=[],
        milliseconds=[],
    )
    row = evaluation.evaluate_clip(labels, run, aspect=16 / 9, slack_s=0.5)
    events = row["events"]
    assert isinstance(events, list)
    assert [(e["miss_cause"], e["contact_reach_windows"]) for e in events] == [
        ("emitted", 0),
        ("emitted", 0),
        ("emitted", 1),
    ]
    summary = evaluation.aggregate([row])
    assert summary["emitted_contact_outside_reach_window"] == {"take_putback": 1, "all_events": 2}


class TwoArms:
    """One body: a steadying hand at the shelf's edge from 0.4 s, and the hand
    that takes, deep in the shelf, from 1.0 s. Both leave at 2.0 s."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        def arm(person: int, since: float, x: float) -> PoseSample:
            inside = since <= t <= 2.0
            return PoseSample(
                t=t,
                person=person,
                wrist=(x, 0.5) if inside else None,
                wrist_visibility=0.9 if inside else 0.0,
            )

        return [arm(0, 0.4, 0.15), arm(1, 1.0, 0.35)]


def test_a_detection_starts_when_the_hand_the_pipeline_acted_on_went_in(tmp_path: Path) -> None:
    run = replay(
        video(tmp_path / "clip.mp4", seconds=2.4), LABELS, TwoArms(), ReachConfig(), every_s=0.2
    )
    [reach] = run.detections
    assert (reach.entry_s, reach.exit_s) == pytest.approx((1.0, 2.0))
    assert run.arms == [1]


class TwoBodies:
    """Two people: one reaches in from 0.4 s, the other from 1.0 s; both leave
    on the same sample, so their results share an exit instant."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        def arm(person: int, since: float, x: float) -> PoseSample:
            inside = since <= t <= 2.0
            return PoseSample(
                t=t,
                person=person,
                wrist=(x, 0.5) if inside else None,
                wrist_visibility=0.9 if inside else 0.0,
            )

        return [arm(0, 0.4, 0.15), arm(2, 1.0, 0.35)]


def test_results_that_leave_together_keep_their_own_entries(tmp_path: Path) -> None:
    run = replay(
        video(tmp_path / "clip.mp4", seconds=2.4), LABELS, TwoBodies(), ReachConfig(), every_s=0.2
    )
    first, second = sorted((d.entry_s, d.exit_s) for d in run.detections)
    assert first == pytest.approx((0.4, 2.0))
    assert second == pytest.approx((1.0, 2.0))
    assert sorted(arm for arm in run.arms if arm is not None) == [0, 2]


def test_fresh_detection_uses_palms_for_every_placement(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", lambda: object())
    across = replace(LABELS, zone=(0.3, 0.3, 0.2, 0.35))
    name, sampler, reach = build_trigger(Namespace(trigger="hands"), across)
    assert (name, type(sampler), reach) == ("hands", HandSampler, HANDS.reach)
    with pytest.raises(ValueError, match="saved-output replay"):
        build_trigger(Namespace(trigger="pose"), across)


def test_independent_recordings_do_not_share_palm_calibration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels = labelled(tmp_path / "labels")
    line = json.loads(labels.read_text(encoding="utf-8"))
    labels.write_text(
        "\n".join(json.dumps({**line, "clip": clip}) for clip in ("first", "second")) + "\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", lambda: ReachingPalm())
    monkeypatch.setattr(evaluation, "find_video", lambda folder, clip: folder / clip)
    monkeypatch.setattr(evaluation, "frame_aspect", lambda _: 1.0)
    detectors = []

    def run(_video, labels, sampler, reach, **kwargs):  # type: ignore[no-untyped-def]
        detectors.append(sampler._detector)
        return evaluation.replay_frames([], labels, sampler, reach, every_s=0.2)

    monkeypatch.setattr(evaluation, "replay", run)
    output = tmp_path / "receipt.json"
    assert (
        evaluation.main(
            ["--labels", str(labels), "--footage", str(tmp_path), "--output", str(output)]
        )
        == 0
    )
    assert len(detectors) == 2 and detectors[0] is not detectors[1]
    receipt = evaluation.public_receipt(json.loads(output.read_text(encoding="utf-8")))
    assert receipt["palm_state_lifetime"] == "per-recording-generation-v1"
    assert receipt["lens_fallback_state_lifetime"] == "current-setup-and-zone-v1"


def test_lens_scene_changes_discard_state_without_losing_receipt_totals() -> None:
    cameras = {}
    first = evaluation.camera_for(cameras, LABELS)
    for t in range(20):
        first.decide(True, t=float(t))
    assert first.engaged
    assert evaluation.camera_for(cameras, replace(LABELS, clip="next")) is first
    changed = replace(LABELS, zone=(0.1, 0.1, 0.7, 0.7))
    second = evaluation.camera_for(cameras, changed)
    assert second is not first and not second.engaged
    assert second.decide(True, t=1.0) == "held"
    returned = evaluation.camera_for(cameras, LABELS)
    assert returned is not first and not returned.engaged
    assert returned.decide(True, t=2.0) == "held"
    totals = cameras[LABELS.setup].summary()
    assert totals["judged"] == 22
    assert totals["peak_window_held"] == 20
    assert totals["sent"] == 1


class ShownToLens:
    """A product held up to the lens from 1.0 s to 2.0 s: the knuckles point at it."""

    input_size = (0, 0)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        inside = 1.0 <= t <= 2.0
        return [
            PoseSample(
                t=t,
                person=0,
                wrist=(0.25, 0.5) if inside else None,
                wrist_visibility=0.9 if inside else 0.0,
                toward_lens=True if inside else None,
            )
        ]


def test_a_reach_dropped_as_shown_to_the_lens_is_noted_and_still_dropped(tmp_path: Path) -> None:
    run = replay(
        video(tmp_path / "clip.mp4", seconds=2.4), LABELS, ShownToLens(), ReachConfig(), every_s=0.2
    )
    assert run.detections == []
    assert [(round(a, 6), round(b, 6), arm) for a, b, arm in run.held_to_lens] == [(1.0, 2.0, 0)]


def test_clips_replayed_as_one_camera_share_its_lens_fallback(tmp_path: Path) -> None:
    camera = LensFallback()
    clip = video(tmp_path / "clip.mp4", seconds=2.4)
    for _ in range(2):
        run = replay(clip, LABELS, ShownToLens(), ReachConfig(), every_s=0.2, lens_fallback=camera)
        assert run.detections == [] and len(run.held_to_lens) == 1
    assert camera.summary() == {
        "judged": 2,
        "would_hold": 2,
        "peak_window_held": 0,
        "held": 2,
        "sent": 0,
        "capped": 0,
    }


def test_a_reach_the_cameras_fallback_sends_is_reported_not_noted_as_held(tmp_path: Path) -> None:
    eager = LensFallbackConfig(window=1, engage_held=1, release_held=0, hourly_reads=1)
    run = evaluation.replay_frames(
        live_frames(video(tmp_path / "clip.mp4", seconds=2.4), 0.2),
        LABELS,
        ShownToLens(),
        ReachConfig(),
        every_s=0.2,
        pipeline_config=PipelineConfig(reach=ReachConfig(), lens_fallback=eager),
        lens_fallback=LensFallback(eager),
    )
    assert [(round(d.entry_s, 6), round(d.exit_s, 6)) for d in run.detections] == [(1.0, 2.0)]
    assert run.held_to_lens == []


def test_a_replay_refuses_pipeline_settings_for_another_reach() -> None:
    with pytest.raises(ValueError, match="reach"):
        evaluation.replay_frames(
            [],
            LABELS,
            Scripted(),
            ReachConfig(),
            every_s=0.2,
            pipeline_config=PipelineConfig(reach=HANDS.reach),
        )


def test_each_action_gets_the_first_cause_that_explains_it() -> None:
    labels = replace(
        LABELS,
        duration_s=12.0,
        events=(
            LabelledEvent("take", 1.0, 1.5, 2.0, "", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("unclear", 6.0, 6.2, 6.4, "", (0.2, 0.4, 0.1, 0.2), None, None),
            LabelledEvent("putback", 10.0, 10.5, 11.0, "", (0.2, 0.4, 0.1, 0.2), None, None),
        ),
        distractors=((3.0, 4.0, "waves at the camera"),),
    )
    run = evaluation.ClipRun(
        detections=[Detected(1.0, 2.0), Detected(3.0, 4.0)],
        arms=[0, 0],
        samples=[],
        milliseconds=[],
    )
    row = evaluation.evaluate_clip(labels, run, aspect=16 / 9, slack_s=0.5)
    events = row["events"]
    assert isinstance(events, list)
    assert [(event["miss_cause"], event["miss_detail"]) for event in events] == [
        ("emitted", {}),
        ("no_palm_in_crop", {"samples": 0}),
        ("no_palm_in_crop", {"samples": 0}),
    ]
    false_alarms = row["false_alarms"]
    assert isinstance(false_alarms, list)
    assert [alarm["category"] for alarm in false_alarms] == ["wave"]
    summary = evaluation.aggregate([row])
    nothing = dict.fromkeys(CAUSES, 0)
    # The deciding population is the takes and put-backs; every cause is listed.
    assert summary["miss_causes"] == {
        "take_putback": {**nothing, "emitted": 1, "no_palm_in_crop": 1},
        "all_events": {**nothing, "emitted": 1, "no_palm_in_crop": 2},
    }
    assert summary["false_alarm_categories"] == {
        **dict.fromkeys(FALSE_ALARM_CATEGORIES, 0),
        "wave": 1,
    }


def test_the_public_receipt_keeps_the_aggregates_only() -> None:
    full = {
        "evaluation_only": True,
        "labels_sha256": "abc",
        "overall": {"hits": 1},
        "by_setup": {"close_cabinet_wall": {"hits": 1}},
        "by_split": {"dev": {"hits": 1}},
        "clips": [{"false_alarms": [{"cause": "a person's description", "overlaps": []}]}],
        "a_field_added_later": "per-clip text",
    }
    public = evaluation.public_receipt(full)
    assert "clips" not in public and "a_field_added_later" not in public
    assert (public["overall"], public["by_split"]) == ({"hits": 1}, {"dev": {"hits": 1}})


def test_the_receipt_pins_the_scripts_its_numbers_come_from() -> None:
    pinned = evaluation.scoring_files()
    assert set(pinned) == {
        f"scripts/{name}"
        for name in (
            "evaluate_event_detection.py",
            "event_labels.py",
            "historical_trigger.py",
            "model_outputs.py",
            "reach_features.py",
            "trigger_taxonomy.py",
        )
    }
    assert all(sha == file_sha(evaluation.AGENT / name) for name, sha in pinned.items())


@pytest.mark.parametrize(
    ("returncode", "stdout", "dirty"),
    [(0, "", False), (0, " M scripts/event_labels.py\n", True), (128, "", None)],
)
def test_the_receipt_says_whether_the_code_it_ran_was_committed(
    monkeypatch: pytest.MonkeyPatch, returncode: int, stdout: str, dirty: bool | None
) -> None:
    asked: list[list[str]] = []

    def run(args: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        asked.append(args)
        return subprocess.CompletedProcess(args, returncode, stdout=stdout, stderr="")

    monkeypatch.setattr(subprocess, "run", run)
    assert evaluation.git_dirty() is dirty
    # Tracked changes to the helper, its scripts and the labels count; untracked
    # files (a new receipt, caches) do not.
    assert asked == [
        [
            "git",
            "-C",
            str(evaluation.AGENT),
            "status",
            "--porcelain",
            "--untracked-files=no",
            "--",
            ".",
            "../fixtures/camera",
        ]
    ]


class ReachingPalm:
    """A palm reaching into the shelf on frames 5-10 (1.0-2.0 s) and 20-25 (4.0-5.0 s)."""

    model_id = "reaching-palm"

    def __init__(self) -> None:
        self.calls = 0

    def detect(self, _frame: np.ndarray, _region: object = None) -> list[HandDetection]:
        index, self.calls = self.calls, self.calls + 1
        if 5 <= index <= 10 or 20 <= index <= 25:
            return [HandDetection(0.9, (0.45, 0.4, 0.1, 0.2), (0.5, 0.7), (0.5, 0.45))]
        return []


LABEL_TEXT = "LABEL-TEXT-ONLY waves at the camera"


def labelled(folder: Path) -> Path:
    """One six-second clip: a take the palm reaches for, a take nobody reaches for,
    and a wave the second reach overlaps."""
    folder.mkdir(parents=True, exist_ok=True)
    hand = [0.45, 0.35, 0.1, 0.1]
    line = {
        "clip": "synthetic",
        "setup": "close_cabinet_wall",
        "body_visibility": "arm_or_hand_only",
        "split": "dev",
        "zone": [0.2, 0.2, 0.6, 0.6],
        "duration_s": 6.0,
        "events": [
            {"kind": "take", "start_s": 1.0, "contact_s": 1.5, "end_s": 2.0, "hand_box": hand},
            {"kind": "take", "start_s": 3.0, "contact_s": 3.2, "end_s": 3.4, "hand_box": hand},
        ],
        "distractors": [{"start_s": 4.0, "end_s": 5.0, "what": LABEL_TEXT}],
    }
    path = folder / "labels.jsonl"
    path.write_text(json.dumps(line) + "\n", encoding="utf-8")
    return path


def consented(
    tmp_path: Path, labels: Path, uses: tuple[str, ...] = ("local_eval", "numeric_features")
) -> Path:
    """The registry of the synthetic session in ``tmp_path / "footage"``, whose consent
    allows ``uses``; registered with the CLI (scripts/dataset_registry.py)."""
    root = tmp_path / "data-root"
    root.mkdir(exist_ok=True)
    spec = {
        "session": "synthetic-session",
        "group": "synthetic",
        "split": "dev",
        "exposed": [],
        "site": "site-a",
        "camera": "camera-a",
        "actors": ["actor-a"],
        "capture": {"path": "native_export", "timing_source": "decoded_pts"},
        "placement": {"setup": "close_shelf", "attested_by": None},
        "zone_source": "labels",
        "protocol": {"name": "unscripted", "script_sha256": None},
        "consent": {
            "consent_ref": None,
            "allowed_uses": list(uses),
            "people_in_frame_confirmed": False,
            "retention_until": "2099-12-31",
            "excluded_sources": [],
        },
    }
    path = tmp_path / "spec.json"
    path.write_text(json.dumps(spec), encoding="utf-8")
    registry = root / "registry.jsonl"
    flags = ["--spec", str(path), "--footage", str(tmp_path / "footage"), "--labels", str(labels)]
    assert dataset_registry.main(["register", "--registry", str(registry), *flags]) == 0
    return registry


def record_palms(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    """Record the labelled clip's palms from its footage with the CLI, its receipt
    in fresh.json: (labels file, palms folder)."""
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", ReachingPalm)
    labels = labelled(tmp_path / "labels")
    (tmp_path / "footage").mkdir()
    video(tmp_path / "footage" / "synthetic.mp4", seconds=6.0)
    registry = consented(tmp_path, labels)
    palms = tmp_path / "palms"
    common = ["--labels", str(labels), "--every-seconds", "0.2", "--registry", str(registry)]
    footage = ["--footage", str(tmp_path / "footage"), "--record-model-outputs", str(palms)]
    assert evaluation.main([*common, *footage, "--output", str(tmp_path / "fresh.json")]) == 0
    return labels, palms


def replay_palms(labels: Path, palms: Path, output: Path) -> dict[str, object]:
    """The receipt of a replay of recorded palms."""
    common = ["--labels", str(labels), "--every-seconds", "0.2"]
    assert evaluation.main([*common, "--model-outputs", str(palms), "--output", str(output)]) == 0
    receipt: dict[str, object] = json.loads(output.read_text(encoding="utf-8"))
    return receipt


def test_recorded_palms_are_refused_unless_taken_as_this_harness_takes_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, palms = record_palms(tmp_path, monkeypatch)
    path = palms / "synthetic.json"
    outputs, recorded = evaluation.read_recording(path, every_s=0.2)
    assert outputs.every_s == 0.2 and recorded
    # Frames taken at one cadence cannot be replayed at another.
    with pytest.raises(ValueError, match="recorded every 0.2 s, not 0.4 s"):
        evaluation.read_recording(path, every_s=0.4)
    # Nor frames another sampler chose, timed by another clock, or by an unnamed one.
    raw = json.loads(path.read_text(encoding="utf-8"))
    for field, value in (
        ("input_sampler", "minimum-gap-v0"),
        ("input_timestamps", "average-fps-v0"),
        ("input_sampler", None),
    ):
        changed = tmp_path / "changed.json"
        changed.write_text(json.dumps({**raw, field: value}), encoding="utf-8")
        with pytest.raises(ValueError, match="was not recorded with"):
            evaluation.read_recording(changed, every_s=0.2)


def test_recorded_palms_replay_with_the_settings_asked_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels_path, palms = record_palms(tmp_path, monkeypatch)
    [labels] = load_labels(labels_path)
    outputs, recorded = evaluation.read_recording(palms / "synthetic.json", every_s=0.2)
    assert evaluation.reproduces(evaluation.replay_recorded(labels, outputs), recorded)
    # The candidate windows are the same replay with the relaxed settings.
    relaxed = evaluation.replay_recorded(labels, outputs, pipeline_config=relaxed_config())
    windows = reach_features.recorded_candidates(labels, outputs)
    assert [(w.entry_s, w.exit_s, w.arm) for w in windows] == evaluation.reaches(relaxed)
    longer = PipelineConfig(reach=replace(HANDS.reach, min_duration_s=2.0))
    assert evaluation.replay_recorded(labels, outputs, pipeline_config=longer).detections == []
    with pytest.raises(ValueError, match="No pose inference was recorded"):
        evaluation.replay_recorded(labels, outputs, trigger="pose")


def test_a_replay_that_does_not_give_the_recorded_run_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    labels, palms = record_palms(tmp_path, monkeypatch)
    path = palms / "synthetic.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["video_run"]["reaches"] = raw["video_run"]["reaches"][:1]
    path.write_text(json.dumps(raw), encoding="utf-8")
    capsys.readouterr()
    receipt = replay_palms(labels, palms, tmp_path / "replayed.json")
    assert receipt["recorded_reaches_reproduced"] == {"clips": 1, "reproduced": 0}
    clips = receipt["clips"]
    assert isinstance(clips, list) and clips[0]["recorded_reaches_reproduced"] is False
    assert "does not give the recorded run on 1 of 1 clips" in capsys.readouterr().err


def test_the_receipt_says_when_the_hand_rule_over_the_candidates_is_not_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    labels, palms = record_palms(tmp_path, monkeypatch)
    # As when the relaxed opener starts a window the run did not (its PM-597
    # depth guard is off): the hand rule over the candidates is not the run.
    monkeypatch.setattr(reach_features, "recorded_candidates", lambda _labels, _outputs: [])
    capsys.readouterr()
    relaxed = replay_palms(labels, palms, tmp_path / "replayed.json")["relaxed_candidates"]
    assert isinstance(relaxed, dict)
    assert (relaxed["clips"], relaxed["clips_rule_equals_run"]) == (1, 0)
    assert relaxed["rule_reproduces_run"] is False
    assert "relaxed candidates does not give the run on 1 of 1 clips" in capsys.readouterr().err


def test_the_trigger_receipt_reports_each_scripted_block_category(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels, palms = record_palms(tmp_path, monkeypatch)
    # Historical labels carry no category: the receipt keeps today's shape.
    plain = replay_palms(labels, palms, tmp_path / "plain.json")
    assert "by_category" not in plain and "by_category" not in evaluation.public_receipt(plain)
    [line] = [json.loads(text) for text in labels.read_text(encoding="utf-8").splitlines()]
    scripted = tmp_path / "scripted" / "labels.jsonl"
    scripted.parent.mkdir()
    scripted.write_text(json.dumps({**line, "category": "two_person"}) + "\n", encoding="utf-8")
    receipt = replay_palms(scripted, palms, tmp_path / "scripted.json")
    # Blocks are category-pure: a category's aggregate is the recall on its trials.
    assert receipt["by_category"] == {"two_person": receipt["overall"]}
    assert evaluation.public_receipt(receipt)["by_category"] == receipt["by_category"]
    keys = list(evaluation.PUBLIC_KEYS)
    assert keys.index("by_category") == keys.index("by_split") + 1


def test_the_trigger_receipt_from_footage_and_from_its_recorded_palms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels, palms = record_palms(tmp_path, monkeypatch)
    common = ["--labels", str(labels), "--every-seconds", "0.2"]
    recorded = json.loads((tmp_path / "fresh.json").read_text(encoding="utf-8"))
    assert recorded["input_source"] == "video" and "hands" in recorded["trigger_ms"]

    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    public = repo / "fixtures" / "camera" / "receipts" / "trigger.json"
    replayed_path = tmp_path / "replayed.json"
    features = tmp_path / "features"
    registry = tmp_path / "data-root" / "registry.jsonl"
    assert (
        evaluation.main(
            [
                *common,
                "--model-outputs",
                str(palms),
                "--output",
                str(replayed_path),
                "--public-receipt",
                str(public),
                "--log-candidate-features",
                str(features),
                "--registry",
                str(registry),
            ]
        )
        == 0
    )
    replayed = json.loads(replayed_path.read_text(encoding="utf-8"))
    assert replayed["input_source"] == "recorded-model-outputs" and replayed["trigger_ms"] == {}
    assert replayed["recorded_reaches_reproduced"] == {"clips": 1, "reproduced": 1}
    # The recorded palms give the footage's run.
    for receipt in (recorded, replayed):
        overall = receipt["overall"]
        assert (overall["hits"], overall["events"], overall["false_alarms"]) == (1, 2, 1)
        assert overall["miss_causes"]["take_putback"]["no_palm_in_crop"] == 1
        assert overall["false_alarm_categories"]["wave"] == 1
        assert receipt["by_split"]["dev"]["hits"] == 1
        relaxed = receipt["relaxed_candidates"]
        # Two candidate windows, both near a take, and the hand rule keeps both.
        assert (relaxed["windows"], relaxed["positive"], relaxed["rule_selected"]) == (2, 2, 2)
        # Scored as the run is: one take found, none twice, the wave false.
        assert (relaxed["rule_hits"], relaxed["rule_duplicates"]) == (1, 0)
        assert relaxed["rule_false_alarms"] == 1
        assert relaxed["clips_rule_equals_run"] == 1 and relaxed["rule_reproduces_run"] is True
        assert set(receipt["pins"]["functions"]) == {*INPUT_FUNCTIONS, *DETECTOR_FUNCTIONS}
        assert receipt["scoring_files"] == evaluation.scoring_files()
        assert {"python", "numpy", "cv2", "onnxruntime"} <= set(receipt["environment"])
        assert "git_head" in receipt and "git_dirty" in receipt
        # Each setup is one camera, and what its toward-lens fallback saw is counted.
        fallback = receipt["lens_fallback"]
        assert fallback["settings"] == asdict(LensFallbackConfig())
        assert list(fallback["by_setup"]) == ["close_cabinet_wall"]
        camera = fallback["by_setup"]["close_cabinet_wall"]
        assert camera["judged"] == 2 and (camera["sent"], camera["capped"]) == (0, 0)
    assert [event["miss_cause"] for event in replayed["clips"][0]["events"]] == [
        "emitted",
        "no_palm_in_crop",
    ]
    assert LABEL_TEXT in json.dumps(replayed)

    shared = json.loads(public.read_text(encoding="utf-8"))
    assert "clips" not in shared and LABEL_TEXT not in json.dumps(shared)
    # The consent numeric hand data rests on: in the private receipts, never the public one.
    for receipt in (recorded, replayed):
        consent = receipt["consent"]
        assert consent["use"] == "numeric_features"
        assert [s["session"] for s in consent["sessions"]] == ["synthetic-session"]
    assert "consent" not in shared
    assert shared["overall"] == replayed["overall"]
    assert shared["lens_fallback"] == replayed["lens_fallback"]
    assert shared["scoring_files"] == replayed["scoring_files"] and "git_dirty" in shared

    rows = [
        json.loads(line)
        for line in (features / "candidate-features.jsonl").read_text("utf-8").splitlines()
    ]
    assert [(row["entry_s"], row["exit_s"], row["positive"], row["hand_rule"]) for row in rows] == [
        (1.0, 2.0, True, True),
        (4.0, 5.0, True, True),
    ]
    assert all(list(row["features"]) == list(FEATURES) for row in rows)
    assert LABEL_TEXT not in (features / "candidate-features.jsonl").read_text("utf-8")
    meta = json.loads((features / "candidate-features.meta.json").read_text("utf-8"))
    assert meta["features"] == list(FEATURES) and len(meta["reach_features_sha256"]) == 64
    assert "git_head" in meta and "git_dirty" in meta
    assert meta["clips"] == ["synthetic"]


class QuietPalm(ReachingPalm):
    """No palm on any frame."""

    def detect(self, _frame: np.ndarray, _region: object = None) -> list[HandDetection]:
        return []


def test_the_feature_log_lists_every_clip_replayed_in_label_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    made: list[ReachingPalm] = []

    def palm_per_clip() -> ReachingPalm:
        # One model per clip, in the labels' order: the first clip's palm reaches.
        made.append(QuietPalm() if made else ReachingPalm())
        return made[-1]

    monkeypatch.setattr(evaluation, "load_bundled_hand_model", palm_per_clip)
    labels = labelled(tmp_path / "labels")
    # A second clip, listed after the first though its name sorts before it, where no
    # palm is ever seen: it has no candidate window.
    quiet = {
        "clip": "a-quiet",
        "setup": "close_cabinet_wall",
        "body_visibility": "arm_or_hand_only",
        "split": "dev",
        "zone": [0.2, 0.2, 0.6, 0.6],
        "duration_s": 2.0,
        "events": [
            {
                "kind": "take",
                "start_s": 0.1,
                "contact_s": 0.3,
                "end_s": 0.5,
                "hand_box": [0.45, 0.35, 0.1, 0.1],
            }
        ],
        "distractors": [],
    }
    with labels.open("a", encoding="utf-8") as appended:
        appended.write(json.dumps(quiet) + "\n")
    (tmp_path / "footage").mkdir()
    video(tmp_path / "footage" / "synthetic.mp4", seconds=6.0)
    video(tmp_path / "footage" / "a-quiet.mp4", seconds=2.0)
    registry = consented(tmp_path, labels)
    palms = tmp_path / "palms"
    common = ["--labels", str(labels), "--every-seconds", "0.2", "--registry", str(registry)]
    footage = ["--footage", str(tmp_path / "footage"), "--record-model-outputs", str(palms)]
    assert evaluation.main([*common, *footage, "--output", str(tmp_path / "fresh.json")]) == 0
    features = tmp_path / "features"
    replayed = ["--model-outputs", str(palms), "--output", str(tmp_path / "replayed.json")]
    assert evaluation.main([*common, *replayed, "--log-candidate-features", str(features)]) == 0
    rows = [
        json.loads(line)
        for line in (features / "candidate-features.jsonl").read_text("utf-8").splitlines()
    ]
    assert {row["clip"] for row in rows} == {"synthetic"}
    meta = json.loads((features / "candidate-features.meta.json").read_text("utf-8"))
    # Every clip replayed, in the labels' order, the one without a window included:
    # a trainer counts its take as missed by every window.
    assert meta["clips"] == ["synthetic", "a-quiet"]


@pytest.mark.parametrize(
    "case",
    [
        "receipt-in-checkout",
        "palms-in-checkout",
        "features-in-checkout",
        "public-receipt-outside-receipts",
        "public-receipt-outside-checkout",
        "features-without-recorded-palms",
        "palms-from-two-sources",
        "recorded-and-replayed-palms",
        "palms-already-recorded",
    ],
)
def test_outputs_are_refused_where_they_do_not_belong(
    tmp_path: Path, case: str, capsys: pytest.CaptureFixture[str]
) -> None:
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    labels = labelled(tmp_path / "labels")
    output = tmp_path / "receipt.json"
    footage = ["--footage", str(tmp_path / "footage")]
    palms = ["--model-outputs", str(tmp_path / "palms")]
    recorded = tmp_path / "recorded"
    if case == "palms-already-recorded":
        # A clip's palms are recorded once: a second run must stop before it
        # decodes anything, not die partway on the first record it would replace.
        recorded.mkdir()
        (recorded / "synthetic.json").write_text("{}", encoding="utf-8")
    flags, refused = {
        "receipt-in-checkout": ([*footage, "--output", str(repo / "r.json")], "--output"),
        "palms-in-checkout": (
            [*footage, "--output", str(output), "--record-model-outputs", str(repo / "p")],
            "--record-model-outputs",
        ),
        "features-in-checkout": (
            [*palms, "--output", str(output), "--log-candidate-features", str(repo / "f")],
            "--log-candidate-features",
        ),
        "public-receipt-outside-receipts": (
            [*footage, "--output", str(output), "--public-receipt", str(repo / "r.json")],
            "--public-receipt",
        ),
        "public-receipt-outside-checkout": (
            [*footage, "--output", str(output), "--public-receipt", str(tmp_path / "r.json")],
            "--public-receipt",
        ),
        "features-without-recorded-palms": (
            [*footage, "--output", str(output), "--log-candidate-features", str(tmp_path / "f")],
            "--log-candidate-features",
        ),
        "palms-from-two-sources": ([*footage, *palms, "--output", str(output)], "--model-outputs"),
        "recorded-and-replayed-palms": (
            [*palms, "--output", str(output), "--record-model-outputs", str(tmp_path / "p")],
            "--record-model-outputs",
        ),
        "palms-already-recorded": (
            [*footage, "--output", str(output), "--record-model-outputs", str(recorded)],
            "--record-model-outputs",
        ),
    }[case]
    before = sorted(tmp_path.rglob("*"))
    with pytest.raises(SystemExit) as stopped:
        evaluation.main(["--labels", str(labels), *flags])
    assert stopped.value.code == 2
    assert refused in capsys.readouterr().err
    # Nothing was written anywhere.
    assert sorted(tmp_path.rglob("*")) == before
    assert [path.name for path in repo.iterdir()] == [".git"]


# --- Consent for numeric hand data, and the split (M11a) ----------------------------


def test_a_palm_record_names_its_recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _, palms = record_palms(tmp_path, monkeypatch)
    record = json.loads((palms / "synthetic.json").read_text(encoding="utf-8"))
    footage = (tmp_path / "footage" / "synthetic.mp4").read_bytes()
    assert record["source_sha256"] == hashlib.sha256(footage).hexdigest()


@pytest.mark.parametrize("case", ["no-registry", "no-consent", "unregistered", "replay"])
def test_numeric_hand_data_needs_registered_consent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], case: str
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", ReachingPalm)
    labels = labelled(tmp_path / "labels")
    (tmp_path / "footage").mkdir()
    video(tmp_path / "footage" / "synthetic.mp4", seconds=6.0)
    flags = ["--labels", str(labels), "--output", str(tmp_path / "receipt.json")]
    numeric = [
        "--footage",
        str(tmp_path / "footage"),
        "--record-model-outputs",
        str(tmp_path / "p"),
    ]
    said = "--registry"
    if case == "no-consent":
        flags += ["--registry", str(consented(tmp_path, labels, uses=("local_eval",)))]
        said = "does not allow numeric_features"
    elif case == "unregistered":
        flags += ["--registry", str(consented(tmp_path, labels))]
        video(tmp_path / "footage" / "synthetic.mp4", seconds=5.0)  # another recording
        said = "no registered session"
    elif case == "replay":
        (tmp_path / "palms").mkdir()
        (tmp_path / "palms" / "synthetic.json").write_text("{}", encoding="utf-8")
        flags += ["--registry", str(consented(tmp_path, labels, uses=("local_eval",)))]
        numeric = ["--model-outputs", str(tmp_path / "palms")]
        numeric += ["--log-candidate-features", str(tmp_path / "features")]
        said = "does not allow numeric_features"
    before = sorted(tmp_path.rglob("*"))
    with pytest.raises(SystemExit) as stopped:
        evaluation.main([*flags, *numeric])
    assert stopped.value.code == 2
    assert said in capsys.readouterr().err
    assert sorted(tmp_path.rglob("*")) == before


def test_a_registry_is_only_for_runs_that_keep_numeric_hand_data(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    labels = labelled(tmp_path / "labels")
    flags = ["--labels", str(labels), "--footage", str(tmp_path), "--output", str(tmp_path / "r")]
    with pytest.raises(SystemExit):
        evaluation.main([*flags, "--registry", str(tmp_path / "registry.jsonl")])
    assert "keep numeric hand data" in capsys.readouterr().err


def test_the_split_defaults_to_dev_and_the_former_holdout_must_be_asked_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", ReachingPalm)
    labels = labelled(tmp_path / "labels")
    line = json.loads(labels.read_text(encoding="utf-8"))
    labels.write_text(json.dumps({**line, "split": "holdout"}) + "\n", encoding="utf-8")
    (tmp_path / "footage").mkdir()
    video(tmp_path / "footage" / "synthetic.mp4", seconds=6.0)
    flags = ["--labels", str(labels), "--footage", str(tmp_path / "footage")]
    for extra, said in [([], "no clips"), (["--split", "holdout"], "--allow-exposed-holdout")]:
        with pytest.raises(SystemExit):
            evaluation.main([*flags, *extra, "--output", str(tmp_path / "r.json")])
        assert said in capsys.readouterr().err
    chosen = ["--split", "all", "--allow-exposed-holdout"]
    assert evaluation.main([*flags, *chosen, "--output", str(tmp_path / "r.json")]) == 0
    receipt = json.loads((tmp_path / "r.json").read_text(encoding="utf-8"))
    assert receipt["by_split"]["holdout"]["events"] == 2


def test_the_registry_finds_recordings_with_the_evaluators_rule(tmp_path: Path) -> None:
    for name in ("2026-01-01.10-00-00.mp4", "2026-01-01.10-00-00(1).mp4"):
        (tmp_path / name).write_bytes(b"synthetic")
    found = evaluation.find_video(tmp_path, "2026-01-01.10-00-00")
    assert found == dataset_registry.recording_for(tmp_path, "2026-01-01.10-00-00")
    assert found.name == "2026-01-01.10-00-00.mp4"
    assert dataset_registry.TIME_TOLERANCE_S == evaluation.LABEL_SLACK_S


def test_recording_forwards_the_static_arm_drain() -> None:
    from procuremate_agent.inference.hands import StaticPalmConfig

    class Fixed:
        def detect(self, frame: np.ndarray, region: object = None) -> list[HandDetection]:
            return [
                HandDetection(
                    score=0.9, box=(0.4, 0.4, 0.1, 0.1), wrist=(0.45, 0.5), palm=(0.45, 0.45)
                )
            ]

    recording = evaluation.Recording(
        HandSampler(Fixed(), static=StaticPalmConfig(still_s=1, min_samples=2))
    )
    frame = np.zeros((36, 64, 3), dtype=np.uint8)
    recording.sample(frame, 0)
    assert recording.take_static_arms() == set()
    recording.sample(frame, 1)
    assert recording.take_static_arms() == {0}
    assert recording.take_static_arms() == set()
    assert evaluation.Recording(Scripted()).take_static_arms() == set()


def test_replay_retires_a_still_palm_and_keeps_its_partner_take(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StillAndTaking:
        drained = False
        stamp = 0.0

        def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
            self.stamp = t
            partner = PoseSample(t, 1, (0.4, 0.5) if 5 <= t <= 6.2 else None, 0.95)
            return (
                [PoseSample(t, 0, (0.5, 0.5) if t >= 1 else (0.95, 0.95), 0.95), partner]
                if t < 20
                else [partner]
            )

        def take_static_arms(self) -> set[int]:
            if self.stamp >= 20 and not self.drained:
                self.drained = True
                return {0}
            return set()

    sampler = StillAndTaking()
    read_at: list[float] = []
    original = evaluation.ObservedPipeline._recognise_clip

    def observe(pipeline: evaluation.ObservedPipeline, **kwargs: object) -> None:
        read_at.append(sampler.stamp)
        original(pipeline, **kwargs)

    monkeypatch.setattr(evaluation.ObservedPipeline, "_recognise_clip", observe)
    run = evaluation.replay_frames(
        ((index / 5, np.zeros((36, 64, 3), dtype=np.uint8)) for index in range(121)),
        replace(LABELS, zone=(0.2, 0.2, 0.6, 0.6)),
        sampler,
        HANDS.reach,
        every_s=0.2,
    )
    assert read_at == [20]
    assert len(run.detections) == 1
    assert run.detections[0].entry_s == pytest.approx(5)
    assert run.detections[0].exit_s == pytest.approx(6.2)
