"""The clip queue holds what is sent, so a restocking burst at 1440p is read, not refused.

Regression for the 2026-10 audit (helper-5): the queue charged each waiting reach
its full-resolution look-back JPEGs (0.5-0.8 MB a frame at 1440p), so only two or
three clips fit in its 64 MiB and quick restocking turned takes into questions.
A clip is now cut (cropped and downscaled exactly as ``encode_clip`` sends it) as
soon as its trail is recorded, and only that and its two evidence views wait.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

import numpy as np
import pytest

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.inference.clip import ClipConfig, ReachClipRecorder, encode_clip
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.pipeline import CameraReachPipeline, PipelineConfig
from procuremate_agent.inference.reach import PoseSample
from procuremate_agent.inference.rolling_buffer import BufferedFrame, RollingFrameBuffer
from procuremate_agent.inference.semantic_worker import SemanticTask, SemanticWorker
from procuremate_agent.inference.trigger import HANDS

AREA = NormalizedBox(x=0.3, y=0.3, width=0.3, height=0.3)
INSIDE = (0.45, 0.45)
OUTSIDE = (0.95, 0.95)
CLOUD_MODEL = "sha256:" + "1" * 64
CLOUD_POLICY = "sha256:" + "2" * 64
MIB = 1024 * 1024


def shelf_jpegs(count: int, *, width: int = 2560, height: int = 1440) -> list[bytes]:
    """Synthetic shelf-like 1440p frames, encoded like the look-back (quality 85).

    About 630 KB each: inside the 0.5-0.8 MB a frame the look-back's own sizing
    note gives for 1440p. Never camera footage.
    """
    y, x = np.mgrid[0:height, 0:width]
    base = np.stack(
        [(x * 255 // width), (y * 255 // height), ((x + y) * 255 // (width + height))], axis=-1
    ).astype(np.int16)
    frames = []
    for seed in range(count):
        noise = np.random.default_rng(seed).integers(-12, 13, size=base.shape, dtype=np.int16)
        image = base + noise
        image[::90] = 30
        frames.append(encode_jpeg(np.clip(image, 0, 255).astype(np.uint8), quality=85))
    return frames


@pytest.fixture(scope="module")
def frames_1440p() -> list[bytes]:
    frames = shelf_jpegs(4)
    assert 500 * 1024 <= min(map(len, frames)) and max(map(len, frames)) <= 800 * 1024
    return frames


class ScriptedPose:
    def __init__(self, points: list[tuple[float, float]]) -> None:
        self._points = iter(points)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        return [PoseSample(t=t, person=2, wrist=next(self._points), wrist_visibility=0.95)]


class Cloud:
    """Reads each clip as one take inside its reach; can hold the first read open."""

    def __init__(self, *, hold_first: bool = False) -> None:
        self.payloads: list[dict[str, Any]] = []
        self.release = threading.Event()
        if not hold_first:
            self.release.set()

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.payloads.append(payload)
        assert self.release.wait(30)
        product = {
            "name": "Rubbing Alcohol",
            "brand": "Leader",
            "variant": "91%",
            "size": "",
            "package_type": "bottle",
            "visible_text": "LEADER Rubbing Alcohol 91%",
            "identity_readable": True,
            "quantity": 1,
        }
        return {
            "movements": [
                {
                    "seconds": payload["reach"]["entry_s"] + 0.2,
                    "direction": "removed",
                    "product": product,
                }
            ],
            "model_id": CLOUD_MODEL,
            "policy_id": CLOUD_POLICY,
        }


class Run:
    def __init__(self) -> None:
        self.results: list[dict[str, object]] = []
        self.evidence: list[tuple[str, list[tuple[np.ndarray, np.ndarray]]]] = []
        self.losses = LossCounters(SILENT_LOSS_CAUSES)
        self.questions = LossCounters(QUESTION_CAUSES)

    def counted(self, counters: LossCounters) -> dict[str, int]:
        return {cause: n["total"] for cause, n in counters.report().items() if n["total"]}


def reaches(
    count: int,
    *,
    frames: list[bytes],
    cloud: Cloud,
    submit: Callable[[SemanticTask], bool] | None,
    run: Run,
    inside_frames: int = 5,
) -> None:
    """``count`` one-second takes 2.6 s apart at the monitor's 5 Hz, with the 1440p look-back."""
    points: list[tuple[float, float]] = []
    for _ in range(count):
        points += [OUTSIDE] * 8 + [INSIDE] * inside_frames
    points += [OUTSIDE] * 25  # the last reach closes and records its 3 s trail
    now = [0.0]
    ids = iter(range(1_000_000))
    buffer = RollingFrameBuffer(encoder=lambda jpeg, **_kwargs: jpeg, clock=lambda: now[0])
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=ScriptedPose(points),
        result_sink=run.results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 10, 11, 12, 0, tzinfo=UTC),
        request_id_factory=lambda: f"request-{next(ids)}",
        semantic_submit=submit,
        pose_model_id="hand-sha256:test",
        clip_recognizer=cloud,
        clip_config=ClipConfig(),
        config=PipelineConfig(reach=HANDS.reach),
        evidence_recorder=lambda request_id, pairs: (
            run.evidence.append((request_id, pairs)) or len(pairs)
        ),
        silent_losses=run.losses,
        questions_by_cause=run.questions,
    )
    small = np.zeros((4, 4, 3), np.uint8)
    for index in range(len(points)):
        now[0] = index / 5
        assert buffer.append(frames[index % len(frames)])
        pipeline.process_frame(small, t=now[0], buffer=buffer)


