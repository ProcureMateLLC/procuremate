"""Every labelled clip, replayed from recorded model outputs, gives the committed receipt.

This pins the published detection numbers (docs/camera/2026-09-28-event-detection-
and-crops.md) without footage or models. ``fixtures/labelled-model-outputs.json.gz``
holds what MoveNet and the palm detector returned on every frame of the test
labelled clips; the replay runs everything after them -- the samplers, the route,
``CameraReachPipeline`` and the harness's scoring -- at 5 fps and at both halves
of 2.5 fps. A change that moves a number or a reach must say so: rewrite the
receipt with ``python -m scripts.labelled_replay receipt`` and review its diff. A
change to a model, its decoding or the frames the harness takes means recording
the footage again (fixtures/camera/README.md); the tests below refuse a fixture
those changes have made stale.
"""

from __future__ import annotations

import json
import sys
from argparse import Namespace
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import cv2
import numpy as np
import pytest

import scripts.evaluate_event_detection as evaluation
from procuremate_agent.inference.hands import (
    HAND_MODEL_ID,
    PALM_ANCHORS,
    HandDetection,
    load_bundled_hand_model,
)
from scripts.evaluate_event_detection import at_cadence, reaches
from scripts.event_labels import ClipLabels, LabelledEvent, load_labels
from scripts.historical_trigger import DYNAMIC_INPUT_EDGE, PosePerson
from scripts.labelled_replay import (
    FIXTURE,
    LABELS,
    RECEIPT,
    receipt,
    replay_clip,
    rewrite_receipt,
)
from scripts.model_outputs import (
    ClipOutputs,
    NoPoseInference,
    OutputRecorder,
    OutputReplayer,
    from_json,
    read_fixture,
    to_json,
)

# Immutable provenance of the historical pose outputs; that model is no longer executable.
EXPECTED_ARTIFACT_SHA256 = "44bad3f2d96bdaca38749879b0ef784a32b9e43fb7d4d37d3ae338cbab4c72d2"


@pytest.fixture(scope="module")
def recorded() -> list[ClipOutputs]:
    return read_fixture(FIXTURE)


def test_the_labelled_footage_replays_to_the_committed_receipt(
    recorded: list[ClipOutputs],
) -> None:
    outputs = {clip.clip: clip for clip in recorded}
    assert receipt(load_labels(LABELS), outputs) == RECEIPT.read_text(encoding="utf-8")


def test_the_receipt_command_rewrites_the_committed_receipt_byte_for_byte(
    tmp_path: Path,
) -> None:
    # Measuring more (causes, candidates, receipts) must not move a published
    # number or reach: `python -m scripts.labelled_replay receipt` gives the same bytes.
    rewritten = tmp_path / "receipt.txt"
    assert rewrite_receipt(Namespace(labels=LABELS, fixture=FIXTURE, receipt=rewritten)) == 0
    assert rewritten.read_bytes() == RECEIPT.read_bytes()


def test_the_outputs_keep_their_original_model_provenance(
    recorded: list[ClipOutputs],
) -> None:
    # Another palm model, MoveNet export or MoveNet input size gives other outputs:
    # record the footage again.
    assert {(clip.palm_model, clip.pose_model, clip.pose_input) for clip in recorded} == {
        (
            HAND_MODEL_ID,
            "sha256:" + EXPECTED_ARTIFACT_SHA256,
            (DYNAMIC_INPUT_EDGE, DYNAMIC_INPUT_EDGE),
        )
    }


