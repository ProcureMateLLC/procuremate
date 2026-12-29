"""One camera's local palm reaches become bounded cloud clips and review results.

The caller injects the transport and journals each strict result before delivery.
Frame decoding, reach tracking and evidence remain local to this pipeline.
"""

from __future__ import annotations

import base64
import math
import re
import threading
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

import numpy as np
from pydantic import ValidationError

from procuremate_agent.cloud.semantic_results import build_semantic_result
from procuremate_agent.cloud.transport import ReplyContractError, TransportError
from procuremate_agent.inference.clip import (
    ClipConfig,
    ClipMovement,
    ClipRecognition,
    ReachClipRecorder,
    clip_policy_id,
    encode_clip,
    movement_candidate,
    read_movement_with_fault,
)
from procuremate_agent.inference.clip_refusals import classify_recognize_refusal, question_note
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    READ_FAILED_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
    LossSink,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hand_crop import decode_frame
from procuremate_agent.inference.hands import StaticPalmConfig
from procuremate_agent.inference.lens_fallback import LensFallback, LensFallbackConfig
from procuremate_agent.inference.movement_attribution import MovementAttribution, ReachKey, Sighting
from procuremate_agent.inference.pose import PoseSampler, StaticArmSource
from procuremate_agent.inference.reach import (
    PoseSample,
    ReachConfig,
    ReachDiagnostics,
    ReachEvent,
    depth_in,
    segment_reaches,
)
from procuremate_agent.inference.rolling_buffer import BufferedFrame, RollingFrameBuffer
from procuremate_agent.inference.scene_check import SceneCheck
from procuremate_agent.inference.semantic_observation import ObservedProduct, normalize_label
from procuremate_agent.inference.semantic_worker import SemanticTask
from procuremate_agent.inference.shelf_change import (
    ShelfChange,
    ShelfChangeConfig,
    ShelfChangeDetector,
    ShelfOnset,
    ShelfSettled,
    area_map,
)
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.inference.pipeline")

# A bounded text window, including quiet windows: absence of a hand detection
# otherwise leaves no way to distinguish a missed trigger from a stalled read.
_TRIGGER_LOG_INTERVAL_S = 30.0


class ClipRecognizer(Protocol):
    """Sends one reach clip to ProcureMate's cloud and returns its reading.

    The transport implements this. Any exception means the reach could not be
    read; the pipeline reports it as an unidentified grab rather than retrying
    with the same bytes forever.
    """

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]: ...


#: A server's error code is logged only in this shape, so a reply can never put an
#: arbitrary string, or a line break, into the Helper's log.
_LOGGABLE_CODE = re.compile(r"[A-Za-z0-9_.-]{1,64}")


@dataclass(frozen=True)
class _ReadFailure:
    """Where one clip read failed: its log line, and the split of ``read_failed`` it counts.

    Exception type names, the HTTP status and the server's error code only. Never
    an exception's message, the reply or the request, which can echo request data.
    """

    stage: str  # cut, send, http, network, contract or unknown
    cause: str  # one of READ_FAILED_CAUSES
    error: str
    caused_by: str | None = None
    status: int | None = None
    code: str | None = None

    def describe(self, camera_id: str) -> str:
        fields = {
            "camera_id": camera_id,
            "stage": self.stage,
            "error": self.error,
            "status": self.status,
            "code": self.code,
            "caused_by": self.caused_by,
        }
        return " ".join(f"{name}={value}" for name, value in fields.items() if value is not None)


def _raised_from(error: BaseException) -> list[BaseException]:
    """The error and what it was raised from, in the order a traceback shows them."""
    chain: list[BaseException] = []
    current: BaseException | None = error
    while current is not None and all(current is not seen for seen in chain):
        chain.append(current)
        current = current.__cause__ or (
            None if current.__suppress_context__ else current.__context__
        )
    return chain


def _read_failure(stage: str, error: BaseException) -> _ReadFailure:
    """Name where a read failed. ``stage`` is the step that raised: cut, send or contract.

    Never raises: it runs while the reach is still to be asked about.
    """
    chain = _raised_from(error)
    name, root = type(error).__name__, type(chain[-1]).__name__
    failure = _ReadFailure("unknown", "read_failed_other", name, None if root == name else root)
    if stage == "cut":
        return replace(failure, stage="cut", cause="read_failed_cut")
    if stage == "contract" or isinstance(error, ReplyContractError | ValidationError):
        # The cloud answered 2xx, but not with a reading ClipRecognition accepts
        # (a pydantic ValidationError is a ValueError).
        if isinstance(error, ValueError | ReplyContractError):
            return replace(failure, stage="contract", cause="read_failed_contract")
        return failure
    # The cloud's own answer: a refusal, or the last of the retried ones.
    answer = next(
        (
            link
            for link in chain
            if isinstance(link, TransportError) and isinstance(link.status, int)
        ),
        None,
    )
    if answer is not None and answer.status is not None:
        status = answer.status
        if 400 <= status < 500:
            cause = "read_failed_http_4xx"
        elif 500 <= status < 600:
            cause = "read_failed_http_5xx"
        else:
            cause = "read_failed_other"
        code = answer.code if isinstance(answer.code, str) else None
        if code is not None and not _LOGGABLE_CODE.fullmatch(code):
            code = None
        return replace(failure, stage="http", cause=cause, status=status, code=code)
    if any(isinstance(link, OSError) for link in chain):
        # Every attempt failed on this computer's network, or timed out.
        return replace(failure, stage="network", cause="read_failed_network")
    if isinstance(error, TransportError | ValueError | RuntimeError):
        # No linked transport, or a request that could not be built or sent.
        return replace(failure, stage="send")
    return failure


ResultSink = Callable[[dict[str, object]], bool | None]
EvidencePairs = list[tuple[np.ndarray, np.ndarray]]
EvidenceRecorder = Callable[[str, EvidencePairs], int]
ClipEvidence = tuple[BufferedFrame, BufferedFrame]


def _clip_evidence_frames(
    parts: list[dict[str, Any]], entry_s: float, exit_s: float
) -> ClipEvidence:
    # Retain just two compressed views from the actual cloud input. A deferred
    # movement may outlive the clip job; never retain its entire clip or raw arrays.
    before = next((part for part in reversed(parts) if part["t"] <= entry_s), parts[0])
    after = next((part for part in parts if part["t"] >= exit_s), parts[-1])
    return (
        BufferedFrame(before["t"], base64.b64decode(before["jpeg_b64"])),
        BufferedFrame(after["t"], base64.b64decode(after["jpeg_b64"])),
    )


#: The longest product name a question's review hint carries (the server's limit).
REVIEW_NAME_MAX = 200