def _eventually(condition: Callable[[], bool], timeout_s: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while not condition():
        if time.monotonic() > deadline:
            return False
        time.sleep(0.005)
    return True


def paced(worker: SemanticWorker) -> Callable[[SemanticTask], bool]:
    """Hand the worker each clip, then wait until it is cut before the next frame.

    The frames here arrive as fast as the CPU allows. On a camera the next reach
    closes a second or more later, and cutting a 1440p clip takes well under one.
    """

    def submit(task: SemanticTask) -> bool:
        accepted = worker.submit(task)
        if accepted:

            def cut() -> bool:
                with worker._condition:  # noqa: SLF001
                    return all(queued.prepared for queued in worker._pending)  # noqa: SLF001

            assert _eventually(cut)
        return accepted

    return submit


def test_a_restocking_burst_at_1440p_is_read_not_refused(frames_1440p: list[bytes]) -> None:
    run = Run()
    cloud = Cloud(hold_first=True)  # the first read takes longer than the whole burst
    worker = SemanticWorker(silent_losses=run.losses)
    try:
        reaches(8, frames=frames_1440p, cloud=cloud, submit=paced(worker), run=run)
        # Every reach waits its turn; none became a question for want of room.
        assert run.counted(run.losses) == {}
        snapshot = worker.snapshot()
        assert snapshot.dropped_events == 0
        assert snapshot.queued_events == 7  # and the eighth is being read
        # What waits is what is sent: about 2 MiB a reach, not 15-20 MiB.
        waiting = snapshot.retained_bytes
        assert waiting < 8 * 4 * MIB < 64 * MIB
        cloud.release.set()
        assert _eventually(lambda: len(run.results) == 8)
    finally:
        cloud.release.set()
        assert worker.stop(timeout_s=10, permanent=True)
    assert len(cloud.payloads) == 8
    assert [result["contract"] for result in run.results] == ["semantic-v1"] * 8
    assert run.counted(run.questions) == {}


def test_a_waiting_clip_is_charged_its_cut_bytes_and_lets_its_frames_go(
    frames_1440p: list[bytes],
) -> None:
    run = Run()
    cloud = Cloud(hold_first=True)
    taken: list[SemanticTask] = []
    worker = SemanticWorker(silent_losses=run.losses)

    def submit(task: SemanticTask) -> bool:
        taken.append(task)
        return paced(worker)(task)

    try:
        reaches(3, frames=frames_1440p, cloud=cloud, submit=submit, run=run)
        assert len(taken) == 3
        full_resolution = [task.clip_bytes for task in taken]
        assert min(full_resolution) > 10 * MIB
        snapshot = worker.snapshot()
        assert snapshot.queued_events == 2
        # Three cut clips: a fraction of one clip's full-resolution frames.
        assert 0 < snapshot.retained_bytes < 3 * 4 * MIB < min(full_resolution)
    finally:
        cloud.release.set()
        assert _eventually(lambda: len(run.results) == 3)
        assert worker.stop(timeout_s=10, permanent=True)
    assert worker.snapshot().retained_bytes == 0


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def test_cutting_a_clip_before_its_turn_sends_byte_identical_frames(
    frames_1440p: list[bytes], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The bytes sent equal today's: encode_clip over the frames the finished recorder held.

    ``clip_policy_id`` and the reading contract cover what is sent; neither moves.
    """
    finished: list[list[BufferedFrame]] = []
    finish = ReachClipRecorder.finish

    def remember(recorder: ReachClipRecorder) -> None:
        finish(recorder)
        if recorder.retained_frames:
            # Until now the clip was encoded from exactly these, when it was read.
            finished.append(recorder.frames())

    monkeypatch.setattr(ReachClipRecorder, "finish", remember)

    # Read inline: cut inside the read step, the order the Helper used before.
    inline, inline_cloud = Run(), Cloud()
    reaches(2, frames=frames_1440p, cloud=inline_cloud, submit=None, run=inline)

    # Through the worker: cut on its encoder thread while an earlier read waits.
    queued, queued_cloud = Run(), Cloud(hold_first=True)
    worker = SemanticWorker(silent_losses=queued.losses)
    try:
        reaches(2, frames=frames_1440p, cloud=queued_cloud, submit=paced(worker), run=queued)
        queued_cloud.release.set()
        assert _eventually(lambda: len(queued.results) == 2)
    finally:
        queued_cloud.release.set()
        assert worker.stop(timeout_s=10, permanent=True)

    # Each run's two recorders, in the order their clips were read.
    assert len(finished) == 4
    assert finished[:2] == finished[2:]
    assert len(inline_cloud.payloads) == len(queued_cloud.payloads) == 2
    for sent_inline, sent_queued, inline_frames, queued_frames in zip(
        inline_cloud.payloads, queued_cloud.payloads, finished[:2], finished[2:], strict=True
    ):
        today = encode_clip(queued_frames, area=AREA, config=ClipConfig())
        assert sent_queued["frames"] == today
        assert sent_inline["frames"] == encode_clip(inline_frames, area=AREA, config=ClipConfig())
        assert _digest(sent_queued["frames"]) == _digest(sent_inline["frames"]) == _digest(today)
        # The whole request, reach timing and request id included, is unchanged.
        assert json.dumps(sent_inline, sort_keys=True) == json.dumps(sent_queued, sort_keys=True)
    # The results, their policy ids and the local evidence views match too.
    assert queued.results == inline.results
    assert len({result["observation"]["policy_id"] for result in queued.results}) == 1
    assert [request for request, _pairs in queued.evidence] == [
        request for request, _pairs in inline.evidence
    ]
    for (_a, inline_pairs), (_b, queued_pairs) in zip(
        inline.evidence, queued.evidence, strict=True
    ):
        for (before_a, after_a), (before_b, after_b) in zip(
            inline_pairs, queued_pairs, strict=True
        ):
            assert np.array_equal(before_a, before_b) and np.array_equal(after_a, after_b)


def test_a_clip_that_cannot_be_cut_is_still_asked_about(frames_1440p: list[bytes]) -> None:
    run = Run()
    worker = SemanticWorker(silent_losses=run.losses)
    broken = [b"not a jpeg"] * 4
    try:
        reaches(1, frames=broken, cloud=Cloud(), submit=paced(worker), run=run)
        assert _eventually(lambda: len(run.results) == 1)
    finally:
        assert worker.stop(timeout_s=10, permanent=True)
    assert run.results[0]["outcome"] == "unidentified_grab"
    assert run.counted(run.questions) == {"read_failed": 1, "read_failed_cut": 1}
    assert frames_1440p  # the fixture's size check ran


def test_a_task_read_without_the_worker_cuts_its_own_clip(frames_1440p: list[bytes]) -> None:
    run = Run()
    taken: list[SemanticTask] = []
    reaches(
        1, frames=frames_1440p, cloud=Cloud(), submit=lambda t: taken.append(t) or True, run=run
    )
    assert run.results == [] and len(taken) == 1
    # A caller that never prepares (an evaluator) still sends the same clip.
    task = replace(taken[0])
    task.process(task)
    assert [result["contract"] for result in run.results] == ["semantic-v1"]


def test_twelve_second_reach_on_large_frames_fits_empty_queue_and_has_camera_lane():
    jpeg = encode_jpeg(np.zeros((32, 32, 3), np.uint8))
    assert jpeg is not None
    jpeg += b"0" * (int(1.9 * MIB) - len(jpeg))
    worker, run, cloud = SemanticWorker(), Run(), Cloud()
    submitted = []

    def submit(task):
        submitted.append(task)
        return worker.submit(task)

    try:
        reaches(1, frames=[jpeg], cloud=cloud, submit=submit, run=run, inside_frames=60)
        assert submitted
        assert all(task.lane == "camera-1" for task in submitted)
        assert all(task.clip_bytes <= 32 * len(jpeg) for task in submitted)
        assert _eventually(lambda: len(run.results) == 1)
        assert len(cloud.payloads) == 1
        assert run.counted(run.questions) == {}
        assert worker.snapshot().dropped_events == 0
    finally:
        assert worker.stop(timeout_s=5, permanent=True)
