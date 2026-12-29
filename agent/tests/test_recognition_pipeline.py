from __future__ import annotations

import json
import logging
import threading
import urllib.error
from collections.abc import Callable
from dataclasses import asdict, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from procuremate_agent.cloud.transport import CloudTransport, TransportError
from procuremate_agent.inference import pipeline as pipeline_module
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    CameraCounters,
    LossCounters,
    LossSink,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.lens_fallback import LensFallback, LensFallbackConfig
from procuremate_agent.inference.pipeline import CameraReachPipeline, PipelineConfig
from procuremate_agent.inference.reach import PoseSample, ReachDiagnostics
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.scene_check import SceneStep
from procuremate_agent.inference.semantic_worker import SemanticTask, SemanticWorker
from procuremate_agent.util import logging as agent_logging

AREA = NormalizedBox(x=0.2, y=0.2, width=0.6, height=0.6)
OUTSIDE = (0.95, 0.95)
INSIDE = (0.5, 0.5)
COUNTER_CAMERA = "11111111-1111-4111-8111-111111111111"
OTHER_COUNTER_CAMERA = "22222222-2222-4222-8222-222222222222"


class ScriptedPose:
    def __init__(self, points: list[tuple[float, float]]) -> None:
        self._points = iter(points)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        point = next(self._points)
        return [PoseSample(t=t, person=2, wrist=point, wrist_visibility=0.95)]


class OnePose:
    def __init__(self, person: int) -> None:
        self._person = person

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        return [PoseSample(t=t, person=self._person, wrist=OUTSIDE, wrist_visibility=0.95)]


def test_result_latency_records_only_current_successfully_journaled_events() -> None:
    results: list[dict[str, object]] = []
    latencies: list[float] = []
    current = True
    fail = False
    cancelled_at_sink = False

    def journal(payload: dict[str, object]) -> bool | None:
        if cancelled_at_sink:
            return False
        if fail:
            raise OSError("journal unavailable")
        results.append(payload)
        return None

    pipeline = CameraReachPipeline(
        camera_id="camera",
        room_id="room",
        config_revision="revision",
        monitoring_box=AREA,
        pose_sampler=OnePose(1),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=journal,
        result_latency_sink=latencies.append,
        monotonic=lambda: 100,
        is_current=lambda: current,
    )
    pipeline._emit_unidentified(97.5)
    assert latencies == [2.5]
    assert len(results) == 1
    current = False
    pipeline._emit_unidentified(98)
    assert latencies == [2.5]
    current, fail = True, True
    with pytest.raises(OSError):
        pipeline._emit_unidentified(99)
    assert latencies == [2.5]
    fail, cancelled_at_sink = False, True
    pipeline._emit_unidentified(99)
    assert latencies == [2.5]
    assert len(results) == 1


def test_quiet_trigger_logs_bounded_text_windows_and_actual_sampling_gaps(
    caplog: pytest.LogCaptureFixture,
) -> None:
    now = [0.0]
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="private-room-name",
        config_revision="private-revision",
        monitoring_box=AREA,
        pose_sampler=OnePose(person=2),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 10, 14, tzinfo=UTC),
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    with caplog.at_level(logging.INFO):
        for stamp in (0.0, 0.2, 1.0, 29.9, 30.0, 30.2, 61.0):
            now[0] = stamp
            assert buffer.append(frame)
            pipeline.process_frame(frame, t=stamp, buffer=buffer)
    messages = [
        row.getMessage() for row in caplog.records if "camera trigger window:" in row.getMessage()
    ]
    assert len(messages) == 3
    assert "width=320 height=240" in messages[1]
    assert "frames=5" in messages[1]
    assert "max_gap_s=28.900" in messages[1]
    assert "observed_palms=5 confident_palms=5 inside_palms=0" in messages[1]
    assert "eligible_candidates=0" in messages[1]
    assert "inside_low_palms=0" in messages[1]
    # A sliding history, not cumulative counts from repeated segmentation.
    assert "frames=5" in messages[2]
    assert "private-room-name" not in caplog.text
    assert "private-revision" not in caplog.text
    assert "jpeg" not in caplog.text and "array" not in caplog.text


def test_clip_start_and_empty_completion_are_visible_without_logging_payloads(
    caplog: pytest.LogCaptureFixture,
) -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    with caplog.at_level(logging.INFO):
        results = run_clip_reach(recognizer)
    messages = [
        row.getMessage() for row in caplog.records if "camera clip read " in row.getMessage()
    ]
    assert len(messages) == 2
    assert messages[0].startswith("camera clip read started: camera_id=camera-1 captured_at=")
    assert "frames=" in messages[0]
    assert messages[1].startswith("camera clip read completed: camera_id=camera-1 captured_at=")
    assert "movements=0" in messages[1]
    assert results == []
    sent = recognizer.payloads[0]
    for unsafe in (
        sent["agent_request_id"],
        sent["frames"][0]["jpeg_b64"],
        CLOUD_MODEL,
        CLOUD_POLICY,
    ):
        assert unsafe not in caplog.text


def test_duplicate_suppression_for_expired_pose_tracks_is_pruned() -> None:
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=OnePose(person=20_000),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _result: None,
    )
    pipeline._emitted_until = {person: float(person) for person in range(10_000)}  # noqa: SLF001
    frame = np.full((24, 32, 3), 127, dtype=np.uint8)

    pipeline.process_frame(
        frame,
        t=100.0,
        buffer=RollingFrameBuffer(),
    )

    assert pipeline._emitted_until == {}  # noqa: SLF001


def losses_counted(losses: LossCounters) -> dict[str, int]:
    """The causes counted so far, and how often."""
    return {cause: counts["total"] for cause, counts in losses.report().items() if counts["total"]}


def shown(
    judgements: list[bool | None],
    *,
    visibility: list[float] | None = None,
    recognizer: ScriptedRecognizer | None = None,
    silent_losses: LossCounters | None = None,
) -> tuple[list[dict[str, object]], CameraReachPipeline]:
    """One hand in the shelf for len(judgements) samples, then 30 samples outside."""
    seen = visibility or [0.95] * len(judgements)

    class Hand:
        index = 0

        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            i = self.index - 2
            inside = 0 <= i < len(judgements)
            return [
                PoseSample(
                    t=t,
                    person=2,
                    wrist=INSIDE if inside else OUTSIDE,
                    wrist_visibility=seen[i] if inside else 0.95,
                    toward_lens=judgements[i] if inside else None,
                )
            ]

    now = [0.0]
    hand = Hand()
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=hand,
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 1, 12, 0, tzinfo=UTC),
        pose_model_id="hand-sha256:test",
        clip_recognizer=recognizer
        or ScriptedRecognizer(
            lambda payload: _reading(
                {"seconds": payload["reach"]["entry_s"], "direction": "uncertain", "product": None}
            )
        ),
        clip_config=CLIP_CONFIG,
        silent_losses=silent_losses,
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    for index in range(len(judgements) + 32):
        hand.index, now[0] = index, index / 10
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    return results, pipeline


def test_a_reach_held_toward_the_lens_throughout_is_not_reported_now_or_later() -> None:
    results, pipeline = shown([True] * 5)
    assert results == []
    assert pipeline.reaches_held_to_lens == 1


def test_a_reach_held_toward_the_lens_is_counted_as_a_silent_loss() -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    results, _ = shown([True] * 5, silent_losses=losses)
    assert results == []
    assert losses_counted(losses) == {"held_to_lens": 1}
    losses = LossCounters(SILENT_LOSS_CAUSES)
    assert len(shown([True, False, True, False, True], silent_losses=losses)[0]) == 1
    assert losses_counted(losses) == {}


def test_a_reach_turned_toward_the_lens_part_of_the_time_is_reported() -> None:
    results, pipeline = shown([True, False, True, False, True])
    assert len(results) == 1
    assert pipeline.reaches_held_to_lens == 0


def test_the_toward_lens_share_is_inclusive() -> None:
    assert shown([True, True, False, True, True])[0] == []


def test_one_judged_sample_never_drops_a_reach() -> None:
    assert len(shown([True, None, None, None, None])[0]) == 1


def test_unjudged_and_barely_seen_samples_do_not_count() -> None:
    results, _ = shown(
        [False, True, True, None, False, False], visibility=[0.95, 0.3, 0.3, 0.95, 0.95, 0.95]
    )
    assert len(results) == 1


def test_unjudged_hand_samples_are_never_dropped_as_held_toward_the_lens() -> None:
    assert len(shown([None] * 5)[0]) == 1


def test_a_reach_held_toward_the_lens_records_no_clip_past_the_decision() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    _, pipeline = shown([True] * 5, recognizer=recognizer)
    assert recognizer.payloads == []
    assert pipeline._clips == {}  # noqa: SLF001


def test_a_sent_clip_is_not_opened_again_for_the_same_reach() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    _, pipeline = shown([False] * 5, recognizer=recognizer)
    assert len(recognizer.payloads) == 1
    assert pipeline._clips == {}  # noqa: SLF001


def steadied_take(
    recognizer: ScriptedRecognizer,
    *,
    seconds: float = 70.0,
    after_send: Callable[[CameraReachPipeline], None] = lambda _pipeline: None,
) -> list[int]:
    """One body takes with one hand while the other steadies itself inside the shelf.

    Returns the frames all recorders held on each frame after the clip was sent.
    """

    class Arms:
        index = 0

        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            inside = 2 <= self.index <= 8
            return [
                PoseSample(
                    t=t, person=2, wrist=INSIDE if inside else OUTSIDE, wrist_visibility=0.95
                ),
                PoseSample(
                    t=t, person=3, wrist=(0.3, 0.5) if inside else OUTSIDE, wrist_visibility=0.95
                ),
            ]

    now = [0.0]
    arms = Arms()
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=arms,
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=CLIP_CONFIG,
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    held: list[int] = []
    for index in range(round(seconds * 5)):
        arms.index, now[0] = index, index / 5
        assert buffer.append(frame)
        sent = bool(recognizer.payloads)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
        if not sent and recognizer.payloads:
            after_send(pipeline)
        elif sent:
            held.append(
                sum(
                    clip.retained_bytes
                    for clips in pipeline._clips.values()  # noqa: SLF001
                    for clip in clips.values()
                )
            )
    assert len(recognizer.payloads) == 1
    return held


def test_no_recorder_outlives_the_reach_it_was_opened_for() -> None:
    # PM-588: the steadying hand's own reach overlapped the take and was never
    # going to be read, yet its recorder kept taking the newest frame for a minute.
    held = steadied_take(ScriptedRecognizer(lambda _payload: _reading()))
    assert len(held) > 5 * 60
    assert set(held) == {0}


def test_a_reach_already_reported_is_never_recorded_again() -> None:
    # Its samples stay for a minute, and the end the segmenter reports for it can
    # move as they age, so it must not be matched by its exact end alone.
    held = steadied_take(
        ScriptedRecognizer(lambda _payload: _reading()),
        after_send=lambda pipeline: pipeline._acted.clear(),  # noqa: SLF001
    )
    assert set(held) == {0}


@pytest.mark.parametrize(
    "settings",
    [{"toward_lens_share": 0.0}, {"toward_lens_share": 1.5}, {"toward_lens_min_judged": 0}],
)
def test_toward_lens_thresholds_are_validated(settings: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        PipelineConfig(**settings)  # type: ignore[arg-type]


def lens_camera(
    reaches: list[bool],
    *,
    every_s: float = 58.0,
    config: PipelineConfig | None = None,
    lens_fallback: LensFallback | None = None,
    semantic_submit: Callable[[SemanticTask], bool] | None = None,
    silent_losses: LossSink | None = None,
    questions_by_cause: LossSink | None = None,
    activity: Callable[[str, int], None] | None = None,
) -> tuple[list[dict[str, object]], CameraReachPipeline, list[bool]]:
    """One camera: a hand reaches every ``every_s`` seconds, shown to the lens (True) or not.

    Each reach is five samples in the shelf 0.1 s apart, every one judged. Returns the
    results, the pipeline and, per reach, whether its clip was sent.
    """
    now = [0.0]
    shown_now = [False]
    inside = [False]

    class Hand:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            return [
                PoseSample(
                    t=t,
                    person=2,
                    wrist=INSIDE if inside[0] else OUTSIDE,
                    wrist_visibility=0.95,
                    toward_lens=shown_now[0] if inside[0] else None,
                )
            ]

    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=Hand(),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 10, 12, 12, 0, tzinfo=UTC),
        pose_model_id="hand-sha256:test",
        clip_recognizer=recognizer,
        clip_config=CLIP_CONFIG,
        config=config,
        lens_fallback=lens_fallback,
        semantic_submit=semantic_submit,
        silent_losses=silent_losses,
        questions_by_cause=questions_by_cause,
        activity=activity,
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    sent: list[bool] = []
    for index, shown_to_lens in enumerate(reaches):
        before = len(recognizer.payloads)
        shown_now[0] = shown_to_lens
        for step in range(37):
            inside[0] = 2 <= step < 7
            now[0] = index * every_s + step / 10
            assert buffer.append(frame)
            pipeline.process_frame(frame, t=now[0], buffer=buffer)
        sent.append(len(recognizer.payloads) > before)
    return results, pipeline, sent


def test_a_camera_that_shows_nearly_every_reach_to_the_lens_reads_them_within_the_cap() -> None:
    # Production camera b9666370 (2026-10-12) dropped about 96% of its reaches as
    # shown to the lens, about 62 an hour. After 20 judged reaches the camera
    # sends them like any other reach, at most 20 an hour.
    shown_to_lens = [i % 25 != 24 for i in range(150)]
    losses = LossCounters(SILENT_LOSS_CAUSES)
    _, pipeline, sent = lens_camera(shown_to_lens, silent_losses=losses)
    assert sent[:19] == [False] * 19
    assert sent[19]
    # Every reach the rule keeps is sent, engaged or not.
    assert all(sent[i] for i, shown in enumerate(shown_to_lens) if not shown)
    fallback_at = [i * 58.0 for i, shown in enumerate(shown_to_lens) if shown and sent[i]]
    assert max(sum(s <= t < s + 3600 for t in fallback_at) for s in fallback_at) == 20
    counted = losses_counted(losses)
    assert counted["held_to_lens"] == 19
    assert counted["held_to_lens_sent"] == len(fallback_at) > 20
    assert counted["held_to_lens_capped"] == sum(shown_to_lens) - 19 - len(fallback_at)
    # Every reach set aside for the lens, by the rule or over the cap.
    assert pipeline.reaches_held_to_lens == 19 + counted["held_to_lens_capped"]


def test_the_camera_drops_reaches_shown_to_the_lens_again_once_the_share_falls() -> None:
    small = LensFallbackConfig(window=4, engage_held=3, release_held=1, hourly_reads=10)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    _, _, sent = lens_camera(
        [True] * 4 + [False] * 3 + [True],
        every_s=5.0,
        config=PipelineConfig(lens_fallback=small),
        silent_losses=losses,
    )
    # Three dropped, the fourth engages and is sent; after three plain reaches only
    # one of the last four would be dropped, so the next one is.
    assert sent == [False, False, False, True, True, True, True, False]
    counted = losses_counted(losses)
    assert (counted["held_to_lens"], counted["held_to_lens_sent"]) == (4, 1)
    assert "held_to_lens_capped" not in counted