def _review_name(product: ObservedProduct) -> str:
    parts = [product.name]
    if product.brand and normalize_label(product.brand) not in normalize_label(product.name):
        parts.insert(0, product.brand)
    parts.extend(part for part in (product.variant, product.size) if part)
    return " ".join(parts)[:REVIEW_NAME_MAX].strip()


#: The longest look-based description a question's note carries (the note's
#: wire limit is 300 characters; the sentence round it takes about 80).
DESCRIPTION_MAX = 120


def review_hint(movement: ClipMovement) -> dict[str, object] | None:
    """What a movement that became a question did tell, as the card's review hint.

    The direction when the reader was sure of it, the count it read, and the name
    on the label when the reader read it. Only a read label goes in ``item_name``:
    the web may take that name as an exact match for a room item, and the results
    route names the reading after it. A product whose label could not be read is
    described in the question's note instead (:func:`review_note`). A person still
    answers the card; the hint only saves them retyping what the camera saw. None
    when the movement told nothing.
    """
    product = movement.product
    hint: dict[str, object] = {}
    if product is not None and product.identity_readable:
        name = _review_name(product)
        if name:
            hint["item_name"] = name
    if movement.direction in ("removed", "added"):
        hint["direction"] = "taken" if movement.direction == "removed" else "added"
    if not hint:
        return None
    hint["quantity"] = product.quantity if product is not None else 1
    return hint


def review_note(movement: ClipMovement) -> str | None:
    """The card's sentence for a product the reader saw but whose label it could not read.

    The short name the reader gives from the product's look ("white plastic tub"),
    never a brand, variant or size it could not read. A far camera cannot read most
    labels, and a new product then reached the card nameless although the reader
    had described it. It rides the existing note, which the card shows as text, so
    it is never taken for a room item's name. None for a read label or no product.
    """
    product = movement.product
    if product is None or product.identity_readable:
        return None
    look = " ".join(product.name.split())[:DESCRIPTION_MAX].strip()
    if not look:
        return None
    return f"The label could not be read; it looked like: {look}. Inventory was not changed."


def _clip_evidence(frames: ClipEvidence | None) -> EvidencePairs | None:
    if frames is None:
        return None
    before, after = (decode_frame(frame) for frame in frames)
    return [(before, after)] if before is not None and after is not None else None


@dataclass(frozen=True)
class PipelineConfig:
    # Retain reach samples long enough that one browse cannot acquire drifting
    # entry boundaries and be emitted again as the history moves forward.
    sample_history_s: float = 60.0
    reach: ReachConfig = ReachConfig()
    # Drop a product held toward the lens throughout its reach only when enough
    # visible samples agree. Unknown orientation never establishes this condition.
    toward_lens_share: float = 0.8
    toward_lens_min_judged: int = 2
    # Unless the camera drops nearly every reach that way: then it reads them, capped
    # per hour, until the share falls back (``lens_fallback.py``).
    lens_fallback: LensFallbackConfig = LensFallbackConfig()
    static_palm: StaticPalmConfig = StaticPalmConfig()
    # A second trigger that needs no palm: the watched area moved, then settled
    # different (``shelf_change.py``). None keeps the palm trigger alone.
    shelf_change: ShelfChangeConfig | None = None

    def __post_init__(self) -> None:
        if not math.isfinite(self.sample_history_s) or self.sample_history_s <= 0:
            raise ValueError("pipeline history must be finite and positive")
        if not 0 < self.toward_lens_share <= 1:
            raise ValueError("toward_lens_share must be within (0, 1]")
        if self.toward_lens_min_judged < 1:
            raise ValueError("toward_lens_min_judged must be at least 1")


#: The arm a shelf change is read and published as. Arms count up from 0 and a
#: reach no single arm owns is keyed by its body as ``-1 - body``, so every small
#: negative number is a body's eventually; this one never is.
SHELF_ARM = -(1 << 62)
#: A palm reach this close to a shelf change already stands for it.
SHELF_PALM_SLACK_S = 1.5