def test_the_missed_palm_reach_and_merged_return_take_keep_their_cloud_opportunity(
    recorded: list[ClipOutputs],
) -> None:
    # Real recorded model outputs through tracking and the runtime segmenter.
    # This proves clip opportunity only; it does not simulate a Gemini answer.
    outputs = {clip.clip: clip for clip in recorded}
    labels = {clip.clip: clip for clip in load_labels(LABELS)}
    missed = labels["2026-09-23.17-26-57"]
    found = replay_clip(missed, outputs[missed.clip], trigger="hands")
    assert len(found.detections) == 1
    assert evaluation.contact_reach_windows(missed.events[0], found.detections) == 1

    merged = labels["2026-09-23.17-27-31"]
    found = replay_clip(merged, outputs[merged.clip], trigger="hands")
    returned, taken = merged.events[-2:]
    assert (returned.kind, taken.kind) == ("putback", "take")
    assert any(
        reach.entry_s <= returned.contact_s < taken.contact_s <= reach.exit_s
        for reach in found.detections
    )


@pytest.mark.parametrize("clip", ["2026-09-23.17-22-19", "2026-09-26.19-41-31"])
def test_a_later_hand_does_not_discard_the_recorded_return(
    recorded: list[ClipOutputs],
    clip: str,
) -> None:
    outputs = next(output for output in recorded if output.clip == clip)
    label = next(label for label in load_labels(LABELS) if label.clip == clip)
    run = replay_clip(label, outputs, trigger="hands")
    returned = next(event for event in label.events if event.kind == "putback")
    assert evaluation.contact_reach_windows(returned, run.detections) == 1


def test_the_outputs_are_for_the_frames_the_harness_takes(recorded: list[ClipOutputs]) -> None:
    # Taking frames another way (a fixed rate, say) takes other frames of the
    # footage, and the fixture has no outputs for them: record the footage again.
    taken = {
        clip.clip: [
            t
            for t, _ in at_cadence(
                ((index / clip.source_fps, None) for index in range(clip.source_frames)),
                clip.every_s,
            )
        ]
        for clip in recorded
    }
    stale = [clip.clip for clip in recorded if taken[clip.clip] != [f.t for f in clip.frames]]
    assert stale == []


# A 2560x1440 frame of one colour (BGR), as the footage decodes.
FRAME = np.full((1440, 2560, 3), (10, 20, 30), dtype=np.uint8)


