from __future__ import annotations

import logging
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
)
from procuremate_agent.inference.event_monitor import MonitorTarget
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    TOWARD_LENS_RULE,
    HandSampler,
    PalmDetectorModel,
    PalmDetectorRunError,
)
from procuremate_agent.inference.pose import PoseUnavailableError
from procuremate_agent.inference.recognition_worker import RecognitionFrame, TargetGeneration
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.runtime import RecognitionManager
from procuremate_agent.inference.semantic_worker import SemanticTask
from procuremate_agent.inference.trigger import HANDS, shipped_palm_model_id

HAND = cast(PalmDetectorModel, SimpleNamespace(model_id="hand-v1", detect=lambda *_args: []))
CLIP = SimpleNamespace(recognize=lambda payload: payload)
JPEG = cv2.imencode(".jpg", np.zeros((2, 2, 3), np.uint8))[1].tobytes()
CAMERA = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi")


def _manager(**kwargs: Any) -> RecognitionManager:
    manager = RecognitionManager(hand_loader=lambda: HAND, clip_recognizer=CLIP, **kwargs)
    manager.set_configuration_provider(lambda: True)
    assert manager.refresh_models()
    return manager


def _frame(camera: MonitorTarget = CAMERA, t: float = 1) -> RecognitionFrame:
    return RecognitionFrame(
        TargetGeneration(camera), np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), t
    )


def test_readiness_logs_ready_and_fault_changes_once(caplog: pytest.LogCaptureFixture) -> None:
    manager = RecognitionManager(result_sink=lambda _: None, hand_loader=lambda: HAND)
    with caplog.at_level(logging.INFO, logger="agent.inference.runtime"):
        assert not manager.recognition_ready()  # Initial unknown state is unchanged.
        assert not manager.refresh_models()
        assert not manager.refresh_models()
        manager.set_configuration_provider(lambda: True)
        assert not manager.recognition_ready()  # Same ready=False, a different fault.
        manager._clip_recognizer = CLIP
        assert manager.refresh_models()
        assert manager.recognition_ready()
        manager.set_configuration_provider(lambda: False)
        assert not manager.recognition_ready()
    assert [record.getMessage() for record in caplog.records] == [
        "camera recognition readiness changed: ready=False fault=Cloud recognition is not ready. "
        "Check this computer's connection and ProcureMate camera configuration; "
        "Desktop will retry.",
        "camera recognition readiness changed: ready=False fault=Cloud recognition is unavailable: "
        "clip transport is not configured.",
        "camera recognition readiness changed: ready=True fault=none",
        "camera recognition readiness changed: ready=False fault=Cloud recognition is not ready. "
        "Check this computer's connection and ProcureMate camera configuration; "
        "Desktop will retry.",
    ]
    assert manager.stop(permanent=True)


def test_hand_tracking_continues_while_product_recognition_is_busy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    identifying, release, tracked_next = threading.Event(), threading.Event(), threading.Event()
    seen: list[float] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            self.submit = kwargs["semantic_submit"]
            self.current = kwargs["is_current"]

        def process_frame(self, frame: np.ndarray, **kwargs: Any) -> None:
            seen.append(kwargs["t"])
            if len(seen) > 1:
                tracked_next.set()
                return

            def identify(_task: SemanticTask) -> None:
                identifying.set()
                assert release.wait(2)

            assert self.submit(SemanticTask(len(JPEG), identify, self.current))

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(
        result_sink=lambda _result: None,
    )
    camera = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi", "cat")
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        manager.sync_targets([camera])
        manager.submit_frame(camera, frame, buffer, 1)
        assert identifying.wait(1)
        manager.submit_frame(camera, frame, buffer, 2)
        assert tracked_next.wait(1)
        assert seen == [1, 2]
    finally:
        release.set()
        assert manager.stop(timeout_s=2, permanent=True)


def test_changed_target_discards_inflight_evidence_and_text_and_rebuilds_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    results: list[dict[str, object]] = []
    evidence: list[str] = []
    built: list[str] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            self.options = kwargs
            built.append(kwargs["room_id"])

        def process_frame(self, frame: np.ndarray, **_kwargs: Any) -> None:
            entered.set()
            assert release.wait(2)
            self.options["evidence_recorder"]("event", [(frame, frame)])
            self.options["result_sink"]({"room_id": self.options["room_id"]})
            finished.set()

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(
        result_sink=results.append,
        evidence_recorder=lambda request, _pairs: evidence.append(request) or 1,
    )
    original = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi", "cat")
    other = MonitorTarget("camera", original.monitoring_box, "other", "roi2", "cat2")
    frame, buffer = np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer()
    try:
        manager.sync_targets([original])
        manager.submit_frame(original, frame, buffer, 1)
        assert entered.wait(1)
        manager.sync_targets([other])
        manager.sync_targets([original])
        release.set()
        assert finished.wait(1)
        assert evidence == []
        assert results == []
        finished.clear()
        manager.submit_frame(original, frame, buffer, 2)
        assert finished.wait(1)
        assert built == ["room", "room"]
        assert evidence == ["event"]
        assert results == [{"room_id": "room"}]
    finally:
        release.set()
        assert manager.stop(timeout_s=2, permanent=True)


@pytest.mark.parametrize(
    "change", ["room", "disabled", "provider_error", "link_changed", "stop", "pause", "reset"]
)
def test_queued_results_and_evidence_cannot_survive_target_or_configuration_changes(
    change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    results: list[dict[str, object]] = []
    evidence: list[str] = []
    configuration = "ready"

    def configured() -> bool:
        if configuration == "error":
            raise RuntimeError("configuration unavailable")
        return configuration == "ready"

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            self.options = kwargs

        def process_frame(self, frame: np.ndarray, **_kwargs: Any) -> None:
            def identify(_task: SemanticTask) -> None:
                entered.set()
                assert release.wait(2)
                # Guarded sinks must reject stale work even if a caller misses its own guard.
                self.options["evidence_recorder"]("event", [(frame, frame)])
                self.options["result_sink"]({"room": self.options["room_id"]})
                finished.set()

            self.options["semantic_submit"](
                SemanticTask(len(JPEG), identify, self.options["is_current"])
            )

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(
        result_sink=results.append,
        evidence_recorder=lambda request, _pairs: evidence.append(request) or 1,
    )
    manager.set_configuration_provider(configured)
    try:
        manager.sync_targets([CAMERA])
        manager.submit_frame(CAMERA, np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), 1)
        assert entered.wait(1)
        if change == "room":
            manager.sync_targets([])
            manager.sync_targets([CAMERA])
        elif change == "stop":
            assert not manager.stop(timeout_s=0.01)
        elif change == "pause":
            manager.sync_targets([MonitorTarget("camera", None)])
        elif change == "reset":
            manager.reset_camera("camera")
        else:
            configuration = "error" if change == "provider_error" else "disabled"
            if change != "link_changed":
                assert not manager.refresh_models()
        release.set()
        assert finished.wait(1)
        assert results == []
        assert evidence == []
    finally:
        release.set()
        assert manager.stop(timeout_s=2, permanent=True)