def test_a_reach_the_fallback_sends_still_waits_its_turn_in_the_clip_queue() -> None:
    eager = LensFallbackConfig(window=1, engage_held=1, release_held=0, hourly_reads=5)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    questions = LossCounters(QUESTION_CAUSES)
    results, _, _ = lens_camera(
        [True],
        every_s=5.0,
        config=PipelineConfig(lens_fallback=eager),
        semantic_submit=lambda _work: False,
        silent_losses=losses,
        questions_by_cause=questions,
    )
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert losses_counted(questions) == {"queue_full": 1}
    assert losses_counted(losses)["held_to_lens_sent"] == 1


def test_a_cameras_fallback_outlives_the_pipeline_it_was_given_to() -> None:
    fallback = LensFallback()
    lens_camera([True] * 12, lens_fallback=fallback)
    _, _, sent = lens_camera([True] * 8, lens_fallback=fallback)
    assert sent == [False] * 7 + [True]
    assert fallback.summary()["judged"] == 20


def test_a_fallback_kept_for_other_settings_is_refused() -> None:
    with pytest.raises(ValueError, match="lens fallback"):
        lens_camera([], lens_fallback=LensFallback(LensFallbackConfig(hourly_reads=1)))


from procuremate_agent.inference.clip import ClipConfig, clip_policy_id  # noqa: E402

CLOUD_MODEL = "sha256:" + "1" * 64
CLOUD_POLICY = "sha256:" + "2" * 64
CLIP_CONFIG = ClipConfig(lead_s=0.2, trail_s=0.3, every_s=0.1, max_frames=16, max_edge=160)


def _clip_product(**overrides: object) -> dict[str, object]:
    return {
        "name": "Rubbing Alcohol",
        "brand": "Leader",
        "variant": "91%",
        "size": "",
        "package_type": "bottle",
        "visible_text": "LEADER Rubbing Alcohol 91%",
        "identity_readable": True,
        "quantity": 2,
        **overrides,
    }


class ScriptedRecognizer:
    """A cloud recognizer that answers from a script and records what it was sent."""

    def __init__(self, answer: Callable[[dict[str, Any]], dict[str, Any]]) -> None:
        self._answer = answer
        self.payloads: list[dict[str, Any]] = []

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.payloads.append(payload)
        return self._answer(payload)


def _reading(*movements: dict[str, object]) -> dict[str, Any]:
    return {"movements": list(movements), "model_id": CLOUD_MODEL, "policy_id": CLOUD_POLICY}


def run_clip_reach(
    recognizer: ScriptedRecognizer,
    *,
    semantic_submit: Callable[[SemanticTask], bool] | None = None,
    tail: int = 14,
    clip_config: ClipConfig = CLIP_CONFIG,
    pose: Callable[[list[tuple[float, float]]], object] = ScriptedPose,
    pipelines: list[CameraReachPipeline] | None = None,
    evidence_recorder: Callable[[str, list[tuple[np.ndarray, np.ndarray]]], int] | None = None,
    request_id_factory: Callable[[], str] | None = None,
    silent_losses: LossSink | None = None,
    is_current: Callable[[], bool] = lambda: True,
    questions_by_cause: LossSink | None = None,
    read_pause: Callable[[], str | None] = lambda: None,
    on_refusal: Callable[[int, str | None], None] | None = None,
    activity: Callable[[str, int], None] | None = None,
) -> list[dict[str, object]]:
    points = [OUTSIDE, OUTSIDE, INSIDE, INSIDE, INSIDE, INSIDE, *([OUTSIDE] * tail)]
    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=pose(points),  # type: ignore[arg-type]
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        request_id_factory=request_id_factory or (lambda: "request-123"),
        semantic_submit=semantic_submit,
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=clip_config,
        evidence_recorder=evidence_recorder,
        silent_losses=silent_losses,
        is_current=is_current,
        questions_by_cause=questions_by_cause,
        read_pause=read_pause,
        on_refusal=on_refusal,
        activity=activity,
    )
    if pipelines is not None:
        pipelines.append(pipeline)
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    for index in range(len(points)):
        now[0] = index / 10
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    return results


def test_clip_take_becomes_one_semantic_result_bound_to_the_cloud_policy() -> None:
    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        # The reach's own seconds are stated on the wire; answer inside them.
        entry = payload["reach"]["entry_s"]
        return _reading(
            {"seconds": entry + 0.1, "direction": "removed", "product": _clip_product()}
        )

    recognizer = ScriptedRecognizer(answer)
    results = run_clip_reach(recognizer)
    assert len(recognizer.payloads) == 1
    payload = recognizer.payloads[0]
    assert payload["camera_id"] == "camera-1" and payload["room_id"] == "room-1"
    assert payload["config_revision"] == "monitoring-v1:test"
    assert payload["area"] == {"x": 0.2, "y": 0.2, "width": 0.6, "height": 0.6}
    assert payload["frames"][0]["t"] == 0.0
    assert 2 <= len(payload["frames"]) <= CLIP_CONFIG.max_frames
    # Lead before the hand went in, trail after it came out.
    assert payload["reach"]["entry_s"] >= CLIP_CONFIG.lead_s - 0.11
    assert payload["frames"][-1]["t"] >= payload["reach"]["exit_s"] + CLIP_CONFIG.trail_s - 0.11
    assert len(results) == 1
    result = results[0]
    assert result["contract"] == "semantic-v1"
    assert result["observation"]["direction"] == "taken"
    assert result["observation"]["quantity"] == 2
    assert result["observation"]["product"]["name"] == "Rubbing Alcohol"
    assert result["observation"]["model_id"] == CLOUD_MODEL
    assert result["observation"]["policy_id"] != CLOUD_POLICY  # local rules are bound in too
    assert result["observation"]["policy_id"].startswith("sha256:")
    assert "evidence" not in result
    assert "visible_text" not in str(result)
    # Captured at the reach, not at the (later) reading.
    assert result["captured_at"].startswith("2026-09-26T11:59:59")


@pytest.mark.parametrize("failed", [False, True])
def test_cloud_review_evidence_uses_final_result_id_and_actual_clip_views(failed: bool) -> None:
    import base64

    import cv2

    saved: list[tuple[str, list[tuple[np.ndarray, np.ndarray]]]] = []

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        if failed:
            raise OSError("cloud unavailable")
        return _reading(
            {
                "seconds": payload["reach"]["entry_s"],
                "direction": "removed",
                "product": _clip_product(),
            }
        )

    recognizer = ScriptedRecognizer(answer)
    [result] = run_clip_reach(
        recognizer,
        evidence_recorder=lambda request, pairs: saved.append((request, pairs)) or 1,
        request_id_factory=iter(("upload-1", "result-1")).__next__,
    )
    assert result["evidence"] == {"pairs": 1}
    assert saved[0][0] == result["agent_request_id"]
    assert result["agent_request_id"] != recognizer.payloads[0]["agent_request_id"]
    assert len(saved[0][1]) == 1
    payload = recognizer.payloads[0]
    parts = payload["frames"]
    before = next(
        (part for part in reversed(parts) if part["t"] <= payload["reach"]["entry_s"]), parts[0]
    )
    after = next((part for part in parts if part["t"] >= payload["reach"]["exit_s"]), parts[-1])
    for actual, encoded in zip(saved[0][1][0], (before, after), strict=True):
        expected = cv2.imdecode(
            np.frombuffer(base64.b64decode(encoded["jpeg_b64"]), dtype=np.uint8), cv2.IMREAD_COLOR
        )
        np.testing.assert_array_equal(actual, expected)
    assert "jpeg_b64" not in str(result)


def test_cloud_review_does_not_advertise_evidence_that_could_not_be_saved() -> None:
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["entry_s"],
                "direction": "removed",
                "product": _clip_product(),
            }
        )
    )
    [result] = run_clip_reach(recognizer, evidence_recorder=lambda *_args: 0)
    assert "evidence" not in result


@pytest.mark.parametrize("direction", ["removed", "added"])
def test_a_movement_inside_the_sent_clip_is_kept_beyond_the_hand_window(direction: str) -> None:
    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        seconds = payload["reach"]["exit_s"] + 1.5
        assert seconds <= payload["frames"][-1]["t"]
        return _reading(
            {"seconds": seconds, "direction": direction, "product": _clip_product(quantity=1)}
        )

    losses = LossCounters(SILENT_LOSS_CAUSES)
    [result] = run_clip_reach(
        ScriptedRecognizer(answer),
        clip_config=ClipConfig(max_edge=160),
        tail=40,
        silent_losses=losses,
    )
    assert result["observation"]["direction"] == ("taken" if direction == "removed" else "added")
    assert result["observation"]["quantity"] == 1
    assert result["observation"]["product"]["name"] == "Rubbing Alcohol"
    assert losses_counted(losses) == {}


def test_a_movement_beyond_the_sent_frames_is_rejected_even_near_the_hand_window() -> None:
    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        seconds = payload["frames"][-1]["t"] + 0.1
        assert seconds < payload["reach"]["exit_s"] + CLIP_CONFIG.window_slack_s
        return _reading({"seconds": seconds, "direction": "removed", "product": _clip_product()})

    losses = LossCounters(SILENT_LOSS_CAUSES)
    assert run_clip_reach(ScriptedRecognizer(answer), silent_losses=losses) == []
    assert losses_counted(losses) == {"outside_window": 1}


def test_a_movement_the_model_times_beyond_the_clip_is_rejected() -> None:
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["exit_s"] + CLIP_CONFIG.window_slack_s + 0.5,
                "direction": "removed",
                "product": _clip_product(),
            }
        )
    )
    assert run_clip_reach(recognizer) == []


def test_a_quiet_reading_sends_nothing() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    assert run_clip_reach(recognizer) == []
    assert len(recognizer.payloads) == 1


def _in_reach(payload: dict[str, Any]) -> float:
    return float(payload["reach"]["entry_s"]) + 0.1


def _beyond_reach(payload: dict[str, Any]) -> float:
    return float(payload["reach"]["exit_s"]) + CLIP_CONFIG.window_slack_s + 0.5


def _take(seconds: Callable[[dict[str, Any]], float], **product: object) -> ScriptedRecognizer:
    return ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": seconds(payload),
                "direction": "removed",
                "product": _clip_product(**product),
            }
        )
    )


@pytest.mark.parametrize(
    "movement",
    [
        {"direction": "uncertain", "product": _clip_product()},
        {"direction": "removed", "product": None},
        {
            "direction": "removed",
            "product": _clip_product(
                identity_readable=False, brand="", variant="", visible_text="", name="a bottle"
            ),
        },
        # Readable, says the model, but the name is not on the label it copied.
        {"direction": "removed", "product": _clip_product(name="Isopropyl Rubbing Alcohol")},
    ],
)
def test_an_unresolved_movement_becomes_one_question(movement: dict[str, object]) -> None:
    recognizer = ScriptedRecognizer(
        lambda payload: _reading({"seconds": payload["reach"]["entry_s"] + 0.1, **movement})
    )
    results = run_clip_reach(recognizer)
    assert len(results) == 1
    assert results[0]["outcome"] == "unidentified_grab"
    assert "observation" not in results[0]


def test_a_failed_upload_or_a_broken_reading_still_reports_the_grab() -> None:
    def refuse(_payload: dict[str, Any]) -> dict[str, Any]:
        raise OSError("cloud unreachable")

    results = run_clip_reach(ScriptedRecognizer(refuse))
    assert len(results) == 1 and results[0]["outcome"] == "unidentified_grab"

    broken = ScriptedRecognizer(lambda _payload: {"movements": "nope"})
    results = run_clip_reach(broken)
    assert len(results) == 1 and results[0]["outcome"] == "unidentified_grab"


def _take_and_broken(after_entry_s: float) -> ScriptedRecognizer:
    """A clean take inside the reach, and a movement with no quantity this long after entry."""
    return ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["entry_s"] + 0.1,
                "direction": "removed",
                "product": _clip_product(),
            },
            {
                "seconds": payload["reach"]["entry_s"] + after_entry_s,
                "direction": "removed",
                "product": _clip_product(quantity=0),
            },
        )
    )


@pytest.mark.parametrize(
    ("recognizer", "counted", "published"),
    [
        (ScriptedRecognizer(lambda _payload: _reading()), {"empty_reply": 1}, []),
        (_take(_beyond_reach), {"outside_window": 1}, []),
        (
            _take(_in_reach, name="Isopropyl Rubbing Alcohol"),
            {"grounding_invalid": 1},
            ["unidentified_grab"],
        ),
        (
            ScriptedRecognizer(
                lambda payload: _reading(
                    {"seconds": _in_reach(payload), "direction": "moved", "product": None}
                )
            ),
            {"schema_invalid": 1},
            ["unidentified_grab"],
        ),
        # A broken movement beyond the reach: why it broke, and that it was dropped.
        (_take_and_broken(9.0), {"schema_invalid": 1, "outside_window": 1}, ["semantic-v1"]),
        (_take(_in_reach), {}, ["semantic-v1"]),
    ],
)
def test_what_a_reading_could_not_publish_is_counted_by_cause(
    recognizer: ScriptedRecognizer, counted: dict[str, int], published: list[str]
) -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    results = run_clip_reach(recognizer, silent_losses=losses)
    assert [str(result.get("contract") or result.get("outcome")) for result in results] == published
    assert losses_counted(losses) == counted


@pytest.mark.parametrize("when", ["before_send", "after_reading", "failed_reading", "refused"])
def test_a_reach_whose_camera_was_reset_is_counted_once_and_never_asked(when: str) -> None:
    current = [True]
    queued: list[SemanticTask] = []

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        current[0] = False  # the target changed while the cloud was reading
        if when == "failed_reading":
            raise OSError("cloud unreachable")
        return _reading({"seconds": _in_reach(payload), "direction": "removed", "product": None})

    def submit(task: SemanticTask) -> bool:
        if when == "refused":
            current[0] = False
            return False
        queued.append(task)
        return True

    recognizer = ScriptedRecognizer(answer)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    results = run_clip_reach(
        recognizer, semantic_submit=submit, silent_losses=losses, is_current=lambda: current[0]
    )
    if when == "before_send":
        current[0] = False
    for task in queued:
        task.process(task)
    assert results == []
    assert len(recognizer.payloads) == (0 if when in {"before_send", "refused"} else 1)
    assert losses_counted(losses) == {"discarded_on_reset": 1}


def test_a_dropped_pipeline_counts_the_reaches_still_recording_their_trail() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    patient = ClipConfig(lead_s=0.2, trail_s=1.0, every_s=0.1, max_frames=16, max_edge=160)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    pipelines: list[CameraReachPipeline] = []
    results = run_clip_reach(
        recognizer, tail=5, clip_config=patient, silent_losses=losses, pipelines=pipelines
    )
    assert results == []
    pipelines[0].abandon()
    pipelines[0].abandon()
    assert recognizer.payloads == []
    assert losses_counted(losses) == {"discarded_on_reset": 1}


PATIENT_CLIP = ClipConfig(lead_s=0.2, trail_s=1.0, every_s=0.1, max_frames=16, max_edge=160)


