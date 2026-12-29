"""Process-wide palm detector and bounded cloud-recognition workers."""

from __future__ import annotations

import math
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass

import numpy as np

from procuremate_agent.inference.clip_refusals import classify_recognize_refusal
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    CameraCounters,
    LossCounters,
    ResultLatencies,
)
from procuremate_agent.inference.event_monitor import MonitorTarget
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    TOWARD_LENS_RULE,
    HandSampler,
    PalmDetectorModel,
    PalmDetectorRunError,
    load_bundled_hand_model,
)
from procuremate_agent.inference.lens_fallback import LensFallback
from procuremate_agent.inference.lens_fallback_store import (
    LensFallbackState,
    LensFallbackStore,
    PersistentLensFallback,
)
from procuremate_agent.inference.pipeline import (
    CameraReachPipeline,
    ClipRecognizer,
    EvidencePairs,
    EvidenceRecorder,
    PipelineConfig,
    ResultSink,
)
from procuremate_agent.inference.pose import PoseUnavailableError
from procuremate_agent.inference.recognition_worker import (
    RecognitionFrame,
    RecognitionWorker,
    TargetGeneration,
)
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.scene_check import (
    SceneCheck,
    SceneReference,
    SceneReferenceStore,
)
from procuremate_agent.inference.semantic_worker import SemanticWorker
from procuremate_agent.inference.trigger import HANDS, hand_search_region, shipped_palms
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.runtime")
ReadinessSink = Callable[[bool, str | None], None]
# Watched frames arrive several times a second. While recognition is not ready,
# the time between two of them counts as blind time when it is at most this
# long; a longer silence means no camera was watching, which readiness did not cost.
_MAX_BLIND_STEP_S = 2.0
_MAX_CAMERA_TIMELINES = 200


@dataclass
class _CameraState:
    generation: TargetGeneration
    pipeline: CameraReachPipeline


@dataclass
class _CameraFrameTime:
    generation: TargetGeneration
    ready_last: float | None = None
    ready_fraction: float = 0.0
    blind_last: float | None = None
    blind_fraction: float = 0.0


#: The room and watched area a camera's toward-lens fallback has been watching.
_Scene = tuple[str | None, NormalizedBox | None]


