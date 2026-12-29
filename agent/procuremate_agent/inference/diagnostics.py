"""Bounded text-only measurements for the local Desktop status surface and the heartbeat."""

from __future__ import annotations

import math
import re
import threading
from collections import deque
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Literal, Protocol

#: What the running Helper lost or could not read on its way to a review card, by
#: cause. A full queue and a reach with an invalid movement inside it are still
#: asked about (see QUESTION_CAUSES), and ``frames_replaced`` counts trigger frames,
#: not reaches. The heartbeat carries each as ``{"since_report": n, "total": n}``
#: (plan M8/M14).
SILENT_LOSS_CAUSES: tuple[str, ...] = (
    # Frames the palm detector could not process (model fault or unusable frame),
    # which made no card and no question.
    "frames_trigger_failed",
    # A product held toward the lens for its whole reach.
    "held_to_lens",
    # The per-camera toward-lens fallback (inference/lens_fallback.py), engaged when a
    # camera would drop nearly every reach that way. Not a loss: a reach the rule
    # would have dropped, sent to be read instead. Beside held_to_lens it says how
    # often the rule was overruled.
    "held_to_lens_sent",
    # A reach the rule would drop, dropped while engaged because the camera's hourly
    # fallback reads were spent.
    "held_to_lens_capped",
    # The cloud read a clip and reported no movement.
    "empty_reply",
    # The reader timed a movement beyond the frames actually sent in its clip.
    "outside_window",
    # The bounded clip queue was full (that reach is still asked about).
    "queue_full",
    # Queued or in-flight work revoked by a stop, readiness change, target sync
    # or stream reset before it produced a card.
    "discarded_on_reset",
    # Frames the reach trigger never saw: replaced by a newer frame or refused
    # at the byte/camera ceiling, so the trigger sampled below its 5 Hz.
    "frames_replaced",
    # Invalid results refused for good and discarded. Older Helpers also
    # counted temporary refusals here; those now remain in the parked gauge.
    "results_rejected_4xx",
    # Facts captured under an older room, watched area or starting-stock epoch.
    "results_stale_config",
    # Results set aside after the cloud answered 5xx for them again and again, so
    # the queue behind them could drain. Parked and offered again like a refusal.
    "results_parked_5xx",
    # Parked results dropped unsent: kept past the retention window or beyond
    # the parked-row cap. Also in the durable dropped-result count; count once.
    "results_parked_expired",
    # Movements that broke the reply contract, by why (each then follows its
    # reach: a question inside the reach, dropped outside it).
    "schema_invalid",
    "grounding_invalid",
    # Watched frames nothing read because cloud recognition was not ready (not
    # yet checked, link refused, cloud unconfigured or unreachable past the last
    # confirmation's validity), and the whole seconds those frames spanned. A
    # reach then makes no card and no question; these are frames and seconds,
    # not reaches.
    "frames_not_ready",
    "seconds_not_ready",
)
#: Where a failed clip read stopped. Each ``read_failed`` question also counts
#: exactly one of these, in the same step, so ``read_failed`` stays the total that
#: existing readers expect and these split it: they sum to it, never add to it.
READ_FAILED_CAUSES: tuple[str, ...] = (
    # The clip could not be cut: decoding, cropping or encoding it failed, or the
    # look-back no longer held its reach. Nothing was sent.
    "read_failed_cut",
    # The cloud never answered: every attempt failed on the network or timed out.
    "read_failed_network",
    # The cloud refused the clip with a 4xx: for good, or still 408/425/429 after
    # the retries.
    "read_failed_http_4xx",
    # The cloud answered 5xx after the retries.
    "read_failed_http_5xx",
    # The cloud answered 2xx, but the reply broke the reading contract as a whole.
    "read_failed_contract",
    # Anything else: no linked transport, a request that could not be sent, a fault.
    "read_failed_other",
)
#: Why a reach became a question (an ``unidentified_grab`` card) instead of a
#: change, by cause, in the same heartbeat shape (plan M15). Only questions the
#: journal took are counted; the card itself never carries its cause.
QUESTION_CAUSES: tuple[str, ...] = (
    # The bounded clip queue was full, so the clip was never read.
    "queue_full",
    # The clip could not be cut, sent or read: an encode error, a cloud or
    # transport failure, or a reply that broke the reading contract as a whole.
    # The total; READ_FAILED_CAUSES split it by where the read failed.
    "read_failed",
    *READ_FAILED_CAUSES,
    # An upload skipped during a bounded refusal pause; no read was attempted.
    "read_paused",
    # A movement in this reach broke the reply contract (schema or grounding).
    "movement_invalid",
    # A valid movement the reader could not resolve: uncertain direction, no
    # product, or a label it could not read.
    "movement_unreadable",
    # Two hands tied in depth, so neither reach could be read on its own.
    "tied_arms",
    # A caller that names no cause (the detector-only evaluators).
    "unspecified",
)
# Per-camera activity is observational: these keys never change a reading policy.
CAMERA_ACTIVITY_COUNTERS: tuple[str, ...] = (
    "frames",  # Frames processed while recognition was ready.
    "frames_failed",  # Frames whose recognition-worker processing raised.
    "monitored_seconds",  # Whole seconds covered by consecutive ready frames.
    "max_frame_gap_ms_max",  # Largest eligible ready-frame gap, in milliseconds.
    "trigger_windows",  # Completed trigger diagnostic windows.
    "windows_observed_palm",  # Windows with at least one observed palm.
    "windows_confident_palm",  # Windows with at least one confident palm.
    "windows_inside_palm",  # Windows with a palm inside the watched area.
    # 30 s windows whose 60 s history held an in-area palm below the open score:
    # hands seen, never clearly (a far or blurred mount).
    "windows_inside_low_palm",
    "windows_short_candidate",  # Windows with a candidate that was too short.
    "windows_shallow_candidate",  # Windows with a candidate that was too shallow.
    "windows_eligible_candidate",  # Windows with an eligible reach candidate.
    "reaches_closed",  # Closed reaches offered to clip recognition.
    "reaches_sent",  # Reaches whose clip reader was invoked.
    "reads",  # Clip replies that passed the reading contract.
    "reads_with_movement",  # Valid clip replies containing at least one movement.
    "results",  # Results accepted by the local journal.
    "scene_moves",  # Confirmed changes to the learned camera view.
    "scene_checks_moved",  # One-minute checks while the view was moved.
    "scene_checks_steady",  # One-minute checks while the view was steady.
    "static_palms",  # Still hand-like spots retired without a cloud read.
)
CAMERA_COUNTER_KEYS: tuple[str, ...] = (
    *CAMERA_ACTIVITY_COUNTERS,
    *(f"loss_{cause}" for cause in SILENT_LOSS_CAUSES),
    *(f"question_{cause}" for cause in QUESTION_CAUSES),
)
assert len(CAMERA_COUNTER_KEYS) == len(set(CAMERA_COUNTER_KEYS)) <= 64
assert all(re.fullmatch(r"[a-z0-9_]{1,64}", key) for key in CAMERA_COUNTER_KEYS)
# Process-only losses have no camera attribution: loss_queue_full,
# loss_results_rejected_4xx, loss_results_stale_config, loss_results_parked_5xx,
# loss_results_parked_expired, and SemanticWorker's share of
# loss_discarded_on_reset. The per-camera queue signal is question_queue_full.
# The pipeline's held_to_lens / held_to_lens_sent / held_to_lens_capped sinks DO
# attribute those causes to cameras; health signals depend on that distinction.
_CAMERA_KEYS = frozenset(CAMERA_COUNTER_KEYS)
_CAMERA_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_MAX_CAMERAS = 200
_MAX_CAMERA_VALUE = 10_000_000
# What the web intake accepts (apps/web heartbeat route, plan M8).
_CAUSE = re.compile(r"[a-z0-9_]{1,40}")
_MAX_CAUSES = 32