def test_an_abandonment_while_a_due_clip_is_sent_counts_that_reach_once() -> None:
    # A readiness change abandons the pipeline from the model-sync thread while
    # the frame worker is between choosing the clips now due and sending them.
    losses = LossCounters(SILENT_LOSS_CAUSES)
    current = [True]
    worker = SemanticWorker(silent_losses=losses)
    pipelines: list[CameraReachPipeline] = []
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    run_clip_reach(
        recognizer,
        tail=5,
        clip_config=PATIENT_CLIP,
        semantic_submit=worker.submit,
        silent_losses=losses,
        is_current=lambda: current[0],
        pipelines=pipelines,
    )
    pipeline = pipelines[0]
    [pending] = pipeline._pending_clips  # noqa: SLF001
    is_due = pending.recorder.due
    elsewhere: list[threading.Thread] = []

    def due_while_abandoned(t: float) -> bool:
        def readiness_lost() -> None:
            current[0] = False
            pipeline.abandon()

        thread = threading.Thread(target=readiness_lost)
        elsewhere.append(thread)
        thread.start()
        thread.join(0.5)  # back at once, unless abandoning waits for this frame
        return is_due(t)

    pending.recorder.due = due_while_abandoned  # type: ignore[method-assign]
    pipeline._follow_clips(10.0, RollingFrameBuffer())  # noqa: SLF001
    for thread in elsewhere:
        thread.join(2)
    assert recognizer.payloads == []
    assert losses_counted(losses) == {"discarded_on_reset": 1}


def test_a_reach_closed_by_the_frame_its_pipeline_was_abandoned_during_is_counted() -> None:
    # The pipeline is abandoned while the frame worker still reads the frame that
    # closes this reach, and it sees no frame after that one.
    losses = LossCounters(SILENT_LOSS_CAUSES)
    counters = CameraCounters()
    current = [True]
    pipelines: list[CameraReachPipeline] = []

    class AbandonedOnTheLastFrame(ScriptedPose):
        def __init__(self, points: list[tuple[float, float]]) -> None:
            super().__init__(points)
            self._left = len(points)

        def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
            self._left -= 1
            if self._left == 0:
                current[0] = False
                pipelines[0].abandon()
            return super().sample(frame, t)

    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    results = run_clip_reach(
        recognizer,
        tail=4,  # the reach closes on the fourth frame outside
        clip_config=PATIENT_CLIP,
        pose=AbandonedOnTheLastFrame,
        silent_losses=counters.scoped(COUNTER_CAMERA, losses, "loss_"),
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
        is_current=lambda: current[0],
        pipelines=pipelines,
    )
    assert results == []
    assert recognizer.payloads == []
    assert losses_counted(losses) == {"discarded_on_reset": 1}
    counted = counters.report().payload[COUNTER_CAMERA]
    assert counted["reaches_closed"] == 1
    assert counted.get("reaches_sent", 0) == 0
    assert counted["loss_discarded_on_reset"] == 1
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


def test_loss_counting_leaves_the_published_policy_identity_unchanged() -> None:
    counters = CameraCounters()
    counted = run_clip_reach(
        _take(_in_reach),
        silent_losses=counters.scoped(COUNTER_CAMERA, LossCounters(SILENT_LOSS_CAUSES), "loss_"),
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )
    plain = run_clip_reach(_take(_in_reach))
    expected = clip_policy_id(
        cloud_policy_id=CLOUD_POLICY,
        pose_model_id="pose-sha256:test",
        clip=CLIP_CONFIG,
        pipeline=asdict(PipelineConfig()),
    )
    assert expected == "sha256:1804b269ddd4612dffdd3f677a13c89ebfd6e1e3dc75aed7d3e5afb898a5bc8f"
    assert counted[0]["observation"]["policy_id"] == expected
    assert plain[0]["observation"]["policy_id"] == expected
    assert counted == plain


@pytest.mark.parametrize("movement", [False, True])
def test_per_camera_reads_count_valid_replies_and_empty_reply_losses(movement: bool) -> None:
    counters = CameraCounters()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    recognizer = _take(_in_reach) if movement else ScriptedRecognizer(lambda _payload: _reading())
    run_clip_reach(
        recognizer,
        silent_losses=counters.scoped(COUNTER_CAMERA, losses, "loss_"),
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )

    counted = counters.report().payload[COUNTER_CAMERA]
    assert counted["reaches_closed"] == counted["reaches_sent"] == counted["reads"] == 1
    assert counted.get("reads_with_movement", 0) == int(movement)
    assert counted.get("loss_empty_reply", 0) == int(not movement)
    assert losses_counted(losses) == ({} if movement else {"empty_reply": 1})
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


@pytest.mark.parametrize("invalid_reply", [False, True])
def test_per_camera_failed_reads_are_sent_but_not_successful_reads(invalid_reply: bool) -> None:
    counters = CameraCounters()
    questions = LossCounters(QUESTION_CAUSES)

    def answer(_payload: dict[str, Any]) -> dict[str, Any]:
        if invalid_reply:
            return {"movements": []}
        raise OSError("offline")

    results = run_clip_reach(
        ScriptedRecognizer(answer),
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
        questions_by_cause=counters.scoped(COUNTER_CAMERA, questions, "question_"),
    )

    counted = counters.report().payload[COUNTER_CAMERA]
    assert counted["reaches_closed"] == counted["reaches_sent"] == 1
    assert counted.get("reads", 0) == counted.get("reads_with_movement", 0) == 0
    assert counted["question_read_failed"] == 1
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


@pytest.mark.parametrize("paused", [False, True])
def test_per_camera_unsent_reaches_count_queue_or_pause_questions(paused: bool) -> None:
    counters = CameraCounters()
    questions = LossCounters(QUESTION_CAUSES)
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    results = run_clip_reach(
        recognizer,
        semantic_submit=None if paused else lambda _work: False,
        read_pause=lambda: "credit" if paused else None,
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
        questions_by_cause=counters.scoped(COUNTER_CAMERA, questions, "question_"),
    )

    cause = "read_paused" if paused else "queue_full"
    counted = counters.report().payload[COUNTER_CAMERA]
    assert counted["reaches_closed"] == 1
    assert counted.get("reaches_sent", 0) == counted.get("reads", 0) == 0
    assert counted[f"question_{cause}"] == 1
    assert losses_counted(questions) == {cause: 1}
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert recognizer.payloads == []
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


@pytest.mark.parametrize(
    ("fallback", "cause", "sent"),
    [
        (LensFallbackConfig(), "held_to_lens", False),
        (
            LensFallbackConfig(window=1, engage_held=1, release_held=0, hourly_reads=0),
            "held_to_lens_capped",
            False,
        ),
        (
            LensFallbackConfig(window=1, engage_held=1, release_held=0, hourly_reads=1),
            "held_to_lens_sent",
            True,
        ),
    ],
)
def test_per_camera_toward_lens_losses_and_sent_reaches(
    fallback: LensFallbackConfig, cause: str, sent: bool
) -> None:
    counters = CameraCounters()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    _, _, sends = lens_camera(
        [True],
        config=PipelineConfig(lens_fallback=fallback),
        lens_fallback=LensFallback(fallback),
        silent_losses=counters.scoped(COUNTER_CAMERA, losses, "loss_"),
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )

    counted = counters.report().payload[COUNTER_CAMERA]
    assert sends == [sent]
    assert counted[f"loss_{cause}"] == losses_counted(losses)[cause] == 1
    assert counted.get("reaches_closed", 0) == counted.get("reaches_sent", 0) == int(sent)
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


def test_per_camera_two_trigger_windows_count_inside_palms_once_per_window() -> None:
    counters = CameraCounters()
    stamps = [0.0, 0.2, 0.4, 29.9, 30.0]
    pipeline = CameraReachPipeline(
        camera_id=COUNTER_CAMERA,
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=ScriptedPose([INSIDE] * len(stamps)),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _result: None,
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )
    frame = np.full((24, 32, 3), 127, dtype=np.uint8)
    for stamp in stamps:
        pipeline.process_frame(frame, t=stamp, buffer=RollingFrameBuffer())

    counted = counters.report().payload[COUNTER_CAMERA]
    assert counted["trigger_windows"] == 2
    assert counted["windows_inside_palm"] == 2
    assert counted["windows_observed_palm"] == counted["windows_confident_palm"] == 2
    assert OTHER_COUNTER_CAMERA not in counters.report().payload


@pytest.mark.parametrize(
    ("field", "key"),
    [
        ("observed_palms", "windows_observed_palm"),
        ("confident_palms", "windows_confident_palm"),
        ("inside_palms", "windows_inside_palm"),
        ("short_candidates", "windows_short_candidate"),
        ("shallow_candidates", "windows_shallow_candidate"),
        ("eligible_candidates", "windows_eligible_candidate"),
    ],
)
def test_per_camera_window_counters_count_positive_snapshots_not_overlapping_samples(
    monkeypatch: pytest.MonkeyPatch, field: str, key: str
) -> None:
    # The segmenter may see the same samples at every snapshot. Three or five
    # candidates in a window still mean one window; zero means none.
    counts = iter((3, 0, 5))

    def segment(*_args: object, diagnostics: ReachDiagnostics) -> list[object]:
        setattr(diagnostics, field, next(counts))
        return []

    monkeypatch.setattr(pipeline_module, "segment_reaches", segment)
    counters = CameraCounters()
    pipeline = CameraReachPipeline(
        camera_id=COUNTER_CAMERA,
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=OnePose(2),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _result: None,
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )
    frame = np.full((24, 32, 3), 127, dtype=np.uint8)
    for stamp in (0.0, 29.9, 30.0, 60.0):
        pipeline._frame_times.append(stamp)  # noqa: SLF001
        pipeline._log_trigger_window(frame, stamp)  # noqa: SLF001

    assert counters.report().payload == {COUNTER_CAMERA: {"trigger_windows": 3, key: 2}}


def test_a_broken_movement_beyond_this_reach_leaves_its_take_alone() -> None:
    # Another reach's, or another person's: it used to void this reach's reading.
    pipelines: list[CameraReachPipeline] = []
    results = run_clip_reach(_take_and_broken(9.0), pipelines=pipelines)
    assert [result["contract"] for result in results] == ["semantic-v1"]
    assert pipelines[0].clip_movements_invalid == 0


def test_a_broken_movement_in_this_reach_asks_without_discarding_its_valid_take() -> None:
    pipelines: list[CameraReachPipeline] = []
    results = run_clip_reach(_take_and_broken(0.2), pipelines=pipelines)
    assert len(results) == 2
    assert results[0]["outcome"] == "unidentified_grab"
    assert results[1]["contract"] == "semantic-v1"
    assert results[1]["observation"]["direction"] == "taken"
    assert pipelines[0].clip_movements_invalid == 1


ROOM_CATALOG_FIXTURE = (
    Path(__file__).resolve().parents[2]
    / "fixtures"
    / "camera"
    / "room-product-recognition-contract.json"
)


def _route_answer(salvaged: list[int]) -> list[dict[str, Any]]:
    """The recognize route's own answer to a reply with these movements broken.

    Generated from the route's parser (room-product-recognition-contract.test.ts):
    production's 2026-10-12 shapes, a take beside a movement Gemini left unnamed
    and an unnamed movement alone.
    """
    fixture = json.loads(ROOM_CATALOG_FIXTURE.read_text(encoding="utf-8"))
    for case in fixture["replies"]:
        answer = case["answer"]
        kept = [entry["index"] for entry in answer["salvaged"]]
        if kept == salvaged and len(answer["movements"]) == max(salvaged) + 1:
            movements: list[dict[str, Any]] = answer["movements"]
            return movements
    raise AssertionError(f"the fixture holds no reply with movements {salvaged} kept")


def _retimed(movements: list[dict[str, Any]]) -> ScriptedRecognizer:
    """Those movements, timed into the reach in their order."""
    return ScriptedRecognizer(
        lambda payload: _reading(
            *(
                {**movement, "seconds": payload["reach"]["entry_s"] + 0.1 * (at + 1)}
                for at, movement in enumerate(movements)
            )
        )
    )


def test_a_take_beside_a_movement_the_route_kept_as_a_question_publishes_both() -> None:
    # The route used to answer 422 for the whole reading and the take was lost.
    questions = LossCounters(QUESTION_CAUSES)
    pipelines: list[CameraReachPipeline] = []
    results = run_clip_reach(
        _retimed(_route_answer([1])), questions_by_cause=questions, pipelines=pipelines
    )
    assert sorted(str(result.get("contract", result.get("outcome"))) for result in results) == [
        "semantic-v1",
        "unidentified_grab",
    ]
    [change] = [result for result in results if result.get("contract") == "semantic-v1"]
    assert change["observation"]["direction"] == "taken"
    assert losses_counted(questions) == {"movement_unreadable": 1}
    # A kept question is a valid movement to the Helper, not a broken one.
    assert pipelines[0].clip_movements_invalid == 0


def test_a_lone_movement_the_route_kept_as_a_question_asks_once() -> None:
    questions = LossCounters(QUESTION_CAUSES)
    [kept] = _route_answer([0])
    results = run_clip_reach(_retimed([kept]), questions_by_cause=questions)
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    # The card asks what moved, with the direction the reader was sure of filled in.
    assert set(results[0]) == QUESTION_KEYS | {"review"}
    assert results[0]["review"] == {
        "direction": "taken" if kept["direction"] == "removed" else "added",
        "quantity": 1,
    }
    assert losses_counted(questions) == {"movement_unreadable": 1}


def test_a_reach_whose_only_movement_is_broken_asks_once() -> None:
    # Something moved here and the reading could not say what: staff are asked,
    # as for a reading that could not be used at all.
    pipelines: list[CameraReachPipeline] = []
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {"seconds": payload["reach"]["entry_s"] + 0.1, "direction": "moved", "product": None}
        )
    )
    results = run_clip_reach(recognizer, pipelines=pipelines)
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert pipelines[0].clip_movements_invalid == 1


@pytest.mark.parametrize("quantity", [10_000, 20_000])
def test_cloud_quantity_retains_the_local_strict_limit(quantity: int) -> None:
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["entry_s"] + 0.1,
                "direction": "removed",
                "product": _clip_product(quantity=quantity),
            }
        )
    )
    [result] = run_clip_reach(recognizer)
    if quantity <= 10_000:
        assert result["observation"]["quantity"] == quantity
    else:
        assert result["outcome"] == "unidentified_grab"
        assert "observation" not in result


@pytest.mark.parametrize("directions", [("added", "removed"), ("removed", "added")])
@pytest.mark.parametrize("same_product", [False, True])
def test_opposite_movements_in_one_reach_remain_two_results(
    directions: tuple[str, str], same_product: bool
) -> None:
    # PM-597: the palm can stay inside the shelf during an immediate return/take.
    # The cloud supplies two crossings; neither a shared clip nor net zero stock
    # may erase either movement, even for the same product just 0.1 s apart.
    first_product = _clip_product(quantity=1)
    second_product = (
        first_product
        if same_product
        else _clip_product(
            name="Mouthwash",
            brand="Listerine",
            variant="",
            visible_text="Listerine Mouthwash",
            quantity=1,
        )
    )
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["entry_s"] + 0.1,
                "direction": directions[0],
                "product": first_product,
            },
            {
                "seconds": payload["reach"]["entry_s"] + 0.2,
                "direction": directions[1],
                "product": second_product,
            },
        )
    )
    results = run_clip_reach(
        recognizer, request_id_factory=iter(("clip-upload", "movement-1", "movement-2")).__next__
    )
    assert len(recognizer.payloads) == 1
    assert [r["observation"]["direction"] for r in results] == [
        "taken" if direction == "removed" else "added" for direction in directions
    ]
    assert [r["observation"]["quantity"] for r in results] == [1, 1]
    assert [r["observation"]["product"]["name"] for r in results] == [
        first_product["name"],
        second_product["name"],
    ]
    assert len({r["agent_request_id"] for r in results}) == 2