class Session:
    """An ONNX session describing its input as the real artifact does, with one answer."""

    def __init__(self, model_input: SimpleNamespace, outputs: list[np.ndarray]) -> None:
        self._input = model_input
        self._outputs = outputs
        self.fed: np.ndarray | None = None

    def get_inputs(self) -> list[Any]:
        return [self._input]

    def run(self, _names: list[str] | None, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
        [self.fed] = feed.values()
        return self._outputs


def open_with(monkeypatch: pytest.MonkeyPatch, session: Session) -> None:
    """onnxruntime, as the helper's loaders import it, opening `session` for any artifact."""
    runtime = SimpleNamespace(InferenceSession=lambda _path, providers: session)
    monkeypatch.setitem(sys.modules, "onnxruntime", runtime)


def values(found: HandDetection | PosePerson) -> list[float]:
    if isinstance(found, HandDetection):
        return [found.score, *found.box, *found.wrist, *found.palm]
    return [found.score, *found.box, *(v for point in found.keypoints for v in point)]


# Palm keypoints around the palm's centre, in input pixels: the wrist (0) below
# it, the middle finger's knuckle (2) above it, and five more the helper ignores.
KEYPOINTS = ((0, 12), (-6, 2), (2, -10), (5, -8), (8, -4), (-8, -2), (-4, 0))


def test_the_palm_decoder_is_the_one_the_fixture_was_recorded_with(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The fixture holds palms after this decoding: if the loader, a score floor,
    # the suppression, the anchors or the letterbox change, its palms are stale.
    # Record the footage again, then update what this test expects.
    #
    # Five 24 px candidates, by input pixel centre and score: B overlaps A at
    # IoU 0.31 and is merged into it; C overlaps A at 0.29 and stays apart; D is
    # under the 0.5 floor and E over it.
    candidates = {
        100: ((80.0, 96.0), 0.9),  # A
        700: ((92.64, 96.0), 0.8),  # B
        1300: ((66.79, 96.0), 0.7),  # C
        1700: ((150.0, 50.0), 0.495),  # D
        2000: ((150.0, 140.0), 0.505),  # E
    }
    regressors = np.zeros((2016, 18), dtype=np.float32)
    logits = np.full((2016, 1), -10.0, dtype=np.float32)
    for anchor, ((x, y), score) in candidates.items():
        ax, ay = PALM_ANCHORS[anchor] * 192
        regressors[anchor, :4] = (x - ax, y - ay, 24, 24)
        for k, (dx, dy) in enumerate(KEYPOINTS):
            regressors[anchor, 4 + 2 * k : 6 + 2 * k] = (x + dx - ax, y + dy - ay)
        logits[anchor, 0] = np.log(score / (1 - score))
    session = Session(
        SimpleNamespace(name="input_1", shape=[1, 192, 192, 3], type="tensor(float)"),
        [regressors[np.newaxis], logits[np.newaxis]],
    )
    open_with(monkeypatch, session)

    model = load_bundled_hand_model()
    palms = model.detect(FRAME, (0.125, 0.0, 0.75, 1.0))

    # The 4:3 search region (1920x1440 px from x = 320) letterboxes into 192x144
    # input pixels with 24 px bars above and below, RGB in 0..1.
    assert session.fed is not None and session.fed.shape == (1, 192, 192, 3)
    assert session.fed[0, 24:168] == pytest.approx(
        np.broadcast_to((30 / 255, 20 / 255, 10 / 255), (144, 192, 3))
    )
    assert not session.fed[0, :24].any() and not session.fed[0, 168:].any()

    def to_frame(x: float, y: float) -> tuple[float, float]:
        return (320 + 10 * x) / 2560, (y - 24) / 144

    def palm(x: float, y: float) -> list[float]:
        left, top = to_frame(x - 12, y - 12)
        right, bottom = to_frame(x + 12, y + 12)
        return [
            left,
            top,
            right - left,
            bottom - top,
            *to_frame(x + KEYPOINTS[0][0], y + KEYPOINTS[0][1]),
            *to_frame(x + KEYPOINTS[2][0], y + KEYPOINTS[2][1]),
        ]

    a, b = palm(80.0, 96.0), palm(92.64, 96.0)
    expected = [
        [0.9, *((0.9 * p + 0.8 * q) / 1.7 for p, q in zip(a, b, strict=True))],
        [0.7, *palm(66.79, 96.0)],
        [0.505, *palm(150.0, 140.0)],
    ]
    assert model.model_id == HAND_MODEL_ID
    assert [values(p) for p in palms] == [pytest.approx(e, abs=1e-5) for e in expected]


class Palms:
    """A palm far from the shelf on every frame."""

    model_id = "palms"

    def __init__(self) -> None:
        self.calls = 0

    def detect(self, _frame: np.ndarray, _region: object = None) -> list[HandDetection]:
        self.calls += 1
        return [HandDetection(0.9, (0.8, 0.8, 0.1, 0.1), (0.85, 0.9), (0.85, 0.82))]


ACROSS_THE_ROOM = ClipLabels(
    clip="synthetic",
    setup="far_bathroom_cabinet",
    body_visibility="upper_body_with_arms",
    zone=(0.3, 0.3, 0.2, 0.35),
    duration_s=2.4,
    events=(LabelledEvent("take", 1.0, 1.5, 2.0, "Listerine", (0.35, 0.4, 0.1, 0.1), None, None),),
)


def video(folder: Path, fps: float = 10) -> Path:
    """2.4 s of black at the requested frame rate."""
    path = folder / "synthetic.mp4"
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter.fourcc(*"mp4v"), fps, (64, 36))
    for _ in range(round(2.4 * fps)):
        writer.write(np.zeros((36, 64, 3), dtype=np.uint8))
    writer.release()
    return path


def recording(folder: Path) -> Namespace:
    return Namespace(
        trigger="hands",
        every_seconds=0.2,
        record_model_outputs=folder,
    )


def test_fresh_recording_uses_anchored_five_hz_not_historical_minimum_gaps(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", Palms)
    evaluation.record_clip(recording(tmp_path), ACROSS_THE_ROOM, video(tmp_path, fps=20.02))
    record = json.loads((tmp_path / "synthetic.json").read_text(encoding="utf-8"))
    outputs = from_json(record)
    assert len(outputs.frames) == 12  # 2.4 s at 5 Hz; the old sampler produced ten.
    assert record["input_sampler"] == "anchored-deadlines-v1"
    for deadline, frame in enumerate(outputs.frames):
        assert deadline * 0.2 - 1e-9 <= frame.t < deadline * 0.2 + 1 / outputs.source_fps


def test_a_recorded_clip_replays_to_the_video_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    palms = Palms()
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", lambda: palms)

    trigger, run = evaluation.record_clip(recording(tmp_path), ACROSS_THE_ROOM, video(tmp_path))

    record = json.loads((tmp_path / "synthetic.json").read_text(encoding="utf-8"))
    outputs = from_json(record)
    assert trigger == "hands" and reaches(run) == []
    assert record["video_run"] == {"trigger": "hands", "reaches": []}
    # Fresh recording measures palms only and never invents pose outputs.
    assert [len(frame.palms) for frame in outputs.frames] == [1] * 12
    assert (outputs.size, len(outputs.blank_people), len(outputs.blank_palms)) == ((36, 64), 0, 1)
    # Every other frame of the 10 fps recording's 24.
    assert (outputs.source_fps, outputs.source_frames) == (10.0, 24)
    assert outputs.pose_model == "not-run" and all(not f.people for f in outputs.frames)
    with pytest.raises(ValueError, match="No pose inference was recorded"):
        replay_clip(ACROSS_THE_ROOM, outputs, trigger="pose")
    assert reaches(replay_clip(ACROSS_THE_ROOM, outputs, trigger="hands")) == reaches(run)
    assert (
        reaches(
            replay_clip(ACROSS_THE_ROOM, from_json(to_json(outputs, scale=10_000)), trigger="hands")
        )
        == []
    )
    assert reaches(replay_clip(ACROSS_THE_ROOM, outputs, every=2, trigger="hands")) == []
    assert reaches(replay_clip(ACROSS_THE_ROOM, outputs, every=2, first=1, trigger="hands")) == []


def test_palms_recorded_for_another_area_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", Palms)
    evaluation.record_clip(recording(tmp_path), ACROSS_THE_ROOM, video(tmp_path))
    outputs = from_json(json.loads((tmp_path / "synthetic.json").read_text(encoding="utf-8")))

    moved = replace(ACROSS_THE_ROOM, zone=(0.1, 0.3, 0.2, 0.35))
    with pytest.raises(ValueError, match="record the footage again"):
        replay_clip(moved, outputs, trigger="hands")


def test_a_model_run_on_part_of_a_frame_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The outputs were measured on whole frames; on a crop (to zoom in on the
    # area, say) the same numbers mean other places.
    monkeypatch.setattr(evaluation, "load_bundled_hand_model", Palms)
    evaluation.record_clip(recording(tmp_path), ACROSS_THE_ROOM, video(tmp_path))
    outputs = from_json(json.loads((tmp_path / "synthetic.json").read_text(encoding="utf-8")))
    replayer = OutputReplayer(outputs)
    _, picture = next(replayer.frames())
    with pytest.raises(ValueError, match="record the footage again"):
        replayer.pose.infer(picture[:18])
    with pytest.raises(ValueError, match="record the footage again"):
        replayer.palms.detect(picture[:, :32], outputs.region)

    recorder = OutputRecorder(NoPoseInference(), Palms(), region=outputs.region)
    _, frame = next(recorder.frames([(0.0, np.zeros((36, 64, 3), dtype=np.uint8))]))
    with pytest.raises(ValueError, match="only whole frames replay"):
        recorder.pose.infer(frame[:18])