@dataclass
class QueueMetrics:
    """Access only while holding the owning worker's condition lock."""

    completed: int = 0
    failed: int = 0
    replaced: int = 0
    last_drop_at: float | None = None
    active_since: float | None = None
    active_work_at: float | None = None

    def snapshot(
        self,
        *,
        now: float,
        queued: int,
        retained_bytes: int,
        dropped: int,
        pending_times: list[float],
        active: int | None = None,
    ) -> dict[str, object]:
        times = pending_times + ([self.active_work_at] if self.active_work_at is not None else [])
        return {
            "queued": queued,
            "active": int(self.active_since is not None) if active is None else active,
            "retained_bytes": retained_bytes,
            "dropped": dropped,
            "replaced": self.replaced,
            "completed": self.completed,
            "failed": self.failed,
            "oldest_seconds": max(0.0, now - min(times)) if times else None,
            "active_seconds": (
                max(0.0, now - self.active_since) if self.active_since is not None else None
            ),
            "last_drop_seconds_ago": (
                max(0.0, now - self.last_drop_at) if self.last_drop_at is not None else None
            ),
        }


LossReport = dict[str, dict[str, int]]


class LossSink(Protocol):
    def add(self, cause: str, count: int = 1) -> None: ...

    def add_together(self, causes: Iterable[str]) -> None: ...