@pytest.mark.parametrize("depths", [(0.4, 0.5), (0.5, 0.4), (0.5, 0.5)])
@pytest.mark.parametrize("reading", ["own", "both", "quiet"])
def test_sequential_hands_in_one_body_window_each_keep_their_movement(
    depths: tuple[float, float],
    reading: str,
) -> None:
    # PM-597: 17-22-19 and 19-41-31 contain a return followed by another
    # hand's reach before the body's close debounce expires. Depth chooses
    # between simultaneous hands, never between separate moments in time.
    class SequentialHands:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            return [
                PoseSample(t, 2, (depths[0], 0.5) if 0.2 <= t <= 0.6 else OUTSIDE, 0.95),
                PoseSample(t, 3, (depths[1], 0.5) if 1.0 <= t <= 1.6 else OUTSIDE, 0.95),
            ]

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        if reading == "quiet":
            return _reading()
        index = len(recognizer.payloads) - 1
        start = (0.2, 1.0)[index] - payload["reach"]["entry_s"]
        movements = [
            {
                "seconds": moment - start,
                "direction": direction,
                "product": _clip_product(quantity=1),
            }
            for moment, direction in ((0.3, "added"), (1.1, "removed"))
        ]
        # The two clips can show both movements. Ownership must still publish
        # exactly one return and one take, including when it is the same item.
        assert all(0 <= m["seconds"] <= payload["frames"][-1]["t"] for m in movements)
        return _reading(*(movements if reading == "both" else [movements[index]]))

    recognizer = ScriptedRecognizer(answer)
    results = run_clip_reach(
        recognizer,
        pose=lambda _points: SequentialHands(),
        tail=34,
        clip_config=ClipConfig(lead_s=2.0, trail_s=1.0, every_s=0.1, max_frames=64, max_edge=160),
        request_id_factory=iter(f"request-{i}" for i in range(10)).__next__,
    )
    assert len(recognizer.payloads) == 2
    if reading == "quiet":
        assert results == []
        return
    assert [r["observation"]["direction"] for r in results] == ["added", "taken"]
    assert [r["observation"]["quantity"] for r in results] == [1, 1]
    assert len({r["agent_request_id"] for r in results}) == 2


@pytest.mark.parametrize("positions", [(0.44, 0.47), (0.47, 0.44), (0.47, 0.47)])
def test_a_steadying_hand_cannot_merge_a_separate_return_and_take(
    positions: tuple[float, float],
) -> None:
    from procuremate_agent.inference.trigger import HANDS

    # One hand stays shallow on the door while the other returns and then takes
    # stock. The steady hand overlaps both actions, but the actions do not overlap.
    class DoorAndStockHands:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            stock = OUTSIDE
            if 0.6 <= t <= 1.2:
                stock = (positions[0], 0.5)
            elif 2.4 <= t <= 3.0:
                stock = (positions[1], 0.5)
            return [
                PoseSample(t, 2, (0.29, 0.5) if 0.2 <= t <= 4.0 else OUTSIDE, 0.95),
                PoseSample(t, 3, stock, 0.95),
            ]

    start_time = datetime(2026, 9, 26, 12, 0, tzinfo=UTC).timestamp()

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        exit_t = datetime.fromisoformat(payload["captured_at"]).timestamp() - start_time
        clip_start_t = exit_t - payload["reach"]["exit_s"]
        movements = [
            {
                "seconds": moment - clip_start_t,
                "direction": direction,
                "product": _clip_product(quantity=1),
            }
            for moment, direction in ((1.0, "added"), (2.8, "removed"))
        ]
        # Both overlapping clips show both movements. Their owner must publish
        # each exactly once, including when both movements involve the same item.
        assert all(0 <= m["seconds"] <= payload["frames"][-1]["t"] for m in movements)
        return _reading(*movements)

    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    recognizer = ScriptedRecognizer(answer)
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=DoorAndStockHands(),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime.fromtimestamp(start_time + now[0], tz=UTC),
        request_id_factory=iter(f"request-{i}" for i in range(10)).__next__,
        config=PipelineConfig(reach=HANDS.reach),
        clip_recognizer=recognizer,
        clip_config=ClipConfig(max_edge=160),
    )
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(42):
        now[0] = round(index * 0.2, 1)
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)

    assert len(recognizer.payloads) == 2
    assert [r["observation"]["direction"] for r in results] == ["added", "taken"]
    assert [r["observation"]["quantity"] for r in results] == [1, 1]
    assert len({r["agent_request_id"] for r in results}) == 2


EDGE = (0.3, 0.5)  # just inside the watched area's left edge: a third as deep as INSIDE
SHALLOW = (0.4, 0.5)  # two thirds as deep as INSIDE


class RestingAndTaking:
    """Arm 2 rests in the shelf from 1 s to ``rest_until``; ``taker`` takes from 5.0 s to 6.2 s.

    Arms 2 and 3 are one body's two hands: the palm sampler makes the second hand
    it finds the first one's partner. Arm 4 is another body's hand. ``moments``
    are the removals a clip reader reports wherever a clip shows them.
    """

    def __init__(
        self,
        *,
        rest_until: float,
        taker: int,
        rest_at: tuple[float, float] = EDGE,
        take_at: tuple[float, float] = INSIDE,
        deeper_from: float | None = None,
        moments: tuple[float, ...] = (5.6,),
    ) -> None:
        self.rest_until, self.taker, self.moments = rest_until, taker, moments
        self._rest_at, self._take_at, self._deeper_from = rest_at, take_at, deeper_from

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        rest = OUTSIDE
        if 1.0 <= t <= self.rest_until:
            deeper = self._deeper_from is not None and t >= self._deeper_from
            rest = INSIDE if deeper else self._rest_at
        take = self._take_at if 5.0 <= t <= 6.2 else OUTSIDE
        return [PoseSample(t, 2, rest, 0.95), PoseSample(t, self.taker, take, 0.95)]


class ShowAndTake:
    """Arms 2 and 3 are one body's two hands, each following its spans.

    A span is ``(start, end, where, toward_lens)``; outside every span the hand
    is out of the shelf. ``moments`` are the removals a clip reader reports.
    """

    def __init__(
        self,
        spans: dict[int, list[tuple[float, float, tuple[float, float], bool | None]]],
        moments: tuple[float, ...] = (3.5,),
    ) -> None:
        self.spans, self.moments = spans, moments

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        samples = []
        for arm, spans in self.spans.items():
            where: tuple[float, float] = OUTSIDE
            toward: bool | None = None
            for start, end, at, shown in spans:
                if start <= t <= end:
                    where, toward = at, shown
            samples.append(PoseSample(t, arm, where, 0.95, toward_lens=toward))
        return samples


def show_and_take(
    sampler: ShowAndTake, seconds: float = 20.0
) -> tuple[list[float], list[str], int, dict[str, int]]:
    """Each clip's reach length, the published directions, reaches held to the lens, questions."""
    seen: list[CameraReachPipeline] = []
    sent, results, questions = rest_and_take(
        sampler,
        seconds=seconds,
        each_frame=lambda pipeline, _t: seen.append(pipeline) if not seen else None,
    )
    lengths = [
        round(payload["reach"]["exit_s"] - payload["reach"]["entry_s"], 1) for _at, payload in sent
    ]
    directions = [str(result["observation"]["direction"]) for _at, result in results]
    return lengths, directions, seen[0].reaches_held_to_lens, losses_counted(questions)


SHOWN = (5.0, 6.2, INSIDE, True)  # the deeper hand holds a product up to the lens


def test_a_product_shown_to_the_lens_does_not_silence_the_other_hands_earlier_take() -> None:
    # WS11-T4 case 1: both hands leave together. The deeper one only showed a
    # product; the other went deepest (its take) before that product was raised.
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [SHOWN], 3: [(3.0, 6.2, SHALLOW, False)]})
    )
    assert lengths == [3.2]
    assert directions == ["taken"]
    assert (held, questions) == (1, {})


def test_two_hands_both_shown_to_the_lens_are_both_set_aside() -> None:
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [SHOWN], 3: [(3.0, 6.2, SHALLOW, True)]})
    )
    assert (lengths, directions, held, questions) == ([], [], 2, {})


def test_a_deeper_hand_that_is_read_still_sets_the_other_hand_aside() -> None:
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [(5.0, 6.2, INSIDE, False)], 3: [(3.0, 6.2, SHALLOW, False)]}),
    )
    assert lengths == [1.2]
    assert (held, questions) == (0, {})


def test_a_take_still_in_the_shelf_when_the_shown_product_is_decided_is_read_when_it_ends() -> None:
    # Case 4: the shown hand ends first and is decided early while the other hand
    # is still in; that hand went deepest before the product was raised.
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [SHOWN], 3: [(3.0, 8.0, SHALLOW, False)]})
    )
    assert lengths == [5.0]
    assert directions == ["taken"]
    assert (held, questions) == (1, {})


@pytest.mark.parametrize("leaves_at", [6.0, 6.2, 8.0])
@pytest.mark.parametrize("toward_lens", [False, None])
def test_a_non_lens_take_during_a_shown_product_is_read_once(
    leaves_at: float, toward_lens: bool | None
) -> None:
    # A partner's later peak does not prove it steadied the held product. An
    # independently eligible take can occur during that display, including when
    # its orientation is unknown. Cover either closing order and a shared close.
    # This also permits a read of an eligible steadying hand: timing alone cannot
    # distinguish it from a take, so the clip reader must decide what changed.
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [SHOWN], 3: [(5.4, leaves_at, EDGE, toward_lens)]}, moments=(5.8,))
    )
    assert lengths == [round(leaves_at - 5.4, 1)]
    assert directions == ["taken"]
    assert (held, questions) == (1, {})


@pytest.mark.parametrize("leaves_at", [6.0, 6.2, 8.0])
def test_a_later_peaking_partner_also_shown_to_the_lens_stays_set_aside(
    leaves_at: float,
) -> None:
    lengths, directions, held, questions = show_and_take(
        ShowAndTake({2: [SHOWN], 3: [(5.4, leaves_at, EDGE, True)]}, moments=(5.8,))
    )
    assert (lengths, directions, held, questions) == ([], [], 1, {})


@pytest.mark.parametrize("shown_until", [12.0, 75.0])
def test_a_completed_take_does_not_wait_for_a_product_still_shown_to_the_lens(
    shown_until: float,
) -> None:
    # The shown hand can outlive sample retention. Its current orientation must
    # not postpone an eligible non-lens take until its evidence is forgotten.
    judged: dict[float, int] = {}
    sent, results, questions = rest_and_take(
        ShowAndTake(
            {2: [(5.0, shown_until, INSIDE, True)], 3: [(5.4, 6.2, EDGE, False)]},
            moments=(5.8,),
        ),
        seconds=shown_until + 8,
        each_frame=lambda pipeline, t: judged.update(
            {t: pipeline._lens_fallback.summary()["judged"]}  # noqa: SLF001
        ),
    )
    assert [round(at, 1) for at, _ in sent] == [9.2]
    assert [result["observation"]["direction"] for _, result in results] == ["taken"]
    assert losses_counted(questions) == {}
    assert judged[9.2] == 1  # The still-open hand has not spent a fallback decision.
    assert judged[shown_until + 8] == 2


@pytest.mark.parametrize("moments", [(5.8,), (5.8, 9.0)])
def test_a_shown_hand_that_later_takes_is_read_without_recounting_its_partners_take(
    moments: tuple[float, ...],
) -> None:
    sent, results, questions = rest_and_take(
        ShowAndTake(
            {
                2: [(5.0, 7.0, INSIDE, True), (7.2, 10.0, INSIDE, False)],
                3: [(5.4, 6.2, EDGE, False)],
            },
            moments=moments,
        ),
        seconds=18.0,
    )
    assert [round(at, 1) for at, _ in sent] == [9.2, 13.0]
    assert [result["observation"]["direction"] for _, result in results] == ["taken"] * len(moments)
    assert losses_counted(questions) == {}


def rest_and_take(
    sampler: RestingAndTaking | ShowAndTake,
    *,
    seconds: float,
    each_frame: Callable[[CameraReachPipeline, float], None] = lambda _pipeline, _t: None,
) -> tuple[list[tuple[float, dict[str, Any]]], list[tuple[float, dict[str, object]]], LossCounters]:
    """Production clip settings and hand reach rules, at the live 5 fps.

    Returns each clip sent and each result published, with the time it happened,
    and the questions asked.
    """
    from procuremate_agent.inference.trigger import HANDS

    start_time = datetime(2026, 9, 26, 12, 0, tzinfo=UTC).timestamp()
    now = [0.0]
    sent: list[tuple[float, dict[str, Any]]] = []
    results: list[tuple[float, dict[str, object]]] = []

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        sent.append((now[0], payload))
        exit_t = datetime.fromisoformat(payload["captured_at"]).timestamp() - start_time
        clip_start = exit_t - payload["reach"]["exit_s"]
        return _reading(
            *(
                {
                    "seconds": round(moment - clip_start, 3),
                    "direction": "removed",
                    "product": _clip_product(quantity=1),
                }
                for moment in sampler.moments
                if 0 <= moment - clip_start <= payload["frames"][-1]["t"]
            )
        )

    questions = LossCounters(QUESTION_CAUSES)
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=sampler,
        result_sink=lambda result: results.append((now[0], result)),
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime.fromtimestamp(start_time + now[0], tz=UTC),
        pose_model_id="pose-sha256:test",
        config=PipelineConfig(reach=HANDS.reach),
        clip_recognizer=ScriptedRecognizer(answer),
        clip_config=ClipConfig(),
        questions_by_cause=questions,
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(round(seconds * 5) + 1):
        now[0] = index / 5
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
        each_frame(pipeline, now[0])
    return sent, results, questions


def _the_take(sent: list[tuple[float, dict[str, Any]]]) -> tuple[float, dict[str, Any]]:
    [take] = [(at, payload) for at, payload in sent if payload["reach"]["exit_s"] < 4]
    return take


@pytest.mark.parametrize("rest_until", [8.0, 20.0, 40.0, 75.0])
def test_a_hand_resting_in_the_shelf_does_not_hold_back_its_partners_take(
    rest_until: float,
) -> None:
    # Audit helper-3: one hand steadies itself on the shelf edge while the other
    # takes. The take waited for the resting hand to leave: its clip went out
    # late with ever fewer frames of the take (13 after 20 s, 7 after 40 s), and
    # after the minute of history it was never read at all.
    alone, alone_results, _ = rest_and_take(
        RestingAndTaking(rest_until=rest_until, taker=4), seconds=rest_until + 8
    )
    sent, results, questions = rest_and_take(
        RestingAndTaking(rest_until=rest_until, taker=3), seconds=rest_until + 8
    )
    # Read when its own trail is recorded, from exactly the clip it gets when
    # the resting hand belongs to someone else.
    sent_at, take = _the_take(sent)
    alone_at, alone_take = _the_take(alone)
    assert sent_at == alone_at == pytest.approx(6.2 + ClipConfig().trail_s)
    assert take["reach"] == alone_take["reach"] == {"entry_s": 2.0, "exit_s": 3.2}
    assert take["frames"] == alone_take["frames"]
    assert len(take["frames"]) == 26
    assert sum(2.0 <= part["t"] <= 3.2 for part in take["frames"]) == 5
    # One card for the take, published at once; nothing asked.
    taken = [(round(at, 1), r["observation"]["direction"]) for at, r in results]
    assert taken == [(9.2, "taken")]
    assert [(round(at, 1), r["observation"]["direction"]) for at, r in alone_results] == taken
    assert losses_counted(questions) == {}
    # The resting hand still steadied itself: it is set aside, not read. Once the
    # take has left the minute of history it is read on its own, as before, and
    # its clip's view of the take is the same take.
    assert len(sent) == (1 if rest_until < 60 else 2)