def _collapse_arms(
    samples: list[PoseSample],
    area: NormalizedBox,
    min_visibility: float,
    picture_edge_margin: float = 0.0,
) -> list[PoseSample]:
    """Choose one usable hand per track before comparing reach depth.

    Arm IDs keep observations from different hands separate. A weak observation
    must not hide the visible hand or create two results for one tracked action.
    """
    by_body: dict[int, list[PoseSample]] = {}
    for sample in samples:
        by_body.setdefault(sample.person // 2, []).append(sample)

    collapsed: list[PoseSample] = []
    for body, arms in by_body.items():
        selected = max(
            arms,
            key=lambda sample: (
                sample.wrist is not None and sample.wrist_visibility >= min_visibility,
                (
                    depth_in(area, sample.wrist, picture_edge_margin=picture_edge_margin)
                    if sample.wrist is not None
                    else 0.0
                ),
                sample.wrist_visibility,
                sample.elbow_visibility,
            ),
        )
        collapsed.append(replace(selected, person=body))
    return collapsed


def _handling_arm(candidates: list[ReachEvent]) -> ReachEvent | None:
    """The one arm whose reach handled stock, or None when wrists cannot tell.

    One overlapping arm reach is the plain case. Two or more mean the other
    hand was also inside the watched area: a phone, the door, a steadying
    hand. On the test fridge footage that was 22 of 43 events, and refusing
    every one of them silenced the confirmed take. The arm that went deeper
    into the shelf is the one that handled stock. An equal depth cannot be
    resolved from wrists alone, so it stays a question. Never two counts.
    """
    if not candidates:
        return None
    ordered = sorted(candidates, key=lambda reach: reach.peak_depth, reverse=True)
    if len(ordered) > 1 and ordered[1].peak_depth >= ordered[0].peak_depth:
        return None
    return ordered[0]


def _overlapping_reaches(reaches: list[ReachEvent]) -> list[list[ReachEvent]]:
    """Only hands overlapping a handling reach compete to explain that action.

    Start with the deepest remaining reach. A shallow steadying hand can span
    separate return/take reaches; setting it aside must not join those moments.
    """
    groups: list[list[ReachEvent]] = []
    remaining = sorted(reaches, key=lambda reach: (-reach.peak_depth, reach.entry_t))
    while remaining:
        handling = remaining[0]
        group: list[ReachEvent] = []
        separate: list[ReachEvent] = []
        for reach in remaining:
            target = (
                group
                if reach.entry_t <= handling.exit_t and reach.exit_t >= handling.entry_t
                else separate
            )
            target.append(reach)
        groups.append(group)
        remaining = separate
    return sorted(groups, key=lambda group: group[0].entry_t)


@dataclass(frozen=True)
class _CutClip:
    """One reach's clip exactly as it is sent, and the two views kept as its evidence."""

    parts: list[dict[str, Any]]
    start_t: float
    evidence_frames: ClipEvidence | None

    @property
    def retained_bytes(self) -> int:
        views = self.evidence_frames or ()
        return sum(len(part["jpeg_b64"]) for part in self.parts) + sum(
            len(view.jpeg) for view in views
        )


@dataclass
class _PendingClip:
    """A closed reach whose clip is still recording its trail."""

    recorder: ReachClipRecorder
    person: int
    event_t: float
    entry_t: float
    exit_t: float
    captured_at: str
    # Set once by _cut_clip: the clip as sent, or why it cannot be cut.
    clip: _CutClip | None = field(default=None, repr=False)
    cut_error: Exception | None = field(default=None, repr=False)

    @property
    def key(self) -> ReachKey:
        return self.person, self.recorder.entry_t


@dataclass(frozen=True)
class _ClipReading:
    """How a movement one reach's clip showed is published: as that reach, read by that model."""

    event_t: float
    captured_at: str
    model_id: str
    policy_id: str
    reach: tuple[float, float]
    clip_start_t: float
    evidence_frames: ClipEvidence | None = field(default=None, repr=False)


class CameraReachPipeline:
    """Stateful reach recognizer for exactly one camera/room assignment."""

    def __init__(
        self,
        *,
        camera_id: str,
        room_id: str,
        config_revision: str,
        monitoring_box: NormalizedBox,
        pose_sampler: PoseSampler,
        clip_recognizer: ClipRecognizer,
        result_sink: ResultSink,
        result_latency_sink: Callable[[float], None] | None = None,
        evidence_recorder: EvidenceRecorder | None = None,
        config: PipelineConfig | None = None,
        monotonic: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], datetime] = lambda: datetime.now(tz=UTC),
        request_id_factory: Callable[[], str] = lambda: str(uuid.uuid4()),
        semantic_submit: Callable[[SemanticTask], bool] | None = None,
        pose_model_id: str | None = None,
        is_current: Callable[[], bool] = lambda: True,
        clip_config: ClipConfig | None = None,
        silent_losses: LossSink | None = None,
        questions_by_cause: LossSink | None = None,
        lens_fallback: LensFallback | None = None,
        scene_check: SceneCheck | None = None,
        read_pause: Callable[[], str | None] = lambda: None,
        on_refusal: Callable[[int, str | None], None] | None = None,
        activity: Callable[[str, int], None] | None = None,
    ) -> None:
        if not camera_id or not room_id or not config_revision:
            raise ValueError("camera_id, room_id, and config_revision are required")
        self._camera_id = camera_id
        self._room_id = room_id
        self._config_revision = config_revision
        self._area = monitoring_box
        self._config = config or PipelineConfig()
        self._shelf = (
            ShelfChangeDetector(self._config.shelf_change)
            if self._config.shelf_change is not None
            else None
        )
        # The camera's, kept by the runtime across rebuilt pipelines. Its settings are
        # the ones clip_policy_id names, so one kept for others is refused.
        if lens_fallback is None:
            lens_fallback = LensFallback(self._config.lens_fallback)
        elif lens_fallback.config != self._config.lens_fallback:
            raise ValueError("the lens fallback was made for other settings")
        self._lens_fallback = lens_fallback
        self._scene_check = scene_check
        self._pose_sampler = pose_sampler
        self._result_sink = result_sink
        self._result_latency_sink = result_latency_sink
        self._evidence_recorder = evidence_recorder
        self._monotonic = monotonic
        self._wall_clock = wall_clock
        self._request_id_factory = request_id_factory
        self._samples: list[PoseSample] = []
        self._arm_samples: list[PoseSample] = []
        self._frame_times: deque[float] = deque(maxlen=1024)
        self._last_trigger_log_t: float | None = None
        self._emitted_until: dict[int, float] = {}
        self._acted: set[tuple[int, float]] = set()
        # (arm, end) of each reach decided while a partner hand was still in the
        # shelf, and whether it was settled without a reading (shown to the lens).
        self._decided_early: dict[tuple[int, float], bool] = {}
        #: A wrong suppression is silent, so expose this counter in diagnostics: every
        #: reach set aside as shown to the lens, by the rule or over the fallback's cap.
        self.reaches_held_to_lens = 0
        #: Broken movements attributed to this reach are preserved as questions.
        self.clip_movements_invalid = 0
        # Shared with every camera and the transport for the heartbeat. Counting
        # never changes a decision or an input to clip_policy_id.
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        # Why each question was asked, shared the same way. The card never says.
        self._questions_by_cause = (
            questions_by_cause if questions_by_cause is not None else LossCounters(QUESTION_CAUSES)
        )
        self._semantic_submit = semantic_submit
        self._pose_model_id = pose_model_id
        self._is_current = is_current
        self._clip_recognizer = clip_recognizer
        self._read_pause = read_pause
        self._on_refusal = on_refusal
        self._activity = activity if activity is not None else lambda _key, _count: None
        self._clip_config = clip_config or ClipConfig()
        # Open as soon as the segmenter notices a reach, while its lead-up is in
        # the look-back. Closed clips wait only for their bounded trail.
        self._clips: dict[int, dict[float, ReachClipRecorder]] = {}
        self._pending_clips: list[_PendingClip] = []
        # abandon() can come from another thread while this pipeline still reads
        # its last frame, so closed reaches change hands under this lock and each
        # one never sent is counted exactly once.
        self._pending_lock = threading.Lock()
        self._abandoned = False
        self._attribution: MovementAttribution[_ClipReading] = MovementAttribution(
            slack_s=self._clip_config.window_slack_s,
            tolerance_s=self._clip_config.every_s,
            same_movement_s=self._clip_config.same_movement_s,
            clip_context_s=self._clip_config.lead_s + self._clip_config.trail_s,
        )

    def _captured_at(self, event_t: float) -> str:
        age = max(0.0, self._monotonic() - event_t)
        return (self._wall_clock() - timedelta(seconds=age)).isoformat()

    def _publish_result(self, payload: dict[str, object], event_t: float) -> bool:
        """Hand one result to the journal; False when it was stale and not taken."""
        if not self._is_current():
            return False
        if self._result_sink(payload) is False:
            return False
        if self._result_latency_sink is not None:
            self._result_latency_sink(max(0.0, self._monotonic() - event_t))
        return True

    def _emit_unidentified(
        self,
        event_t: float,
        crops: EvidencePairs | None = None,
        captured_at: str | None = None,
        *,
        cause: str = "unspecified",
        note: str | None = None,
        review: dict[str, object] | None = None,
    ) -> None:
        """Ask a person about this moment; ``cause`` is counted, never sent on the card.

        ``review`` carries what the reading did tell (see :func:`review_hint`), so
        the card comes prefilled and asks only what is missing.
        """
        if not self._is_current():
            return
        request_id = self._request_id_factory()
        pairs = (
            self._evidence_recorder(request_id, crops)
            if self._evidence_recorder is not None and crops is not None
            else 0
        )
        if self._publish_result(
            {
                "camera_id": self._camera_id,
                "room_id": self._room_id,
                "agent_request_id": request_id,
                "captured_at": captured_at or self._captured_at(event_t),
                "config_revision": self._config_revision,
                "outcome": "unidentified_grab",
                "note": question_note(None) if note is None else note,
                **({"review": review} if review else {}),
                **({"evidence": {"pairs": pairs}} if pairs else {}),
            },
            event_t,
        ):
            # A failed read counts where it failed and the total, in one step.
            self._questions_by_cause.add_together(
                (cause, "read_failed") if cause in READ_FAILED_CAUSES else (cause,)
            )

    def _clip_for(self, arm: int, entry_t: float) -> ReachClipRecorder | None:
        """Find the same reach even when its entry aged out of the sample history."""
        clips = self._clips.get(arm, {})
        near = [
            stamp
            for stamp, clip in clips.items()
            if abs(stamp - entry_t) <= self._config.reach.join_gap_s
            or (
                clip.exit_t is None
                and clip.observed_exit_t is not None
                and stamp <= entry_t <= clip.observed_exit_t
            )
        ]
        return clips[min(near, key=lambda stamp: abs(stamp - entry_t))] if near else None

    def _retire_arm(self, arm: int) -> None:
        """Forget a still spot, keeping every observation of its real partner."""
        point = next(
            (
                sample.wrist
                for sample in reversed(self._arm_samples)
                if sample.person == arm and sample.wrist is not None
            ),
            None,
        )
        for entry_t in self._clips.pop(arm, {}):
            self._publish_passed_on(self._attribution.forget((arm, entry_t)))
        self._arm_samples = [sample for sample in self._arm_samples if sample.person != arm]
        self._decided_early = {
            key: value for key, value in self._decided_early.items() if key[0] != arm
        }
        self._acted = {key for key in self._acted if key[0] != arm}
        body = arm // 2
        by_time: dict[float, list[PoseSample]] = {}
        for sample in self._arm_samples:
            if sample.person // 2 == body:
                by_time.setdefault(sample.t, []).append(sample)
        self._samples = [sample for sample in self._samples if sample.person != body]
        for samples in by_time.values():
            self._samples.extend(
                _collapse_arms(
                    samples,
                    self._area,
                    self._config.reach.sustain_visibility,
                    self._config.reach.picture_edge_margin,
                )
            )
        self._samples.sort(key=lambda sample: sample.t)
        self._activity("static_palms", 1)
        if point is not None:
            logger.info(
                "camera still palm ignored: camera_id=%s x=%.2f y=%.2f", self._camera_id, *point
            )

    def _set_aside(self, reaches: list[ReachEvent], *, settled: bool) -> None:
        """These arm reaches will never be read: stop their clips and never act on them.

        The other arm's overlapping reach (a hand steadying itself on the shelf)
        is not read, and its recorder would
        otherwise take the newest frame until the history forgot the reach. What
        a neighbour's clip left to such a reach goes back to that neighbour. A
        ``settled`` reach was decided without its clip (staff are asked, or it
        was a product shown to the camera) and still answers for its moment.
        """
        for reach in reaches:
            recorder = self._clip_for(reach.person, reach.entry_t)
            if recorder is not None:
                self._clips[reach.person].pop(recorder.entry_t, None)
                key = (reach.person, recorder.entry_t)
                self._publish_passed_on(
                    self._attribution.settle(key, entry_t=recorder.entry_t, exit_t=reach.exit_t)
                    if settled
                    else self._attribution.forget(key)
                )
            self._acted.add((reach.person, reach.exit_t))

    def _set_aside_outranked(
        self, fresh: list[ReachEvent], candidates: list[ReachEvent]
    ) -> list[ReachEvent]:
        """Set aside each ended reach that a deeper partner reach, decided first, outranks.

        Its hand was still in the shelf when the reach beside it was decided and
        never went as deep: it was steadying itself, and is set aside as it would
        have been had both ended together (``settled`` as that decision was). A
        hand that went deeper is decided on its own. A partner dropped as shown
        to the lens cannot outrank an independently eligible non-lens hand, or
        one that peaked before the product was raised. Returns the reaches left.
        """
        kept: list[ReachEvent] = []
        for reach in fresh:
            rivals = [
                other
                for other in candidates
                if (other.person, other.exit_t) in self._decided_early
                and other.peak_depth >= reach.peak_depth
                and other.entry_t <= reach.exit_t
                and other.exit_t >= reach.entry_t
                and not (
                    self._decided_early[(other.person, other.exit_t)]
                    and (reach.peak_t < other.entry_t or not self._held_to_lens(reach))
                )
            ]
            if not rivals:
                kept.append(reach)
                continue
            deepest = max(rivals, key=lambda other: other.peak_depth)
            self._set_aside([reach], settled=self._decided_early[(deepest.person, deepest.exit_t)])
        return kept

    def _follow_clips(self, t: float, buffer: RollingFrameBuffer) -> None:
        """Open a clip for each new reach, feed every open clip, send the ones due."""
        horizon = t - self._config.sample_history_s
        # Preserve a long reach's lead-up while any of the same reach is still
        # in history. Its recorder already bounds and thins frames independently.
        # A closed one keeps its recorder until it is sent.
        closed = [pending.recorder for pending in self._pending_clips]
        for arm, clips in self._clips.items():
            for stamp, clip in list(clips.items()):
                observed_until = clip.observed_exit_t if clip.observed_exit_t is not None else stamp
                if observed_until < horizon and not any(clip is recorder for recorder in closed):
                    del clips[stamp]
                    self._publish_passed_on(self._attribution.forget((arm, stamp)))
        self._clips = {arm: clips for arm, clips in self._clips.items() if clips}
        self._attribution.prune(oldest_entry_t=horizon)
        for reach in segment_reaches(self._arm_samples, self._area, self._config.reach):
            # A reach acted on, or one that ended within a body reach already
            # reported, has had its clip sent or dropped. Its samples stay for the
            # history's length and the end reported for it can move as they age,
            # so the exact (arm, end) it was acted on under is not enough.
            if (reach.person, reach.exit_t) in self._acted or reach.exit_t <= (
                self._emitted_until.get(reach.person // 2, -math.inf)
            ):
                continue
            recorder = self._clip_for(reach.person, reach.entry_t)
            if recorder is None:
                recorder = ReachClipRecorder.open(
                    entry_t=reach.entry_t, buffer=buffer, config=self._clip_config
                )
                self._clips.setdefault(reach.person, {})[reach.entry_t] = recorder
            # A later trough can shorten the previous segment. Use its current
            # end, not a running maximum that would absorb the new split reach.
            recorder.observed_exit_t = reach.exit_t
            # Where each reach that may be read is now, so a neighbour read first
            # leaves it only what is nearer it. It is open until enough samples
            # past its end say the hand stayed out.
            trailing = sum(
                1
                for sample in self._arm_samples
                if sample.person == reach.person and sample.t > reach.end_t
            )
            self._attribution.track(
                (reach.person, recorder.entry_t),
                entry_t=recorder.entry_t,
                exit_t=reach.exit_t if trailing >= self._config.reach.close_samples else math.inf,
            )
        # Every frame buffered since each clip last looked, not only the newest:
        # this runs once per frame recognition reads, and recognition falls
        # behind the monitor whenever cameras share its worker.
        if self._clips:
            window = buffer.window()
            for clips in self._clips.values():
                for clip in clips.values():
                    clip.catch_up(window)
        with self._pending_lock:
            due = [pending for pending in self._pending_clips if pending.recorder.due(t)]
            self._pending_clips = [p for p in self._pending_clips if p not in due]
        for pending in due:
            pending.recorder.finish()
            self._clips.get(pending.person, {}).pop(pending.recorder.entry_t, None)
            self._submit_clip(pending)

    def _follow_shelf(self, frame: np.ndarray, t: float, buffer: RollingFrameBuffer) -> None:
        """Read a shelf change no palm reach stands for, as its own reach.

        A clip starts recording when the area starts moving, from the look-back, and
        is dropped when it settles unchanged. A change that a palm reach of this camera
        already covers is left to that reach, so one action is read once.
        """
        detector, config = self._shelf, self._config.shelf_change
        if detector is None or config is None:
            return
        current = area_map(frame, self._area, config.map_width)
        if current is None:
            return
        event = detector.observe(current, t)
        if isinstance(event, ShelfOnset):
            self._clips.setdefault(SHELF_ARM, {})[event.t] = ReachClipRecorder.open(
                entry_t=event.t, buffer=buffer, config=self._clip_config
            )
            return
        if isinstance(event, ShelfSettled):
            self._clips.get(SHELF_ARM, {}).pop(event.entry_t, None)
            return
        if not isinstance(event, ShelfChange):
            return
        covered = any(
            reach.entry_t <= event.exit_t + SHELF_PALM_SLACK_S
            and reach.exit_t >= event.entry_t - SHELF_PALM_SLACK_S
            for reach in segment_reaches(self._arm_samples, self._area, self._config.reach)
        )
        if covered:
            self._clips.get(SHELF_ARM, {}).pop(event.entry_t, None)
            logger.info("camera shelf change left to its palm reach: camera_id=%s", self._camera_id)
            return
        logger.info(
            "camera shelf change: camera_id=%s seconds=%.1f share=%.3f",
            self._camera_id,
            event.exit_t - event.entry_t,
            event.share,
        )
        self._recognise_clip(
            person=SHELF_ARM,
            event_t=event.exit_t,
            entry_t=event.entry_t,
            exit_t=event.exit_t,
            buffer=buffer,
        )

    def _recognise_clip(
        self,
        *,
        person: int,
        event_t: float,
        entry_t: float,
        exit_t: float,
        buffer: RollingFrameBuffer,
    ) -> None:
        self._activity("reaches_closed", 1)
        recorder = self._clip_for(person, entry_t)
        if recorder is None:
            # The reach opened and closed between two frames of the segmenter's
            # report; record what the look-back still holds.
            recorder = ReachClipRecorder.open(
                entry_t=entry_t, buffer=buffer, config=self._clip_config
            )
            self._clips.setdefault(person, {})[entry_t] = recorder
        recorder.close(exit_t=exit_t)
        self._attribution.track((person, recorder.entry_t), entry_t=recorder.entry_t, exit_t=exit_t)
        pending = _PendingClip(
            recorder=recorder,
            person=person,
            event_t=event_t,
            entry_t=recorder.entry_t,
            exit_t=exit_t,
            captured_at=self._captured_at(event_t),
        )
        with self._pending_lock:
            if not self._abandoned:
                self._pending_clips.append(pending)
                return
        # Closed by the frame being read when this pipeline was abandoned: never sent.
        self._silent_losses.add("discarded_on_reset")

    def _submit_clip(self, pending: _PendingClip) -> None:
        task = SemanticTask(
            lane=self._camera_id,
            process=lambda work: self._read_clip(work, pending),
            is_current=self._is_current,
            clip_bytes=max(1, pending.recorder.retained_bytes),
            prepare=lambda: self._cut_clip(pending),
        )
        if self._semantic_submit is None:
            task.process(task)
        elif not self._semantic_submit(task):
            self._ask_unread(pending, cause="queue_full")

    def _ask_unread(
        self,
        pending: _PendingClip,
        crops: EvidencePairs | None = None,
        *,
        cause: str,
        note: str | None = None,
    ) -> None:
        """A reach whose clip cannot be read is one question, and it stands for its moment.

        Its neighbours' clips may show the same action; publishing that as well
        would turn one action into a question and a change.
        """
        self._publish_passed_on(
            self._attribution.settle(pending.key, entry_t=pending.entry_t, exit_t=pending.exit_t)
        )
        if self._is_current():
            self._emit_unidentified(
                pending.event_t,
                crops=crops,
                captured_at=pending.captured_at,
                cause=cause,
                note=note,
            )
        else:
            self._silent_losses.add("discarded_on_reset")

    def _publish_passed_on(self, movements: list[tuple[_ClipReading, ClipMovement]]) -> None:
        """Movements a reach left to a neighbour that never answered for them."""
        for reading, movement in movements:
            self._publish_clip_movement(reading, movement)

    def _publish_clip_movement(self, reading: _ClipReading, movement: ClipMovement) -> None:
        if not self._is_current():
            return
        crops = _clip_evidence(reading.evidence_frames)
        candidate = movement_candidate(movement)
        if candidate.reason != "observed_movement":
            self._emit_unidentified(
                reading.event_t,
                crops=crops,
                captured_at=reading.captured_at,
                cause="movement_unreadable",
                note=review_note(movement),
                review=review_hint(movement),
            )
            return
        request_id = self._request_id_factory()
        pairs = (
            self._evidence_recorder(request_id, crops)
            if self._evidence_recorder is not None and crops is not None
            else 0
        )
        self._publish_result(
            build_semantic_result(
                candidate,
                camera_id=self._camera_id,
                room_id=self._room_id,
                request_id=request_id,
                captured_at=reading.captured_at,
                config_revision=self._config_revision,
                model_id=reading.model_id,
                policy_id=reading.policy_id,
                evidence_pairs=pairs,
            ),
            reading.event_t,
        )

    def _cut_clip(self, pending: _PendingClip) -> int:
        """Cut the clip the cloud will read, then let the look-back frames go.

        The clip worker runs this as soon as the reach's trail is recorded, so a
        reach waiting behind a slow read holds only what it will send (the
        cropped, downscaled JPEGs ``encode_clip`` makes) and its two evidence
        views, not the camera's full-resolution frames. Cutting before the read
        changes no byte sent: the recorder is finished, so its frames are fixed.
        Returns the bytes the reach retains. A clip that cannot be cut keeps its
        error, and ``_read_clip`` asks about the reach in its turn.
        """
        if pending.clip is None and pending.cut_error is None:
            frames = pending.recorder.frames()
            try:
                parts = encode_clip(frames, area=self._area, config=self._clip_config)
                t0 = frames[0].t
                if pending.exit_t < t0:
                    # The look-back no longer holds this reach: ask, without an
                    # upload the cloud would refuse.
                    raise ValueError("the clip starts after its reach ended")
                evidence_frames = (
                    _clip_evidence_frames(
                        parts, max(0.0, pending.entry_t - t0), pending.exit_t - t0
                    )
                    if self._evidence_recorder is not None
                    else None
                )
            except Exception as error:  # noqa: BLE001 — asked about in its turn, never lost
                # Drop the traceback: its frames would keep the decoded images alive.
                pending.cut_error = error.with_traceback(None)
            else:
                pending.clip = _CutClip(parts, t0, evidence_frames)
                # Keep the reach's identity, not the frames it was cut from.
                recorder = pending.recorder
                pending.recorder = ReachClipRecorder(
                    entry_t=recorder.entry_t, config=recorder.config, exit_t=recorder.exit_t
                )
                pending.recorder.finish()
        if pending.clip is not None:
            return pending.clip.retained_bytes
        return max(1, pending.recorder.retained_bytes)

    def _read_clip(self, work: SemanticTask, pending: _PendingClip) -> None:
        """Send the clip, then turn each movement this reach answers for into a result."""
        if not work.is_current():
            self._silent_losses.add("discarded_on_reset")
            return
        self._cut_clip(pending)  # already cut when the clip worker took the reach
        clip = pending.clip
        evidence_frames = clip.evidence_frames if clip is not None else None
        # The step under way when a read fails names it in the log and the heartbeat.
        stage = "cut"
        try:
            if clip is None:
                raise pending.cut_error or ValueError("the clip could not be cut")
            if paused := self._read_pause():
                self._ask_unread(
                    pending,
                    _clip_evidence(evidence_frames),
                    cause="read_paused",
                    note=question_note(paused),
                )
                return
            t0 = clip.start_t
            stage = "send"
            logger.info(
                "camera clip read started: camera_id=%s captured_at=%s frames=%d",
                self._camera_id,
                pending.captured_at,
                len(clip.parts),
            )
            self._activity("reaches_sent", 1)
            reply = self._clip_recognizer.recognize(
                {
                    "camera_id": self._camera_id,
                    "room_id": self._room_id,
                    "config_revision": self._config_revision,
                    "agent_request_id": self._request_id_factory(),
                    "captured_at": pending.captured_at,
                    "area": asdict(self._area),
                    "sampling": {
                        "every_s": self._clip_config.every_s,
                        "max_edge": self._clip_config.max_edge,
                        "jpeg_quality": self._clip_config.jpeg_quality,
                    },
                    "reach": {
                        # A reach begun before the look-back's oldest frame
                        # starts, as far as this clip can show, at its start.
                        "entry_s": round(max(0.0, pending.entry_t - t0), 3),
                        "exit_s": round(pending.exit_t - t0, 3),
                    },
                    "frames": clip.parts,
                }
            )
            stage = "contract"
            reading = ClipRecognition.model_validate(reply)
            self._activity("reads", 1)
            if reading.movements:
                self._activity("reads_with_movement", 1)
        except Exception as error:  # noqa: BLE001 — a recognizer fault must not silence the reach
            failure = _read_failure(stage, error)
            # One line per failed read, even one a reset then discards: without it
            # the heartbeat's count is all anyone sees.
            logger.warning("camera clip read failed: %s", failure.describe(self._camera_id))
            if not work.is_current():
                self._silent_losses.add("discarded_on_reset")
                return
            if failure.status is not None and self._on_refusal is not None:
                try:
                    self._on_refusal(failure.status, failure.code)
                except Exception as handler_error:  # noqa: BLE001 — still publish the question
                    logger.warning(
                        "camera clip refusal handler failed (%s)", type(handler_error).__name__
                    )
            response = classify_recognize_refusal(failure.status, failure.code)
            if response.kind == "pause_reads":
                reason = response.reason
            elif failure.cause == "read_failed_network":
                reason = "offline"
            else:
                reason = None
            self._ask_unread(
                pending,
                _clip_evidence(evidence_frames),
                cause=failure.cause,
                note=question_note(reason),
            )
            return
        logger.info(
            "camera clip read completed: camera_id=%s captured_at=%s movements=%d",
            self._camera_id,
            pending.captured_at,
            len(reading.movements),
        )
        if not work.is_current():
            self._silent_losses.add("discarded_on_reset")
            return
        if not reading.movements:
            self._silent_losses.add("empty_reply")
        sightings: list[Sighting] = []
        for raw in reading.movements:
            seconds, movement, fault = read_movement_with_fault(raw)
            if fault is not None:
                self._silent_losses.add(fault)
            sightings.append(Sighting(None if seconds is None else t0 + seconds, movement))
        this_reading = _ClipReading(
            event_t=pending.event_t,
            captured_at=pending.captured_at,
            model_id=reading.model_id,
            reach=(pending.entry_t, pending.exit_t),
            clip_start_t=t0,
            evidence_frames=evidence_frames,
            policy_id=clip_policy_id(
                cloud_policy_id=reading.policy_id,
                pose_model_id=self._pose_model_id,
                pipeline=asdict(self._config),
                clip=self._clip_config,
            ),
        )
        # Each movement is checked after it is known whose it is, so a broken one
        # (another person's, or outside this reach) never costs this reach.
        claim = self._attribution.claim(
            pending.key,
            entry_t=pending.entry_t,
            exit_t=pending.exit_t,
            clip_start_t=t0,
            clip_end_t=t0 + float(clip.parts[-1]["t"]),
            sightings=sightings,
            context=this_reading,
        )
        self._silent_losses.add("outside_window", claim.outside_window)
        movements = [sighting.movement for sighting in claim.own if sighting.movement is not None]
        if broken := len(claim.own) - len(movements):
            self.clip_movements_invalid += broken
            # A valid take does not explain a separate unreadable return. Keep
            # the valid movements and ask once about the unresolved part.
            self._emit_unidentified(
                pending.event_t,
                crops=_clip_evidence(evidence_frames),
                captured_at=pending.captured_at,
                cause="movement_invalid",
            )
        for movement in movements:
            self._publish_clip_movement(this_reading, movement)
        self._publish_passed_on(claim.others)

    def _held_to_lens(self, reach: ReachEvent) -> bool:
        """The hand pointed its knuckles at the lens for (nearly) the whole reach."""
        judged = [
            sample.toward_lens
            for sample in self._arm_samples
            if sample.person == reach.person
            and reach.entry_t <= sample.t <= reach.exit_t
            and sample.wrist is not None
            and sample.wrist_visibility >= self._config.reach.sustain_visibility
            and sample.toward_lens is not None
        ]
        return len(judged) >= self._config.toward_lens_min_judged and sum(
            judged
        ) >= self._config.toward_lens_share * len(judged)

    def _drops_held_to_lens(self, reach: ReachEvent) -> bool:
        """Whether this handling reach is set aside as a product shown to the camera.

        The rule decides, unless this camera's own recent reaches say the rule is
        wrong here: then a reach it would drop is read like any other, while the
        hour's fallback reads last (``LensFallback``). Each way is counted.
        """
        engaged = self._lens_fallback.engaged
        decision = self._lens_fallback.decide(self._held_to_lens(reach), t=reach.exit_t)
        if self._lens_fallback.engaged != engaged:
            # Rare, and the heartbeat's counts cannot say when: one line each way.
            logger.warning(
                "toward-lens fallback %s: camera_id=%s",
                "engaged" if not engaged else "released",
                self._camera_id,
            )
        if decision == "read":
            return False
        if decision == "sent":
            self._silent_losses.add("held_to_lens_sent")
            return False
        self.reaches_held_to_lens += 1
        self._silent_losses.add("held_to_lens" if decision == "held" else "held_to_lens_capped")
        return True

    def clips_in_progress(self) -> int:
        """Reaches being recorded, or closed and recording their trail, not yet queued.

        Safe from any thread: each ``list`` copy is taken whole under the GIL,
        so a frame thread opening or sending a clip meanwhile cannot break the
        count. An update's quiet check reads it; nothing decides on it here.
        """
        with self._pending_lock:
            if self._abandoned:
                return 0
            recorders = {id(pending.recorder) for pending in self._pending_clips}
        for clips in list(self._clips.values()):
            recorders.update(id(recorder) for recorder in list(clips.values()))
        return len(recorders)

    def abandon(self) -> None:
        """This pipeline will see no more frames (its camera or readiness changed).

        A closed reach still recording its trail, or one that the frame being
        read closes after this, will never be sent; count each once. Reaches
        still open were never reported and are not counted. A movement a read
        neighbour's clip left to a reach that will now never be read was read
        already: count it too. Safe to call from any thread, and more than once.
        """
        with self._pending_lock:
            self._abandoned = True
            unsent, self._pending_clips = len(self._pending_clips), []
        self._silent_losses.add("discarded_on_reset", unsent + len(self._attribution.abandon()))

    def process_frame(
        self,
        frame: np.ndarray,
        *,
        t: float,
        buffer: RollingFrameBuffer,
    ) -> int:
        """Process one locally decoded frame and return emitted result count."""
        if not math.isfinite(t):
            raise ValueError("frame timestamp must be finite")
        raw_samples = self._pose_sampler.sample(frame, t)
        if isinstance(self._pose_sampler, StaticArmSource):
            for arm in self._pose_sampler.take_static_arms():
                self._retire_arm(arm)
        samples = _collapse_arms(
            raw_samples,
            self._area,
            self._config.reach.sustain_visibility,
            self._config.reach.picture_edge_margin,
        )
        self._arm_samples.extend(raw_samples)
        self._samples.extend(samples)
        cutoff = t - self._config.sample_history_s
        self._samples = [sample for sample in self._samples if sample.t >= cutoff]
        self._arm_samples = [sample for sample in self._arm_samples if sample.t >= cutoff]
        self._frame_times.append(t)
        while self._frame_times and self._frame_times[0] < cutoff:
            self._frame_times.popleft()
        # Hand track ids increase for the life of the 24/7 process. Once a
        # person's last sample ages out, no future reach can share that track,
        # so its duplicate-suppression marker must age out too. Otherwise every
        # completed/reacquired reach leaves one permanent dictionary entry.
        retained_people = {sample.person for sample in self._samples}
        self._emitted_until = {
            person: until
            for person, until in self._emitted_until.items()
            if person in retained_people
        }
        self._acted = {(arm, exit_t) for arm, exit_t in self._acted if exit_t >= cutoff}
        self._decided_early = {
            key: settled for key, settled in self._decided_early.items() if key[1] >= cutoff
        }
        self._follow_clips(t, buffer)
        self._follow_shelf(frame, t, buffer)

        emitted = 0
        for event in segment_reaches(self._samples, self._area, self._config.reach):
            if event.exit_t <= self._emitted_until.get(event.person, float("-inf")):
                continue
            # segment_reaches intentionally exposes the current EOF window for
            # pure callers. Runtime emission must wait for the configured run
            # of inactive samples, otherwise the first one-frame wrist dropout
            # would be reported as a completed grab.
            trailing = sum(
                1
                for sample in self._samples
                if sample.person == event.person and sample.t > event.end_t
            )
            # Collapse only to notice activity per body. Recognition must use
            # an independently segmented, single-arm reach: per-frame arm choice
            # can flicker even while one real hand remains clearly tracked.
            arm_samples = [s for s in self._arm_samples if s.person // 2 == event.person]
            candidates = [
                reach
                for reach in segment_reaches(arm_samples, self._area, self._config.reach)
                if reach.entry_t <= event.exit_t and reach.exit_t >= event.entry_t
            ]
            still_open = [
                reach
                for reach in candidates
                if sum(s.person == reach.person and s.t > reach.end_t for s in arm_samples)
                < self._config.reach.close_samples
            ]
            # A hand resting in the shelf (steadying itself on the edge) keeps its
            # body's reach open. Waiting for it held back the other hand's take
            # until it left: the take's clip thinned, and after the history's
            # minute it was never read (audit helper-3). An arm reach that has
            # ended is decided now when it went deeper than every hand still in
            # beside it has gone so far, as the depth rule would decide once they
            # ended too; otherwise it waits for them. A partner currently shown
            # to the lens cannot hold up an eligible non-lens hand's own take.
            # Its open reach stays alive and is judged normally when it ends.
            waiting = trailing < self._config.reach.close_samples or bool(still_open)
            # A body reach can be cut again after it was reported (one hand resting
            # in the area while the other is briefly lost makes a dip), and the arm
            # reach behind it is still there: acting on it again reports one take
            # twice. A body reach with nothing new behind it is already reported.
            fresh = self._set_aside_outranked(
                [
                    reach
                    for reach in candidates
                    if reach not in still_open and (reach.person, reach.exit_t) not in self._acted
                ],
                candidates,
            )
            if not waiting and candidates and not fresh:
                self._emitted_until[event.person] = max(
                    [event.exit_t, *(reach.exit_t for reach in candidates)]
                )
                continue
            if not waiting and not fresh:
                # Per-frame arm choice kept changing; the reader can still use
                # the whole watched area. Body keys are separate from arm keys.
                self._recognise_clip(
                    person=-1 - event.person,
                    event_t=event.exit_t,
                    entry_t=event.entry_t,
                    exit_t=event.exit_t,
                    buffer=buffer,
                )
                emitted += 1
            for group in _overlapping_reaches(fresh):
                remaining = list(group)
                while remaining:
                    reach = _handling_arm(remaining)
                    if waiting and (
                        reach is None
                        or any(
                            other.peak_depth >= reach.peak_depth
                            and other.entry_t <= reach.exit_t
                            and other.exit_t >= reach.entry_t
                            and not (self._held_to_lens(other) and not self._held_to_lens(reach))
                            for other in still_open
                        )
                    ):
                        break
                    if reach is None:
                        # Simultaneous hands tied in depth still need one question.
                        self._emit_unidentified(max(r.exit_t for r in remaining), cause="tied_arms")
                        self._set_aside(remaining, settled=True)
                        emitted += 1
                        break
                    dropped = self._drops_held_to_lens(reach)
                    if waiting:
                        # The partner hands still in the shelf answer to this decision.
                        self._decided_early[(reach.person, reach.exit_t)] = dropped
                    if dropped:
                        # Showing a product does not prove the other hand was only
                        # helping: a non-lens hand can take stock at the same time.
                        # Judge that eligible reach independently, as well as a hand
                        # that peaked before the product was raised. Use the pure
                        # orientation rule here; only a selected reach spends fallback.
                        own = [
                            other
                            for other in remaining
                            if other is not reach
                            and (other.peak_t < reach.entry_t or not self._held_to_lens(other))
                        ]
                        self._set_aside(
                            [other for other in remaining if other not in own], settled=True
                        )
                        remaining = own
                        continue
                    self._set_aside(
                        [other for other in remaining if other is not reach], settled=False
                    )
                    self._recognise_clip(
                        person=reach.person,
                        event_t=reach.exit_t,
                        entry_t=reach.entry_t,
                        exit_t=reach.exit_t,
                        buffer=buffer,
                    )
                    self._acted.add((reach.person, reach.exit_t))
                    emitted += 1
                    break
            if not waiting:
                self._emitted_until[event.person] = max(
                    [event.exit_t, *(reach.exit_t for reach in candidates)]
                )
        self._log_trigger_window(frame, t)
        return emitted

    def _observe_scene(self, frame: np.ndarray, t: float) -> None:
        if self._scene_check is None:
            return
        quiet = not any(
            sample.t == t
            and sample.wrist is not None
            and sample.wrist_visibility >= self._config.reach.open_visibility
            for sample in self._arm_samples
        )
        step = self._scene_check.observe(frame, t, quiet=quiet)
        if step.checked and step.state in {"moved", "steady"}:
            self._activity(f"scene_checks_{step.state}", 1)
        if step.changed and step.state == "moved":
            report = self._scene_check.report()
            logger.warning(
                "camera view moved: camera_id=%s shift_x=%.2f shift_y=%.2f",
                self._camera_id,
                report["shift_x"],
                report["shift_y"],
            )
            self._activity("scene_moves", 1)
        elif step.changed and step.state in {"steady", "unclear"}:
            logger.info("camera view %s: camera_id=%s", step.state, self._camera_id)

    def _log_trigger_window(self, frame: np.ndarray, t: float) -> None:
        self._observe_scene(frame, t)
        if (
            self._last_trigger_log_t is not None
            and t - self._last_trigger_log_t < _TRIGGER_LOG_INTERVAL_S
        ):
            return
        self._last_trigger_log_t = t
        diagnostics = ReachDiagnostics()
        segment_reaches(self._arm_samples, self._area, self._config.reach, diagnostics=diagnostics)
        self._activity("trigger_windows", 1)
        # Successive snapshots overlap: count windows with a signal, never sum
        # their samples or candidates as if they were new events.
        for key, count in (
            ("windows_observed_palm", diagnostics.observed_palms),
            ("windows_confident_palm", diagnostics.confident_palms),
            ("windows_inside_palm", diagnostics.inside_palms),
            ("windows_inside_low_palm", diagnostics.inside_low_palms),
            ("windows_short_candidate", diagnostics.short_candidates),
            ("windows_shallow_candidate", diagnostics.shallow_candidates),
            ("windows_eligible_candidate", diagnostics.eligible_candidates),
        ):
            if count > 0:
                self._activity(key, 1)
        times = list(self._frame_times)
        gap = max((b - a for a, b in zip(times, times[1:], strict=False)), default=0.0)
        with self._pending_lock:
            pending = len(self._pending_clips)
        logger.info(
            "camera trigger window: camera_id=%s captured_at=%s window_s=%.3f "
            "width=%d height=%d frames=%d max_gap_s=%.3f %s "
            "recording_clips=%d pending_clips=%d held_to_lens_total=%d",
            self._camera_id,
            self._captured_at(t),
            t - times[0],
            frame.shape[1],
            frame.shape[0],
            len(times),
            gap,
            " ".join(f"{key}={value}" for key, value in asdict(diagnostics).items()),
            sum(len(clips) for clips in self._clips.values()),
            pending,
            self.reaches_held_to_lens,
        )