def test_frames_cannot_enable_recognition_before_first_configuration_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reports: list[tuple[bool, str | None]] = []
    processed: list[float] = []

    class Pipeline:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        def process_frame(self, _frame: np.ndarray, **kwargs: Any) -> None:
            processed.append(kwargs["t"])

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = RecognitionManager(
        result_sink=lambda _result: None,
        hand_loader=lambda: HAND,
        clip_recognizer=CLIP,
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    try:
        manager.set_configuration_provider(lambda: True)
        manager._process_frame(_frame())
        assert processed == []
        assert reports == [(False, None)]
        assert manager.refresh_models()
        manager._process_frame(_frame(t=2))
        assert processed == [2]
        assert reports[-1] == (True, None)
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("box", [NormalizedBox(0.1, 0.1, 0.2, 0.2), NormalizedBox(0, 0, 1, 1)])
def test_every_watched_area_uses_bundled_palms_and_the_cloud_reader(
    box: NormalizedBox, monkeypatch: pytest.MonkeyPatch
) -> None:
    built: dict[str, Any] = {}
    processed: dict[str, Any] = {}

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            built.update(kwargs)

        def process_frame(self, _frame: np.ndarray, **kwargs: Any) -> None:
            processed.update(kwargs)

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(result_sink=lambda _payload: None)
    try:
        manager._process_frame(_frame(MonitorTarget("camera", box, "room", "roi")))
        assert isinstance(built["pose_sampler"], HandSampler)
        # Every camera reads its palms through the shipped tiles, named in the policy.
        assert built["pose_model_id"] == f"{shipped_palm_model_id('hand-v1')}#{TOWARD_LENS_RULE}"
        assert "+tiles-" in built["pose_model_id"]
        assert built["config"].reach == HANDS.reach
        assert built["clip_recognizer"] is CLIP
        assert set(processed) == {"t", "buffer"}
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("missing", ["palm detector", "clip transport", "configuration"])
def test_missing_requirement_faults_and_does_not_process_frames(
    missing: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse() -> Any:
        raise PoseUnavailableError("bundled hand model does not match its pinned hash")

    monkeypatch.setattr(
        "procuremate_agent.inference.runtime.CameraReachPipeline",
        lambda **_kwargs: pytest.fail("Unready recognition processed a frame"),
    )
    reports: list[tuple[bool, str | None]] = []
    manager = RecognitionManager(
        result_sink=lambda _payload: None,
        hand_loader=refuse if missing == "palm detector" else lambda: HAND,
        clip_recognizer=None if missing == "clip transport" else CLIP,
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    try:
        manager.set_configuration_provider(lambda: missing != "configuration")
        assert not manager.refresh_models()
        assert not reports[-1][0]
        assert missing in str(reports[-1][1])
        manager._process_frame(_frame())
    finally:
        assert manager.stop(permanent=True)


def test_failed_palms_stay_quarantined_until_an_explicit_retry() -> None:
    clock = [0.0]
    loads = 0
    repaired = False
    reports: list[tuple[bool, str | None]] = []

    def load() -> PalmDetectorModel:
        nonlocal loads
        loads += 1
        if not repaired:
            raise PoseUnavailableError("unloadable bundled model")
        return HAND

    manager = RecognitionManager(
        result_sink=lambda _payload: None,
        hand_loader=load,
        monotonic=lambda: clock[0],
        clip_recognizer=CLIP,
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    try:
        manager.set_configuration_provider(lambda: True)
        assert not manager.refresh_models()
        manager._process_frame(_frame())
        repaired = True
        clock[0] = 100_000
        assert not manager.recognition_ready()
        assert not manager.refresh_models()
        assert loads == 1
        assert manager.refresh_models(retry_failed=True)
        assert loads == 2
        assert manager._hand_fault_kind is None
        assert manager._hand_retry_at is None
        assert manager._hand_backoff_step == 0
        assert reports[-1] == (True, None)
    finally:
        assert manager.stop(permanent=True)


def test_configuration_failure_revokes_readiness_and_recovers_without_reloading_palms() -> None:
    configured = True
    loads = 0
    reports: list[tuple[bool, str | None]] = []

    def configuration() -> bool:
        if not configured:
            raise RuntimeError("configuration unavailable")
        return True

    def load() -> PalmDetectorModel:
        nonlocal loads
        loads += 1
        return HAND

    manager = RecognitionManager(
        result_sink=lambda _payload: None,
        hand_loader=load,
        clip_recognizer=CLIP,
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    try:
        manager.set_configuration_provider(configuration)
        assert manager.refresh_models()
        configured = False
        assert not manager.refresh_models()
        assert not reports[-1][0]
        assert "configuration" in str(reports[-1][1])
        manager._process_frame(_frame())
        assert not reports[-1][0]
        configured = True
        assert manager.refresh_models()
        assert reports[-1] == (True, None)
        assert loads == 1
    finally:
        assert manager.stop(permanent=True)


def test_target_pause_does_not_wait_for_a_palm_model_load() -> None:
    entered, release, synced = threading.Event(), threading.Event(), threading.Event()

    def load() -> PalmDetectorModel:
        entered.set()
        assert release.wait(2)
        return HAND

    manager = RecognitionManager(
        result_sink=lambda _result: None, hand_loader=load, clip_recognizer=CLIP
    )
    manager.set_configuration_provider(lambda: True)
    loader = threading.Thread(target=manager.refresh_models)
    syncer = threading.Thread(target=lambda: (manager.sync_targets([]), synced.set()))
    try:
        manager.sync_targets([CAMERA])
        loader.start()
        assert entered.wait(1)
        syncer.start()
        assert synced.wait(0.5)
    finally:
        release.set()
        loader.join(2)
        syncer.join(2)
        assert manager.stop(permanent=True)


def test_one_loss_counter_serves_both_workers_and_every_camera_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[dict[str, Any]] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs)

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    losses = LossCounters(SILENT_LOSS_CAUSES)
    manager = _manager(result_sink=lambda _result: None, silent_losses=losses)
    try:
        for camera_id in (
            "00000000-0000-4000-8000-000000000001",
            "00000000-0000-4000-8000-000000000002",
        ):
            manager._process_frame(
                _frame(MonitorTarget(camera_id, CAMERA.monitoring_box, "r", "v"))
            )
        for options in built:
            options["silent_losses"].add("empty_reply")
        assert losses.report()["empty_reply"]["total"] == 2
        assert manager._camera_counters.report().payload == {
            "00000000-0000-4000-8000-000000000001": {"frames": 1, "loss_empty_reply": 1},
            "00000000-0000-4000-8000-000000000002": {"frames": 1, "loss_empty_reply": 1},
        }
        assert manager._worker._silent_losses is losses  # noqa: SLF001
        assert manager._semantic_worker._silent_losses is losses  # noqa: SLF001
    finally:
        assert manager.stop(permanent=True)


def test_a_cameras_lens_fallback_outlives_a_rebuilt_pipeline_but_not_a_new_scene(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[dict[str, Any]] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs)

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(result_sink=lambda _result: None)
    neighbour = MonitorTarget("other", CAMERA.monitoring_box, "room", "roi")
    redrawn = MonitorTarget("camera", NormalizedBox(0.2, 0.2, 0.5, 0.5), "room", "roi2")
    moved = MonitorTarget("camera", redrawn.monitoring_box, "kitchen", "roi3")
    try:
        # Each frame carries a new generation, so every one rebuilds its camera's pipeline.
        for t, target in enumerate((CAMERA, CAMERA, neighbour, redrawn, redrawn, moved)):
            manager._process_frame(_frame(target, t=t))
        checks = [options["scene_check"] for options in built]
        assert len(checks) == 6
        assert checks[0] is checks[1] and checks[3] is checks[4]
        assert len({id(checks[i]) for i in (0, 2, 3, 5)}) == 4
        fallbacks = [options["lens_fallback"] for options in built]
        assert len(fallbacks) == 6
        # A stream reset or readiness change rebuilds the pipeline, not what it has seen.
        assert fallbacks[0] is fallbacks[1] and fallbacks[3] is fallbacks[4]
        # Another camera, a redrawn area or another room starts afresh.
        assert len({id(fallbacks[i]) for i in (0, 2, 3, 5)}) == 4
        assert all(
            fallback.config == options["config"].lens_fallback
            for fallback, options in zip(fallbacks, built, strict=True)
        )
    finally:
        assert manager.stop(permanent=True)


def test_a_restarted_helper_resumes_each_cameras_lens_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from procuremate_agent.inference.lens_fallback_store import LensFallbackStore

    built: list[dict[str, Any]] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs)

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    directory = tmp_path / "lens"
    target = MonitorTarget("camera", CAMERA.monitoring_box, "room", "roi")
    before = _manager(
        result_sink=lambda _result: None, lens_fallback_store=LensFallbackStore(directory)
    )
    try:
        before._process_frame(_frame(target, t=1))
        fallback = built[-1]["lens_fallback"]
        window = fallback.config.window
        for index in range(window):
            fallback.decide(True, t=2.0 + index)
        assert fallback.engaged
        assert (directory / "camera.json").exists()
    finally:
        assert before.stop(permanent=True)

    after = _manager(
        result_sink=lambda _result: None, lens_fallback_store=LensFallbackStore(directory)
    )
    try:
        after._process_frame(_frame(target, t=1))
        resumed = built[-1]["lens_fallback"]
        assert resumed is not fallback and resumed.engaged
        # A redrawn area judges another view: the kept answers go.
        redrawn = MonitorTarget("camera", NormalizedBox(0.2, 0.2, 0.5, 0.5), "room", "roi2")
        after._process_frame(_frame(redrawn, t=2))
        assert not built[-1]["lens_fallback"].engaged
        assert not (directory / "camera.json").exists()
        built[-1]["lens_fallback"].decide(True, t=3.0)
        assert (directory / "camera.json").exists()
        # A workspace switch forgets every camera's answers, on disk and in memory.
        after.forget_scene_references()
        assert list(directory.iterdir()) == []
        assert after._lens_fallbacks == {}  # noqa: SLF001
    finally:
        assert after.stop(permanent=True)


def test_one_question_counter_serves_every_camera_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[dict[str, Any]] = []

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs)

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    questions = LossCounters(QUESTION_CAUSES)
    manager = _manager(result_sink=lambda _result: None, questions_by_cause=questions)
    try:
        for camera_id in (
            "00000000-0000-4000-8000-000000000001",
            "00000000-0000-4000-8000-000000000002",
        ):
            manager._process_frame(
                _frame(MonitorTarget(camera_id, CAMERA.monitoring_box, "r", "v"))
            )
        for options in built:
            options["questions_by_cause"].add_together(("read_failed", "read_failed_network"))
        assert questions.report()["read_failed"]["total"] == 2
        assert questions.report()["read_failed_network"]["total"] == 2
        assert manager._camera_counters.report().payload == {
            camera_id: {
                "frames": 1,
                "question_read_failed": 1,
                "question_read_failed_network": 1,
            }
            for camera_id in (
                "00000000-0000-4000-8000-000000000001",
                "00000000-0000-4000-8000-000000000002",
            )
        }
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("drop", ["readiness", "cancelled", "replaced"])
def test_a_dropped_camera_pipeline_is_told_to_count_its_unsent_reaches(
    drop: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    abandoned: list[float] = []
    configured = True

    class Pipeline:
        def __init__(self, **_kwargs: Any) -> None:
            self.first_t: float | None = None

        def process_frame(self, _frame: np.ndarray, **kwargs: Any) -> None:
            self.first_t = kwargs["t"] if self.first_t is None else self.first_t

        def abandon(self) -> None:
            assert self.first_t is not None
            abandoned.append(self.first_t)

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(result_sink=lambda _result: None)
    manager.set_configuration_provider(lambda: configured)
    try:
        first = _frame(t=1)
        manager._process_frame(first)
        assert abandoned == []
        if drop == "readiness":
            configured = False
            assert not manager.refresh_models()
        else:
            if drop == "cancelled":
                first.generation.cancelled.set()
            manager._process_frame(_frame(t=2))  # a new generation for the same camera
        assert abandoned == [1]
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("change", ["pause", "remove", "reset"])
def test_a_paused_removed_or_reset_camera_counts_its_unsent_reaches_at_once(
    change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No frame may follow (it was the only camera) and a palm model load may hold
    # the manager lock: the cancelled pipeline still counts what it will never send.
    abandoned: list[str] = []
    processed = threading.Semaphore(0)

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            self.camera_id = kwargs["camera_id"]

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            processed.release()

        def abandon(self) -> None:
            abandoned.append(self.camera_id)

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(result_sink=lambda _result: None)
    other = MonitorTarget("other", CAMERA.monitoring_box, "r", "v")
    loading, loaded = threading.Event(), threading.Event()

    def load_models() -> None:
        with manager._lock:  # noqa: SLF001 - as a palm model load holds it
            loading.set()
            loaded.wait(5)

    def change_camera() -> None:
        if change == "pause":
            manager.sync_targets([MonitorTarget("camera", None), other])
        elif change == "remove":
            manager.sync_targets([other])
        else:
            manager.reset_camera("camera")

    loader = threading.Thread(target=load_models)
    changer = threading.Thread(target=change_camera)
    try:
        manager.sync_targets([CAMERA, other])
        for camera in (CAMERA, other):
            manager.submit_frame(camera, np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), 1)
            assert processed.acquire(timeout=1)
        loader.start()
        assert loading.wait(1)
        changer.start()
        changer.join(1)
        assert not changer.is_alive()
        assert abandoned == ["camera"]
    finally:
        loaded.set()
        loader.join(2)
        changer.join(2)
        assert manager.stop(timeout_s=2, permanent=True)


def test_diagnostics_include_both_workers_and_suppressed_reaches() -> None:
    manager = _manager(result_sink=lambda _result: None)
    try:
        manager._cameras = {
            camera: SimpleNamespace(
                pipeline=SimpleNamespace(
                    reaches_held_to_lens=held, clips_in_progress=lambda clips=clips: clips
                )
            )
            for camera, held, clips in (("camera", 3, 2), ("other", 1, 1))
        }
        diagnostics = manager.diagnostics()
        assert diagnostics["reaches_held_to_lens"] == 4
        assert diagnostics["pipeline_clips"] == 3
        assert set(diagnostics) == {
            "frames",
            "events",
            "result_latency",
            "reaches_held_to_lens",
            "pipeline_clips",
        }
    finally:
        assert manager.stop(permanent=True)


def _clip_callbacks(
    monkeypatch: pytest.MonkeyPatch, **kwargs: Any
) -> tuple[RecognitionManager, dict[str, Any], TargetGeneration]:
    built: list[dict[str, Any]] = []

    class Pipeline:
        def __init__(self, **options: Any) -> None:
            built.append(options)

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    manager = _manager(result_sink=lambda _result: None, **kwargs)
    manager.sync_targets([CAMERA])
    generation = manager._worker._targets[CAMERA.camera_id]
    manager._process_frame(
        RecognitionFrame(generation, np.zeros((2, 2, 3), np.uint8), RollingFrameBuffer(), 1)
    )
    return manager, built[0], generation


@pytest.mark.parametrize(
    "status,code,duration",
    [
        (402, "ai_credit_exhausted", 600),
        (403, "plan_required", 600),
        (424, "recognizer_refused", 600),
        (503, "rate_limit_unavailable", 60),
    ],
)
def test_clip_refusal_pauses_uploads_until_monotonic_expiry_without_revoking_readiness(
    monkeypatch: pytest.MonkeyPatch, status: int, code: str, duration: int
) -> None:
    clock = SimpleNamespace(now=0.0)
    reports: list[tuple[bool, str | None]] = []
    manager, callbacks, _generation = _clip_callbacks(
        monkeypatch,
        monotonic=lambda: clock.now,
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    try:
        original_pipeline = manager._cameras[CAMERA.camera_id].pipeline
        original_reports = list(reports)
        assert callbacks["read_pause"]() is None
        callbacks["on_refusal"](status, code)
        assert callbacks["read_pause"]() == code
        assert manager.recognition_ready()
        assert reports == original_reports
        assert reports[-1] == (True, None)
        assert manager._cameras[CAMERA.camera_id].pipeline is original_pipeline
        clock.now = duration - 0.01
        assert callbacks["read_pause"]() == code
        clock.now = float(duration)
        assert callbacks["read_pause"]() is None
        assert manager.recognition_ready()
        assert reports[-1] == (True, None)
    finally:
        assert manager.stop(permanent=True)


def test_repeated_refusals_extend_a_pause_without_shortening_a_longer_one(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    clock = SimpleNamespace(now=100.0)
    manager, callbacks, _generation = _clip_callbacks(monkeypatch, monotonic=lambda: clock.now)
    try:
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        clock.now = 110
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        callbacks["on_refusal"](503, "rate_limit_unavailable")
        clock.now = 709
        assert callbacks["read_pause"]() == "ai_credit_exhausted"
        clock.now = 710
        assert callbacks["read_pause"]() is None
        # Repeated failures in one active pause do not flood the log.
        assert sum("uploads paused" in record.message for record in caplog.records) == 1
        callbacks["on_refusal"](403, "plan_required")
        assert callbacks["read_pause"]() == "plan_required"
        assert sum("uploads paused" in record.message for record in caplog.records) == 2
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize(
    "status,code,expected",
    [
        (503, "recognition_not_configured", ["recheck"]),
        (503, "helper_update_required", ["recheck"]),
        (426, None, ["recheck"]),
        (409, "monitoring_config_changed", ["config"]),
        (500, "internal", []),
    ],
)
def test_clip_refusal_requests_only_the_async_action_without_touching_pipelines(
    monkeypatch: pytest.MonkeyPatch, status: int, code: str | None, expected: list[str]
) -> None:
    requested: list[str] = []
    manager, callbacks, _generation = _clip_callbacks(
        monkeypatch,
        recheck_readiness=lambda: requested.append("recheck"),
        request_config_refresh=lambda: requested.append("config"),
    )
    try:
        original = manager._cameras[CAMERA.camera_id].pipeline
        callbacks["on_refusal"](status, code)
        assert requested == expected
        assert callbacks["read_pause"]() is None
        assert manager._cameras[CAMERA.camera_id].pipeline is original
        assert manager.recognition_ready()
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize(
    "status,code",
    [
        (402, "ai_credit_exhausted"),
        (503, "recognition_not_configured"),
        (409, "monitoring_config_changed"),
    ],
)
def test_a_cancelled_generation_cannot_apply_clip_refusal_side_effects(
    monkeypatch: pytest.MonkeyPatch, status: int, code: str
) -> None:
    requested: list[str] = []
    manager, callbacks, generation = _clip_callbacks(
        monkeypatch,
        recheck_readiness=lambda: requested.append("recheck"),
        request_config_refresh=lambda: requested.append("config"),
    )
    try:
        generation.cancelled.set()
        callbacks["on_refusal"](status, code)
        assert requested == []
        assert callbacks["read_pause"]() is None
    finally:
        assert manager.stop(permanent=True)


def test_refusal_callback_does_not_wait_for_the_runtime_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, callbacks, _generation = _clip_callbacks(monkeypatch)
    finished = threading.Event()

    def refuse() -> None:
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        finished.set()

    thread = threading.Thread(target=refuse)
    try:
        with manager._lock:
            thread.start()
            assert finished.wait(1)
        assert callbacks["read_pause"]() == "ai_credit_exhausted"
    finally:
        thread.join(2)
        assert manager.stop(permanent=True)


def test_stop_clears_pause_and_a_late_old_reply_cannot_restore_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requested: list[str] = []
    manager, callbacks, generation = _clip_callbacks(
        monkeypatch, recheck_readiness=lambda: requested.append("recheck")
    )
    try:
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        assert callbacks["read_pause"]() == "ai_credit_exhausted"
        assert manager.stop(timeout_s=1)
        assert generation.cancelled.is_set()
        assert callbacks["read_pause"]() is None
        callbacks["on_refusal"](403, "plan_required")
        callbacks["on_refusal"](503, "recognition_not_configured")
        assert callbacks["read_pause"]() is None
        assert requested == []
    finally:
        assert manager.stop(permanent=True)


def test_stop_clears_pause_after_bounded_retry_when_zero_timeout_cannot_cancel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, callbacks, generation = _clip_callbacks(monkeypatch)
    actual_stop = manager._worker.stop
    timeouts: list[float] = []

    def contested_stop(*, timeout_s: float, permanent: bool = False) -> bool:
        timeouts.append(timeout_s)
        if timeout_s == 0:
            return False
        # The first nonblocking attempt failed to cancel. An old reply may still
        # arrive before the bounded attempt succeeds; its pause must be cleared.
        assert not generation.cancelled.is_set()
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        return actual_stop(timeout_s=timeout_s, permanent=permanent)

    monkeypatch.setattr(manager._worker, "stop", contested_stop)
    try:
        assert manager.stop(timeout_s=1)
        assert timeouts[0] == 0 and timeouts[1] > 0
        assert generation.cancelled.is_set()
        assert callbacks["read_pause"]() is None
        callbacks["on_refusal"](403, "plan_required")
        assert callbacks["read_pause"]() is None
    finally:
        monkeypatch.setattr(manager._worker, "stop", actual_stop)
        assert manager.stop(permanent=True)


def test_stop_serializes_pause_clear_after_an_already_current_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    checked, resume, finished = threading.Event(), threading.Event(), threading.Event()
    manager, callbacks, generation = _clip_callbacks(monkeypatch)
    original_current = manager._configuration_current

    def checked_before_stop() -> bool:
        checked.set()
        assert resume.wait(2)
        return True

    monkeypatch.setattr(manager, "_configuration_current", checked_before_stop)

    def refuse() -> None:
        callbacks["on_refusal"](402, "ai_credit_exhausted")
        finished.set()

    stopped: list[bool] = []
    refusing = threading.Thread(target=refuse)
    stopping = threading.Thread(target=lambda: stopped.append(manager.stop(timeout_s=1)))
    try:
        refusing.start()
        assert checked.wait(1)
        stopping.start()
        assert generation.cancelled.wait(1)
        resume.set()
        assert finished.wait(1)
        refusing.join(2)
        stopping.join(2)
        assert stopped == [True]
        assert callbacks["read_pause"]() is None
    finally:
        resume.set()
        refusing.join(2)
        if stopping.ident is not None:
            stopping.join(2)
        monkeypatch.setattr(manager, "_configuration_current", original_current)
        assert manager.stop(permanent=True)


def test_stop_returns_false_at_deadline_while_a_refusal_holds_the_pause_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release, stop_returned = threading.Event(), threading.Event(), threading.Event()
    manager, callbacks, _generation = _clip_callbacks(monkeypatch)
    original_current = manager._configuration_current

    def blocked_currency_check() -> bool:
        entered.set()
        assert release.wait(3)
        return True

    monkeypatch.setattr(manager, "_configuration_current", blocked_currency_check)
    refusing = threading.Thread(target=lambda: callbacks["on_refusal"](402, "ai_credit_exhausted"))
    stopped: list[bool] = []

    def stop_now() -> None:
        stopped.append(manager.stop(timeout_s=0))
        stop_returned.set()

    stopping = threading.Thread(target=stop_now)
    try:
        refusing.start()
        assert entered.wait(1)
        stopping.start()
        # A busy callback may outlive the budget; shutdown must refuse promptly
        # rather than waiting indefinitely while relink is trying to quiesce.
        assert stop_returned.wait(0.5)
        assert stopped == [False]
        release.set()
        refusing.join(2)
        stopping.join(2)
        assert manager.stop(timeout_s=1)
        assert callbacks["read_pause"]() is None
    finally:
        release.set()
        refusing.join(2)
        if stopping.ident is not None:
            stopping.join(2)
        monkeypatch.setattr(manager, "_configuration_current", original_current)
        assert manager.stop(permanent=True)


COUNTED_CAMERA = MonitorTarget(
    "00000000-0000-4000-8000-000000000001", CAMERA.monitoring_box, "room", "roi"
)


def _counted_manager(
    monkeypatch: pytest.MonkeyPatch, **kwargs: Any
) -> tuple[RecognitionManager, Any, dict[str, dict[str, Any]]]:
    from procuremate_agent.inference.diagnostics import CameraCounters

    built: dict[str, dict[str, Any]] = {}

    class Pipeline:
        def __init__(self, **options: Any) -> None:
            built[options["camera_id"]] = options

        def process_frame(self, _frame: np.ndarray, **_kwargs: Any) -> None:
            pass

        def abandon(self) -> None:
            pass

    monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
    counters = CameraCounters()
    manager = _manager(camera_counters=counters, **kwargs)
    return manager, counters, built


def _counted_frame(manager: RecognitionManager, camera: MonitorTarget, t: float) -> None:
    manager._process_frame(
        RecognitionFrame(
            manager._worker._targets[camera.camera_id],
            np.zeros((2, 2, 3), np.uint8),
            RollingFrameBuffer(),
            t,
        )
    )


def test_camera_frame_rates_and_fractional_seconds_are_independent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    other = MonitorTarget(
        "00000000-0000-4000-8000-000000000002", COUNTED_CAMERA.monitoring_box, "room", "roi"
    )
    try:
        manager.sync_targets([COUNTED_CAMERA, other])
        for t in (0, 0.25, 0.5, 0.75, 1, 2):
            _counted_frame(manager, COUNTED_CAMERA, t)
        for t in (0, 2, 4):
            _counted_frame(manager, other, t)
        assert counters.report().payload == {
            "00000000-0000-4000-8000-000000000001": {
                "frames": 6,
                "monitored_seconds": 2,
                "max_frame_gap_ms_max": 1000,
            },
            "00000000-0000-4000-8000-000000000002": {
                "frames": 3,
                "monitored_seconds": 4,
                "max_frame_gap_ms_max": 2000,
            },
        }
    finally:
        assert manager.stop(permanent=True)


def test_camera_frame_time_ignores_long_backwards_and_nonfinite_gaps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    try:
        manager.sync_targets([COUNTED_CAMERA])
        for t in (0, 0.5, 5.5, 11, 11.5, 11, float("nan"), 12):
            _counted_frame(manager, COUNTED_CAMERA, t)
        assert counters.report().payload == {
            "00000000-0000-4000-8000-000000000001": {
                "frames": 8,
                "monitored_seconds": 6,
                "max_frame_gap_ms_max": 5000,
            }
        }
    finally:
        assert manager.stop(permanent=True)


def test_camera_monitored_time_does_not_bridge_an_unsampled_readiness_outage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    try:
        manager.sync_targets([COUNTED_CAMERA])
        _counted_frame(manager, COUNTED_CAMERA, 0)
        _counted_frame(manager, COUNTED_CAMERA, 0.75)
        manager.set_configuration_provider(lambda: False)
        manager.set_configuration_provider(lambda: True)
        _counted_frame(manager, COUNTED_CAMERA, 1.25)
        assert "monitored_seconds" not in counters.report().payload[COUNTED_CAMERA.camera_id]
        _counted_frame(manager, COUNTED_CAMERA, 1.5)
        assert counters.report().payload[COUNTED_CAMERA.camera_id]["monitored_seconds"] == 1
    finally:
        assert manager.stop(permanent=True)


def test_camera_blind_seconds_do_not_change_process_wide_time_semantics(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    manager, counters, _built = _counted_manager(
        monkeypatch, result_sink=lambda _: None, silent_losses=losses
    )
    other = MonitorTarget(
        "00000000-0000-4000-8000-000000000002", COUNTED_CAMERA.monitoring_box, "room", "roi"
    )
    try:
        manager.sync_targets([COUNTED_CAMERA, other])
        manager.set_configuration_provider(lambda: False)
        for camera, t in (
            (COUNTED_CAMERA, 0),
            (other, 0),
            (other, 0.5),
            (COUNTED_CAMERA, 0.75),
            (other, 1),
            (COUNTED_CAMERA, 1.5),
        ):
            _counted_frame(manager, camera, t)
        assert counters.report().payload == {
            "00000000-0000-4000-8000-000000000001": {
                "loss_frames_not_ready": 3,
                "loss_seconds_not_ready": 1,
            },
            "00000000-0000-4000-8000-000000000002": {
                "loss_frames_not_ready": 3,
                "loss_seconds_not_ready": 1,
            },
        }
        assert losses.report()["frames_not_ready"]["total"] == 6
        # Process-wide elapsed time remains one shared timeline, not the sum
        # of the two new per-camera timelines.
        assert losses.report()["seconds_not_ready"]["total"] == 1
        manager.set_configuration_provider(lambda: True)
        _counted_frame(manager, COUNTED_CAMERA, 2)
        manager.set_configuration_provider(lambda: False)
        _counted_frame(manager, COUNTED_CAMERA, 100)
        _counted_frame(manager, COUNTED_CAMERA, 100.5)
        assert (
            counters.report().payload["00000000-0000-4000-8000-000000000001"][
                "loss_seconds_not_ready"
            ]
            == 2
        )
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("journaled", [True, None, False, "raises"])
def test_camera_results_count_only_successful_journals(
    monkeypatch: pytest.MonkeyPatch, journaled: bool | str | None
) -> None:
    def sink(_payload: dict[str, object]) -> bool | None:
        if journaled == "raises":
            raise RuntimeError("synthetic journal failure")
        return cast(bool | None, journaled)

    manager, counters, built = _counted_manager(monkeypatch, result_sink=sink)
    try:
        manager.sync_targets([COUNTED_CAMERA])
        _counted_frame(manager, COUNTED_CAMERA, 1)
        emit = built["00000000-0000-4000-8000-000000000001"]["result_sink"]
        if journaled == "raises":
            with pytest.raises(RuntimeError):
                emit({})
        else:
            assert emit({}) is journaled
        expected = int(journaled is True or journaled is None)
        assert (
            counters.report().payload["00000000-0000-4000-8000-000000000001"].get("results", 0)
            == expected
        )
        manager.sync_targets([])
        assert emit({}) is False
        assert (
            counters.report().payload["00000000-0000-4000-8000-000000000001"].get("results", 0)
            == expected
        )
    finally:
        assert manager.stop(permanent=True)


def test_pipeline_activity_is_bound_to_its_camera_without_process_loss_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    losses = LossCounters(SILENT_LOSS_CAUSES)
    manager, counters, built = _counted_manager(
        monkeypatch, result_sink=lambda _: None, silent_losses=losses
    )
    other = MonitorTarget(
        "00000000-0000-4000-8000-000000000002", COUNTED_CAMERA.monitoring_box, "room", "roi"
    )
    try:
        manager.sync_targets([COUNTED_CAMERA, other])
        _counted_frame(manager, COUNTED_CAMERA, 1)
        _counted_frame(manager, other, 1)
        built["00000000-0000-4000-8000-000000000001"]["activity"]("reads", 2)
        assert counters.report().payload == {
            "00000000-0000-4000-8000-000000000001": {"frames": 1, "reads": 2},
            "00000000-0000-4000-8000-000000000002": {"frames": 1},
        }
        assert all(value["total"] == 0 for value in losses.report().values())
        assert manager._worker._camera_counters is counters
    finally:
        assert manager.stop(permanent=True)


@pytest.mark.parametrize("boundary", ["remove", "reset", "stop"])
def test_camera_timing_does_not_bridge_removed_reset_or_relinked_targets(
    monkeypatch: pytest.MonkeyPatch, boundary: str
) -> None:
    manager, counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    try:
        manager.sync_targets([COUNTED_CAMERA])
        _counted_frame(manager, COUNTED_CAMERA, 0)
        _counted_frame(manager, COUNTED_CAMERA, 0.75)
        if boundary == "remove":
            manager.sync_targets([])
        elif boundary == "reset":
            manager.reset_camera(COUNTED_CAMERA.camera_id)
        else:
            assert manager.stop()
        manager.sync_targets([COUNTED_CAMERA])
        _counted_frame(manager, COUNTED_CAMERA, 1)
        _counted_frame(manager, COUNTED_CAMERA, 1.5)
        report = counters.report().payload["00000000-0000-4000-8000-000000000001"]
        assert report["frames"] == 4
        assert "monitored_seconds" not in report
        assert report["max_frame_gap_ms_max"] == 750
    finally:
        assert manager.stop(permanent=True)


def test_camera_timing_is_bounded_and_removed_targets_release_their_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager, _counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    try:
        for index in range(201):
            camera = MonitorTarget(
                f"00000000-0000-4000-8000-{index + 1:012d}", CAMERA.monitoring_box, "room", "roi"
            )
            # Exercise the defensive bound even before a configuration refresh
            # prunes IDs that have stopped reporting.
            manager._process_frame(_frame(camera, t=0))
        assert len(manager._camera_times) == 200
        manager.sync_targets([COUNTED_CAMERA])
        assert set(manager._camera_times) <= {COUNTED_CAMERA.camera_id}
        manager.sync_targets([])
        assert manager._camera_times == {}
        manager.sync_targets([COUNTED_CAMERA])
        _counted_frame(manager, COUNTED_CAMERA, 1)
        assert manager._camera_times
        assert manager.stop()
        assert manager._camera_times == {}
    finally:
        assert manager.stop(permanent=True)


def test_a_late_valid_clip_reply_cannot_repopulate_cleared_camera_activity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from procuremate_agent.inference.pipeline import CameraReachPipeline

    entered, release = threading.Event(), threading.Event()
    losses = LossCounters(SILENT_LOSS_CAUSES)
    manager, counters, built = _counted_manager(
        monkeypatch, result_sink=lambda _: None, silent_losses=losses
    )
    manager.sync_targets([COUNTED_CAMERA])
    _counted_frame(manager, COUNTED_CAMERA, 1)

    def read(_payload: dict[str, Any]) -> dict[str, Any]:
        entered.set()
        assert release.wait(2)
        return {
            "movements": [],
            "model_id": "sha256:" + "1" * 64,
            "policy_id": "sha256:" + "2" * 64,
        }

    options = built[COUNTED_CAMERA.camera_id]
    pipeline = CameraReachPipeline(
        **{**options, "clip_recognizer": SimpleNamespace(recognize=read)}
    )
    # The regression starts after a synthetic cut, with no camera or provider IO.
    pending = SimpleNamespace(
        clip=SimpleNamespace(parts=[{}, {}], start_t=0, evidence_frames=None),
        captured_at="2026-10-19T12:00:00Z",
        entry_t=0,
        exit_t=1,
    )
    monkeypatch.setattr(pipeline, "_cut_clip", lambda _pending: 0)
    work = SemanticTask(1, lambda _: None, options["is_current"])
    reading = threading.Thread(target=lambda: pipeline._read_clip(work, pending))
    try:
        reading.start()
        assert entered.wait(1)
        assert manager.stop(timeout_s=0)
        counters.clear()
        release.set()
        reading.join(2)
        assert not reading.is_alive()
        assert counters.report().payload == {}
        # Existing process-level cancellation accounting still happens.
        assert losses.report()["discarded_on_reset"]["total"] == 1
    finally:
        release.set()
        reading.join(2)
        assert manager.stop(permanent=True)


def test_a_journal_finishing_after_clear_cannot_repopulate_camera_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release = threading.Event(), threading.Event()

    def journal(_payload: dict[str, object]) -> bool:
        entered.set()
        assert release.wait(2)
        return True

    manager, counters, built = _counted_manager(monkeypatch, result_sink=journal)
    manager.sync_targets([COUNTED_CAMERA])
    _counted_frame(manager, COUNTED_CAMERA, 1)
    writer = threading.Thread(target=lambda: built[COUNTED_CAMERA.camera_id]["result_sink"]({}))
    try:
        writer.start()
        assert entered.wait(1)
        counters.clear()
        release.set()
        writer.join(2)
        assert not writer.is_alive()
        assert counters.report().payload == {}
    finally:
        release.set()
        writer.join(2)
        assert manager.stop(permanent=True)


def test_frame_activity_binds_before_a_blocking_configuration_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release = threading.Event(), threading.Event()
    manager, counters, _built = _counted_manager(monkeypatch, result_sink=lambda _: None)
    manager.sync_targets([COUNTED_CAMERA])

    def configured() -> bool:
        entered.set()
        assert release.wait(2)
        return True

    monkeypatch.setattr(manager, "_configuration_current", configured)
    frame = threading.Thread(target=lambda: _counted_frame(manager, COUNTED_CAMERA, 1))
    try:
        frame.start()
        assert entered.wait(1)
        counters.clear()
        release.set()
        frame.join(2)
        assert not frame.is_alive()
        assert counters.report().payload == {}
    finally:
        release.set()
        frame.join(2)
        assert manager.stop(permanent=True)


def test_scene_move_reaches_camera_counters_across_pipeline_rebuilds(monkeypatch) -> None:
    from procuremate_agent.inference.scene_check import SceneCheck, SceneCheckConfig

    config = SceneCheckConfig(learn_samples=1, check_every_s=1, moved_checks=2)
    monkeypatch.setattr(
        "procuremate_agent.inference.runtime.SceneCheck",
        lambda area, **kwargs: SceneCheck(area, config, **kwargs),
    )
    target = MonitorTarget(
        "11111111-1111-4111-8111-111111111111",
        NormalizedBox(0.38, 0.48, 0.23, 0.32),
        "room",
        "roi",
    )
    blocks = np.random.default_rng(42).integers(20, 230, (36, 64, 3), dtype=np.uint8)
    original = cv2.resize(blocks, (1280, 720), interpolation=cv2.INTER_NEAREST)
    shifted = np.roll(original, 150, axis=1)
    manager = _manager(result_sink=lambda _result: None)
    try:
        for stamp, frame in enumerate((original, shifted, shifted, shifted)):
            manager._process_frame(
                RecognitionFrame(
                    TargetGeneration(target), frame, RollingFrameBuffer(), float(stamp)
                )
            )
        measured = manager._camera_counters.report().payload[target.camera_id]
        assert measured["scene_moves"] == 1
        assert measured["scene_checks_moved"] == 2
        assert measured["scene_checks_steady"] == 1
    finally:
        assert manager.stop(permanent=True)


class _FailingPalm:
    model_id = "test-palm"

    def __init__(self):
        self.mode = "model"
        self.probes = 0

    def detect(self, frame, region=None):
        if frame.shape == (256, 256, 3):
            self.probes += 1
        if self.mode == "model":
            raise PalmDetectorRunError("private model failure")
        if self.mode == "frame":
            raise PoseUnavailableError("private bad frame")
        if self.mode == "other":
            raise RuntimeError("other failure")
        return []


@pytest.fixture
def faulty_palm():
    detector = _FailingPalm()
    clock = [0.0]
    loads, reports = [], []

    def load():
        loads.append(True)
        return detector

    manager = RecognitionManager(
        result_sink=lambda _result: None,
        hand_loader=load,
        clip_recognizer=CLIP,
        monotonic=lambda: clock[0],
        readiness_sink=lambda ready, fault: reports.append((ready, fault)),
    )
    manager.set_configuration_provider(lambda: True)
    assert manager.refresh_models()
    target = MonitorTarget(
        "11111111-1111-4111-8111-111111111111", CAMERA.monitoring_box, "room", "roi"
    )
    try:
        yield manager, detector, clock, loads, reports, target
    finally:
        assert manager.stop(permanent=True)


def test_runtime_detector_failure_quarantines_after_25_and_counts_once(faulty_palm, caplog):
    manager, _detector, _clock, _loads, reports, target = faulty_palm
    for index in range(24):
        manager._process_frame(_frame(target, t=float(index)))
    assert manager.recognition_ready()
    manager._process_frame(_frame(target, t=24.0))
    assert not manager.recognition_ready()
    assert reports[-1] == (
        False,
        "Cloud recognition is paused: the bundled palm detector stopped working on this computer. "
        "Desktop retries automatically; restart Desktop if this continues.",
    )
    assert manager._silent_losses.report()["frames_trigger_failed"]["total"] == 25
    counted = manager._camera_counters.report().payload[target.camera_id]
    assert counted["loss_frames_trigger_failed"] == counted["frames_failed"] == 25
    assert caplog.text.count("palm detector failed on a frame:") == 1
    assert "private model failure" not in caplog.text


def test_bad_frames_never_quarantine_shared_detector(faulty_palm):
    manager, detector, _clock, _loads, _reports, target = faulty_palm
    detector.mode = "frame"
    for index in range(1000):
        manager._process_frame(_frame(target, t=float(index)))
    assert manager.recognition_ready()
    assert manager._silent_losses.report()["frames_trigger_failed"]["total"] == 1000
    counted = manager._camera_counters.report().payload[target.camera_id]
    assert counted["loss_frames_trigger_failed"] == counted["frames_failed"] == 1000


def test_success_breaks_consecutive_detector_failures(faulty_palm):
    manager, detector, _clock, _loads, _reports, target = faulty_palm
    for index in range(24):
        manager._process_frame(_frame(target, t=float(index)))
    detector.mode = "ok"
    manager._process_frame(_frame(target, t=24.0))
    detector.mode = "model"
    for index in range(25, 49):
        manager._process_frame(_frame(target, t=float(index)))
    assert manager.recognition_ready()


def test_detector_retries_probe_without_readiness_flapping_and_resets_backoff(faulty_palm):
    manager, detector, clock, loads, reports, target = faulty_palm
    for index in range(25):
        manager._process_frame(_frame(target, t=float(index)))
    assert manager._hand_retry_at == 300
    transitions = len(reports)
    clock[0] = 299
    assert not manager.recognition_ready()
    assert len(loads) == 1
    for moment, next_retry in ((300, 1200), (1200, 4800)):
        clock[0] = moment
        assert not manager.recognition_ready()
        assert manager._hand_retry_at == next_retry
        assert len(reports) == transitions
    detector.mode = "ok"
    clock[0] = 4800
    assert manager.recognition_ready()
    assert reports[-1] == (True, None)
    assert len(loads) == 4 and detector.probes == 3
    manager._process_frame(_frame(target, t=4800))
    clock[0] = 5400
    manager._process_frame(_frame(target, t=5400))
    detector.mode = "model"
    for index in range(25):
        manager._process_frame(_frame(target, t=5401 + index))
    assert manager._hand_retry_at == 5700


def test_unrelated_runtime_errors_still_reach_worker(faulty_palm):
    manager, detector, _clock, _loads, _reports, target = faulty_palm
    detector.mode = "other"
    with pytest.raises(RuntimeError, match="other failure"):
        manager._process_frame(_frame(target))


def test_detector_warning_throttle_expires_per_camera(faulty_palm, caplog):
    manager, detector, clock, _loads, _reports, target = faulty_palm
    detector.mode = "frame"
    other = MonitorTarget(
        "22222222-2222-4222-8222-222222222222", target.monitoring_box, "room", "roi"
    )
    manager._process_frame(_frame(target))
    manager._process_frame(_frame(other))
    clock[0] = 59.9
    manager._process_frame(_frame(target))
    assert caplog.text.count("palm detector failed on a frame:") == 2
    clock[0] = 60
    manager._process_frame(_frame(target))
    assert caplog.text.count("palm detector failed on a frame:") == 3


SCENE_TARGET = MonitorTarget(
    "11111111-1111-4111-8111-111111111111",
    NormalizedBox(0.38, 0.48, 0.23, 0.32),
    "room",
    "roi",
)


def _scene_frames() -> tuple[np.ndarray, np.ndarray]:
    blocks = np.random.default_rng(42).integers(20, 230, (36, 64, 3), dtype=np.uint8)
    original = cv2.resize(blocks, (1280, 720), interpolation=cv2.INTER_NEAREST)
    return original, np.roll(original, 150, axis=1)


def _watch(manager: RecognitionManager, target: MonitorTarget, frame: np.ndarray, t: float) -> None:
    manager._process_frame(
        RecognitionFrame(TargetGeneration(target), frame, RollingFrameBuffer(), t)
    )


def test_a_restarted_helper_reports_a_view_moved_while_it_was_off(tmp_path: Path) -> None:
    from procuremate_agent.inference.scene_check import SceneReferenceStore

    original, shifted = _scene_frames()
    kept = tmp_path / "scene" / f"{SCENE_TARGET.camera_id}.npz"
    before = _manager(
        result_sink=lambda _result: None, scene_store=SceneReferenceStore(kept.parent)
    )
    try:
        for index in range(15):
            _watch(before, SCENE_TARGET, original, index * 4.0)
        assert kept.exists()
    finally:
        assert before.stop(permanent=True)
    after = _manager(result_sink=lambda _result: None, scene_store=SceneReferenceStore(kept.parent))
    try:
        for index in range(10):
            _watch(after, SCENE_TARGET, shifted, 1_000.0 + index * 60)
        measured = after._camera_counters.report().payload[SCENE_TARGET.camera_id]
        # Checked from the first frame: nothing was learned again from the moved view.
        assert measured["scene_checks_steady"] == 9
        assert measured["scene_checks_moved"] == 1
        assert measured["scene_moves"] == 1
    finally:
        assert after.stop(permanent=True)


def test_a_new_room_or_area_deletes_the_kept_outline(tmp_path: Path) -> None:
    from procuremate_agent.inference.scene_check import SceneReferenceStore

    original, _shifted = _scene_frames()
    kept = tmp_path / "scene" / f"{SCENE_TARGET.camera_id}.npz"
    manager = _manager(
        result_sink=lambda _result: None, scene_store=SceneReferenceStore(kept.parent)
    )
    redrawn = MonitorTarget(
        SCENE_TARGET.camera_id, NormalizedBox(0.1, 0.1, 0.5, 0.5), "room", "roi2"
    )
    try:
        for index in range(15):
            _watch(manager, SCENE_TARGET, original, index * 4.0)
        assert kept.exists()
        _watch(manager, redrawn, original, 100.0)
        assert not kept.exists()
    finally:
        assert manager.stop(permanent=True)


def test_forgetting_scene_references_deletes_every_kept_outline(tmp_path: Path) -> None:
    from procuremate_agent.inference.scene_check import SceneReferenceStore

    original, _shifted = _scene_frames()
    directory = tmp_path / "scene"
    manager = _manager(result_sink=lambda _result: None, scene_store=SceneReferenceStore(directory))
    try:
        for index in range(15):
            _watch(manager, SCENE_TARGET, original, index * 4.0)
        assert list(directory.iterdir())
        manager.keep_scene_references([SCENE_TARGET.camera_id])
        assert list(directory.iterdir())
        manager.forget_scene_references()
        assert list(directory.iterdir()) == []
        assert manager._scene_checks == {}
    finally:
        assert manager.stop(permanent=True)