def test_a_resting_hand_that_reaches_deeper_after_the_take_is_read_as_well() -> None:
    # The take is read as soon as it ends: the resting hand had not gone as deep.
    # That hand then reaches deeper than the take before it leaves. Had both
    # ended together only it would have been read; reading it as well loses
    # neither hand's movement, and the take its clip also shows is published once.
    sent, results, questions = rest_and_take(
        RestingAndTaking(
            rest_until=12.0, taker=3, take_at=SHALLOW, deeper_from=10.0, moments=(5.6, 11.0)
        ),
        seconds=20.0,
    )
    assert [round(at, 1) for at, _ in sent] == [9.2, 15.0]
    assert [(round(at, 1), r["observation"]["direction"]) for at, r in results] == [
        (9.2, "taken"),
        (15.0, "taken"),
    ]
    assert losses_counted(questions) == {}


def test_a_reach_waiting_on_a_deeper_hand_still_in_the_shelf_keeps_only_its_own_frames() -> None:
    # The depth rule still waits when the hand left in the shelf has gone deeper:
    # that hand may be the one handling stock. Meanwhile the ended reach's
    # recorder keeps its own lead, reach and trail, not every newer frame.
    held: list[tuple[int, float]] = []

    def watch(pipeline: CameraReachPipeline, t: float) -> None:
        if 6.2 + ClipConfig().trail_s < t <= 30.0:  # its trail recorded; the hand still in
            [recorder] = pipeline._clips[3].values()  # noqa: SLF001
            held.append((recorder.retained_frames, recorder.frames()[-1].t))

    sent, _, _ = rest_and_take(
        RestingAndTaking(rest_until=30.0, taker=3, rest_at=INSIDE, take_at=EDGE),
        seconds=36.0,
        each_frame=watch,
    )
    assert len(held) > 5 * 20
    assert len(set(held)) == 1
    assert held[0][1] <= 6.2 + ClipConfig().trail_s + 1e-6
    # When the deeper hand leaves it is the one read, as before.
    assert [round(at, 1) for at, _ in sent] == [33.0]


class AlternatingArms:
    """One body whose hand in the shelf is a different arm on every frame.

    Neither arm is seen on two samples running, so neither has a reach of its own;
    the body, choosing its deepest arm frame by frame, does.
    """

    def __init__(self, points: list[tuple[float, float]]) -> None:
        self._points = iter(points)
        self._index = -1

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        point = next(self._points)
        self._index += 1
        if point is OUTSIDE:
            return [
                PoseSample(t=t, person=arm, wrist=OUTSIDE, wrist_visibility=0.95) for arm in (2, 3)
            ]
        mine = 2 + self._index % 2
        return [
            PoseSample(t=t, person=mine, wrist=point, wrist_visibility=0.95),
            PoseSample(t=t, person=5 - mine, wrist=None, wrist_visibility=0.0),
        ]


class BothArmsAlike:
    """Both arms of one body in the shelf, equally deep: the wrists cannot say which moved stock."""

    def __init__(self, points: list[tuple[float, float]]) -> None:
        self._points = iter(points)

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        point = next(self._points)
        return [
            PoseSample(t=t, person=2, wrist=point, wrist_visibility=0.95),
            PoseSample(t=t, person=3, wrist=point, wrist_visibility=0.95),
        ]


def test_a_reach_no_arm_reach_stands_behind_is_read_from_its_clip() -> None:
    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        return _reading(
            {
                "seconds": payload["reach"]["entry_s"] + 0.1,
                "direction": "removed",
                "product": _clip_product(),
            }
        )

    recognizer = ScriptedRecognizer(answer)
    results = run_clip_reach(recognizer, pose=AlternatingArms)
    # The clip reader sees the whole watched area, so it does not need to know
    # which hand moved the stock; staff get the product, not "could not identify".
    assert len(recognizer.payloads) == 1
    reach = recognizer.payloads[0]["reach"]
    assert 0 < reach["entry_s"] < reach["exit_s"]
    assert [result["contract"] for result in results] == ["semantic-v1"]
    assert results[0]["observation"]["direction"] == "taken"


def test_a_quiet_reading_of_an_unclaimed_reach_sends_nothing() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    assert run_clip_reach(recognizer, pose=AlternatingArms) == []
    assert len(recognizer.payloads) == 1


def test_two_arms_tied_in_depth_still_ask() -> None:
    # Reading both arms' reaches as one clip could read a later reach's take a
    # second time; a tie stays one question.
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    results = run_clip_reach(recognizer, pose=BothArmsAlike)
    assert recognizer.payloads == []
    assert [result["outcome"] for result in results] == ["unidentified_grab"]


QUESTION_NOTE = "A shelf action could not be identified reliably. Inventory was not changed."
CREDIT_QUESTION_NOTE = (
    "The camera saw a shelf action, but this workspace’s AI credit is used up, "
    "so it could not name the product. Inventory was not changed."
)
PLAN_QUESTION_NOTE = (
    "The camera saw a shelf action while this workspace’s plan did not cover this camera, "
    "so it could not name the product. Inventory was not changed."
)
UNAVAILABLE_QUESTION_NOTE = (
    "The camera saw a shelf action, but ProcureMate’s product reader was unavailable, "
    "so it could not name the product. Inventory was not changed."
)
OFFLINE_QUESTION_NOTE = (
    "The camera saw a shelf action while this computer was offline, "
    "so it could not name the product. Inventory was not changed."
)
QUESTION_KEYS = {
    "camera_id",
    "room_id",
    "agent_request_id",
    "captured_at",
    "config_revision",
    "outcome",
    "note",
}


def _refuse(_payload: dict[str, Any]) -> dict[str, Any]:
    raise OSError("cloud unreachable")


def _one(direction: str, product: dict[str, object] | None) -> ScriptedRecognizer:
    return ScriptedRecognizer(
        lambda payload: _reading(
            {"seconds": _in_reach(payload), "direction": direction, "product": product}
        )
    )


LOOKED_LIKE = (
    "The label could not be read; it looked like: White plastic tub. Inventory was not changed."
)


@pytest.mark.parametrize(
    ("recognizer", "options", "cause", "review", "note"),
    [
        (
            _take(_in_reach),
            {"semantic_submit": lambda _work: False},
            "queue_full",
            None,
            QUESTION_NOTE,
        ),
        # A failed read (the total and its split) is counted by the tests below.
        (_one("moved", None), {}, "movement_invalid", None, QUESTION_NOTE),
        (
            _take(_in_reach, name="Isopropyl Rubbing Alcohol"),
            {},
            "movement_invalid",
            None,
            QUESTION_NOTE,
        ),
        (
            _one("uncertain", _clip_product()),
            {},
            "movement_unreadable",
            {"item_name": "Leader Rubbing Alcohol 91%", "quantity": 2},
            QUESTION_NOTE,
        ),
        (
            _one("removed", None),
            {},
            "movement_unreadable",
            {"direction": "taken", "quantity": 1},
            QUESTION_NOTE,
        ),
        (
            # Label unreadable: the reader's look-based name rides the note, never
            # item_name (the web may match that exactly), and never its unread brand.
            _one(
                "added",
                _clip_product(
                    identity_readable=False,
                    visible_text="",
                    name="White plastic tub",
                    quantity=3,
                ),
            ),
            {},
            "movement_unreadable",
            {"direction": "added", "quantity": 3},
            LOOKED_LIKE,
        ),
        (
            ScriptedRecognizer(lambda _payload: _reading()),
            {"pose": BothArmsAlike},
            "tied_arms",
            None,
            QUESTION_NOTE,
        ),
    ],
)
def test_each_question_counts_why_it_was_asked_and_carries_only_what_was_read(
    recognizer: ScriptedRecognizer,
    options: dict[str, Any],
    cause: str,
    review: dict[str, object] | None,
    note: str,
) -> None:
    questions = LossCounters(QUESTION_CAUSES)
    results = run_clip_reach(recognizer, questions_by_cause=questions, **options)
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    # The cause rides the heartbeat counters, never the strict result. What the
    # reading did tell rides the card as its review hint, and nothing else.
    assert set(results[0]) == QUESTION_KEYS | ({"review"} if review else set())
    assert results[0].get("review") == review
    assert results[0]["note"] == note
    assert len(note) <= 300
    assert losses_counted(questions) == {cause: 1}


def test_a_review_hint_names_the_product_once_and_within_the_wire_limit() -> None:
    from procuremate_agent.inference.clip import ClipMovement
    from procuremate_agent.inference.pipeline import REVIEW_NAME_MAX, review_hint

    def movement(direction: str, product: dict[str, object] | None) -> ClipMovement:
        return ClipMovement.model_validate(
            {"seconds": 1.0, "direction": direction, "product": product}
        )

    named_with_brand = _clip_product(name="Leader Rubbing Alcohol", variant="", size="16 fl oz")
    named_with_brand["visible_text"] = "LEADER Rubbing Alcohol 16 FL OZ"
    assert review_hint(movement("uncertain", named_with_brand)) == {
        "item_name": "Leader Rubbing Alcohol 16 fl oz",
        "quantity": 2,
    }
    long_name = "Alcohol " * 15
    long = _clip_product(name=long_name.strip(), brand="", variant="", visible_text=long_name)
    hint = review_hint(movement("uncertain", long))
    assert hint is not None and len(str(hint["item_name"])) <= REVIEW_NAME_MAX
    assert review_hint(movement("uncertain", None)) is None


def test_a_described_product_never_names_the_card_and_its_note_stays_short() -> None:
    from procuremate_agent.inference.clip import ClipMovement
    from procuremate_agent.inference.pipeline import review_hint, review_note

    def movement(product: dict[str, object] | None) -> ClipMovement:
        return ClipMovement.model_validate(
            {"seconds": 1.0, "direction": "added", "product": product}
        )

    looked = _clip_product(
        identity_readable=False, visible_text="", name="  Paper\ntowels  ", quantity=1
    )
    assert review_hint(movement(looked)) == {"direction": "added", "quantity": 1}
    assert review_note(movement(looked)) == (
        "The label could not be read; it looked like: Paper towels. Inventory was not changed."
    )
    endless = _clip_product(identity_readable=False, visible_text="", name=("tub " * 30).strip())
    note = review_note(movement(endless))
    assert note is not None and len(note) <= 300
    assert review_note(movement(_clip_product())) is None  # a read label names the card
    assert review_note(movement(None)) is None


@pytest.mark.parametrize(
    "recognizer", [_take(_in_reach), ScriptedRecognizer(lambda _payload: _reading())]
)
def test_a_change_or_a_quiet_reading_counts_no_question(recognizer: ScriptedRecognizer) -> None:
    questions = LossCounters(QUESTION_CAUSES)
    results = run_clip_reach(recognizer, questions_by_cause=questions)
    assert all(result.get("contract") == "semantic-v1" for result in results)
    assert losses_counted(questions) == {}


def _asking_pipeline(
    result_sink: Callable[[dict[str, object]], bool | None],
    questions: LossCounters,
    *,
    is_current: Callable[[], bool] = lambda: True,
) -> CameraReachPipeline:
    return CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=ScriptedPose([]),
        clip_recognizer=ScriptedRecognizer(_refuse),
        result_sink=result_sink,
        is_current=is_current,
        questions_by_cause=questions,
    )


def test_a_question_that_names_no_cause_is_counted_as_unspecified() -> None:
    # The detector-only evaluators ask without a cause and must keep working.
    questions = LossCounters(QUESTION_CAUSES)
    results: list[dict[str, object]] = []
    _asking_pipeline(results.append, questions)._emit_unidentified(1.0)  # noqa: SLF001
    assert [result["note"] for result in results] == [QUESTION_NOTE]
    assert losses_counted(questions) == {"unspecified": 1}


@pytest.mark.parametrize("not_taken", ["stale", "refused"])
def test_only_a_question_the_journal_took_is_counted(not_taken: str) -> None:
    questions = LossCounters(QUESTION_CAUSES)
    pipeline = _asking_pipeline(
        lambda _payload: False if not_taken == "refused" else None,
        questions,
        is_current=lambda: not_taken != "stale",
    )
    pipeline._emit_unidentified(1.0, cause="tied_arms")  # noqa: SLF001
    assert losses_counted(questions) == {}


# A failed clip read: one warning naming where it failed, and the heartbeat's split.

PIPELINE_LOGGER = "agent.inference.pipeline"
LINK_TOKEN = "helper-link-token-7f3a"
SERVER_SENTENCE = "Cloud camera recognition is not configured for this workspace."
FORGED = "forged log line"