class RecognitionManager:
    """Share the bundled detector while isolating reach state per camera."""

    def __init__(
        self,
        *,
        result_sink: ResultSink,
        evidence_recorder: EvidenceRecorder | None = None,
        hand_loader: Callable[[], PalmDetectorModel] = load_bundled_hand_model,
        readiness_sink: ReadinessSink | None = None,
        clip_recognizer: ClipRecognizer | None = None,
        silent_losses: LossCounters | None = None,
        questions_by_cause: LossCounters | None = None,
        camera_counters: CameraCounters | None = None,
        recheck_readiness: Callable[[], object] | None = None,
        request_config_refresh: Callable[[], object] | None = None,
        scene_store: SceneReferenceStore | None = None,
        lens_fallback_store: LensFallbackStore | None = None,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._result_sink = result_sink
        self._scene_store = scene_store
        self._lens_fallback_store = lens_fallback_store
        # One process-lifetime count for every camera and both workers: a camera's
        # pipeline is rebuilt on any change, so its own counts would not be totals.
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        # Why each question was asked, kept across pipeline rebuilds the same way.
        self._questions_by_cause = (
            questions_by_cause if questions_by_cause is not None else LossCounters(QUESTION_CAUSES)
        )
        self._camera_counters = camera_counters if camera_counters is not None else CameraCounters()
        # Separate from the model lock: removing a target must still cancel at once
        # while a native model call is blocked. Timing never crosses generations.
        self._camera_times_lock = threading.Lock()
        self._camera_times: dict[str, _CameraFrameTime] = {}
        self._evidence_recorder = evidence_recorder
        self._hand_loader = hand_loader
        self._hand_model: PalmDetectorModel | None = None
        self._hand_model_failed = False
        self._hand_fault_kind: str | None = None
        self._hand_retry_at: float | None = None
        self._hand_backoff_step = 0
        self._hand_failures = 0
        self._hand_success_since: float | None = None
        self._hand_warnings: dict[str, float] = {}
        self._clip_recognizer = clip_recognizer
        self._configuration_provider: Callable[[], bool] = lambda: False
        self._models_checked = False
        self._readiness_sink = readiness_sink or (lambda _ready, _fault: None)
        self._readiness: tuple[bool, str | None] = (False, None)
        self._lock = threading.RLock()
        # The clip worker only pauses uploads and requests asynchronous checks.
        # It must not wait on the frame/model lock or revoke capture readiness.
        self._read_pause_lock = threading.Lock()
        self._read_pause: tuple[float, str] | None = None
        self._monotonic = monotonic
        self._recheck_readiness = recheck_readiness
        self._request_config_refresh = request_config_refresh
        self._cameras: dict[str, _CameraState] = {}
        # Each camera's toward-lens fallback, under _lock. A pipeline is rebuilt on a
        # stream reset or a readiness change, which changes nothing the camera sees;
        # a new room or watched area starts it afresh. A restart resumes it from disk.
        self._lens_fallbacks: dict[str, tuple[_Scene, LensFallback]] = {}
        self._scene_checks: dict[str, tuple[_Scene, SceneCheck]] = {}
        # Pipelines are also added and dropped under this short lock, so pausing,
        # removing or resetting a camera can abandon its cancelled pipeline at
        # once without waiting behind a model load or configuration check.
        self._cameras_lock = threading.Lock()
        self._pipeline_revision = 0
        self._worker = RecognitionWorker(
            process=self._process_frame,
            silent_losses=self._silent_losses,
            camera_counters=self._camera_counters,
        )
        self._semantic_worker = SemanticWorker(silent_losses=self._silent_losses)
        self._result_latencies = ResultLatencies()
        # Frame-thread state for counting time skipped while not ready, under _lock:
        # the newest skipped frame's capture time, and a fraction of a second not
        # yet counted (carried across blind spells so short ones still add up).
        self._blind_last_t: float | None = None
        self._blind_fraction_s = 0.0
        self._readiness_sink(*self._readiness)

    def set_configuration_provider(self, provider: Callable[[], bool]) -> None:
        """Attach the cloud configuration synchronizer after Agent construction."""
        with self._lock:
            self._configuration_provider = provider
            self._refresh_configuration()

    def refresh_models(self, *, retry_failed: bool = False) -> bool:
        """Finish a configuration check and verify the bundled palm detector.

        A load failure needs an explicit retry; inference failures retry after
        bounded backoff. Successful checks reuse the detector session; normal
        frames never repeatedly reopen bad bytes.
        """
        with self._lock:
            self._models_checked = True
            if retry_failed:
                self._hand_model_failed = False
                self._hand_fault_kind = None
                self._hand_retry_at = None
                self._hand_backoff_step = self._hand_failures = 0
                self._hand_success_since = None
            return self._refresh_configuration()

    def recognition_ready(self) -> bool:
        """Whether the next frame can record reaches for recognition or review.

        The heartbeat reports capture prerequisites. A temporary upload pause
        leaves this true: reaches still become questions without sending clips.
        """
        with self._lock:
            return self._refresh_configuration()

    def _configuration_current(self) -> bool:
        try:
            return self._configuration_provider()
        except Exception:
            return False

    def _active_read_pause(self) -> str | None:
        """The current upload pause, independent of recording readiness."""
        with self._read_pause_lock:
            if self._read_pause is None:
                return None
            if self._monotonic() >= self._read_pause[0]:
                self._read_pause = None
                return None
            return self._read_pause[1]

    def _on_clip_refusal(
        self, status: int, code: str | None, *, is_current: Callable[[], bool]
    ) -> None:
        """React on the clip thread without changing pipelines or taking ``_lock``."""
        response = classify_recognize_refusal(status, code)
        with self._read_pause_lock:
            # Stop cancels generations before clearing this state under the same
            # lock. An old reply can neither restore a pause nor wake a new link.
            if not is_current():
                return
            if response.kind == "pause_reads" and response.reason is not None:
                now = self._monotonic()
                current = self._read_pause
                new_pause = current is None or current[0] <= now
                until = now + response.pause_s
                if new_pause or (current is not None and until > current[0]):
                    self._read_pause = (until, response.reason)
                if new_pause:
                    logger.warning("camera clip uploads paused (reason=%s)", response.reason)
            elif response.kind == "recheck_readiness" and self._recheck_readiness is not None:
                self._recheck_readiness()
            if response.refresh_config and self._request_config_refresh is not None:
                self._request_config_refresh()

    def _count_not_ready(self, t: float) -> None:
        """Count a watched frame recognition skipped, and the time it stands for. Hold _lock."""
        self._silent_losses.add("frames_not_ready")
        if not math.isfinite(t):
            return
        last = self._blind_last_t
        if last is not None and 0 < t - last <= _MAX_BLIND_STEP_S:
            self._blind_fraction_s += t - last
        self._blind_last_t = t if last is None else max(last, t)
        whole = math.floor(self._blind_fraction_s)
        if whole > 0:
            self._silent_losses.add("seconds_not_ready", whole)
            self._blind_fraction_s -= whole

    def _count_camera_frame(
        self, work: RecognitionFrame, *, ready: bool, activity: Callable[[str, int], None]
    ) -> None:
        """Count each camera's sampled time without changing the process timeline."""
        camera_id, t = work.target.camera_id, work.t
        with self._camera_times_lock:
            if not work.is_current:
                return
            kept = self._camera_times.pop(camera_id, None)
            state = (
                kept
                if kept is not None and kept.generation is work.generation
                else _CameraFrameTime(work.generation)
            )
            if len(self._camera_times) >= _MAX_CAMERA_TIMELINES:
                self._camera_times.pop(next(iter(self._camera_times)))
            self._camera_times[camera_id] = state
            activity("frames" if ready else "loss_frames_not_ready", 1)
            if ready:
                state.blind_last = None
                if not math.isfinite(t):
                    return
                last = state.ready_last
                if last is not None and 0 < t - last <= 5:
                    state.ready_fraction += t - last
                    activity("max_frame_gap_ms_max", round((t - last) * 1000))
                state.ready_last = t if last is None else max(last, t)
                whole = math.floor(state.ready_fraction)
                if whole:
                    activity("monitored_seconds", whole)
                    state.ready_fraction -= whole
            else:
                state.ready_last = None
                if not math.isfinite(t):
                    return
                last = state.blind_last
                if last is not None and 0 < t - last <= _MAX_BLIND_STEP_S:
                    state.blind_fraction += t - last
                state.blind_last = t if last is None else max(last, t)
                whole = math.floor(state.blind_fraction)
                if whole:
                    activity("loss_seconds_not_ready", whole)
                    state.blind_fraction -= whole

    def _refresh_configuration(self) -> bool:
        next_state: tuple[bool, str | None]
        if not self._models_checked:
            next_state = (False, None)
        elif not self._configuration_current():
            next_state = (
                False,
                "Cloud recognition is not ready. Check this computer's connection and "
                "ProcureMate camera configuration; Desktop will retry.",
            )
        elif self._clip_recognizer is None:
            next_state = (
                False,
                "Cloud recognition is unavailable: clip transport is not configured.",
            )
        elif self._hands() is None:
            next_state = (
                False,
                (
                    "Cloud recognition is paused: the bundled palm detector stopped working "
                    "on this computer. Desktop retries automatically; restart Desktop if this "
                    "continues."
                    if self._hand_fault_kind == "inference"
                    else "Cloud recognition is unavailable: the bundled palm detector could not "
                    "be loaded. Restart Desktop or contact ProcureMate if this continues."
                ),
            )
        else:
            next_state = (True, None)
        if next_state[0] != self._readiness[0]:
            # A readiness outage can happen between frames. Its elapsed time
            # belongs to neither sampled timeline; retain only their fractions.
            with self._camera_times_lock:
                for frame_time in self._camera_times.values():
                    frame_time.ready_last = frame_time.blind_last = None
            # Any loss of readiness revokes queued/in-flight clips before another
            # configuration can recover. Their readings cannot borrow a new setup.
            self._pipeline_revision += 1
            self._drop_cameras(list(self._cameras))
            self._semantic_worker.discard_stale()
        if next_state != self._readiness:
            self._readiness = next_state
            logger.info(
                "camera recognition readiness changed: ready=%s fault=%s",
                next_state[0],
                next_state[1] or "none",
            )
            self._readiness_sink(*next_state)
        return next_state[0]

    def _drop_cameras(self, camera_ids: list[str]) -> None:
        """Forget these pipelines; each counts the reaches it will now never send."""
        with self._cameras_lock:
            dropped = [self._cameras.pop(camera_id, None) for camera_id in camera_ids]
        for state in dropped:
            if state is not None:
                state.pipeline.abandon()

    def _abandon_cancelled(self) -> None:
        """A paused, removed or reset camera's pipeline counts its unsent reaches now.

        Its generation is cancelled, so it reads no further frame. The next frame
        of any camera still drops it; abandoning again counts nothing more.
        """
        with self._cameras_lock:
            cancelled = [
                state for state in self._cameras.values() if state.generation.cancelled.is_set()
            ]
        for state in cancelled:
            state.pipeline.abandon()

    def _schedule_hand_retry(self, now: float) -> int:
        delay = (300, 900, 3600)[min(self._hand_backoff_step, 2)]
        self._hand_backoff_step = min(self._hand_backoff_step + 1, 2)
        self._hand_retry_at = now + delay
        return delay

    def _hands(self) -> PalmDetectorModel | None:
        if self._hand_fault_kind == "inference":
            now = self._monotonic()
            if self._hand_retry_at is None or now < self._hand_retry_at:
                return None
            try:
                candidate = self._hand_loader()
                candidate.detect(np.zeros((256, 256, 3), dtype=np.uint8))
            except Exception as error:  # noqa: BLE001 — a failed recovery keeps capture paused
                delay = self._schedule_hand_retry(now)
                logger.warning(
                    "palm detector retry failed: error=%s retry_in_s=%d",
                    type(error).__name__,
                    delay,
                )
                return None
            self._hand_model = candidate
            self._hand_model_failed = False
            self._hand_fault_kind = None
            self._hand_retry_at = None
            self._hand_failures = 0
            self._hand_success_since = None
            logger.info("palm detector recovered")
        if self._hand_model is None and not self._hand_model_failed:
            try:
                self._hand_model = self._hand_loader()
            except Exception as error:
                self._hand_model_failed = True
                self._hand_fault_kind = "load"
                logger.warning("bundled palm detector unavailable: %s", error)
        return self._hand_model

    def _lens_fallback_for(self, target: MonitorTarget, config: PipelineConfig) -> LensFallback:
        """The camera's toward-lens fallback for its current scene, resumed from disk
        after a restart. Hold _lock."""
        scene: _Scene = (target.room_id, target.monitoring_box)
        kept = self._lens_fallbacks.get(target.camera_id)
        if kept is not None and kept[0] == scene and kept[1].config == config.lens_fallback:
            return kept[1]
        store, camera_id, room_id, box, settings = (
            self._lens_fallback_store,
            target.camera_id,
            target.room_id,
            target.monitoring_box,
            config.lens_fallback,
        )
        fallback: LensFallback
        if store is None or room_id is None or box is None:
            fallback = LensFallback(settings)
        else:
            restored = None
            if kept is not None:
                # A new room, watched area or setting: the old answers judged another view.
                store.delete(camera_id)
            else:
                restored = store.load(camera_id, room_id, box, settings)

            def on_change(state: LensFallbackState) -> None:
                store.save(camera_id, room_id, box, settings, state)

            fallback = PersistentLensFallback(
                settings, restored=restored, now=self._monotonic(), on_change=on_change
            )
            if restored is not None:
                logger.info(
                    "camera %s resumed its toward-lens fallback (%d judged reaches, %s)",
                    camera_id,
                    len(restored.recent),
                    "engaged" if restored.engaged else "not engaged",
                )
        self._lens_fallbacks[camera_id] = (scene, fallback)
        return fallback

    def _scene_check_for(self, target: MonitorTarget) -> SceneCheck:
        """Keep the learned reference across resets, and across restarts on disk. Hold _lock."""
        assert target.monitoring_box is not None
        scene: _Scene = (target.room_id, target.monitoring_box)
        kept = self._scene_checks.get(target.camera_id)
        if kept is not None and kept[0] == scene:
            return kept[1]
        store, camera_id, room_id, box = (
            self._scene_store,
            target.camera_id,
            target.room_id,
            target.monitoring_box,
        )
        on_learned = None
        restored = None
        if store is not None and room_id is not None:
            if kept is not None:
                # A new room or watched area: the old outline describes another view.
                store.delete(camera_id)

            def on_learned(reference: SceneReference) -> None:
                store.save(camera_id, room_id, box, reference)

            reference = store.load(camera_id, room_id, box) if kept is None else None
            if reference is not None:
                try:
                    restored = SceneCheck.from_reference(box, reference, on_learned=on_learned)
                except ValueError:
                    store.delete(camera_id)
        check = restored or SceneCheck(box, on_learned=on_learned)
        self._scene_checks[camera_id] = (scene, check)
        return check

    def keep_scene_references(self, camera_ids: Iterable[str]) -> None:
        """Delete kept view outlines and lens answers of cameras no longer on this Helper."""
        kept = tuple(camera_ids)
        if self._scene_store is not None:
            self._scene_store.keep_only(kept)
        if self._lens_fallback_store is not None:
            self._lens_fallback_store.keep_only(kept)

    def forget_scene_references(self) -> None:
        """Delete every kept view outline and lens answer (a workspace switch)."""
        with self._lock:
            self._scene_checks.clear()
            self._lens_fallbacks.clear()
        if self._scene_store is not None:
            self._scene_store.keep_only(())
        if self._lens_fallback_store is not None:
            self._lens_fallback_store.keep_only(())

    def reset_camera(self, camera_id: str) -> None:
        self._worker.reset_camera(camera_id)
        with self._camera_times_lock:
            self._camera_times.pop(camera_id, None)
        self._abandon_cancelled()
        self._semantic_worker.discard_stale()

    def sync_targets(self, targets: list[MonitorTarget]) -> None:
        # This boundary must not wait behind model loading or frame inference:
        # pausing/removing a camera immediately cancels its generation token.
        recognition_targets = [
            target
            for target in targets
            if target.room_id is not None
            and target.monitoring_box is not None
            and target.config_revision is not None
        ]
        if not self._worker.sync_targets(recognition_targets):
            return
        camera_ids = {target.camera_id for target in recognition_targets}
        with self._camera_times_lock:
            self._camera_times = {
                camera_id: state
                for camera_id, state in self._camera_times.items()
                if camera_id in camera_ids and not state.generation.cancelled.is_set()
            }
        self._abandon_cancelled()
        self._semantic_worker.discard_stale()
        self._semantic_worker.resume()

    def submit_frame(
        self, target: MonitorTarget, frame: np.ndarray, buffer: RollingFrameBuffer, t: float
    ) -> None:
        self._worker.submit_frame(target, frame, buffer, t)

    def diagnostics(self) -> dict[str, object]:
        with self._lock:
            pipelines = [state.pipeline for state in self._cameras.values()]
        held_to_lens = sum(pipeline.reaches_held_to_lens for pipeline in pipelines)
        return {
            "frames": self._worker.diagnostics(),
            "events": self._semantic_worker.diagnostics(),
            "result_latency": self._result_latencies.snapshot(),
            "reaches_held_to_lens": held_to_lens,
            # Not yet in the clip queue, so "events" cannot show them. Desktop's
            # overnight install waits while any is recording.
            "pipeline_clips": sum(pipeline.clips_in_progress() for pipeline in pipelines),
        }

    def stop(self, *, timeout_s: float = 6.0, permanent: bool = False) -> bool:
        deadline = time.monotonic() + timeout_s
        self._worker.stop(timeout_s=0, permanent=permanent)
        self._semantic_worker.stop(timeout_s=0, permanent=permanent)
        frames_stopped = self._worker.stop(
            timeout_s=max(0, deadline - time.monotonic()), permanent=permanent
        )
        events_stopped = self._semantic_worker.stop(
            timeout_s=max(0, deadline - time.monotonic()), permanent=permanent
        )
        # The initial timeout=0 stop may fail to acquire a worker's lock. Clear
        # only after the bounded attempts, so a successful stop has cancelled
        # every old generation before a later reply can acquire this lock.
        if not self._read_pause_lock.acquire(timeout=max(0, deadline - time.monotonic())):
            return False
        try:
            self._read_pause = None
        finally:
            self._read_pause_lock.release()
        if not self._camera_times_lock.acquire(timeout=max(0, deadline - time.monotonic())):
            return False
        try:
            self._camera_times.clear()
        finally:
            self._camera_times_lock.release()
        return frames_stopped and events_stopped

    def is_stopped(self) -> bool:
        return self._worker.is_stopped() and self._semantic_worker.is_stopped()

    def _process_frame(self, work: RecognitionFrame) -> None:
        """Track on the frame worker; completed clips use the separate bounded worker."""
        target = work.target
        # Bind before any model/configuration wait: an automatic relink may
        # clear telemetry while old work is still finishing a bounded stop.
        activity = self._camera_counters.activity(target.camera_id)
        if (
            target.room_id is None
            or target.monitoring_box is None
            or target.config_revision is None
        ):
            return
        with self._lock:
            ready = self._refresh_configuration()
            if not work.is_current:
                return
            self._count_camera_frame(work, ready=ready, activity=activity)
            if not ready:
                # Nothing reads this camera now: no card, no question. Say so.
                self._count_not_ready(work.t)
                return
            self._blind_last_t = None
            hands, recognizer = self._hand_model, self._clip_recognizer
            if hands is None or recognizer is None:
                return
            self._drop_cameras(
                [
                    camera_id
                    for camera_id, state in self._cameras.items()
                    if state.generation.cancelled.is_set()
                ]
            )
            state = self._cameras.get(target.camera_id)
            if state is not None and state.generation is not work.generation:
                self._drop_cameras([target.camera_id])
                state = None
            if state is None:
                # Retain only the generation token, never the full frame. The
                # server revalidates the target again when the result arrives.
                generation = work.generation
                pipeline_revision = self._pipeline_revision

                def is_current() -> bool:
                    return (
                        not generation.cancelled.is_set()
                        and pipeline_revision == self._pipeline_revision
                        and self._configuration_current()
                    )

                def emit(payload: dict[str, object]) -> bool | None:
                    if not is_current():
                        return False
                    journaled = self._result_sink(payload)
                    if journaled is not False:
                        activity("results", 1)
                    return journaled

                def record(request_id: str, pairs: EvidencePairs) -> int:
                    if not is_current() or self._evidence_recorder is None:
                        return 0
                    return self._evidence_recorder(request_id, pairs)

                def on_refusal(status: int, code: str | None) -> None:
                    self._on_clip_refusal(status, code, is_current=is_current)

                config = PipelineConfig(reach=HANDS.reach)
                palms = shipped_palms(hands)
                state = _CameraState(
                    generation=generation,
                    pipeline=CameraReachPipeline(
                        camera_id=target.camera_id,
                        room_id=target.room_id,
                        config_revision=target.config_revision,
                        monitoring_box=target.monitoring_box,
                        pose_sampler=HandSampler(
                            palms,
                            region=hand_search_region(target.monitoring_box),
                            static=config.static_palm,
                        ),
                        result_sink=emit,
                        result_latency_sink=self._result_latencies.record,
                        evidence_recorder=record if self._evidence_recorder is not None else None,
                        semantic_submit=self._semantic_worker.submit,
                        pose_model_id=f"{palms.model_id}#{TOWARD_LENS_RULE}",
                        is_current=is_current,
                        config=config,
                        clip_recognizer=recognizer,
                        silent_losses=self._camera_counters.scoped(
                            target.camera_id, self._silent_losses, "loss_"
                        ),
                        questions_by_cause=self._camera_counters.scoped(
                            target.camera_id, self._questions_by_cause, "question_"
                        ),
                        activity=activity,
                        lens_fallback=self._lens_fallback_for(target, config),
                        scene_check=self._scene_check_for(target),
                        read_pause=self._active_read_pause,
                        on_refusal=on_refusal,
                    ),
                )
                with self._cameras_lock:
                    self._cameras[target.camera_id] = state
        try:
            state.pipeline.process_frame(work.frame, t=work.t, buffer=work.buffer)
        except PoseUnavailableError as error:
            self._silent_losses.add("frames_trigger_failed")
            self._camera_counters.add(target.camera_id, "loss_frames_trigger_failed")
            self._camera_counters.add(target.camera_id, "frames_failed")
            with self._lock:
                now = self._monotonic()
                warned = self._hand_warnings.get(target.camera_id)
                if warned is None or now - warned >= 60:
                    if len(self._hand_warnings) >= _MAX_CAMERA_TIMELINES:
                        self._hand_warnings.pop(next(iter(self._hand_warnings)))
                    self._hand_warnings[target.camera_id] = now
                    logger.warning(
                        "palm detector failed on a frame: camera_id=%s error=%s",
                        target.camera_id,
                        type(error).__name__,
                    )
                if isinstance(error, PalmDetectorRunError):
                    self._hand_success_since = None
                    self._hand_failures += 1
                    if self._hand_failures >= 25:
                        self._hand_model = None
                        self._hand_model_failed = True
                        self._hand_fault_kind = "inference"
                        delay = self._schedule_hand_retry(now)
                        logger.warning(
                            "palm detector quarantined: failures=25 retry_in_s=%d", delay
                        )
                        self._refresh_configuration()
        else:
            with self._lock:
                self._hand_failures = 0
                now = self._monotonic()
                if self._hand_success_since is None:
                    self._hand_success_since = now
                elif now - self._hand_success_since >= 600:
                    self._hand_backoff_step = 0
