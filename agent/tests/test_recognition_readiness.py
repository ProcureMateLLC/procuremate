"""Cloud readiness and the frame worker together: a network blip must not blind the cameras.

Regression for the 2026-10 audit (helper-4): one timed-out hourly re-check used
to revoke readiness, so every reach at every camera made no card and nothing
counted it for up to 15 minutes after the network came back.
"""

from __future__ import annotations

import logging
import threading
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest

from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
)
from procuremate_agent.inference.event_monitor import MonitorTarget
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import PalmDetectorModel
from procuremate_agent.inference.recognition_worker import RecognitionFrame, TargetGeneration
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.runtime import RecognitionManager
from procuremate_agent.models.sync import ModelSyncManager

HAND = cast(PalmDetectorModel, SimpleNamespace(model_id="hand", detect=lambda *_a: []))
CAMERA = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi")


def manifest() -> dict[str, Any]:
    return {
        "ok": True,
        "data": {
            "schema_version": 5,
            "recognition": {"mode": "cloud"},
            "required_roles": [],
            "artifacts": [],
            "unavailable_roles": [],
        },
    }


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class Harness:
    """The real readiness check and the real frame worker, with a scripted cloud."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.reply: Exception | tuple[int, dict[str, Any]] = (200, manifest())
        self.clock = Clock()
        self.processed: list[float] = []
        self.losses = LossCounters(SILENT_LOSS_CAUSES)
        self.questions = LossCounters(QUESTION_CAUSES)
        processed = self.processed

        class Pipeline:
            def __init__(self, **_kwargs: Any) -> None:
                pass

            def process_frame(self, _frame: np.ndarray, *, t: float, buffer: object) -> None:
                processed.append(t)

            def abandon(self) -> None:
                pass

        monkeypatch.setattr("procuremate_agent.inference.runtime.CameraReachPipeline", Pipeline)
        self.manager = RecognitionManager(
            result_sink=lambda _result: None,
            hand_loader=lambda: HAND,
            clip_recognizer=SimpleNamespace(recognize=lambda payload: payload),
            silent_losses=self.losses,
            questions_by_cause=self.questions,
        )
        self.sync = ModelSyncManager(
            cloud_url="https://cloud.test",
            token_provider=lambda: "link",
            stop_event=threading.Event(),
            json_reader=self._read,
            monotonic=self.clock,
            on_configuration_changed=lambda ready: self.manager.refresh_models(retry_failed=ready),
        )
        self.manager.set_configuration_provider(self.sync.cloud_recognition_ready)
        self.generation = TargetGeneration(CAMERA)
        self.buffer = RollingFrameBuffer()

    def _read(self, *_args: object) -> tuple[int, dict[str, Any]]:
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply

    def frame(self, t: float) -> None:
        self.manager._process_frame(
            RecognitionFrame(self.generation, np.zeros((2, 2, 3), np.uint8), self.buffer, t)
        )

    def counted(self) -> dict[str, int]:
        return {cause: n["total"] for cause, n in self.losses.report().items() if n["total"]}

    def asked(self) -> dict[str, int]:
        return {cause: n["total"] for cause, n in self.questions.report().items() if n["total"]}


@pytest.fixture
def harness(monkeypatch: pytest.MonkeyPatch) -> Any:
    built = Harness(monkeypatch)
    try:
        yield built
    finally:
        built.manager.stop(permanent=True)


def test_one_transient_recheck_failure_keeps_every_camera_reading(harness: Harness) -> None:
    assert harness.sync.sync_once()
    harness.frame(1.0)
    harness.clock.now = 3600.0
    harness.reply = OSError("timed out")
    assert harness.sync.sync_once()  # the hourly re-check times out once
    for t in (2.0, 3.0, 4.0):  # a whole reach happens now
        harness.frame(t)
    assert harness.processed == [1.0, 2.0, 3.0, 4.0]
    assert harness.counted() == {}
    assert harness.manager.recognition_ready()
    # And it is re-checked on the failure backoff, not an hour from now.
    assert harness.sync._next_check_at == harness.clock.now + 60


def test_readiness_and_refusal_logs_follow_authoritative_changes_not_repeated_polls(
    harness: Harness, caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level(logging.INFO):
        assert harness.sync.sync_once()
        assert harness.sync.sync_once()
        harness.reply = OSError("private-network-message")
        assert harness.sync.sync_once()
        assert harness.manager.recognition_ready()
        harness.reply = (503, {"error": {"code": "recognition_not_configured"}})
        assert harness.sync.request_check_now(force=True)
        assert harness.sync._recheck is not None
        harness.sync._recheck.join(2)
        assert not harness.sync._recheck.is_alive()
        assert not harness.sync.sync_once()
        assert not harness.manager.recognition_ready()
        harness.reply = (200, manifest())
        assert harness.sync.sync_once()
        assert harness.sync.sync_once()
    messages = [record.getMessage() for record in caplog.records]
    assert messages == [
        "camera recognition readiness changed: ready=True fault=none",
        "cloud recognition check failed: OSError",
        "cloud recognition configuration refused: status=503 code=recognition_not_configured",
        "camera recognition readiness changed: ready=False fault=Cloud recognition is not ready. "
        "Check this computer's connection and ProcureMate camera configuration; "
        "Desktop will retry.",
        "camera recognition readiness changed: ready=True fault=none",
    ]
    assert harness.manager.recognition_ready()
    assert harness.counted() == harness.asked() == {}


def test_frames_and_time_skipped_while_not_ready_are_counted(harness: Harness) -> None:
    harness.reply = (503, {"error": {"code": "recognition_not_configured"}})
    assert not harness.sync.sync_once()
    # One camera at 4 frames a second for three seconds, then a long silence.
    for index in range(13):
        harness.frame(10.0 + index / 4)
    harness.frame(100.0)  # no camera was watching in between: not blind time
    harness.frame(100.5)
    assert harness.processed == []
    assert harness.counted() == {"frames_not_ready": 15, "seconds_not_ready": 3}
    assert harness.asked() == {}
    assert not harness.manager.recognition_ready()
    # A second camera's frames interleave; the shared time is counted once.
    for t in (101.0, 100.75, 101.25, 101.5):
        harness.frame(t)
    assert harness.counted() == {"frames_not_ready": 19, "seconds_not_ready": 4}
    # Readiness returns: frames are read again and the blind spell closes.
    harness.reply = (200, manifest())
    assert harness.sync.sync_once()
    harness.frame(102.0)
    harness.frame(200.0)
    assert harness.processed == [102.0, 200.0]
    assert harness.counted() == {"frames_not_ready": 19, "seconds_not_ready": 4}


def test_readiness_lapses_after_its_validity_and_the_blind_time_is_counted(
    harness: Harness,
) -> None:
    assert harness.sync.sync_once()
    harness.reply = OSError("timed out")
    harness.clock.now = 3600.0
    assert harness.sync.sync_once()
    harness.frame(1.0)
    assert harness.processed == [1.0]
    harness.clock.now = 7200.0  # nothing re-confirmed the link for two intervals
    for index in range(9):
        harness.frame(2.0 + index / 4)
    assert harness.processed == [1.0]
    assert harness.counted() == {"frames_not_ready": 9, "seconds_not_ready": 2}
    assert not harness.manager.recognition_ready()


def test_a_frame_from_a_cancelled_camera_is_not_counted_as_blind(harness: Harness) -> None:
    harness.generation.cancelled.set()
    harness.frame(1.0)
    harness.frame(2.0)
    assert harness.counted() == {}


def test_forced_authoritative_recheck_revokes_frame_readiness(harness: Harness) -> None:
    assert harness.sync.sync_once()
    harness.frame(1.0)
    assert harness.processed == [1.0]
    harness.reply = (503, {"error": {"code": "recognition_not_configured"}})

    assert harness.sync.request_check_now(force=True)
    assert harness.sync._recheck is not None
    harness.sync._recheck.join(2)
    assert not harness.sync._recheck.is_alive()
    assert not harness.sync.cloud_recognition_ready()
    assert not harness.manager.recognition_ready()
    assert harness.sync.snapshot() == {
        "status": "waiting_cloud",
        "message": (
            "Cloud camera recognition is not configured. Contact ProcureMate support; "
            "Desktop will retry automatically."
        ),
    }
    harness.frame(2.0)
    assert harness.processed == [1.0]
    assert harness.counted() == {"frames_not_ready": 1}
    assert harness.asked() == {}