def _through_transport(*script: tuple[int, dict[str, Any]] | BaseException) -> ScriptedRecognizer:
    """Production's recognizer seam: the real transport, its sender answering from a script."""
    answers = iter(script)

    def send(
        _url: str, _payload: dict[str, Any], _headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        answer = next(answers)
        if isinstance(answer, BaseException):
            raise answer
        return answer

    transport = CloudTransport(
        "https://example.test",
        LINK_TOKEN,
        sender=send,
        max_attempts=2,
        backoff_base=0.0,
        sleep=lambda _seconds: None,
    )
    return ScriptedRecognizer(transport.recognize_clip)


def _refusal(code: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": SERVER_SENTENCE}}


def _raising(error: Exception) -> ScriptedRecognizer:
    def answer(_payload: dict[str, Any]) -> dict[str, Any]:
        raise error

    return ScriptedRecognizer(answer)


@pytest.mark.parametrize(
    ("reason", "note"),
    [
        ("ai_credit_exhausted", CREDIT_QUESTION_NOTE),
        ("plan_required", PLAN_QUESTION_NOTE),
        ("recognizer_refused", UNAVAILABLE_QUESTION_NOTE),
        ("rate_limit_unavailable", UNAVAILABLE_QUESTION_NOTE),
    ],
)
def test_a_paused_read_asks_why_without_upload_or_failed_read_count(reason: str, note: str) -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    questions = LossCounters(QUESTION_CAUSES)
    callbacks: list[tuple[int, str | None]] = []
    results = run_clip_reach(
        recognizer,
        questions_by_cause=questions,
        read_pause=lambda: reason,
        on_refusal=lambda status, code: callbacks.append((status, code)),
    )
    assert recognizer.payloads == []
    assert callbacks == []
    assert len(results) == 1 and set(results[0]) == QUESTION_KEYS
    assert results[0]["outcome"] == "unidentified_grab"
    assert results[0]["note"] == note
    assert losses_counted(questions) == {"read_paused": 1}


@pytest.mark.parametrize(
    ("status", "code", "note"),
    [
        (402, "ai_credit_exhausted", CREDIT_QUESTION_NOTE),
        (403, "plan_required", PLAN_QUESTION_NOTE),
        (424, "recognizer_refused", UNAVAILABLE_QUESTION_NOTE),
        (503, "rate_limit_unavailable", UNAVAILABLE_QUESTION_NOTE),
        (503, "recognition_not_configured", QUESTION_NOTE),
        (409, "monitoring_config_changed", QUESTION_NOTE),
    ],
)
def test_a_clip_refusal_calls_the_handler_and_keeps_the_explanatory_question(
    status: int, code: str, note: str
) -> None:
    callbacks: list[tuple[int, str | None]] = []
    questions = LossCounters(QUESTION_CAUSES)
    recognizer = _raising(TransportError("private response", status=status, code=code))
    results = run_clip_reach(
        recognizer,
        questions_by_cause=questions,
        on_refusal=lambda status, code: callbacks.append((status, code)),
    )
    assert len(recognizer.payloads) == 1
    assert callbacks == [(status, code)]
    assert len(results) == 1 and set(results[0]) == QUESTION_KEYS
    assert results[0]["note"] == note
    cause = "read_failed_http_4xx" if status < 500 else "read_failed_http_5xx"
    assert losses_counted(questions) == {"read_failed": 1, cause: 1}


def test_a_network_failure_asks_about_offline_without_calling_the_refusal_handler() -> None:
    callbacks: list[tuple[int, str | None]] = []
    questions = LossCounters(QUESTION_CAUSES)
    results = run_clip_reach(
        ScriptedRecognizer(_refuse),
        questions_by_cause=questions,
        on_refusal=lambda status, code: callbacks.append((status, code)),
    )
    assert callbacks == []
    assert len(results) == 1 and results[0]["note"] == OFFLINE_QUESTION_NOTE
    assert losses_counted(questions) == {"read_failed": 1, "read_failed_network": 1}


def test_a_refusal_handler_failure_logs_only_its_class_and_still_asks(
    caplog: pytest.LogCaptureFixture,
) -> None:
    def broken_handler(_status: int, _code: str | None) -> None:
        raise RuntimeError("rtsp://private-user:private-password@192.0.2.1/stream")

    questions = LossCounters(QUESTION_CAUSES)
    with caplog.at_level(logging.WARNING):
        results = run_clip_reach(
            _raising(TransportError("private response", status=402, code="ai_credit_exhausted")),
            questions_by_cause=questions,
            on_refusal=broken_handler,
        )
    assert len(results) == 1 and results[0]["note"] == CREDIT_QUESTION_NOTE
    assert losses_counted(questions) == {"read_failed": 1, "read_failed_http_4xx": 1}
    assert "camera clip refusal handler failed (RuntimeError)" in caplog.text
    for secret in ("rtsp://", "private-user", "private-password", "192.0.2.1", "private response"):
        assert secret not in caplog.text


def test_a_cancelled_task_cannot_apply_its_refusal_to_the_current_pipeline() -> None:
    task_current = [True]
    queued: list[SemanticTask] = []
    callbacks: list[tuple[int, str | None]] = []
    questions = LossCounters(QUESTION_CAUSES)
    losses = LossCounters(SILENT_LOSS_CAUSES)

    def answer(_payload: dict[str, Any]) -> dict[str, Any]:
        task_current[0] = False
        raise TransportError("private response", status=402, code="ai_credit_exhausted")

    results = run_clip_reach(
        ScriptedRecognizer(answer),
        semantic_submit=lambda task: queued.append(task) or True,
        questions_by_cause=questions,
        silent_losses=losses,
        on_refusal=lambda status, code: callbacks.append((status, code)),
    )
    # Worker cancellation can invalidate a task even while its pipeline's own
    # generation predicate still says current. The task fence must win.
    assert len(queued) == 1
    task = replace(queued[0], is_current=lambda: task_current[0])
    task.process(task)
    assert callbacks == [] and results == []
    assert losses_counted(questions) == {}
    assert losses_counted(losses) == {"discarded_on_reset": 1}


def test_a_definitive_503_reaches_the_refusal_handler_after_one_attempt() -> None:
    attempts: list[str] = []
    callbacks: list[tuple[int, str | None]] = []

    def send(
        url: str, _payload: dict[str, Any], _headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        attempts.append(url)
        return 503, _refusal("recognition_not_configured")

    transport = CloudTransport(
        "https://example.test",
        LINK_TOKEN,
        sender=send,
        max_attempts=3,
        sleep=lambda _seconds: None,
    )
    results = run_clip_reach(
        ScriptedRecognizer(transport.recognize_clip),
        on_refusal=lambda status, code: callbacks.append((status, code)),
    )
    assert len(attempts) == 1
    assert callbacks == [(503, "recognition_not_configured")]
    assert len(results) == 1 and results[0]["note"] == QUESTION_NOTE


@pytest.mark.parametrize(
    ("recognizer", "cause", "fields", "note"),
    [
        pytest.param(
            _through_transport((403, _refusal("plan_required"))),
            "read_failed_http_4xx",
            "stage=http error=NonRetryableError status=403 code=plan_required",
            PLAN_QUESTION_NOTE,
            id="refused",
        ),
        pytest.param(
            _through_transport((401, _refusal("unauthorized"))),
            "read_failed_http_4xx",
            "stage=http error=AuthenticationRequiredError status=401 code=unauthorized",
            QUESTION_NOTE,
            id="unlinked",
        ),
        pytest.param(
            _through_transport((422, _refusal("reading_malformed"))),
            "read_failed_http_4xx",
            "stage=http error=NonRetryableError status=422 code=reading_malformed",
            QUESTION_NOTE,
            id="malformed-at-the-route",
        ),
        pytest.param(
            _through_transport((429, {}), (429, {})),
            "read_failed_http_4xx",
            "stage=http error=TransportError status=429",
            QUESTION_NOTE,
            id="rate-limited-after-the-retries",
        ),
        pytest.param(
            _through_transport((502, {}), (503, _refusal("recognition_not_configured"))),
            "read_failed_http_5xx",
            "stage=http error=TransportError status=503 code=recognition_not_configured",
            QUESTION_NOTE,
            id="server-error-after-the-retries",
        ),
        pytest.param(
            _through_transport((403, _refusal(f"plan_required\n{FORGED}"))),
            "read_failed_http_4xx",
            "stage=http error=NonRetryableError status=403",
            QUESTION_NOTE,
            id="a-code-unfit-to-log-is-left-out",
        ),
        pytest.param(
            _through_transport(urllib.error.URLError("no route"), TimeoutError()),
            "read_failed_network",
            "stage=network error=TransportError caused_by=TimeoutError",
            OFFLINE_QUESTION_NOTE,
            id="network",
        ),
        pytest.param(
            ScriptedRecognizer(_refuse),
            "read_failed_network",
            "stage=network error=OSError",
            OFFLINE_QUESTION_NOTE,
            id="network-from-another-recognizer",
        ),
        pytest.param(
            _through_transport((200, {"ok": True})),
            "read_failed_contract",
            "stage=contract error=ReplyContractError",
            QUESTION_NOTE,
            id="answered-without-a-reading",
        ),
        pytest.param(
            _through_transport((200, {"ok": True, "data": {"movements": "nope"}})),
            "read_failed_contract",
            "stage=contract error=ValidationError",
            QUESTION_NOTE,
            id="reading-breaks-the-contract",
        ),
        pytest.param(
            _through_transport(TypeError("unsendable"), TypeError("unsendable")),
            "read_failed_other",
            "stage=send error=TransportError caused_by=TypeError",
            QUESTION_NOTE,
            id="request-never-sent",
        ),
        pytest.param(
            _raising(RuntimeError("no authenticated cloud transport is active")),
            "read_failed_other",
            "stage=send error=RuntimeError",
            QUESTION_NOTE,
            id="no-transport",
        ),
        pytest.param(
            _raising(KeyError("frames")),
            "read_failed_other",
            "stage=unknown error=KeyError",
            QUESTION_NOTE,
            id="recognizer-fault",
        ),
    ],
)
def test_a_failed_read_logs_where_it_failed_and_counts_it_beside_the_total(
    recognizer: ScriptedRecognizer,
    cause: str,
    fields: str,
    note: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    questions = LossCounters(QUESTION_CAUSES)
    with caplog.at_level(logging.WARNING):
        results = run_clip_reach(recognizer, questions_by_cause=questions)
    # The strict card shape stays unchanged; the note explains known refusal causes.
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert set(results[0]) == QUESTION_KEYS
    assert results[0]["note"] == note
    # read_failed stays the total; exactly one split beside it names the stage.
    assert losses_counted(questions) == {"read_failed": 1, cause: 1}
    logged = [record for record in caplog.records if record.name == PIPELINE_LOGGER]
    assert [(record.levelno, record.getMessage()) for record in logged] == [
        (logging.WARNING, f"camera clip read failed: camera_id=camera-1 {fields}")
    ]
    # Type names, status and code only: never the link token, the server's
    # sentence, the request or its frames.
    sent = recognizer.payloads[0]
    for unsafe in (
        LINK_TOKEN,
        SERVER_SENTENCE,
        FORGED,
        sent["agent_request_id"],
        sent["frames"][0]["jpeg_b64"],
    ):
        assert unsafe not in caplog.text


def test_a_clip_that_cannot_be_cut_logs_the_cut_and_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def broken(*_args: object, **_kwargs: object) -> list[dict[str, Any]]:
        raise ValueError("decoder refused frame 3")

    monkeypatch.setattr(pipeline_module, "encode_clip", broken)
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    questions = LossCounters(QUESTION_CAUSES)
    with caplog.at_level(logging.WARNING):
        results = run_clip_reach(recognizer, questions_by_cause=questions)
    assert recognizer.payloads == []
    assert [result["outcome"] for result in results] == ["unidentified_grab"]
    assert losses_counted(questions) == {"read_failed": 1, "read_failed_cut": 1}
    assert [r.getMessage() for r in caplog.records if r.name == PIPELINE_LOGGER] == [
        "camera clip read failed: camera_id=camera-1 stage=cut error=ValueError"
    ]
    assert "decoder refused" not in caplog.text


def test_a_failed_read_reaches_the_helper_log_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # What "View logs" reveals on the facility computer, not only a test capture.
    def detach() -> None:
        handler = agent_logging._file_handler  # noqa: SLF001
        if handler is not None:
            logging.getLogger().removeHandler(handler)
            handler.close()
        agent_logging._file_handler = None  # noqa: SLF001

    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    detach()
    try:
        path = agent_logging.enable_file_logging()
        handler = agent_logging._file_handler  # noqa: SLF001
        assert path is not None and handler is not None
        run_clip_reach(_through_transport((403, _refusal("plan_required"))))
        handler.flush()
        written = path.read_text(encoding="utf-8")
    finally:
        detach()
    assert (
        "WARNING agent.inference.pipeline camera clip read failed: camera_id=camera-1 "
        "stage=http error=NonRetryableError status=403 code=plan_required"
    ) in written
    assert LINK_TOKEN not in written and SERVER_SENTENCE not in written


def test_naming_a_read_failure_never_raises_on_an_odd_error() -> None:
    # It runs inside the except block; raising there would lose the question.
    odd = TransportError("odd")
    odd.status = "503"  # type: ignore[assignment]
    odd.code = 7  # type: ignore[assignment]
    looped = RuntimeError("raised from itself")
    looped.__context__ = looped
    for error in (odd, looped):
        failure = pipeline_module._read_failure("send", error)  # noqa: SLF001
        assert (failure.stage, failure.cause) == ("send", "read_failed_other")
        assert failure.status is None and failure.code is None


def test_a_read_failure_counts_its_split_and_total_only_when_the_journal_took_it() -> None:
    questions = LossCounters(QUESTION_CAUSES)
    _asking_pipeline(lambda _payload: None, questions)._emit_unidentified(  # noqa: SLF001
        1.0, cause="read_failed_http_5xx"
    )
    _asking_pipeline(lambda _payload: False, questions)._emit_unidentified(  # noqa: SLF001
        1.0, cause="read_failed_http_5xx"
    )
    assert losses_counted(questions) == {"read_failed": 1, "read_failed_http_5xx": 1}


def test_a_stale_read_failure_is_still_logged_but_asks_nothing(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # The camera changed while the clip was out: the reach is discarded, and the
    # failure is logged once all the same.
    current = [True]
    losses = LossCounters(SILENT_LOSS_CAUSES)
    questions = LossCounters(QUESTION_CAUSES)

    def refuse_and_go_stale(_payload: dict[str, Any]) -> dict[str, Any]:
        current[0] = False
        raise OSError("cloud unreachable")

    with caplog.at_level(logging.WARNING):
        results = run_clip_reach(
            ScriptedRecognizer(refuse_and_go_stale),
            silent_losses=losses,
            questions_by_cause=questions,
            is_current=lambda: current[0],
        )
    assert results == []
    assert losses_counted(questions) == {}
    assert losses_counted(losses) == {"discarded_on_reset": 1}
    assert [r.getMessage() for r in caplog.records if r.name == PIPELINE_LOGGER] == [
        "camera clip read failed: camera_id=camera-1 stage=network error=OSError"
    ]


def test_a_long_unclaimed_reach_starts_where_its_clip_does() -> None:
    # Twelve seconds in the shelf: longer than the look-back, which is all a reach
    # with no arm recorder of its own can be read from. The reach is sent as
    # beginning with the clip, never before it (the cloud refuses that).
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    points = [OUTSIDE, OUTSIDE, *([INSIDE] * 120), *([OUTSIDE] * 40)]
    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=AlternatingArms(points),
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(),
    )
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    for index in range(len(points)):
        now[0] = index / 10
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    [payload] = recognizer.payloads
    assert payload["frames"][0]["t"] == 0.0
    assert payload["reach"]["entry_s"] == 0.0
    assert payload["reach"]["exit_s"] > 0


@pytest.mark.parametrize("next_reach", ["withdrawal", "depth_trough"])
def test_a_long_reach_keeps_its_original_clip_without_absorbing_the_next_reach(
    next_reach: str,
) -> None:
    from procuremate_agent.inference.trigger import HANDS

    second_entry, second_exit = (67.2, 68.0) if next_reach == "withdrawal" else (65.4, 66.4)

    class LongReach:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            point = OUTSIDE
            if 0.2 <= t <= 65.0 or second_entry <= t <= second_exit:
                point = INSIDE
            elif next_reach == "depth_trough" and t == 65.2:
                point = (0.21, 0.5)
            return [PoseSample(t, 2, point, 0.95)]

    start_time = datetime(2026, 9, 26, 12, 0, tzinfo=UTC).timestamp()
    first_frames: list[float] = []

    def answer(payload: dict[str, Any]) -> dict[str, Any]:
        exit_t = datetime.fromisoformat(payload["captured_at"]).timestamp() - start_time
        clip_start_t = exit_t - payload["reach"]["exit_s"]
        first_frames.append(clip_start_t)
        moment, direction = (1.0, "added") if exit_t < second_entry else (second_exit, "removed")
        return _reading(
            {
                "seconds": moment - clip_start_t,
                "direction": direction,
                "product": _clip_product(quantity=1),
            }
        )

    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    recognizer = ScriptedRecognizer(answer)
    results: list[dict[str, object]] = []
    clip_config = ClipConfig(max_edge=160)
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=LongReach(),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime.fromtimestamp(start_time + now[0], tz=UTC),
        request_id_factory=iter(f"request-{i}" for i in range(10)).__next__,
        config=PipelineConfig(reach=HANDS.reach),
        clip_recognizer=recognizer,
        clip_config=clip_config,
    )
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(366):
        now[0] = round(index * 0.2, 1)
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
        clips = [clip for arm in pipeline._clips.values() for clip in arm.values()]  # noqa: SLF001
        assert len(clips) <= 2
        assert all(clip.retained_frames <= 2 * clip_config.max_frames for clip in clips)
        assert len(pipeline._arm_samples) <= 301  # noqa: SLF001

    assert len(recognizer.payloads) == 2
    assert first_frames[0] == pytest.approx(0.0, abs=1e-6)
    assert recognizer.payloads[0]["reach"]["entry_s"] == pytest.approx(0.2)
    assert first_frames[1] + recognizer.payloads[1]["reach"]["entry_s"] == pytest.approx(
        second_entry
    )
    assert [r["observation"]["direction"] for r in results] == ["added", "taken"]
    assert [r["observation"]["quantity"] for r in results] == [1, 1]
    assert len({r["agent_request_id"] for r in results}) == 2
    assert not any(pipeline._clips.values())  # noqa: SLF001


def test_a_long_reach_recorder_expires_if_its_track_stops_reporting() -> None:
    from procuremate_agent.inference.trigger import HANDS

    class LostTrack:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            return [PoseSample(t, 2, INSIDE, 0.95)] if t <= 3.0 else []

    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=LostTrack(),
        result_sink=lambda _result: None,
        config=PipelineConfig(sample_history_s=1.0, reach=HANDS.reach),
        clip_recognizer=recognizer,
        clip_config=ClipConfig(max_edge=160),
    )
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(22):
        now[0] = round(index * 0.2, 1)
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
        if now[0] == 3.0:
            assert list(pipeline._clips[2]) == [0.0]  # noqa: SLF001
    assert not any(pipeline._clips.values())  # noqa: SLF001


def test_a_clip_that_no_longer_holds_its_reach_asks_without_uploading() -> None:
    from types import SimpleNamespace

    from procuremate_agent.inference.clip import ReachClipRecorder
    from procuremate_agent.inference.pipeline import _PendingClip

    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    results: list[dict[str, object]] = []
    now = [30.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(10):
        now[0] = 30.0 + index * 0.2
        assert buffer.append(frame)
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=ScriptedPose([]),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(),
    )
    # The reach ended at 20 s; the only frames the look-back still holds start at 30 s.
    recorder = ReachClipRecorder(entry_t=18.0, config=ClipConfig())
    for kept in buffer.window():
        recorder.offer(kept)
    recorder.close(exit_t=20.0)
    pending = _PendingClip(recorder, 0, 20.0, 18.0, 20.0, "2026-09-26T11:59:40+00:00")
    work = SimpleNamespace(is_current=lambda: True)
    pipeline._read_clip(work, pending)  # type: ignore[arg-type]  # noqa: SLF001
    assert recognizer.payloads == []
    assert [result["outcome"] for result in results] == ["unidentified_grab"]


def test_the_clip_waits_on_the_bounded_worker_and_a_full_queue_asks_instead() -> None:
    recognizer = ScriptedRecognizer(
        lambda payload: _reading(
            {
                "seconds": payload["reach"]["entry_s"] + 0.1,
                "direction": "removed",
                "product": _clip_product(),
            }
        )
    )
    queued: list[SemanticTask] = []
    results = run_clip_reach(recognizer, semantic_submit=lambda work: queued.append(work) or True)
    assert results == [] and recognizer.payloads == []
    assert len(queued) == 1 and queued[0].clip_bytes > 0
    queued[0].process(queued[0])
    assert len(results) == 1 and results[0]["contract"] == "semantic-v1"

    results = run_clip_reach(recognizer, semantic_submit=lambda _work: False)
    assert len(results) == 1 and results[0]["outcome"] == "unidentified_grab"


def test_the_clip_is_not_sent_before_the_trail_has_been_recorded() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    patient = ClipConfig(lead_s=0.2, trail_s=1.0, every_s=0.1, max_frames=16, max_edge=160)
    # The reach closes at 0.9 s; a one-second trail is not there until ~1.6 s.
    assert run_clip_reach(recognizer, tail=5, clip_config=patient) == []
    assert recognizer.payloads == []
    assert run_clip_reach(recognizer, tail=14, clip_config=patient) == []
    assert len(recognizer.payloads) == 1
    assert recognizer.payloads[0]["frames"][-1]["t"] >= (
        recognizer.payloads[0]["reach"]["exit_s"] + 1.0 - 0.11
    )


def test_clips_in_progress_counts_a_reach_from_recording_until_its_clip_is_sent() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=TimedHand(10.0, 12.0),
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(max_edge=160),
    )
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    seen: list[tuple[float, int, int]] = []
    for index in range(150):
        now[0] = index * 0.2
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
        seen.append((now[0], pipeline.clips_in_progress(), len(recognizer.payloads)))
    assert len(recognizer.payloads) == 1
    assert all(count == 0 for t, count, _sent in seen if t < 10.0)
    # Counted while the hand is in the shelf and while the trail records.
    assert any(count == 1 for t, count, _sent in seen if 10.0 < t < 12.0)
    assert any(count == 1 for t, count, sent in seen if t > 12.0 and sent == 0)
    assert all(count == 0 for _t, count, sent in seen if sent == 1)
    assert max(count for _t, count, _sent in seen) == 1


def test_an_abandoned_pipeline_has_no_clips_in_progress() -> None:
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    pipelines: list[CameraReachPipeline] = []
    assert run_clip_reach(recognizer, tail=5, clip_config=PATIENT_CLIP, pipelines=pipelines) == []
    assert pipelines[0].clips_in_progress() == 1
    pipelines[0].abandon()
    assert pipelines[0].clips_in_progress() == 0


class TimedHand:
    """One hand in the shelf from ``entry`` until ``exit`` seconds, outside otherwise."""

    def __init__(self, entry: float, exit: float) -> None:
        self._entry, self._exit = entry, exit

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        inside = self._entry <= t < self._exit
        return [
            PoseSample(t=t, person=2, wrist=INSIDE if inside else OUTSIDE, wrist_visibility=0.95)
        ]


@pytest.mark.parametrize("read_every", [1, 2, 3])
def test_a_clip_is_four_fps_however_many_frames_recognition_skipped(read_every: int) -> None:
    # The monitor buffers a frame every 0.2 s, but recognition shares one worker
    # across cameras and reads only a camera's newest frame when it is free: here
    # every second or third. The clip samples every buffered frame, so all of it,
    # trail included, keeps 4 of every 5 frames (4 fps), not the rate read.
    recognizer = ScriptedRecognizer(lambda _payload: _reading())
    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=TimedHand(10.0, 12.0),
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(max_edge=160),
    )
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(150):
        now[0] = index * 0.2
        assert buffer.append(frame)
        if index % read_every == 0:
            pipeline.process_frame(frame, t=now[0], buffer=buffer)
    assert len(recognizer.payloads) == 1
    payload = recognizer.payloads[0]
    # Each kept frame as its monitor frame number from the clip's first frame.
    kept = [round(part["t"] / 0.2) for part in payload["frames"]]
    assert [n for n in range(kept[-1] + 1) if n % 5 != 1 and n not in kept] == []
    # Closing the reach adds the newest frame when sampling skipped it: one at most.
    assert sum(1 for n in kept if n % 5 == 1) <= 1
    # The trail runs to the frame the clip fell due on, or the kept one before it.
    assert payload["frames"][-1]["t"] >= payload["reach"]["exit_s"] + 3.0 - 0.2 - 1e-6