class LossCounters:
    """Thread-safe counts by cause: monotonic totals, and what is not yet reported.

    Camera frame threads, the clip-reading worker and the result transport all
    count into one instance for the life of the process. ``since_report`` falls
    only by what a heartbeat the cloud accepted carried, measured against the
    totals in that report, so overlapping or late acknowledgements never clear
    a count that arrived after their report was taken.
    """

    def __init__(self, causes: Iterable[str]) -> None:
        names = tuple(causes)
        if len(set(names)) != len(names) or len(names) > _MAX_CAUSES:
            raise ValueError("loss causes must be distinct and at most 32")
        if not all(_CAUSE.fullmatch(name) for name in names):
            raise ValueError("loss causes must match [a-z0-9_]{1,40}")
        self._lock = threading.Lock()
        self._totals = dict.fromkeys(names, 0)
        self._reported = dict.fromkeys(names, 0)

    def add(self, cause: str, count: int = 1) -> None:
        if count < 0:
            raise ValueError("a loss count cannot be negative")
        with self._lock:
            if cause not in self._totals:
                raise ValueError(f"unknown loss cause: {cause}")
            self._totals[cause] += count

    def add_together(self, causes: Iterable[str]) -> None:
        """Count one of each cause in one step, so no report holds some without the rest."""
        names = tuple(causes)
        with self._lock:
            for cause in names:
                if cause not in self._totals:
                    raise ValueError(f"unknown loss cause: {cause}")
            for cause in names:
                self._totals[cause] += 1

    def report(self) -> LossReport:
        with self._lock:
            return {
                cause: {"since_report": total - self._reported[cause], "total": total}
                for cause, total in self._totals.items()
            }

    def acknowledge(self, report: Mapping[str, Mapping[str, int]]) -> None:
        """The cloud accepted a heartbeat carrying ``report``: those counts are reported."""
        with self._lock:
            for cause, counts in report.items():
                total = counts.get("total")
                if cause in self._totals and isinstance(total, int):
                    self._reported[cause] = max(
                        self._reported[cause], min(total, self._totals[cause])
                    )


@dataclass
class _CameraCounts:
    totals: dict[str, int] = field(default_factory=dict)
    reported: dict[str, int] = field(default_factory=dict)
    maxima: dict[str, int] = field(default_factory=dict)
    max_versions: dict[str, int] = field(default_factory=dict)
    updated: int = 0
    last_reported: int = 0
    last_ack: int = 0

    def pending(self) -> bool:
        return any(n > self.reported.get(key, 0) for key, n in self.totals.items()) or any(
            self.maxima.values()
        )