# --- Neighbouring reaches: one movement, one result (PM-588) ---------------------


class TwoPeople:
    """Two people reach into the shelf one after the other, one hand each."""

    def __init__(self, first: range, second: range, fps: int = 10) -> None:
        self._first, self._second, self._fps = first, second, fps

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        index = round(t * self._fps)
        return [
            PoseSample(
                t=t,
                person=person,
                wrist=INSIDE if index in inside else OUTSIDE,
                wrist_visibility=0.95,
            )
            for person, inside in ((2, self._first), (4, self._second))
        ]


def run_neighbours(
    first: range,
    second: range,
    answer: Callable[[int, float], list[dict[str, object]]],
) -> tuple[list[dict[str, object]], ScriptedRecognizer]:
    """Both reaches, each clip read by ``answer(reach index, clip start)``.

    ``answer`` returns the movements that clip shows, timed on the capture clock;
    they are sent back timed from the clip's first frame, and only if the clip
    holds them.
    """
    entries = [first.start / 10, second.start / 10]

    def read(payload: dict[str, Any]) -> dict[str, Any]:
        reach = len(recognizer.payloads) - 1
        t0 = entries[reach] - payload["reach"]["entry_s"]
        last = payload["frames"][-1]["t"]
        movements = []
        for movement in answer(reach, t0):
            seconds = round(float(movement["seconds"]) - t0, 3)  # type: ignore[arg-type]
            if 0 <= seconds <= last:
                movements.append({**movement, "seconds": seconds})
        return _reading(*movements)

    recognizer = ScriptedRecognizer(read)
    now = [0.0]
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=TwoPeople(first, second),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(lead_s=2.0, trail_s=1.0, every_s=0.1, max_edge=160),
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(second.stop + 20):
        now[0] = index / 10
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    assert len(recognizer.payloads) == 2
    return results, recognizer


@pytest.mark.parametrize("gap_s", [0.6, 1.0, 2.0])
@pytest.mark.parametrize("share", [0.0, 0.3, 0.5, 0.7, 1.0])
def test_one_movement_two_neighbouring_clips_show_is_published_once(
    gap_s: float, share: float
) -> None:
    # The first person is in the shelf from 0.2 to 0.5 s, the second from
    # 0.5 + gap_s. One take lies between them; each clip that holds it reports it.
    second_start = 5 + round(gap_s * 10)
    moment = 0.5 + share * gap_s
    results, _ = run_neighbours(
        range(2, 6),
        range(second_start, second_start + 4),
        lambda _reach, _t0: [
            {"seconds": moment, "direction": "removed", "product": _clip_product()}
        ],
    )
    assert [result["contract"] for result in results] == ["semantic-v1"]


def test_each_of_two_neighbours_publishes_its_own_take_of_one_product() -> None:
    # Two takes of the same bottle 0.9 s apart, by two people: both clips show both.
    results, _ = run_neighbours(
        range(2, 6),
        range(10, 14),
        lambda _reach, _t0: [
            {"seconds": moment, "direction": "removed", "product": _clip_product()}
            for moment in (0.4, 1.3)
        ],
    )
    assert [result["observation"]["direction"] for result in results] == ["taken", "taken"]


def test_a_catalog_selection_left_to_a_neighbour_survives_passed_on_publication() -> None:
    selection = {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "c" * 64,
        "status": "matched",
        "inventory_item_id": "12345678-1234-4234-8234-123456789abc",
    }
    # A's trail sees a take nearest B. B's own clip reports no movement, so A
    # publishes its original observation and selection after B has answered.
    results, _ = run_neighbours(
        range(2, 6),
        range(11, 15),
        lambda reach, _t0: (
            [
                {
                    "seconds": 1.2,
                    "direction": "removed",
                    "product": _clip_product(),
                    "catalog_selection": selection,
                }
            ]
            if reach == 0
            else []
        ),
    )
    assert len(results) == 1
    [result] = results
    assert result["contract"] == "semantic-v1"
    assert result["catalog_selection"] == selection
    assert result["observed_label"] == {
        "visible_text": _clip_product()["visible_text"],
        "identity_readable": True,
    }
    assert "catalog_selection" not in result["observation"]
    assert result["observation"]["product"]["name"] == _clip_product()["name"]


@pytest.mark.parametrize(
    "neighbour_saw",
    [
        pytest.param(
            [
                {"seconds": 0.35, "direction": "removed", "product": _clip_product(quantity=1)},
                {"seconds": 0.45, "direction": "removed", "product": _clip_product(quantity=1)},
            ],
            id="split",
        ),
        pytest.param(
            [{"seconds": 0.4, "direction": "uncertain", "product": _clip_product()}],
            id="uncertain",
        ),
        pytest.param(
            [
                {
                    "seconds": 0.4,
                    "direction": "removed",
                    # No strength read: another product to the reducer, a readable one.
                    "product": _clip_product(variant="", visible_text="LEADER Rubbing Alcohol"),
                }
            ],
            id="renamed",
        ),
    ],
)
def test_a_neighbour_reading_one_take_differently_does_not_count_it_again(
    neighbour_saw: list[dict[str, object]],
) -> None:
    # The first person took two bottles at 0.4 s; the second person's clip, 0.7 s
    # later, shows the same take read another way.
    results, _ = run_neighbours(
        range(2, 6),
        range(11, 15),
        lambda reach, _t0: (
            [{"seconds": 0.4, "direction": "removed", "product": _clip_product()}]
            if reach == 0
            else neighbour_saw
        ),
    )
    assert [result["contract"] for result in results] == ["semantic-v1"]
    assert results[0]["observation"]["quantity"] == 2


@pytest.mark.parametrize("failed", [0, 1])
def test_a_reach_whose_clip_cannot_be_read_is_one_question_whatever_its_neighbour_saw(
    failed: int,
) -> None:
    # The take is the first person's, at 0.4 s or, as the first clip times it,
    # 1.2 s; the clip of one of the two people cannot be read.
    def answer(reach: int, _t0: float) -> list[dict[str, object]]:
        if reach == failed:
            raise OSError("cloud unreachable")
        moment = 0.4 if failed == 0 else 1.2
        return [{"seconds": moment, "direction": "removed", "product": _clip_product()}]

    results, _ = run_neighbours(range(2, 6), range(11, 15), answer)
    assert [result["outcome"] for result in results] == ["unidentified_grab"]


class SteadyingNeighbour:
    """Two people at one shelf.

    The first steadies one hand on the shelf's edge from 0.2 s to 4 s and takes
    with the other from 2.5 s to 3 s; the second takes from 0.8 s to 1.2 s.
    """

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        index = round(t * 10)
        return [
            PoseSample(
                t=t,
                person=person,
                wrist=point if start <= index <= stop else OUTSIDE,
                wrist_visibility=0.95,
            )
            for person, point, start, stop in (
                (2, (0.3, 0.5), 2, 40),
                (3, INSIDE, 25, 30),
                (4, INSIDE, 8, 12),
            )
        ]


@pytest.mark.parametrize("second_take_s", [1.0, 0.6])
def test_a_take_is_never_left_to_a_steadying_hand_that_is_never_read(
    second_take_s: float,
) -> None:
    # The second person's take lies inside the steadying hand's reach: a tie at
    # 1.0 s, or nearer that hand at 0.6 s. That hand is set aside once the first
    # person's taking hand is read, so the take must come from the second
    # person's clip, the only clip that shows it.
    entries = [0.8, 2.5]

    def read(payload: dict[str, Any]) -> dict[str, Any]:
        reach = len(recognizer.payloads) - 1
        t0 = entries[reach] - payload["reach"]["entry_s"]
        last = payload["frames"][-1]["t"]
        moments = (
            (
                second_take_s,
                _clip_product(
                    name="Mouthwash",
                    brand="Listerine",
                    variant="",
                    visible_text="Listerine Mouthwash",
                ),
            ),
            (2.75, _clip_product()),
        )
        return _reading(
            *(
                {"seconds": round(moment - t0, 3), "direction": "removed", "product": product}
                for moment, product in moments
                if 0 <= moment - t0 <= last
            )
        )

    recognizer = ScriptedRecognizer(read)
    now = [0.0]
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=SteadyingNeighbour(),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(lead_s=2.0, trail_s=1.0, every_s=0.1, max_edge=160),
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(70):
        now[0] = index / 10
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    assert len(recognizer.payloads) == 2
    assert sorted(result["observation"]["product"]["name"] for result in results) == [
        "Mouthwash",
        "Rubbing Alcohol",
    ]


# --- Neighbouring reaches at the shipped clip settings ------------------------------

SHIPPED_FPS = 5
MOUTHWASH = _clip_product(
    name="Mouthwash", brand="Acme", variant="", visible_text="ACME Mouthwash", quantity=1
)


def run_shipped_neighbours(
    first: range,
    second: range,
    answer: Callable[[int, float], list[dict[str, object]]],
    *,
    frames: int | None = None,
    silent_losses: LossCounters | None = None,
    questions_by_cause: LossCounters | None = None,
) -> tuple[list[dict[str, object]], ScriptedRecognizer, CameraReachPipeline]:
    """``run_neighbours`` with the shipped ``ClipConfig`` (2 s lead, 3 s trail, 4 fps).

    The reaches are frame indices at the monitor's 5 fps; ``frames`` is how many
    frames are read (by default until both clips are due).
    """
    entries = [first.start / SHIPPED_FPS, second.start / SHIPPED_FPS]

    def read(payload: dict[str, Any]) -> dict[str, Any]:
        reach = len(recognizer.payloads) - 1
        t0 = entries[reach] - payload["reach"]["entry_s"]
        last = payload["frames"][-1]["t"]
        movements = []
        for movement in answer(reach, t0):
            seconds = round(float(movement["seconds"]) - t0, 3)  # type: ignore[arg-type]
            if 0 <= seconds <= last:
                movements.append({**movement, "seconds": seconds})
        return _reading(*movements)

    recognizer = ScriptedRecognizer(read)
    now = [0.0]
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=TwoPeople(first, second, fps=SHIPPED_FPS),
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=ClipConfig(),
        silent_losses=silent_losses,
        questions_by_cause=questions_by_cause,
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((120, 160, 3), 127, dtype=np.uint8)
    for index in range(frames if frames is not None else second.stop + 25):
        now[0] = index / SHIPPED_FPS
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    return results, recognizer, pipeline


def cards(results: list[dict[str, object]]) -> list[tuple[str, str | None]]:
    """Each result as (direction, product name), or (outcome, None) for a question."""
    return [
        (result["observation"]["direction"], result["observation"]["product"]["name"])  # type: ignore[index]
        if result.get("contract") == "semantic-v1"
        else (str(result["outcome"]), None)
        for result in results
    ]


@pytest.mark.parametrize("with_other_product", [False, True])
def test_a_put_back_beside_another_products_take_is_published_once(
    with_other_product: bool,
) -> None:
    # The first person (1-2 s) puts a bottle back; the second (3-4 s) may take
    # mouthwash. The two clips time the put-back 0.3 s apart, and the take
    # 0.2 s apart: two reads of one clip in the saved R1/R2 replies differed by
    # up to 0.6 s. The mouthwash is not a second reading of the put-back.
    bottle = _clip_product(quantity=1)

    def answer(reach: int, _t0: float) -> list[dict[str, object]]:
        seen = [{"seconds": (2.3, 2.6)[reach], "direction": "added", "product": bottle}]
        if with_other_product:
            seen.append(
                {"seconds": (2.75, 2.95)[reach], "direction": "removed", "product": MOUTHWASH}
            )
        return seen

    results, recognizer, _ = run_shipped_neighbours(range(5, 11), range(15, 21), answer)
    assert len(recognizer.payloads) == 2
    expected = [("added", "Rubbing Alcohol")]
    if with_other_product:
        expected.append(("taken", "Mouthwash"))
    assert sorted(cards(results)) == expected


@pytest.mark.parametrize(
    ("second", "first_take", "second_take"),
    [
        # Each clip shows both takes and times them 0.3 s apart.
        pytest.param(range(16, 21), (2.0, 1.7), (3.25, 2.95), id="both-clips-see-both"),
        # The second clip times the first take 0.35 s early, beyond its own reach.
        pytest.param(range(17, 23), (2.2, 1.85), (None, 3.1), id="first-take-timed-early"),
    ],
)
def test_two_takes_of_one_product_timed_differently_by_the_two_clips_both_count(
    second: range,
    first_take: tuple[float | None, float | None],
    second_take: tuple[float | None, float | None],
) -> None:
    # The first person (1-2 s) takes a bottle, the second (from 3.2 or 3.4 s)
    # takes another. Each clip times each take as given, (first clip, second
    # clip); None means that clip did not report it.
    bottle = _clip_product(quantity=1)

    def answer(reach: int, _t0: float) -> list[dict[str, object]]:
        moments = (first_take[reach], second_take[reach])
        return [
            {"seconds": moment, "direction": "removed", "product": bottle}
            for moment in moments
            if moment is not None
        ]

    results, recognizer, _ = run_shipped_neighbours(range(5, 11), second, answer)
    assert len(recognizer.payloads) == 2
    assert cards(results) == [("taken", "Rubbing Alcohol"), ("taken", "Rubbing Alcohol")]


def test_a_take_each_clip_shows_alone_and_far_apart_keeps_one_count_and_asks() -> None:
    # The first person (1-2 s) and the second (3.4-4.4 s) each take a bottle,
    # or one take was timed twice: the first clip shows a take at 2.2 s only,
    # the second one at 3.1 s only. Two clips time one movement at most about
    # half a second apart, so the second may be another take. It is never
    # dropped silently: the first count stands and a person is asked.
    questions = LossCounters(QUESTION_CAUSES)
    bottle = _clip_product(quantity=1)
    results, recognizer, _ = run_shipped_neighbours(
        range(5, 11),
        range(17, 23),
        lambda reach, _t0: [
            {"seconds": (2.2, 3.1)[reach], "direction": "removed", "product": bottle}
        ],
        questions_by_cause=questions,
    )
    assert len(recognizer.payloads) == 2
    assert cards(results) == [("taken", "Rubbing Alcohol"), ("unidentified_grab", None)]
    assert losses_counted(questions) == {"movement_unreadable": 1}


def test_a_movement_left_to_a_reach_still_in_the_shelf_is_counted_when_the_camera_resets() -> None:
    # The first person (1-2 s) is read; its clip shows a take at 2.9 s, nearer
    # the second person, who entered at 3 s and is still in the shelf when the
    # stream breaks at 8 s. That take was read and billed: it never makes a card.
    losses = LossCounters(SILENT_LOSS_CAUSES)
    results, recognizer, pipeline = run_shipped_neighbours(
        range(5, 11),
        range(15, 1000),
        lambda _reach, _t0: [
            {"seconds": 2.9, "direction": "removed", "product": _clip_product(quantity=1)}
        ],
        frames=41,
        silent_losses=losses,
    )
    assert len(recognizer.payloads) == 1
    assert results == []
    pipeline.abandon()
    pipeline.abandon()
    assert losses_counted(losses) == {"discarded_on_reset": 1}


def test_low_confidence_palm_windows_accumulate_only_for_their_camera() -> None:
    class LowPalm:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            return [PoseSample(t, 0, INSIDE, 0.5)]

    counters = CameraCounters()
    counters.add(OTHER_COUNTER_CAMERA, "frames", 1)
    now = [0.0]
    pipeline = CameraReachPipeline(
        camera_id=COUNTER_CAMERA,
        room_id="room",
        config_revision="rev",
        monitoring_box=AREA,
        pose_sampler=LowPalm(),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _result: None,
        monotonic=lambda: now[0],
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    for stamp in (0.0, 15.0, 30.0):
        now[0] = stamp
        assert buffer.append(frame)
        assert pipeline.process_frame(frame, t=stamp, buffer=buffer) == 0
    measured = counters.report().payload
    assert measured[COUNTER_CAMERA]["windows_inside_low_palm"] == 2
    assert measured[COUNTER_CAMERA].get("windows_inside_palm", 0) == 0
    assert "windows_inside_low_palm" not in measured[OTHER_COUNTER_CAMERA]


def test_scene_check_observes_every_frame_and_only_confident_palms_prevent_quiet(caplog) -> None:
    quiet_frames = []

    class Scene:
        def observe(self, _frame, _t, *, quiet):
            quiet_frames.append(quiet)
            return SceneStep(
                True, "moved" if len(quiet_frames) >= 2 else "steady", len(quiet_frames) == 2
            )

        def report(self):
            return {"shift_x": 0.5, "shift_y": 0.0}

    class ChangingPalm:
        def sample(self, _frame, t):
            return [PoseSample(t, 0, INSIDE if t < 2 else None, 0.95 if t == 0 else 0.5)]

    counters = CameraCounters()
    pipeline = CameraReachPipeline(
        camera_id=COUNTER_CAMERA,
        room_id="room",
        config_revision="rev",
        monitoring_box=AREA,
        pose_sampler=ChangingPalm(),
        scene_check=Scene(),
        clip_recognizer=ScriptedRecognizer(lambda _payload: _reading()),
        result_sink=lambda _r: None,
        activity=lambda key, count: counters.add(COUNTER_CAMERA, key, count),
    )
    buffer = RollingFrameBuffer()
    frame = np.full((240, 320, 3), 127, dtype=np.uint8)
    with caplog.at_level(logging.INFO):
        for stamp in (0.0, 1.0, 2.0, 3.0):
            pipeline.process_frame(frame, t=stamp, buffer=buffer)
    assert quiet_frames == [False, True, True, True]
    measured = counters.report().payload[COUNTER_CAMERA]
    assert measured["scene_moves"] == 1
    assert measured["scene_checks_moved"] == 3
    assert measured["scene_checks_steady"] == 1
    assert caplog.text.count("camera view moved:") == 1


@pytest.mark.parametrize("taker", [3, 4])
def test_retiring_a_deeper_still_palm_releases_the_real_take(
    taker: int, caplog: pytest.LogCaptureFixture
) -> None:
    class StillAndTaking(RestingAndTaking):
        retired = False

        def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
            samples = super().sample(frame, t)
            return [sample for sample in samples if sample.person != 2 or t < 20]

        def take_static_arms(self) -> set[int]:
            if not self.retired and now[0] >= 20:
                self.retired = True
                return {2}
            return set()

    now = [0.0]
    activity: list[tuple[str, int]] = []
    before: list[float] = []

    def inspect(pipeline: CameraReachPipeline, t: float) -> None:
        now[0] = t + 0.2
        pipeline._activity = lambda key, count: activity.append((key, count))
        if t == 19.8:
            assert 2 in pipeline._clips
            before.extend(sample.t for sample in pipeline._arm_samples if sample.person == taker)
        if t == 20:
            assert 2 not in pipeline._clips
            assert all(key[0] != 2 for key in pipeline._attribution._reaches)
            assert all(key[0] != 2 for key in pipeline._acted)
            assert all(key[0] != 2 for key in pipeline._decided_early)
            partner = [sample for sample in pipeline._samples if sample.person == taker // 2]
            assert [sample.t for sample in partner] == [*before, 20]
            assert all(
                sample.wrist == (SHALLOW if 5 <= sample.t <= 6.2 else OUTSIDE) for sample in partner
            )
            assert losses_counted(pipeline._silent_losses) == {}

    with caplog.at_level("INFO"):
        sent, results, questions = rest_and_take(
            StillAndTaking(rest_until=75, taker=taker, rest_at=INSIDE, take_at=SHALLOW),
            seconds=24,
            each_frame=inspect,
        )
    assert len(sent) == 1
    assert sent[0][0] <= 20.2
    assert len(results) == 1
    assert results[0][0] <= 20.2
    assert losses_counted(questions) == {}
    assert [entry for entry in activity if entry[0] == "static_palms"] == [("static_palms", 1)]
    assert caplog.text.count("camera still palm ignored: camera_id=camera-1") == 1


# --- The shelf-change trigger: read a change no palm reach stands for ---------------


class NoPalm:
    """A far camera: its hand is never found where the area is."""

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        return []


def _shelf_frames() -> list[np.ndarray]:
    rng = np.random.default_rng(3)
    shelf = rng.integers(40, 200, (240, 320, 3), dtype=np.uint8)
    after = shelf.copy()
    after[110:140, 150:180] = 240  # a product gone from the middle of the area
    arm = [
        np.clip(shelf.astype(np.int16) + rng.integers(-90, 90, shelf.shape), 0, 255).astype(
            np.uint8
        )
        for _ in range(12)
    ]
    return [shelf] * 10 + arm + [after] * 50


def run_shelf_change(
    recognizer: ScriptedRecognizer, *, pose: object, shelf_change: bool = True
) -> list[dict[str, object]]:
    from procuremate_agent.inference.pipeline import PipelineConfig
    from procuremate_agent.inference.shelf_change import ShelfChangeConfig

    now = [0.0]
    buffer = RollingFrameBuffer(clock=lambda: now[0])
    results: list[dict[str, object]] = []
    pipeline = CameraReachPipeline(
        camera_id="camera-1",
        room_id="room-1",
        config_revision="monitoring-v1:test",
        monitoring_box=AREA,
        pose_sampler=pose,  # type: ignore[arg-type]
        result_sink=results.append,
        monotonic=lambda: now[0],
        wall_clock=lambda: datetime(2026, 9, 26, 12, 0, tzinfo=UTC),
        request_id_factory=lambda: "request-123",
        pose_model_id="pose-sha256:test",
        clip_recognizer=recognizer,
        clip_config=CLIP_CONFIG,
        config=PipelineConfig(shelf_change=ShelfChangeConfig() if shelf_change else None),
    )
    for index, frame in enumerate(_shelf_frames()):
        now[0] = index / 5
        assert buffer.append(frame)
        pipeline.process_frame(frame, t=now[0], buffer=buffer)
    return results


def _take_in_reach(payload: dict[str, Any]) -> dict[str, Any]:
    return _reading(
        {
            "seconds": payload["reach"]["entry_s"] + 0.2,
            "direction": "removed",
            "product": _clip_product(),
        }
    )


def test_a_shelf_change_with_no_palm_is_read_once() -> None:
    recognizer = ScriptedRecognizer(_take_in_reach)
    results = run_shelf_change(recognizer, pose=NoPalm())
    assert len(recognizer.payloads) == 1
    assert [result.get("contract") for result in results] == ["semantic-v1"]


def test_without_the_setting_a_palmless_change_is_not_read() -> None:
    recognizer = ScriptedRecognizer(_take_in_reach)
    assert run_shelf_change(recognizer, pose=NoPalm(), shelf_change=False) == []
    assert recognizer.payloads == []


def test_a_shelf_change_a_palm_reach_covers_is_left_to_that_reach() -> None:
    class PalmDuringTheArm:
        def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
            inside = 2.0 <= t < 4.4
            return [
                PoseSample(
                    t=t, person=2, wrist=INSIDE if inside else OUTSIDE, wrist_visibility=0.95
                )
            ]

    recognizer = ScriptedRecognizer(_take_in_reach)
    run_shelf_change(recognizer, pose=PalmDuringTheArm())
    # One read: the palm reach's. The shelf change it covers is not read again.
    assert len(recognizer.payloads) == 1