@dataclass(frozen=True)
class _CameraSnapshot:
    state: _CameraCounts
    through: dict[str, int]
    max_versions: dict[str, int]


@dataclass(frozen=True)
class CameraCounterReport:
    """Only payload goes over the wire; private snapshots make acknowledgments safe."""

    payload: dict[str, dict[str, int]]
    _snapshots: dict[str, _CameraSnapshot] = field(repr=False)
    _epoch: object = field(repr=False)
    _sequence: int = field(repr=False)


class CameraCounters:
    """Bounded, thread-safe camera deltas, acknowledged only after accepted delivery.

    A full collector never evicts pending observations. New cameras are ignored
    until an acknowledged slot is available; process-level loss counts still run.
    Invalid camera identifiers are likewise ignored, so telemetry cannot stop the
    recognition path or put arbitrary camera text into a heartbeat.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cameras: dict[str, _CameraCounts] = {}
        self._epoch = object()
        self._clock = 0
        self._report_sequence = 0

    @staticmethod
    def _validate(key: str, count: int, *, maximum: bool = False) -> None:
        if key not in _CAMERA_KEYS or key.endswith("_max") != maximum:
            raise ValueError("unknown camera counter or wrong counter operation")
        if type(count) is not int or count < 0:
            raise ValueError("a camera counter must be a nonnegative integer")

    def _entry(self, camera_id: str) -> _CameraCounts | None:
        """Caller holds the lock. Admit only UUIDs, without evicting pending work."""
        if not _CAMERA_ID.fullmatch(camera_id):
            return None
        camera_id = camera_id.lower()
        if camera_id not in self._cameras:
            if len(self._cameras) >= _MAX_CAMERAS:
                available = [
                    (key, state) for key, state in self._cameras.items() if not state.pending()
                ]
                if not available:
                    return None
                oldest, _ = min(available, key=lambda pair: pair[1].updated)
                del self._cameras[oldest]
            self._cameras[camera_id] = _CameraCounts()
        self._clock += 1
        state = self._cameras[camera_id]
        state.updated = self._clock
        return state

    def add(self, camera_id: str, key: str, count: int = 1) -> None:
        self._validate(key, count)
        if count == 0:
            return
        with self._lock:
            self._record(camera_id, key, count)

    def observe_max(self, camera_id: str, key: str, value: int) -> None:
        self._validate(key, value, maximum=True)
        if value == 0:
            return
        with self._lock:
            self._record(camera_id, key, value)

    def _record(self, camera_id: str, key: str, value: int) -> None:
        """Caller holds the lock and has validated a positive count or maximum."""
        state = self._entry(camera_id)
        if state is None:
            return
        if key.endswith("_max"):
            state.maxima[key] = max(state.maxima.get(key, 0), min(value, _MAX_CAMERA_VALUE))
            state.max_versions[key] = state.max_versions.get(key, 0) + 1
        else:
            state.totals[key] = state.totals.get(key, 0) + value

    def activity(self, camera_id: str) -> Callable[[str, int], None]:
        """Bind before asynchronous work; an identity reset fences all later writes."""
        with self._lock:
            epoch = self._epoch

        def record(key: str, count: int) -> None:
            self._validate(key, count, maximum=key.endswith("_max"))
            with self._lock:
                if count and epoch is self._epoch:
                    self._record(camera_id, key, count)

        return record

    def scoped(
        self, camera_id: str, process: LossCounters, prefix: Literal["loss_", "question_"]
    ) -> LossSink:
        if prefix not in ("loss_", "question_"):
            raise ValueError("unknown camera loss prefix")
        with self._lock:
            return _CameraLossSink(self, camera_id, process, prefix, self._epoch)

    def totals(self, camera_id: str) -> dict[str, int]:
        """Copy lifetime counts without changing heartbeat delivery marks."""
        with self._lock:
            state = self._cameras.get(camera_id.lower())
            return dict(state.totals) if state is not None else {}

    def report(self, max_cameras: int = 16) -> CameraCounterReport:
        if type(max_cameras) is not int or not 1 <= max_cameras <= 16:
            raise ValueError("a camera report must select between 1 and 16 cameras")
        with self._lock:
            self._report_sequence += 1
            payload: dict[str, dict[str, int]] = {}
            snapshots: dict[str, _CameraSnapshot] = {}
            pending = ((key, state) for key, state in self._cameras.items() if state.pending())
            for camera_id, state in sorted(pending, key=lambda pair: pair[1].last_reported)[
                :max_cameras
            ]:
                counts = {
                    key: min(total - state.reported.get(key, 0), _MAX_CAMERA_VALUE)
                    for key, total in state.totals.items()
                    if total > state.reported.get(key, 0)
                }
                through = {key: state.reported.get(key, 0) + n for key, n in counts.items()}
                maxima = {key: n for key, n in state.maxima.items() if n > 0}
                payload[camera_id] = {**counts, **maxima}
                snapshots[camera_id] = _CameraSnapshot(
                    state, through, {key: state.max_versions[key] for key in maxima}
                )
            return CameraCounterReport(payload, snapshots, self._epoch, self._report_sequence)

    def acknowledge(self, report: CameraCounterReport) -> None:
        with self._lock:
            if report._epoch is not self._epoch:
                return
            for camera_id, snapshot in report._snapshots.items():
                state = self._cameras.get(camera_id)
                if state is not snapshot.state or report._sequence <= state.last_ack:
                    continue
                for key, through in snapshot.through.items():
                    state.reported[key] = max(state.reported.get(key, 0), through)
                for key, version in snapshot.max_versions.items():
                    # A fresh observation, even the same or a lower value, must
                    # survive an old acknowledgment. Conservatively repeat the
                    # maximum until a report covering that observation succeeds.
                    if state.max_versions[key] == version:
                        state.maxima[key] = 0
                state.last_ack = report._sequence
                self._clock += 1
                state.last_reported = self._clock

    def clear(self) -> None:
        """Committed identity reset only; ordinary stops keep pending telemetry."""
        with self._lock:
            self._cameras.clear()
            self._epoch = object()


@dataclass(frozen=True)
class _CameraLossSink:
    counters: CameraCounters
    camera_id: str
    process: LossCounters
    prefix: Literal["loss_", "question_"]
    epoch: object

    def add(self, cause: str, count: int = 1) -> None:
        key = self.prefix + cause
        self.counters._validate(key, count)
        with self.counters._lock:
            self.process.add(cause, count)
            if count and self.epoch is self.counters._epoch:
                state = self.counters._entry(self.camera_id)
                if state is not None:
                    state.totals[key] = state.totals.get(key, 0) + count

    def add_together(self, causes: Iterable[str]) -> None:
        names = tuple(causes)
        for cause in names:
            self.counters._validate(self.prefix + cause, 1)
        with self.counters._lock:
            self.process.add_together(names)
            if names and self.epoch is self.counters._epoch:
                state = self.counters._entry(self.camera_id)
                if state is not None:
                    for cause in names:
                        key = self.prefix + cause
                        state.totals[key] = state.totals.get(key, 0) + 1


class ResultLatencies:
    """Event-to-local-journal timing, not cloud delivery or inventory acceptance."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._samples: deque[float] = deque(maxlen=128)
        self._count = 0
        self._max = 0.0

    def record(self, seconds: float) -> None:
        if not math.isfinite(seconds) or seconds < 0:
            return
        with self._lock:
            self._samples.append(seconds)
            self._count += 1
            self._max = max(self._max, seconds)

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            ordered = sorted(self._samples)
            return {
                "results": self._count,
                "sample_count": len(ordered),
                "last_seconds": self._samples[-1] if ordered else None,
                "p95_seconds": ordered[math.ceil(len(ordered) * 0.95) - 1] if ordered else None,
                "max_seconds": self._max if ordered else None,
            }
