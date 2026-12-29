"""Agent orchestrator / state machine (spec §3.1). Wires pairing + the running
cycle. All I/O is injected so the transitions are unit-tested; main() wires the
real deps. Tokens and camera credentials are never logged."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import signal
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Never, Protocol
from urllib.parse import urlsplit
from uuid import uuid4

from procuremate_agent.bridge.setup_check import ReadRefusal, ReadRefusals
from procuremate_agent.bridge.state import RuntimeState, camera_key
from procuremate_agent.cameras.onvif_client import is_onvif_auth_rejection
from procuremate_agent.cameras.rtsp_login import LoginChecker, check_rtsp_login
from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected
from procuremate_agent.cancellation import OperationCancelled
from procuremate_agent.cloud.monitoring_access import monitoring_deadline
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore, same_saved_camera
from procuremate_agent.cloud.transport import TransportError
from procuremate_agent.cloud.transport import retire_identity as retire_identity_fn
from procuremate_agent.discovery.identity import (
    camera_aliases,
    camera_identity,
    normalize_epr,
    normalize_mac,
    strong_identities_conflict,
)
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    CameraCounterReport,
    CameraCounters,
    LossCounters,
)
from procuremate_agent.inference.watch_state import derive_watch_states
from procuremate_agent.relink_note import (
    REASON_CLOUD_REJECTED,
    REASON_WORKSPACE_SWITCH,
    RelinkNote,
    RelinkNoteStore,
)
from procuremate_agent.run_state import PreviousExit, RunStateStore, StopReason
from procuremate_agent.tls_trust import use_bundled_ca_certificates
from procuremate_agent.util.logging import enable_file_logging, get_logger

if TYPE_CHECKING:
    from procuremate_agent.inference.event_monitor import LiveCameraFrame
    from procuremate_agent.inference.pipeline import EvidenceRecorder
    from procuremate_agent.phone_setup.pending import PendingSetup

logger = get_logger("agent.main")
_HEARTBEAT_INTERVAL_S = 30.0
_HEARTBEAT_STOP_TIMEOUT_S = 5.0
# Electron gives the private workspace-switch bridge request 120 seconds. Keep
# the Python decision comfortably inside that window so a refused UI request can
# never remain queued on the cycle lock and commit later behind the user's back.
_WORKSPACE_SWITCH_DECISION_TIMEOUT_S = 75.0
# Consecutive failed heartbeats before the window says the cloud can't be reached.
# Three ≈ 90 s: long enough to ride out a wifi blip, short enough that a helper the
# dashboard already shows as "offline" does not keep claiming "Connected" here.
_HEARTBEAT_FAILURES_BEFORE_WARNING = 3
# The heartbeat's copy of the window's "why recognition is off" sentence; the
# server refuses anything longer.
_HEARTBEAT_FAULT_MAX_CHARS = 300
_CAMERA_COUNTER_REPORT_INTERVAL_S = 300.0
_CAMERA_COUNTER_HEARTBEAT_MAX_BYTES = 48_000
_CLOUD_UNREACHABLE_MESSAGE = (
    "Can’t reach ProcureMate. Check this computer’s internet or VPN. Until it reconnects, "
    "cameras can’t name products, and within two hours shelf activity stops being recorded."
)
# Worker-supervision backoff. Short first retry (a transient network blip should cost
# seconds, not minutes), capped so a hard failure cannot spin the CPU.
_WORKER_RESTART_BASE_S = 2.0
_WORKER_RESTART_MAX_S = 60.0
# A run this long counts as healthy, so the next fault starts from a short delay again.
_WORKER_HEALTHY_AFTER_S = 300.0
_WORKER_RESTART_FAULT = (
    "Monitoring stopped unexpectedly and is restarting. If this keeps happening, "
    "use View logs and send them to ProcureMate support."
)
_DESKTOP_WORKER_RESTART_FAULT = (
    "Camera monitoring stopped unexpectedly and is restarting inside ProcureMate "
    "Desktop. If this keeps happening, restart ProcureMate Desktop."
)
_WORKER_TERMINAL_FAULT = (
    "Monitoring has stopped and could not be restarted. Quit and reopen the "
    "Camera Helper, and send us your logs with View logs if it continues."
)
_DESKTOP_WORKER_TERMINAL_FAULT = (
    "Camera monitoring stopped and could not be restarted. Restart ProcureMate "
    "Desktop. If it continues, contact ProcureMate support."
)
_AUTHENTICATION_REQUIRED_MESSAGE = (
    "Open Camera setup and link camera monitoring to your account again. "
    "Your pending camera results are safe on this computer."
)
_IDENTITY_RESET_FAILED_MESSAGE = (
    "Camera Helper couldn't securely reset its saved workspace link. Your existing "
    "workspace and pending camera results are still preserved. Restart ProcureMate "
    "Desktop to retry; if this continues, contact ProcureMate support."
)
_IDENTITY_TRANSITION_AMBIGUOUS_MESSAGE = (
    "Camera Helper couldn't verify or restore its saved workspace link. Camera "
    "monitoring is paused to protect workspace data. Restart ProcureMate Desktop; "
    "if this continues, contact ProcureMate support."
)
_RECONNECT_CHECK_FAULT = (
    "Camera connections could not be verified. Check this computer's internet connection; "
    "Desktop will retry before starting camera monitoring."
)
_RECONNECT_SAVE_FAULT = (
    "A reconnected camera is stopped until its new connection can be saved. "
    "Unlock this computer's credential store and check available disk space, then "
    "open Desktop camera setup to verify its local login. Desktop will retry automatically."
)
_RESULT_JOURNAL_FAULT = (
    "A detected inventory change could not be saved on this computer. Camera monitoring "
    "is degraded; free disk space and restart ProcureMate Desktop."
)
_DESKTOP_READINESS_CONTEXT = b"procuremate-desktop-ready-v1"
_DESKTOP_READINESS_PREFIX = "PROCUREMATE_DESKTOP_READY_V1:"

WorkspaceSwitchRefusalReason = Literal[
    "pending_evidence",
    "capture_wont_stop",
    "not_paired",
    "internal",
]


class _RecheckReadiness(Protocol):
    def __call__(self, *, force: bool = False) -> object: ...


def _desktop_readiness_line(token: str) -> str:
    proof = hmac.new(
        token.encode("utf-8"),
        _DESKTOP_READINESS_CONTEXT,
        hashlib.sha256,
    ).digest()
    encoded = base64.urlsafe_b64encode(proof).rstrip(b"=").decode("ascii")
    return f"{_DESKTOP_READINESS_PREFIX}{encoded}"


def _emit_desktop_readiness(token: str) -> bool:
    """Prove a successful bridge bind through Electron's private stdout pipe."""

    stream = sys.stdout
    if stream is None:
        return False
    try:
        stream.write(f"{_desktop_readiness_line(token)}\n")
        stream.flush()
    except (OSError, ValueError):
        return False
    return True


@dataclass(frozen=True)
class WorkspaceSwitchResult:
    """Closed result for the tenant-boundary transition.

    ``reason`` is deliberately limited to safe, actionable categories. Raw
    exception text and queue contents never cross the private loopback bridge.
    """

    accepted: bool
    reason: WorkspaceSwitchRefusalReason | None = None

    def __post_init__(self) -> None:
        if self.accepted != (self.reason is None):
            raise ValueError("an accepted workspace switch cannot have a refusal reason")

    @classmethod
    def ok(cls) -> WorkspaceSwitchResult:
        return cls(accepted=True)

    @classmethod
    def refused(cls, reason: WorkspaceSwitchRefusalReason) -> WorkspaceSwitchResult:
        return cls(accepted=False, reason=reason)


class ShutdownRequested(RuntimeError):
    """Internal control-flow signal raised when application shutdown is requested."""


class PairingTimeoutError(RuntimeError):
    """A pairing attempt expired before the account claimed it."""


# sysexits(3) reserves 64-78 for durable process outcomes. Electron treats this
# specific code as an installed-helper conflict instead of restarting forever.
DESKTOP_HELPER_CONFLICT_EXIT_CODE = 73


class _StopReasonHolder:
    """Keep the first stop reason, including a signal interrupting this thread."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._reason: StopReason | None = None

    def record(self, reason: StopReason) -> None:
        with self._lock:
            if self._reason is None:
                self._reason = reason

    def get(self) -> StopReason:
        with self._lock:
            return self._reason or "unknown"


def _install_signal_handlers(
    stop_event: threading.Event,
    *,
    on_signal: Callable[[], None] | None = None,
    register: Callable[[int, Any], Any] = signal.signal,
) -> None:
    """Register minimal service-stop handlers on platforms that expose the signals."""

    def request_shutdown(_signum: int, _frame: Any) -> None:
        if on_signal is not None:
            on_signal()
        stop_event.set()

    for signal_name in ("SIGTERM", "SIGINT"):
        signum = getattr(signal, signal_name, None)
        if signum is None:
            continue
        try:
            register(signum, request_shutdown)
        except (OSError, ValueError):
            logger.warning("could not register %s shutdown handler", signal_name)


def _purge_legacy_evidence_journal(journal_path: Path) -> None:
    """Delete the pre-0.2.0 crop-evidence journal and its quarantine copies.

    Older builds journaled masked shelf crops (JPEG bytes) to disk while they
    awaited hosted identification. That pipeline is gone (0.2.0): nothing
    reads these files any more, and the imagery inside them belongs to the
    customer's facility — leaving it behind would be retention nobody asked
    for. Corrupt journals were quarantined beside the file as
    ``<name>.corrupt-<ts>``; sweep those too. Best-effort: a locked file is
    retried on the next start rather than blocking it.
    """
    candidates = [journal_path]
    try:
        candidates.extend(journal_path.parent.glob(f"{journal_path.name}.corrupt-*"))
    except OSError:
        pass
    for candidate in candidates:
        try:
            candidate.unlink(missing_ok=True)
        except OSError:
            logger.warning("could not remove legacy evidence journal %s", candidate.name)


class _ShutdownCoordinator:
    """Own the single, idempotent application cleanup sequence."""

    def __init__(
        self,
        stop_event: threading.Event,
        *,
        buffer: Any,
        join_timeout_s: float = 45.0,
        stop_reasons: _StopReasonHolder | None = None,
    ) -> None:
        self._stop_event = stop_event
        self._buffer = buffer
        self._join_timeout_s = join_timeout_s
        self._stop_reasons = stop_reasons if stop_reasons is not None else _StopReasonHolder()
        self._bridge: Any | None = None
        self._worker: threading.Thread | None = None
        self._capture_stop: Callable[[float], bool] | None = None
        self._capture_stopped: Callable[[], bool] | None = None
        self._capture_lock = threading.Lock()
        self._capture_stop_attempted = False
        self._capture_confirmed = False
        self._capture_timeout_s = 6.0
        self._final_report: Callable[[StopReason, float], bool] | None = None
        self._final_report_started = False
        self._final_report_thread: threading.Thread | None = None
        self._final_report_deadline: float | None = None
        self._run_state: RunStateStore | None = None
        self._lock = threading.Lock()
        self._closed = False

    def attach_bridge(self, bridge: Any) -> None:
        self._bridge = bridge

    def attach_worker(self, worker: threading.Thread) -> None:
        self._worker = worker

    def attach_final_report(self, report: Callable[[StopReason, float], bool]) -> None:
        with self._lock:
            self._final_report = report
            if self._stop_event.is_set():
                self._start_urgent_report_locked()

    def attach_run_state(self, store: RunStateStore) -> None:
        self._run_state = store

    @staticmethod
    def _run_final_report(
        report: Callable[[StopReason, float], bool], reason: StopReason, timeout_s: float
    ) -> None:
        try:
            report(reason, timeout_s)
        except Exception as error:  # noqa: BLE001 — reporting must not prevent cleanup
            logger.warning("final heartbeat failed during shutdown (%s)", type(error).__name__)

    def _start_urgent_report_locked(self) -> None:
        """Schedule before publishing stop, while the short coordinator lock is held."""
        if self._stop_reasons.get() in ("system_shutdown", "user_logoff"):
            self._start_final_report_locked(timeout_s=2.5, lock_wait_s=0.5)

    def _start_final_report_locked(self, *, timeout_s: float, lock_wait_s: float) -> None:
        if self._final_report is None or self._final_report_started:
            return
        self._final_report_started = True
        try:
            self._final_report_thread = threading.Thread(
                target=self._run_final_report,
                args=(self._final_report, self._stop_reasons.get(), timeout_s),
                name="final-camera-heartbeat",
                daemon=True,
            )
            # Bound the whole callback, including credential/store access before
            # transport. Urgent capture quiescence spends this same elapsed budget.
            self._final_report_deadline = time.monotonic() + lock_wait_s + timeout_s
            self._final_report_thread.start()
        except Exception as error:  # noqa: BLE001 — shutdown still needs to be published
            self._final_report_thread = None
            self._final_report_deadline = None
            logger.warning("final heartbeat thread failed (%s)", type(error).__name__)

    def _wait_for_final_report(self) -> bool:
        with self._lock:
            thread, deadline = self._final_report_thread, self._final_report_deadline
        if thread is None or deadline is None:
            return True
        try:
            thread.join(timeout=max(0.0, deadline - time.monotonic()))
        except Exception as error:  # noqa: BLE001 — stores must stay open while a report may use them
            logger.warning("final heartbeat join failed (%s)", type(error).__name__)
            return False
        return not thread.is_alive()

    def attach_capture_shutdown(
        self,
        stop: Callable[[float], bool],
        *,
        stopped: Callable[[], bool],
    ) -> None:
        """Quiesce capture as soon as any shutdown source sets ``stop_event``."""
        self._capture_stop = stop
        self._capture_stopped = stopped

        # The bridge becomes reachable before Agent construction. If Electron
        # requested shutdown in that narrow window, apply it to the newly attached
        # capture generation synchronously instead of treating "no callback yet"
        # as a permanent confirmation.
        if self._stop_event.is_set():
            self._stop_capture()

        def watch_for_shutdown() -> None:
            self._stop_event.wait()
            self._stop_capture()

        threading.Thread(
            target=watch_for_shutdown,
            name="capture-shutdown",
            daemon=True,
        ).start()

    def _stop_capture(self) -> bool:
        with self._capture_lock:
            if self._capture_confirmed:
                return True
            if self._capture_stop is None:
                return True
            if self._capture_stop_attempted:
                return False
            self._capture_stop_attempted = True
            try:
                with self._lock:
                    timeout_s = self._capture_timeout_s
                self._capture_confirmed = self._capture_stop(timeout_s)
            except Exception:  # noqa: BLE001 — store closure must still fail closed
                logger.exception("capture stop failed during shutdown")
                self._capture_confirmed = False
            return self._capture_confirmed

    def request_stop(self, reason: StopReason = "unknown") -> None:
        """Publish shutdown and synchronously begin the capture drain."""
        with self._lock:
            self._stop_reasons.record(reason)
            self._capture_timeout_s = (
                2.0 if self._stop_reasons.get() in ("system_shutdown", "user_logoff") else 6.0
            )
            self._start_urgent_report_locked()
            self._stop_event.set()
        self._stop_capture()

    def _run_cleanup_step(self, name: str, action: Callable[[], None]) -> None:
        try:
            action()
        except Exception:  # noqa: BLE001 — every later cleanup step must still run
            logger.exception("%s failed during shutdown", name)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True

        self.request_stop()
        with self._lock:
            self._start_final_report_locked(timeout_s=5.0, lock_wait_s=1.0)
        report_stopped = self._wait_for_final_report()
        if self._bridge is not None:
            self._run_cleanup_step("bridge stop", self._bridge.stop)
        worker = self._worker
        if worker is not None:
            self._run_cleanup_step(
                "agent worker join",
                lambda: worker.join(timeout=self._join_timeout_s),
            )
        worker_stopped = worker is None or not worker.is_alive()
        capture_stopped = self._capture_stop is None or self._capture_confirmed
        if self._capture_stopped is not None:
            try:
                capture_stopped = self._capture_stopped()
            except Exception:  # noqa: BLE001 — fail closed around durable stores
                logger.exception("capture stop verification failed during shutdown")
                capture_stopped = False
        if not worker_stopped or not capture_stopped or not report_stopped:
            logger.error(
                "shutdown drain did not quiesce safely; durable stores remain open "
                "(worker_stopped=%s, capture_stopped=%s, report_stopped=%s)",
                worker_stopped,
                capture_stopped,
                report_stopped,
            )
            return
        run_state = self._run_state
        if run_state is not None:
            self._run_cleanup_step(
                "run state finish", lambda: run_state.finish(self._stop_reasons.get())
            )
        self._run_cleanup_step("offline buffer close", self._buffer.close)


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


# discoveredCameraSchema (apps/web/lib/agent/schemas.ts) caps brand/model at 120 characters
# and rejects the WHOLE report past it; device-supplied text is dropped instead.
_REPORT_TEXT_MAX = 120


def _report_text(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if 0 < len(text) <= _REPORT_TEXT_MAX and text.isprintable() else None


# Secure-store keys
_K_IDENTITY = "agent_identity"
_K_TOKEN = "agent_token"
_K_AGENT_ID = "agent_id"
_K_PRIVKEY = "agent_private_key"
_K_PENDING_PAIRING = "pending_pairing"
_IDENTITY_VERSION = 2
_PENDING_PAIRING_VERSION = 2


def _default_token_factory() -> str:
    return secrets.token_urlsafe(32)


@dataclass
class Identity:
    agent_id: str
    token: str


@dataclass
class PendingPairing:
    token: str
    token_hash: str
    expires_at: str
    agent_id: str | None = None


@dataclass
class CycleSummary:
    discovered: int


@dataclass(frozen=True)
class _HeartbeatContext:
    identity: Identity
    shutdown: threading.Event | None


TransportFactory = Callable[[str], Any]  # (token) -> CloudTransport-like


class _TransportClipRecognizer:
    """The recognition pipeline's seam to whichever transport the cycle holds now."""

    def __init__(self, agent: Agent, refusals: ReadRefusals) -> None:
        self._agent = agent
        self._refusals = refusals

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return self._agent.recognize_clip(payload)
        except TransportError as error:
            pending: list[BaseException] = [error]
            seen: set[int] = set()
            status, code = None, None
            while pending:
                current = pending.pop()
                if id(current) in seen:
                    continue
                seen.add(id(current))
                if isinstance(current, TransportError) and type(current.status) is int:
                    status, code = current.status, current.code
                    break
                if current.__context__ is not None:
                    pending.append(current.__context__)
                if current.__cause__ is not None:
                    pending.append(current.__cause__)
            camera_id = payload.get("camera_id")
            if isinstance(camera_id, str):
                self._refusals.record(camera_id, status=status, code=code)
            raise


def _run_retirement_in_background(action: Callable[[], None]) -> None:
    threading.Thread(target=action, name="retire-old-workspace-link", daemon=True).start()


class Agent:
    def __init__(
        self,
        *,
        agent_version: str,
        cloud_url: str = "https://www.procuremateai.com",
        transport_factory: TransportFactory,
        store: Any,  # CredentialStore
        discover: Callable[[], list[Any]],
        resolve_stream: Callable[..., Any],
        connected_store: ConnectedCameraStore,
        evidence_recorder: EvidenceRecorder | None = None,
        runtime: RuntimeState | None = None,
        cloud_providers: dict[str, Any] | None = None,
        capture_factory: Callable[[str], Any] | None = None,
        offline_result_count: Callable[[], int] | None = None,
        unreported_dropped_result_count: Callable[[], int] | None = None,
        parked_result_count: Callable[[], int] | None = None,
        relink_notes: RelinkNoteStore | None = None,
        remember_evidence_scope: Callable[[str], None] | None = None,
        pair_poll_interval_s: float = 3.0,
        pairing_timeout_s: float = 20 * 60.0,
        workspace_switch_timeout_s: float = _WORKSPACE_SWITCH_DECISION_TIMEOUT_S,
        delivery_lock_timeout_s: float = 1.0,
        camera_view_lock_timeout_s: float = 5.0,
        retire_identity: Callable[[str], bool] | None = None,
        run_in_background: Callable[[Callable[[], None]], None] | None = None,
        token_factory: Callable[[], str] = _default_token_factory,
        sleep: Callable[[float], None] = time.sleep,
        stop_event: threading.Event | None = None,
        monotonic: Callable[[], float] = time.monotonic,
        clock: Callable[[], str] = _utc_now_iso,
        rtsp_login_check: LoginChecker | None = check_rtsp_login,
        login_refusals_path: Path | None = None,
        scene_references_dir: Path | None = None,
        lens_fallback_dir: Path | None = None,
        silent_losses: LossCounters | None = None,
        questions_by_cause: LossCounters | None = None,
        camera_counters: CameraCounters | None = None,
        final_transport_factory: TransportFactory | None = None,
        run_id: str | None = None,
        run_started_at: str | None = None,
        previous_exit: PreviousExit | None = None,
    ) -> None:
        self._version = agent_version
        self._run_id = run_id or str(uuid4())
        self._run_started_at: str | None = run_started_at or clock()
        self._pending_previous_exit = previous_exit
        self._run_metadata_lock = threading.Lock()
        self._heartbeat_send_lock = threading.Lock()
        self._final_report_started = threading.Event()
        self._final_transport_factory = final_transport_factory
        # Reaches and results dropped without a card, by cause, for the heartbeat.
        # main() shares this instance with every transport it builds.
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        # Why each reach became a question, by cause; only camera recognition counts.
        self._questions_by_cause = (
            questions_by_cause if questions_by_cause is not None else LossCounters(QUESTION_CAUSES)
        )
        self._camera_counters = camera_counters if camera_counters is not None else CameraCounters()
        self._read_refusals = ReadRefusals(monotonic=monotonic)
        self._camera_report_lock = threading.Lock()
        self._last_camera_counter_report_at: float | None = None
        # Base of the claim URL the Helper drives the signed-in browser to.
        self._cloud_url = cloud_url.rstrip("/")
        self._relink_notes = relink_notes
        self._remember_evidence_scope = remember_evidence_scope
        self._heartbeat_failures = 0
        self._transport_factory = transport_factory
        self._retire_identity = retire_identity
        self._run_in_background = run_in_background or _run_retirement_in_background
        self._store = store
        self._discover = discover
        self._resolve_stream = resolve_stream
        self._connected_store = connected_store
        self._runtime = runtime
        # name -> CloudCameraProvider, for re-resolving vendor-cloud stream URLs.
        self._cloud_providers = cloud_providers or {}
        self._capture_factory = capture_factory  # for RTSP-probe (subnet cams)
        self._rtsp_login_check = rtsp_login_check
        self._pair_poll_interval_s = pair_poll_interval_s
        self._pairing_timeout_s = pairing_timeout_s
        self._workspace_switch_timeout_s = max(0.0, workspace_switch_timeout_s)
        self._token_factory = token_factory
        self._sleep = sleep
        self._stop_event = stop_event
        self._monotonic = monotonic
        self._clock = clock
        self._event_ready = threading.Event()
        self._delivery_ready = threading.Event()
        self._sweep_requested = threading.Event()
        self._sweep_request_lock = threading.Lock()
        self._delivery_paused = False
        self._delivery_lock_timeout_s = max(0.0, delivery_lock_timeout_s)
        self._camera_view_lock_timeout_s = max(0.0, camera_view_lock_timeout_s)
        self._config_sync_request_lock = threading.Lock()
        self._last_config_sync_request_at: float | None = None
        self._pairing_refresh_requested = threading.Event()
        self._credential_aliases: dict[str, list[str]] = {}
        self._offline_result_count = offline_result_count or (lambda: 0)
        self._unreported_dropped_result_count = unreported_dropped_result_count or (lambda: 0)
        # Parked results (refused by the cloud, retried on a backoff) are the third
        # tenant-unlabelled store. A switch must leave them with this identity.
        self._parked_result_count = parked_result_count or (lambda: 0)
        # A workspace switch must observe one stable tenant boundary: no cycle may
        # flush old results while identity is changing.
        self._cycle_activity_lock = threading.RLock()
        self._trial_expiry_timer: threading.Timer | None = None
        self._trial_expiry_generation = 0
        self._workspace_switching = False
        self._identity_transition_ambiguous = False
        self._closing = False
        self._heartbeat_lock = threading.Lock()
        self._heartbeat_generation = 0
        self._heartbeat_stop: threading.Event | None = None
        self._heartbeat_worker: threading.Thread | None = None
        self._heartbeat_context: _HeartbeatContext | None = None
        self._heartbeat_successor_pending = False
        self._dedicated_heartbeat_active = False
        # camera -> (capture-time room, admin-selected monitoring revision).
        self._camera_inference_config: dict[str, tuple[str, str]] = {}
        self._camera_resume_markers: dict[str, str] = {}
        # Locally held cameras the cloud did not hand to this helper on the last
        # readable config sync. Once the sync has cleared their local area, this
        # is the only way to tell "another helper owns it" from "listed, but no
        # area chosen yet" — the status window shows the two differently (#614).
        self._cloud_unlisted_cameras: frozenset[str] = frozenset()
        # A committed reconnect makes the previous endpoint unsafe, even if
        # keychain/disk IO fails. On restart, verify receipts before any capture.
        self._reassociations_checked = False
        self._pending_reassociations: set[str] = set()
        self._result_transport_lock = threading.Lock()
        self._result_transport: Any | None = None
        self._result_transport_identity: Identity | None = None
        # Asks cloud recognition's readiness check to run now (attached by main()).
        self._recognition_recheck: _RecheckReadiness | None = None

        from procuremate_agent.cameras.thumbnail import _default_capture_factory
        from procuremate_agent.inference.event_monitor import EventMonitorManager
        from procuremate_agent.inference.lens_fallback_store import LensFallbackStore
        from procuremate_agent.inference.runtime import RecognitionManager
        from procuremate_agent.inference.scene_check import SceneReferenceStore

        readiness_sink = (
            (lambda ready, fault: runtime.set_recognition_state(ready=ready, fault=fault))
            if runtime is not None
            else None
        )
        self._recognition_manager = RecognitionManager(
            result_sink=self._queue_camera_result,
            evidence_recorder=evidence_recorder,
            readiness_sink=readiness_sink,
            clip_recognizer=_TransportClipRecognizer(self, self._read_refusals),
            recheck_readiness=lambda: self._request_recognition_recheck(force=True),
            request_config_refresh=self.request_config_sync_now,
            monotonic=self._monotonic,
            silent_losses=self._silent_losses,
            questions_by_cause=self._questions_by_cause,
            camera_counters=self._camera_counters,
            # A coarse outline of each view stays on this computer, never uploaded.
            scene_store=(
                SceneReferenceStore(scene_references_dir)
                if scene_references_dir is not None
                else None
            ),
            # Yes/no answers and send times, so a restart does not start the
            # toward-lens fallback cold. Never uploaded.
            lens_fallback_store=(
                LensFallbackStore(lens_fallback_dir) if lens_fallback_dir is not None else None
            ),
        )

        # Always on. Continuous local monitoring is what proves each camera
        # live and keeps its in-memory look-back fresh for the recognition
        # pipeline. The stream itself is never uploaded; only what recognition
        # extracts from a reach can travel.
        self._event_monitor_manager = EventMonitorManager(
            resolve_stream=self._resolve_stream_for_monitor,
            capture_factory=self._capture_factory or _default_capture_factory,
            monotonic=self._monotonic,
            on_video_frame=self._recognition_manager.submit_frame,
            on_stream_break=self._recognition_manager.reset_camera,
            login_refusals_path=login_refusals_path,
        )
        self._system_suspended = threading.Event()
        if runtime is not None:
            runtime.set_diagnostics_provider(self._diagnostics)

    def _diagnostics(self) -> dict[str, object]:
        return {
            "cameras": self._event_monitor_manager.capture_diagnostics(),
            **self._recognition_manager.diagnostics(),
        }

    def live_camera_frame(self, camera_id: str) -> LiveCameraFrame:
        from procuremate_agent.inference.event_monitor import LiveCameraFrame

        camera = self._connected_store.get(camera_id)
        if (
            self._closing
            or self._workspace_switching
            or self._system_suspended.is_set()
            or not self._reassociations_checked
            or camera_id in self._pending_reassociations
            or camera is None
            or camera.counting_owner is not None
            or camera.monitoring_box is None
        ):
            return LiveCameraFrame("unavailable")
        return self._event_monitor_manager.live_frame(camera_id)

    # ----- identity -----
    def _load_identity(self) -> Identity | None:
        raw_identity = self._store.get_secret(_K_IDENTITY)
        if raw_identity is not None:
            ident = self._decode_identity(raw_identity)
            if ident is not None:
                data = json.loads(raw_identity)
                if data.get("version") != _IDENTITY_VERSION:
                    self._persist_identity(ident)
            return ident

        agent_id = self._store.get_secret(_K_AGENT_ID)
        token = self._store.get_secret(_K_TOKEN)
        if agent_id and token:
            ident = Identity(agent_id=agent_id, token=token)
            self._persist_identity(ident)
            if self._load_blob_identity() != ident:
                raise RuntimeError("agent identity migration verification failed")
            for key in (_K_AGENT_ID, _K_TOKEN, _K_PRIVKEY):
                self._store.delete_secret(key)
            return ident
        return None

    def _persist_identity(self, ident: Identity) -> None:
        self._store.set_secret(
            _K_IDENTITY,
            json.dumps(
                {
                    "version": _IDENTITY_VERSION,
                    "agent_id": ident.agent_id,
                    "token": ident.token,
                },
                separators=(",", ":"),
            ),
        )

    def finish_phone_setup(
        self, pending: PendingSetup, receipt: dict[str, Any], config: list[dict[str, Any]]
    ) -> bool:
        """Remember a cloud-committed connection inside the tenant transition boundary."""
        from procuremate_agent.phone_setup.pending import committed_connection

        if not self._cycle_activity_lock.acquire(timeout=2):
            return False
        try:
            ident = self._load_identity()
            if (
                ident is None
                or ident.agent_id != pending.agent_id
                or self._workspace_switching
                or self._system_suspended.is_set()
            ):
                return False
            connection = committed_connection(pending, receipt, config)
            if connection is None:
                return False
            existing = self._connected_store.get(connection.camera_id)
            if existing is not None:
                # Lost acknowledgement: preserve whatever ordinary config sync
                # has applied since the original local write.
                return existing.counting_owner is None and same_saved_camera(existing, connection)
            if any(
                same_saved_camera(saved, connection)
                for saved in self._connected_store.all(include_view_only=True)
            ):
                return False
            self._connected_store.upsert(connection)
            # No area is installed here. Normal config sync must succeed before
            # the existing watcher can start; a receipt cannot undo Pause.
            self.request_scan_now()
            return True
        finally:
            self._cycle_activity_lock.release()

    def current_token(self) -> str | None:
        """Return the paired cloud token without exposing identity persistence details."""

        ident = self._load_identity()
        return ident.token if ident is not None else None

    @staticmethod
    def _decode_identity(raw: str) -> Identity | None:
        try:
            data = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return None
        if not isinstance(data, dict) or data.get("version") not in (1, _IDENTITY_VERSION):
            return None
        agent_id = data.get("agent_id")
        token = data.get("token")
        if not (isinstance(agent_id, str) and agent_id and isinstance(token, str) and token):
            return None
        return Identity(agent_id=agent_id, token=token)

    def _load_blob_identity(self) -> Identity | None:
        raw = self._store.get_secret(_K_IDENTITY)
        return self._decode_identity(raw) if raw is not None else None

    def _persist_pending_pairing(self, pending: PendingPairing) -> None:
        self._store.set_secret(
            _K_PENDING_PAIRING,
            json.dumps(
                {
                    "version": _PENDING_PAIRING_VERSION,
                    "token": pending.token,
                    "token_hash": pending.token_hash,
                    "expires_at": pending.expires_at,
                    "agent_id": pending.agent_id,
                },
                separators=(",", ":"),
            ),
        )

    @staticmethod
    def _decode_pending_pairing(raw: str) -> PendingPairing | None:
        try:
            data = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return None
        if not isinstance(data, dict) or data.get("version") not in (
            1,
            _PENDING_PAIRING_VERSION,
        ):
            return None
        required = ("token", "token_hash", "expires_at")
        if any(not isinstance(data.get(key), str) or not data[key] for key in required):
            return None
        agent_id = data.get("agent_id")
        if agent_id is not None and (not isinstance(agent_id, str) or not agent_id):
            return None
        # Blobs persisted before PM-481 also carried a "pairing_code" key; the
        # concept is gone, so an old blob's code is deliberately ignored here.
        return PendingPairing(
            token=data["token"],
            token_hash=data["token_hash"],
            expires_at=data["expires_at"],
            agent_id=agent_id,
        )

    def _load_pending_pairing(self) -> PendingPairing | None:
        raw = self._store.get_secret(_K_PENDING_PAIRING)
        if raw is None:
            return None
        pending = self._decode_pending_pairing(raw)
        if pending is None:
            self._store.delete_secret(_K_PENDING_PAIRING)
        return pending

    def _now(self) -> datetime:
        value = self._clock()
        normalized = f"{value[:-1]}+00:00" if value.endswith("Z") else value
        parsed = datetime.fromisoformat(normalized)
        if parsed.tzinfo is None:
            raise RuntimeError("agent clock must include a timezone")
        return parsed

    def _pending_is_expired(self, pending: PendingPairing) -> bool:
        try:
            normalized = (
                f"{pending.expires_at[:-1]}+00:00"
                if pending.expires_at.endswith("Z")
                else pending.expires_at
            )
            expires = datetime.fromisoformat(normalized)
            return expires.tzinfo is None or expires <= self._now()
        except ValueError:
            return True

    def _new_pending_pairing(self) -> PendingPairing:
        token = self._token_factory()
        pending = PendingPairing(
            token=token,
            token_hash=hashlib.sha256(token.encode("utf-8")).hexdigest(),
            expires_at=(self._now() + timedelta(seconds=self._pairing_timeout_s)).isoformat(),
        )
        self._persist_pending_pairing(pending)
        if self._load_pending_pairing() != pending:
            raise RuntimeError("pending pairing persistence verification failed")
        return pending

    def _pairing_deadline(self, expires_at: object) -> float:
        started_at = self._monotonic()
        timeout = self._pairing_timeout_s
        if expires_at is not None:
            if not isinstance(expires_at, str):
                raise RuntimeError("pair_start returned an invalid expires_at")
            try:
                expiry_text = f"{expires_at[:-1]}+00:00" if expires_at.endswith("Z") else expires_at
                now_text = self._clock()
                now_iso = f"{now_text[:-1]}+00:00" if now_text.endswith("Z") else now_text
                expires = datetime.fromisoformat(expiry_text)
                now = datetime.fromisoformat(now_iso)
                if expires.tzinfo is None or now.tzinfo is None:
                    raise ValueError("pairing timestamps must include a timezone")
                timeout = min(timeout, max(0.0, (expires - now).total_seconds()))
            except ValueError as e:
                raise RuntimeError("pair_start returned an invalid expires_at") from e
        return started_at + timeout

    def _start_pairing(
        self,
        transport: Any,
        pending: PendingPairing,
        *,
        refresh: bool = False,
    ) -> tuple[str, float]:
        if refresh:
            started = transport.pair_start(
                pending.token_hash,
                self._version,
                refresh=True,
            )
        else:
            started = transport.pair_start(pending.token_hash, self._version)
        agent_id = started.get("agent_id")
        if not isinstance(agent_id, str) or not agent_id:
            raise RuntimeError(
                f"pair_start returned an unexpected response (keys: {sorted(started)})"
            )
        if refresh and pending.agent_id is not None and agent_id != pending.agent_id:
            raise RuntimeError("pair_start changed the agent while refreshing its expiry")
        expires_at = started.get("expires_at", pending.expires_at)
        if not isinstance(expires_at, str):
            raise RuntimeError("pair_start returned an invalid expires_at")
        pending.agent_id = agent_id
        pending.expires_at = expires_at
        self._persist_pending_pairing(pending)
        if self._load_pending_pairing() != pending:
            raise RuntimeError("pending pairing persistence verification failed")
        return agent_id, self._pairing_deadline(expires_at)

    def _claim_url(self, agent_id: str) -> str:
        """The cloud page that claims this unpaired Helper into the signed-in workspace."""
        return f"{self._cloud_url}/camera/connect?pair={agent_id}"

    def _raise_pairing_timeout(self) -> Never:
        self._store.delete_secret(_K_PENDING_PAIRING)
        if self._runtime is not None:
            self._runtime.mark_pairing_url_expired()
        raise PairingTimeoutError(
            "pairing timed out — the setup link was not opened in time; "
            "a fresh link will be created automatically"
        )

    # ----- pairing -----
    def request_new_pairing_code(self) -> bool:
        """Request one pairing refresh (re-arming the setup link's expiry) while
        an unpaired attempt is active.

        ``threading.Event`` makes repeated clicks idempotent: the pairing worker
        consumes one pending signal and performs the cloud call on its own thread.
        """
        if self._load_identity() is not None:
            return False
        self._pairing_refresh_requested.set()
        if self._runtime is not None:
            self._runtime.set_pairing_refreshing(True)
        return True

    def request_scan_now(self) -> bool:
        """Wake the running cycle loop so discovery happens now, not in ≤60s.

        ``run_forever`` already sleeps on ``_event_ready`` between cycles (it is
        how a camera event cuts the wait short), so setting it is the whole
        mechanism — no extra thread, no restructuring of the worker. Returns
        False when there is no cycle loop to wake: before pairing, discovery has
        not started, and the status window disables the action to match.
        """
        if self._stop_event is not None and self._stop_event.is_set():
            return False
        if self._runtime is not None and not self._runtime.snapshot().get("paired"):
            return False
        if self._runtime is not None:
            self._runtime.set_scan_requested(True)
        with self._sweep_request_lock:
            self._sweep_requested.set()
        self._event_ready.set()
        return True

    def consume_sweep_request(self) -> bool:
        with self._sweep_request_lock:
            requested = self._sweep_requested.is_set()
            self._sweep_requested.clear()
            return requested

    def subnet_capture_failing(self) -> bool:
        health = self._event_monitor_manager.heartbeat_capture_health()
        return bool(set(health.failed_camera_ids) - set(health.login_rejected_camera_ids))

    def setup_check_activity(self, camera_id: str) -> dict[str, int]:
        return self._camera_counters.totals(camera_id)

    def last_read_refusal(self, camera_id: str) -> ReadRefusal | None:
        return self._read_refusals.latest(camera_id)

    def request_sync_now(self) -> bool:
        """Apply saved setup promptly, without requesting a visible discovery scan."""
        if self._closing or (self._stop_event is not None and self._stop_event.is_set()):
            return False
        paired = self._runtime.is_paired() if self._runtime else self._load_identity() is not None
        if not paired:
            return False
        self._event_ready.set()
        return True

    def request_config_sync_now(self) -> bool:
        """Wake configuration sync at most once a minute without showing a user scan."""
        with self._config_sync_request_lock:
            if self._closing or (self._stop_event is not None and self._stop_event.is_set()):
                return False
            paired = (
                self._runtime.is_paired()
                if self._runtime is not None
                else self._load_identity() is not None
            )
            if not paired:
                return False
            now = self._monotonic()
            if (
                self._last_config_sync_request_at is not None
                and now - self._last_config_sync_request_at < 60.0
            ):
                return False
            self._last_config_sync_request_at = now
            self._event_ready.set()
            return True

    def camera_login_confirmed(self, camera_ids: set[str]) -> None:
        """Setup proved these cameras' logins work: end their waits, retry now.

        A camera whose saved login was refused waits minutes between attempts,
        and routine restarts keep that wait (PM-573). Only this proof ends it.
        """
        self._event_monitor_manager.clear_login_refusals(camera_ids)
        self._event_monitor_manager.retry_failed()
        self.request_scan_now()

    def set_system_suspended(self, suspended: bool) -> bool:
        changed = suspended != self._system_suspended.is_set()
        if suspended:
            self._system_suspended.set()
        else:
            self._system_suspended.clear()
        if changed:
            # PM-619: a suspended runtime stops every camera while heartbeats go on,
            # so the log must say when Desktop asked for it.
            logger.info(
                "camera runtime suspended by desktop"
                if suspended
                else "camera runtime resumed by desktop"
            )
        self._event_monitor_manager.interrupt()
        if self._runtime is not None:
            self._runtime.stop_all_grabbers()
        if not suspended:
            self.request_scan_now()
        return True

    def authorize_browser(self, assertion: str) -> float:
        """Verify a browser's workspace assertion through this helper's cloud identity."""
        ident = self._load_identity()
        if ident is None:
            raise RuntimeError("helper is not paired")
        expires_at = self._transport_factory(ident.token).authorize_bridge(assertion)
        normalized = f"{expires_at[:-1]}+00:00" if expires_at.endswith("Z") else expires_at
        parsed = datetime.fromisoformat(normalized)
        if parsed.tzinfo is None:
            raise RuntimeError("bridge authorization expiry must include a timezone")
        return parsed.timestamp()

    def authorize_evidence(self, assertion: str, agent_request_id: str) -> float:
        """Verify a grant for one event without authorizing camera setup."""
        ident = self._load_identity()
        if ident is None or self._workspace_switching:
            raise RuntimeError("helper is not paired")
        expires_at = self._transport_factory(ident.token).authorize_evidence(
            assertion, agent_request_id
        )
        if self._workspace_switching or self._load_identity() != ident:
            raise RuntimeError("paired helper identity changed")
        normalized = f"{expires_at[:-1]}+00:00" if expires_at.endswith("Z") else expires_at
        parsed = datetime.fromisoformat(normalized)
        if parsed.tzinfo is None:
            raise RuntimeError("evidence authorization expiry must include a timezone")
        return parsed.timestamp()

    def enable_camera_view(self, assertion: str, key: str) -> str | None:
        """Convert even a legacy saved camera only at a quiescent, empty queue boundary."""
        from procuremate_agent.cloud.view_only import view_connection

        deadline = self._monotonic() + 30.0
        heartbeat_context: _HeartbeatContext | None = None
        if not self._cycle_activity_lock.acquire(timeout=self._camera_view_lock_timeout_s):
            return "camera_view_busy"
        try:
            ident = self._load_identity()
            if ident is None or self._workspace_switching or self._runtime is None:
                return "camera_view_rejected"
            if not self._quiesce_event_monitors(timeout_s=6.0):
                return "camera_view_busy"
            stopped, heartbeat_context = self._quiesce_dedicated_heartbeat()
            if not stopped:
                return "camera_view_busy"
            if self._offline_result_count() or self._unreported_dropped_result_count():
                return "camera_view_pending_evidence"
            # A prior heartbeat/result can no longer be in flight when the cloud
            # verifies that a different computer is still the counting owner.
            receipt = self._transport_factory(ident.token).authorize_camera_view(assertion)
            camera = self._runtime.get_camera(key)
            if camera is None or self._monotonic() >= deadline:
                return "camera_view_busy"
            view = view_connection(receipt, camera, agent_id=ident.agent_id)
            self._connected_store.upsert(view)
            self._runtime.stop_grab(key)
            self._runtime.restore_connected(self._connected_store.all(include_view_only=True))
            self._runtime.authorize_view(
                key,
                datetime.fromisoformat(receipt["expires_at"].replace("Z", "+00:00")).timestamp(),
            )
            return None
        except Exception as error:  # noqa: BLE001 — no assertion, credentials or raw error text
            logger.warning("camera view authorization refused (%s)", type(error).__name__)
            return "camera_view_rejected"
        finally:
            self._resume_event_monitors()
            self._resume_dedicated_heartbeat(heartbeat_context)
            self._cycle_activity_lock.release()

    def release_camera_view(self, key: str) -> str | None:
        """Allow discovery to ask the cloud about ownership again, without claiming it."""
        if not self._cycle_activity_lock.acquire(timeout=self._camera_view_lock_timeout_s):
            return "camera_view_busy"
        try:
            if self._load_identity() is None or self._workspace_switching or self._runtime is None:
                return "camera_view_rejected"
            camera = self._runtime.get_camera(key)
            if camera is None:
                return "camera_view_rejected"
            ids = [row.camera_id for row in self._matching_view_rows(camera)]
            if not ids:
                return "camera_view_rejected"
            self._connected_store.remove_view_only(ids)
            self._runtime.stop_grab(key)
            self._runtime.revoke_view(key)
            self._runtime.restore_connected(self._connected_store.all(include_view_only=True))
            self._event_ready.set()
            logger.info("camera view restriction released for %d saved camera(s)", len(ids))
            return None
        except Exception as error:  # noqa: BLE001 — never expose private storage details
            logger.warning("camera view release refused (%s)", type(error).__name__)
            return "camera_view_rejected"
        finally:
            self._cycle_activity_lock.release()

    def ensure_paired(self, display: Callable[[str], None] = print) -> Identity:
        if self._stop_event is not None and self._stop_event.is_set():
            raise ShutdownRequested
        if self._identity_transition_ambiguous:
            raise RuntimeError("workspace identity transition requires application restart")
        existing = self._load_identity()
        if existing is not None:
            logger.info("agent already paired (id=%s)", existing.agent_id)
            if self._runtime is not None:
                self._runtime.mark_paired(existing.agent_id)
            # A note can only outlive a successful link if the process died between
            # pairing and clearing it; a readable identity makes it stale.
            self._remember_relinked_evidence_scope(existing.agent_id)
            self._clear_relink_note()
            with self._cycle_activity_lock:
                self._workspace_switching = False
            return existing

        self._publish_relink_note()
        pending = self._load_pending_pairing()
        if pending is not None and self._pending_is_expired(pending):
            self._store.delete_secret(_K_PENDING_PAIRING)
            pending = None
        if pending is None:
            pending = self._new_pending_pairing()
        transport = self._transport_factory("")  # pairing is unauthenticated

        started_new_attempt = pending.agent_id is None
        refresh_satisfied_by_new_attempt = (
            started_new_attempt and self._pairing_refresh_requested.is_set()
        )
        if started_new_attempt:
            agent_id, deadline = self._start_pairing(transport, pending)
        else:
            deadline = self._pairing_deadline(pending.expires_at)
            resumed_agent_id = pending.agent_id
            assert resumed_agent_id is not None
            agent_id = resumed_agent_id
        assert agent_id is not None
        claim_url = self._claim_url(agent_id)
        display(f"ProcureMate setup link: {claim_url}")
        if self._runtime is not None:
            self._runtime.set_pairing_url(claim_url)
        # A click made while the previous attempt was expired asked for exactly
        # the fresh setup link we just created. Consume that signal here so the
        # loop does not immediately refresh the replacement a second time.
        if refresh_satisfied_by_new_attempt:
            self._pairing_refresh_requested.clear()
            if self._runtime is not None:
                self._runtime.set_pairing_refreshing(False)

        while True:
            if self._stop_event is not None and self._stop_event.is_set():
                raise ShutdownRequested
            if self._pairing_refresh_requested.is_set():
                self._pairing_refresh_requested.clear()
                try:
                    agent_id, deadline = self._start_pairing(
                        transport,
                        pending,
                        refresh=True,
                    )
                    claim_url = self._claim_url(agent_id)
                    display(f"ProcureMate setup link: {claim_url}")
                    if self._runtime is not None:
                        self._runtime.set_pairing_url(claim_url)
                        self._runtime.set_cloud_error(None)
                finally:
                    if self._runtime is not None:
                        self._runtime.set_pairing_refreshing(False)
            if self._monotonic() >= deadline:
                self._raise_pairing_timeout()
            polled = transport.pair_poll(pending.token_hash)
            if polled.get("claimed"):
                break
            remaining = deadline - self._monotonic()
            if remaining <= 0:
                self._raise_pairing_timeout()
            wait_s = min(self._pair_poll_interval_s, remaining)
            if self._stop_event is not None:
                if self._stop_event.wait(wait_s):
                    raise ShutdownRequested
            else:
                self._sleep(wait_s)

        ident = Identity(agent_id=agent_id, token=pending.token)
        self._persist_identity(ident)
        if self._load_blob_identity() != ident:
            raise RuntimeError("agent identity persistence verification failed")
        self._store.delete_secret(_K_PENDING_PAIRING)
        if self._runtime is not None:
            self._runtime.mark_paired(agent_id)
        logger.info("agent paired (id=%s)", agent_id)
        self._remember_relinked_evidence_scope(agent_id)
        self._clear_relink_note()
        with self._cycle_activity_lock:
            self._workspace_switching = False
        return ident

    def _restore_relink_secrets(
        self,
        previous: Identity | None,
        pending_pairing: str | None,
    ) -> bool:
        """Best-effort rollback for a failed secure-store transition."""
        try:
            if previous is not None:
                self._persist_identity(previous)
            if pending_pairing is not None:
                self._store.set_secret(_K_PENDING_PAIRING, pending_pairing)
            return (
                self._load_blob_identity() == previous
                and self._store.get_secret(_K_PENDING_PAIRING) == pending_pairing
            )
        except Exception as error:  # noqa: BLE001 — rollback must report, never mask
            logger.error("secure workspace-link rollback failed (%s)", type(error).__name__)
            return False

    def _clear_relink_secrets(
        self,
        previous: Identity | None,
        *,
        deadline: float | None = None,
    ) -> bool:
        """Transactionally clear pairing state, committing with identity deletion."""
        try:
            if deadline is not None and self._monotonic() >= deadline:
                raise TimeoutError("workspace switch deadline reached before staging")
            pending_pairing = self._store.get_secret(_K_PENDING_PAIRING)
        except Exception as error:  # noqa: BLE001 — keychain failures fail closed
            logger.warning("workspace-link staging failed (%s)", type(error).__name__)
            return False

        try:
            # Clear the non-authoritative pending record first. If this step fails,
            # the current v2 identity has not moved and the old workspace is intact.
            if pending_pairing is not None:
                if deadline is not None and self._monotonic() >= deadline:
                    raise TimeoutError("workspace switch deadline reached before staging delete")
                self._store.delete_secret(_K_PENDING_PAIRING)
                if self._store.get_secret(_K_PENDING_PAIRING) is not None:
                    raise RuntimeError("pending pairing deletion verification failed")
                if deadline is not None and self._monotonic() >= deadline:
                    raise TimeoutError("workspace switch deadline reached during staging delete")

            # The v2 identity is the transaction's commit point. Even injected or
            # legacy stores that silently ignore deletion are caught by the reread.
            if deadline is not None and self._monotonic() >= deadline:
                raise TimeoutError("workspace switch deadline reached before identity commit")
            if previous is not None:
                self._store.delete_secret(_K_IDENTITY)
            if self._load_blob_identity() is not None:
                raise RuntimeError("identity deletion verification failed")
            # A slow secure-store backend can cross the decision deadline after
            # the call begins. Roll back synchronously rather than returning a
            # late success that contradicts the desktop's timed-out request.
            if deadline is not None and self._monotonic() >= deadline:
                raise TimeoutError("workspace switch deadline reached during identity commit")
        except Exception as error:  # noqa: BLE001 — restore the old tenant boundary
            logger.warning("workspace-link deletion failed (%s)", type(error).__name__)
            restored = self._restore_relink_secrets(previous, pending_pairing)
            if not restored:
                logger.error("the previous workspace link could not be fully restored")
            try:
                durable_identity = self._load_blob_identity()
            except Exception as read_error:  # noqa: BLE001 — an unreadable identity is ambiguous
                logger.error(
                    "workspace-link final verification failed (%s)",
                    type(read_error).__name__,
                )
                self._enter_identity_transition_ambiguous()
            else:
                if durable_identity != previous:
                    self._enter_identity_transition_ambiguous()
            return False
        return True

    def _enter_identity_transition_ambiguous(self) -> None:
        self._identity_transition_ambiguous = True
        self._workspace_switching = True
        self._cancel_trial_expiry_timer()
        if self._runtime is not None:
            self._runtime.set_authentication_required(_IDENTITY_TRANSITION_AMBIGUOUS_MESSAGE)
            self._runtime.set_monitoring_fault(_IDENTITY_TRANSITION_AMBIGUOUS_MESSAGE)

    def identity_transition_ambiguous(self) -> bool:
        return self._identity_transition_ambiguous

    def prepare_for_relink(
        self,
        *,
        reason: str = REASON_CLOUD_REJECTED,
        expected_identity: Identity | None = None,
        deadline: float | None = None,
    ) -> bool:
        """Forget only the rejected cloud identity so pairing can self-heal.

        For a cloud-rejected identity, connected cameras, camera credentials, and
        pending inference evidence are deliberately untouched: the replacement
        identity still belongs to the same workspace. Explicit workspace changes
        must use :meth:`request_workspace_switch`, which refuses while the durable
        FIFO or parked store is non-empty, or a dropped-result report still
        belongs to the current workspace. That check
        preserves every queued row and loss count. Here, under the same workspace,
        parked results stay: the cloud may accept them once a re-paired identity
        reclaims its cameras.

        ``reason`` is remembered on disk so the pairing screen — now and after the
        next restart — says what happened instead of reading like a first install.

        ``expected_identity`` makes worker cleanup generation-safe. A workspace
        switch may already have removed the old identity and written its own relink
        note before ``run_forever`` returns; that later cleanup must not overwrite
        the reason with ``cloud_rejected``.
        """
        with self._cycle_activity_lock:
            try:
                previous = self._load_blob_identity()
            except Exception as error:  # noqa: BLE001 — keychain failures fail closed
                logger.warning("workspace-link read failed (%s)", type(error).__name__)
                return False
            if expected_identity is not None and previous != expected_identity:
                return False
            heartbeat_stopped, _heartbeat_context = self._quiesce_dedicated_heartbeat()
            if not heartbeat_stopped:
                logger.warning("workspace-link reset refused: heartbeat did not quiesce")
                return False
            if deadline is not None and self._monotonic() >= deadline:
                logger.warning("workspace-link reset refused: switch deadline reached")
                return False
            note = RelinkNote(
                reason=reason,
                at=self._clock(),
                previous_agent_id=previous.agent_id if previous is not None else None,
            )
            if not self._clear_relink_secrets(previous, deadline=deadline):
                return False
            self._cancel_trial_expiry_timer()
            # Per-camera IDs must not follow a discarded identity to another link.
            # Failed resets and ordinary stops retain their pending telemetry.
            with self._camera_report_lock:
                self._camera_counters.clear()
                self._last_camera_counter_report_at = None
            if reason == REASON_WORKSPACE_SWITCH:
                # No view outline of this workspace's cameras outlives the switch.
                self._recognition_manager.forget_scene_references()
            self._pairing_refresh_requested.clear()
            # The rejection proves the cloud is reachable; a stale "can't reach"
            # message would hide the fresh setup link behind the wrong problem.
            self._heartbeat_failures = 0
            if self._runtime is not None:
                self._runtime.clear_cloud_error_if(_CLOUD_UNREACHABLE_MESSAGE)
            if self._relink_notes is not None:
                try:
                    self._relink_notes.write(note)
                except OSError:
                    logger.warning("could not persist the relink note")
            if self._runtime is not None:
                self._runtime.mark_relinking()
                self._runtime.set_relink_note(note.to_dict())
            return True

    def _retire_previous_identity(self, token: str) -> None:
        retire = self._retire_identity
        if retire is None or self._identity_transition_ambiguous:
            return

        def finish() -> None:
            try:
                if retire(token):
                    logger.info("previous workspace link retired")
                else:
                    logger.warning("previous workspace link was not retired")
            except Exception as error:  # noqa: BLE001 — no identity or runtime mutations
                logger.warning("previous workspace link was not retired (%s)", type(error).__name__)

        try:
            self._run_in_background(finish)
        except Exception as error:  # noqa: BLE001 — local switching already succeeded
            logger.warning("previous workspace link was not retired (%s)", type(error).__name__)

    def request_workspace_switch(self) -> WorkspaceSwitchResult:
        """Safely discard an identity only at an empty, quiescent queue boundary.

        Camera evidence and offline results are not tenant-labelled locally. Once
        linked to another workspace they therefore cannot be replayed safely. Stop
        every capture worker, serialize against the cloud cycle and event journal,
        then fail closed if the durable FIFO or parked store has a row, or the
        durable loss counter is still unreported. A switch never discards parked
        results or changes loss counts: they remain with the original identity
        until delivered or expired and reported. Every refusal keeps that identity
        and immediately wakes monitoring under it again.
        """
        accepted = False
        resume_old_workspace = True
        heartbeat_context: _HeartbeatContext | None = None
        deadline = self._monotonic() + self._workspace_switch_timeout_s
        if not self._cycle_activity_lock.acquire(timeout=max(0.0, deadline - self._monotonic())):
            logger.warning("workspace switch timed out waiting for the active cloud cycle")
            return WorkspaceSwitchResult.refused("internal")
        try:
            try:
                current = self._load_identity()
            except Exception as error:  # noqa: BLE001 — a switch must fail closed
                logger.warning(
                    "workspace switch identity check failed (%s); keeping current workspace",
                    type(error).__name__,
                )
                return WorkspaceSwitchResult.refused("internal")
            if current is None:
                return WorkspaceSwitchResult.refused("not_paired")
            if self._workspace_switching:
                return WorkspaceSwitchResult.refused("internal")
            try:
                remaining = deadline - self._monotonic()
                if remaining <= 0:
                    logger.warning("workspace switch decision timed out before capture quiesce")
                    return WorkspaceSwitchResult.refused("internal")
                if not self._quiesce_event_monitors(timeout_s=min(6.0, remaining)):
                    logger.warning("workspace switch refused: camera capture did not quiesce")
                    return WorkspaceSwitchResult.refused("capture_wont_stop")
                remaining = deadline - self._monotonic()
                if remaining <= 0:
                    logger.warning("workspace switch decision timed out after capture quiesce")
                    return WorkspaceSwitchResult.refused("internal")
                heartbeat_stopped, heartbeat_context = self._quiesce_dedicated_heartbeat(
                    timeout_s=remaining
                )
                if not heartbeat_stopped:
                    logger.warning("workspace switch refused: heartbeat did not quiesce")
                    return WorkspaceSwitchResult.refused("internal")
                offline_result_count = self._offline_result_count()
                unreported_drop_count = self._unreported_dropped_result_count()
                parked_result_count = self._parked_result_count()
                if offline_result_count or unreported_drop_count or parked_result_count:
                    logger.warning(
                        "workspace switch refused: %d offline result(s), "
                        "%d unreported dropped result(s), %d parked result(s)",
                        offline_result_count,
                        unreported_drop_count,
                        parked_result_count,
                    )
                    return WorkspaceSwitchResult.refused("pending_evidence")
                if self._monotonic() >= deadline:
                    logger.warning("workspace switch decision timed out before identity commit")
                    return WorkspaceSwitchResult.refused("internal")
                self._workspace_switching = True
                accepted = self.prepare_for_relink(
                    reason=REASON_WORKSPACE_SWITCH,
                    expected_identity=current,
                    deadline=deadline,
                )
                if not accepted:
                    if self._identity_transition_ambiguous:
                        resume_old_workspace = False
                    else:
                        self._workspace_switching = False
                    return WorkspaceSwitchResult.refused("internal")
                self._retire_previous_identity(current.token)
                return WorkspaceSwitchResult.ok()
            except Exception as error:  # noqa: BLE001 — a switch must fail closed
                logger.warning(
                    "workspace switch safety check failed (%s); keeping current workspace",
                    type(error).__name__,
                )
                if self._identity_transition_ambiguous:
                    resume_old_workspace = False
                else:
                    self._workspace_switching = False
                return WorkspaceSwitchResult.refused("internal")
            finally:
                if not accepted and resume_old_workspace:
                    self._resume_event_monitors()
                    self._resume_dedicated_heartbeat(heartbeat_context)
        finally:
            self._cycle_activity_lock.release()

    def _quiesce_event_monitors(self, *, timeout_s: float = 6.0, permanent: bool = False) -> bool:
        """Cancel recognition and drain both workers before tenant/store changes."""
        deadline = time.monotonic() + max(0.0, timeout_s)
        # Cancel first, before capture shutdown can spend its join budget. No old
        # model job may later journal under the next workspace's identity.
        self._recognition_manager.stop(timeout_s=0, permanent=permanent)
        stop_capture = (
            self._event_monitor_manager.close if permanent else self._event_monitor_manager.stop
        )
        capture_stopped = stop_capture(timeout_s=max(0.0, deadline - time.monotonic()))
        recognition_stopped = self._recognition_manager.stop(
            timeout_s=max(0.0, deadline - time.monotonic()), permanent=permanent
        )
        return capture_stopped and recognition_stopped

    def _resume_event_monitors(self) -> None:
        """Wake the normal cycle to resume the old workspace after refusal.

        Resyncing inline would reacquire the monitor-manager lock after a bounded
        stop already timed out, turning a safe refusal back into an unbounded
        desktop request. The cycle owns the retry after this request releases its
        tenant-boundary lock.
        """
        self._event_ready.set()

    def _publish_relink_note(self) -> None:
        """Surface a persisted relink note while the helper waits to be linked."""
        if self._relink_notes is None or self._runtime is None:
            return
        note = self._relink_notes.read()
        self._runtime.set_relink_note(note.to_dict() if note is not None else None)

    def _remember_relinked_evidence_scope(self, new_agent_id: str) -> None:
        try:
            note = self._relink_notes.read() if self._relink_notes is not None else None
            if (
                note is not None
                and note.reason == REASON_CLOUD_REJECTED
                and note.previous_agent_id
                and note.previous_agent_id != new_agent_id
                and self._remember_evidence_scope is not None
            ):
                self._remember_evidence_scope(note.previous_agent_id)
                logger.info("remembered previous helper id for saved evidence")
        except Exception:  # noqa: BLE001 — evidence recovery must never prevent pairing
            logger.warning("could not remember helper id for saved evidence")

    def _clear_relink_note(self) -> None:
        if self._relink_notes is not None:
            self._relink_notes.clear()
        if self._runtime is not None:
            self._runtime.set_relink_note(None)

    # ----- running cycle -----
    def _raise_if_shutdown_requested(self) -> None:
        if self._stop_event is not None and self._stop_event.is_set():
            raise ShutdownRequested

    def _discover_observations(self) -> list[Any] | None:
        try:
            if self._runtime is not None:
                self._runtime.set_scanning(True)
            return self._discover()
        except Exception as error:  # noqa: BLE001 — retain the last observation on failure
            logger.warning("discovery step failed: %s: %s", type(error).__name__, error)
            return None
        finally:
            if self._runtime is not None:
                self._runtime.set_scanning(False)

    def deliver_queued_results(self, ident: Identity) -> None:
        """Drain journaled results without discovery, bounded by the current identity."""
        if not self._delivery_ready.is_set():
            return
        if self._delivery_paused:
            self._delivery_ready.clear()
            return
        if not self._cycle_activity_lock.acquire(timeout=self._delivery_lock_timeout_s):
            return
        try:
            if self._workspace_switching:
                return
            with self._result_transport_lock:
                transport = self._result_transport
                owner = self._result_transport_identity
            if transport is None or owner != ident:
                self._delivery_ready.clear()
                return
            self._delivery_ready.clear()
            try:
                transport.flush()
                remaining = self._offline_result_count()
            except OperationCancelled:
                raise ShutdownRequested from None
            except Exception as error:  # noqa: BLE001 — the next full cycle retries
                logger.warning("result delivery failed: %s", type(error).__name__)
                self._delivery_paused = True
                return
            if remaining > 0:
                self._delivery_paused = True
                logger.info(
                    "result delivery waits for the next cycle; %d result(s) queued",
                    remaining,
                )
        finally:
            self._cycle_activity_lock.release()

    def run_cycle(self, ident: Identity) -> CycleSummary:
        self._raise_if_shutdown_requested()
        cams = self._discover_observations()
        self.deliver_queued_results(ident)
        self._raise_if_shutdown_requested()
        with self._cycle_activity_lock:
            # A switch during discovery must not report or flush the old identity.
            if self._workspace_switching:
                return CycleSummary(discovered=0)
            return self._run_cycle_locked(ident, cams)

    def _run_cycle_locked(self, ident: Identity, cams: list[Any] | None) -> CycleSummary:
        self._raise_if_shutdown_requested()
        transport = self._transport_factory(ident.token)
        # Every production transport shares the one durable FIFO owned by main().
        with self._result_transport_lock:
            self._result_transport = transport
            self._result_transport_identity = ident
        discovered = 0
        if cams is not None:
            try:
                if self._runtime is not None:
                    self._runtime.set_discovered(cams)
                reportable = [camera for camera in cams if not self._view_only_observation(camera)]
                if reportable:
                    transport.report_discovered(
                        {
                            "cameras": [
                                self._to_report(c, self._camera_hardware(c)) for c in reportable
                            ]
                        }
                    )
                    discovered = len(reportable)
            except Exception as error:  # noqa: BLE001 — one failed step must not abort the cycle
                logger.warning("discovery step failed: %s: %s", type(error).__name__, error)
        self._raise_if_shutdown_requested()

        try:
            self._apply_reassociations(transport, ident.agent_id)
            self._reconcile_connected(cams or [])
            if self._runtime is not None:
                self._runtime.restore_connected(self._connected_store.all(include_view_only=True))
        except Exception as e:  # noqa: BLE001 — stale state must not abort the cycle
            logger.warning("connected-camera reconciliation failed: %s: %s", type(e).__name__, e)

        # Pull the monitoring areas before syncing monitors, so an area edited in
        # the web app takes effect this cycle rather than never.
        try:
            self._apply_camera_config(transport)
        except Exception as e:  # noqa: BLE001 — stale config must not stop monitoring
            logger.warning("camera config apply failed: %s: %s", type(e).__name__, e)
        self._raise_if_shutdown_requested()

        # Deliberately outside the reconcile try: a transient discovery or
        # keychain error must not also stop every camera's monitor from starting.
        try:
            self._sync_event_monitors()
        except Exception as e:  # noqa: BLE001 — monitors must self-heal next cycle
            logger.warning("event monitor sync failed: %s: %s", type(e).__name__, e)
        # After the sync, so an area the cloud just cleared or handed elsewhere
        # reaches the window this cycle rather than on the next heartbeat.
        try:
            self._publish_watch_states()
        except Exception as e:  # noqa: BLE001 — the window is best-effort
            logger.warning("watch state publish failed: %s: %s", type(e).__name__, e)

        # Preserve FIFO across reconnects: drain every older buffered result
        # before producing a fresh inference. If retryable delivery still fails,
        # enqueue_result() appends new results behind the remaining backlog.
        self._delivery_ready.clear()
        try:
            transport.flush()
        except OperationCancelled:
            raise ShutdownRequested from None
        except Exception as e:  # noqa: BLE001
            logger.warning("flush failed: %s: %s", type(e).__name__, e)
        finally:
            self._delivery_paused = False
        self._raise_if_shutdown_requested()

        if not self._dedicated_heartbeat_active:
            self._send_heartbeat(transport)
        self._raise_if_shutdown_requested()

        return CycleSummary(discovered=discovered)

    def _start_dedicated_heartbeat(
        self,
        ident: Identity,
        shutdown: threading.Event | None,
    ) -> bool:
        """Start the owned heartbeat generation for a long-running worker."""
        with self._heartbeat_lock:
            current = self._heartbeat_worker
            if current is not None and current.is_alive():
                return False
            self._heartbeat_generation += 1
            generation = self._heartbeat_generation
            stop = threading.Event()
            context = _HeartbeatContext(identity=ident, shutdown=shutdown)
            worker = threading.Thread(
                target=self._heartbeat_forever,
                kwargs={
                    "ident": ident,
                    "stop": stop,
                    "shutdown": shutdown,
                    "generation": generation,
                },
                name="agent-heartbeat",
                daemon=True,
            )
            self._heartbeat_stop = stop
            self._heartbeat_worker = worker
            self._heartbeat_context = context
            self._dedicated_heartbeat_active = True
            try:
                worker.start()
            except Exception:
                self._heartbeat_stop = None
                self._heartbeat_worker = None
                self._heartbeat_context = None
                self._dedicated_heartbeat_active = False
                raise
            return True

    def _heartbeat_result_is_current(
        self,
        generation: int,
        stop: threading.Event,
    ) -> bool:
        with self._heartbeat_lock:
            return (
                not stop.is_set()
                and self._dedicated_heartbeat_active
                and self._heartbeat_generation == generation
                and self._heartbeat_stop is stop
            )

    def _heartbeat_finished(self, generation: int, stop: threading.Event) -> None:
        with self._heartbeat_lock:
            if self._heartbeat_generation != generation or self._heartbeat_stop is not stop:
                return
            self._heartbeat_stop = None
            self._heartbeat_worker = None
            self._heartbeat_context = None
            self._dedicated_heartbeat_active = False

    def _quiesce_dedicated_heartbeat(
        self,
        *,
        timeout_s: float = _HEARTBEAT_STOP_TIMEOUT_S,
    ) -> tuple[bool, _HeartbeatContext | None]:
        """Stop and join the active heartbeat before a workspace commit."""
        with self._heartbeat_lock:
            worker = self._heartbeat_worker
            stop = self._heartbeat_stop
            context = self._heartbeat_context
            if worker is None or stop is None:
                self._dedicated_heartbeat_active = False
                return True, context
            stop.set()

        if worker is threading.current_thread():
            return False, context
        worker.join(timeout=max(0.0, min(_HEARTBEAT_STOP_TIMEOUT_S, timeout_s)))
        if worker.is_alive():
            return False, context

        with self._heartbeat_lock:
            if self._heartbeat_worker is worker:
                self._heartbeat_stop = None
                self._heartbeat_worker = None
                self._heartbeat_context = None
                self._dedicated_heartbeat_active = False
        return True, context

    def _resume_dedicated_heartbeat(self, context: _HeartbeatContext | None) -> None:
        """Resume the preserved workspace after a fail-closed switch refusal."""
        if context is None or (context.shutdown is not None and context.shutdown.is_set()):
            return
        try:
            if self._load_blob_identity() != context.identity:
                return
            if self._start_dedicated_heartbeat(context.identity, context.shutdown):
                return
        except Exception as error:  # noqa: BLE001 — the running cycle has a fallback
            logger.warning("dedicated heartbeat resume failed (%s)", type(error).__name__)
            return

        # A timed-out stop leaves the old generation alive with its stop bit set.
        # It cannot be re-armed, so arrange exactly one same-identity successor
        # after its blocking call returns and the old thread fully exits.
        with self._heartbeat_lock:
            worker = self._heartbeat_worker
            stop = self._heartbeat_stop
            if (
                worker is None
                or stop is None
                or not worker.is_alive()
                or not stop.is_set()
                or self._heartbeat_successor_pending
            ):
                return
            self._heartbeat_successor_pending = True

        def start_successor() -> None:
            try:
                worker.join()
                if context.shutdown is not None and context.shutdown.is_set():
                    return
                with self._cycle_activity_lock:
                    if self._closing or self._workspace_switching:
                        return
                    if self._load_blob_identity() != context.identity:
                        return
                    self._start_dedicated_heartbeat(context.identity, context.shutdown)
            except Exception as error:  # noqa: BLE001 — the cycle retains a fallback
                logger.warning("dedicated heartbeat successor failed (%s)", type(error).__name__)
            finally:
                with self._heartbeat_lock:
                    self._heartbeat_successor_pending = False

        threading.Thread(
            target=start_successor,
            name="heartbeat-successor",
            daemon=True,
        ).start()

    def _add_camera_telemetry(
        self, payload: dict[str, Any], *, force: bool = False
    ) -> CameraCounterReport | None:
        """Attach a bounded, infrequent delta without putting liveness at risk."""
        with self._camera_report_lock:
            now = self._monotonic()
            if (
                not force
                and self._last_camera_counter_report_at is not None
                and now - self._last_camera_counter_report_at < _CAMERA_COUNTER_REPORT_INTERVAL_S
            ):
                return None
            try:
                report = self._camera_counters.report()
                payload["queued_results"] = self._offline_result_count()
                payload["camera_counters"] = report.payload
                if len(json.dumps(payload).encode("utf-8")) > _CAMERA_COUNTER_HEARTBEAT_MAX_BYTES:
                    report = self._camera_counters.report(max_cameras=4)
                    payload["camera_counters"] = report.payload
                if len(json.dumps(payload).encode("utf-8")) > _CAMERA_COUNTER_HEARTBEAT_MAX_BYTES:
                    payload.pop("camera_counters", None)
                    return None
                self._last_camera_counter_report_at = now
                return report
            except Exception as error:  # noqa: BLE001 — telemetry must not stop liveness
                payload.pop("camera_counters", None)
                payload.pop("queued_results", None)
                logger.warning("camera counter report failed (%s)", type(error).__name__)
                return None

    def _add_run_telemetry(self, payload: dict[str, Any]) -> None:
        payload["run_id"] = self._run_id
        with self._run_metadata_lock:
            started_at, previous_exit = self._run_started_at, self._pending_previous_exit
        if started_at is not None:
            payload["run_started_at"] = started_at
            payload["previous_exit"] = previous_exit

    def _acknowledge_run_start(self) -> None:
        with self._run_metadata_lock:
            self._run_started_at = None
            self._pending_previous_exit = None

    def send_final_heartbeat(self, reason: StopReason, timeout_s: float) -> bool:
        """Best-effort shutdown telemetry, independent of normal-send cancellation."""
        self._final_report_started.set()
        acquired = self._heartbeat_send_lock.acquire(
            timeout=0.5 if reason in {"system_shutdown", "user_logoff"} else 1.0
        )
        reported = False
        try:
            if self._runtime is not None and self._runtime.authentication_required():
                return False
            identity = self._load_blob_identity()
            if identity is None or not identity.token:
                return False
            if not acquired:
                logger.warning("final heartbeat sent while a regular heartbeat was in flight")
            if self._final_transport_factory is None:
                from procuremate_agent.cloud.transport import CloudTransport

                transport = CloudTransport(
                    self._cloud_url,
                    identity.token,
                    agent_version=self._version,
                    stop_event=None,
                    max_attempts=1,
                )
            else:
                transport = self._final_transport_factory(identity.token)
            try:
                counter_transport = self._transport_factory(identity.token)
                dropped_total, dropped_since_report = counter_transport.dropped_results()
            except Exception as error:  # noqa: BLE001 — reporting remains best-effort
                logger.warning("final drop-count read failed (%s)", type(error).__name__)
                dropped_total, dropped_since_report = 0, 0
                counter_transport = None
            losses = self._silent_losses.report()
            questions = self._questions_by_cause.report()
            payload: dict[str, Any] = {
                "agent_version": self._version,
                "status": "offline",
                "stop_reason": reason,
                "silent_losses": losses,
                "questions_by_cause": questions,
                "dropped_results_total": dropped_total,
                "dropped_results_since_report": dropped_since_report,
            }
            payload.update(self._recognition_health(counter_transport))
            self._add_run_telemetry(payload)
            camera_report = self._add_camera_telemetry(payload, force=True)
            if self._load_blob_identity() != identity or (
                self._runtime is not None and self._runtime.authentication_required()
            ):
                return False
            reported = transport.send_final_heartbeat(payload, timeout_s=timeout_s)
            if reported:
                self._acknowledge_run_start()
                self._silent_losses.acknowledge(losses)
                self._questions_by_cause.acknowledge(questions)
                if camera_report is not None:
                    self._camera_counters.acknowledge(camera_report)
                # Durable drops acknowledge a delta, so an overlapping regular
                # send must remain their sole owner after the lock-timeout fallback.
                if acquired and counter_transport is not None:
                    try:
                        counter_transport.acknowledge_dropped_results(dropped_since_report)
                    except Exception as error:  # noqa: BLE001 — the send was still accepted
                        logger.warning(
                            "final drop-count acknowledgment failed (%s)", type(error).__name__
                        )
            return reported
        except Exception as error:  # noqa: BLE001 — shutdown must finish even without telemetry
            logger.warning("final heartbeat failed (%s)", type(error).__name__)
            return False
        finally:
            if acquired:
                self._heartbeat_send_lock.release()
            logger.info("camera runtime stopping: reason=%s reported=%s", reason, reported)

    def _recognition_health(self, transport: Any) -> dict[str, Any]:
        """Current readiness and parked facts, shared by online and final reports."""
        recognition_fault: str | None = None
        try:
            recognition_ready = self._recognition_manager.recognition_ready()
            if not recognition_ready and self._runtime is not None:
                fault = self._runtime.snapshot().get("recognition_fault")
                if isinstance(fault, str) and fault.strip():
                    recognition_fault = fault.strip()[:_HEARTBEAT_FAULT_MAX_CHARS]
        except Exception as error:  # noqa: BLE001 — unknown readiness must fail closed
            logger.warning("recognition readiness read failed: %s", type(error).__name__)
            recognition_ready = False
        try:
            parked_results = transport.parked_results()
        except Exception as error:  # noqa: BLE001 — liveness still ships without the count
            logger.warning("parked result count read failed: %s", type(error).__name__)
            parked_results = {}
        return {
            "recognition_ready": recognition_ready,
            "recognition_fault": recognition_fault,
            "parked_results": parked_results,
        }

    def _send_heartbeat(
        self,
        transport: Any,
        *,
        generation: int | None = None,
        stop: threading.Event | None = None,
    ) -> None:
        if self._final_report_started.is_set():
            return
        with self._heartbeat_send_lock:
            if self._final_report_started.is_set():
                return
            self._send_regular_heartbeat(transport, generation=generation, stop=stop)

    def _send_regular_heartbeat(
        self,
        transport: Any,
        *,
        generation: int | None = None,
        stop: threading.Event | None = None,
    ) -> None:
        """Report liveness independently from capture/provider latency."""

        def result_is_current() -> bool:
            if generation is None or stop is None:
                return True
            return self._heartbeat_result_is_current(generation, stop)

        try:
            dropped_total, dropped_since_report = transport.dropped_results()
            if result_is_current() and self._runtime is not None:
                self._runtime.set_drop_warning(
                    total=dropped_total,
                    since_report=dropped_since_report,
                )
        except Exception as e:  # noqa: BLE001
            logger.warning("offline drop-count read failed: %s: %s", type(e).__name__, e)
            dropped_total = 0
            dropped_since_report = 0

        if not result_is_current():
            return
        # Real frames prove liveness; explicit capture failures report lost video
        # without treating every starting or stopped camera as a failed stream.
        try:
            self._publish_watch_states()
        except Exception as e:  # noqa: BLE001 — the window is best-effort; liveness still ships
            logger.warning("watch state publish failed: %s: %s", type(e).__name__, e)
        try:
            camera_ids = [camera.camera_id for camera in self._connected_store.all()]
            connected_ids = set(camera_ids)
            health = self._event_monitor_manager.heartbeat_capture_health()
            failed_ids = set(health.failed_camera_ids) & connected_ids
            silent_losses = self._silent_losses.report()
            questions_by_cause = self._questions_by_cause.report()
            payload = {
                "agent_version": self._version,
                "status": "online",
                "camera_ids": camera_ids,
                "active_camera_ids": [
                    camera_id
                    for camera_id in health.active_camera_ids
                    if camera_id in connected_ids
                ],
                "failed_camera_ids": [
                    camera_id for camera_id in health.failed_camera_ids if camera_id in failed_ids
                ],
                "login_rejected_camera_ids": [
                    camera_id
                    for camera_id in health.login_rejected_camera_ids
                    if camera_id in failed_ids
                ],
                "camera_resume_markers": {
                    camera_id: marker
                    for camera_id, marker in health.camera_resume_markers.items()
                    if camera_id in connected_ids
                },
                "dropped_results_total": dropped_total,
                "dropped_results_since_report": dropped_since_report,
                # Optional and non-strict on the server; an older one strips them.
                "silent_losses": silent_losses,
                "questions_by_cause": questions_by_cause,
                **self._recognition_health(transport),
            }
            self._add_run_telemetry(payload)
            camera_report = self._add_camera_telemetry(payload)
            heartbeat_ok = transport.heartbeat(payload)
            if heartbeat_ok:
                self._acknowledge_run_start()
                # The cloud logged these counts even if this heartbeat's
                # generation has since been replaced; do not report them again.
                self._silent_losses.acknowledge(silent_losses)
                self._questions_by_cause.acknowledge(questions_by_cause)
                if camera_report is not None:
                    self._camera_counters.acknowledge(camera_report)
            if not result_is_current():
                return
            if heartbeat_ok:
                network_recovered = self._heartbeat_failures > 0
                self._heartbeat_failures = 0
                if network_recovered:
                    self._event_monitor_manager.retry_failed()
                    self.request_scan_now()
                    # Recognition must not wait out its own backoff (up to 15 min).
                    self._request_recognition_recheck()
                asks_recheck = getattr(transport, "asks_recognition_recheck", None)
                if callable(asks_recheck) and asks_recheck() is True:
                    # The workspace was switched on for clip reading while this
                    # Helper waited: read now, not after up to 15 min of backoff.
                    self._request_recognition_recheck()
                if self._runtime is not None:
                    self._runtime.set_authentication_required(None)
                    self._runtime.clear_cloud_error_if(_CLOUD_UNREACHABLE_MESSAGE)
                transport.acknowledge_dropped_results(dropped_since_report)
                refreshed_total, refreshed_since_report = transport.dropped_results()
                if result_is_current() and self._runtime is not None:
                    self._runtime.set_drop_warning(
                        total=refreshed_total,
                        since_report=refreshed_since_report,
                    )
            else:
                self._note_heartbeat_failure()
        except Exception as e:  # noqa: BLE001
            if not result_is_current():
                return
            if isinstance(e, OperationCancelled):
                return
            logger.warning("heartbeat failed: %s: %s", type(e).__name__, e)
            self._note_heartbeat_failure()

    def _note_heartbeat_failure(self) -> None:
        """After a run of failed heartbeats, say so on the window.

        The dashboard marks a helper offline when its heartbeats stop. If this
        window still read "Connected" at that moment, the two surfaces disagreed
        and the natural move on the dashboard — "Revoke helper" — threw away a
        perfectly good link. The message explains cloud naming is unavailable
        and capture readiness expires.
        """
        self._heartbeat_failures += 1
        if self._runtime is None:
            return
        snap = self._runtime.snapshot()
        # A rejected identity answers promptly — the cloud is reachable, it just
        # said no — and already has its own message and its own recovery path.
        if snap.get("authentication_required"):
            return
        if self._heartbeat_failures >= _HEARTBEAT_FAILURES_BEFORE_WARNING and not snap.get(
            "cloud_error"
        ):
            self._runtime.set_cloud_error(_CLOUD_UNREACHABLE_MESSAGE)

    def _heartbeat_forever(
        self,
        ident: Identity,
        *,
        stop: threading.Event,
        shutdown: threading.Event | None,
        generation: int,
    ) -> None:
        try:
            while not stop.is_set() and (shutdown is None or not shutdown.is_set()):
                self._send_heartbeat(
                    self._transport_factory(ident.token),
                    generation=generation,
                    stop=stop,
                )
                if stop.wait(_HEARTBEAT_INTERVAL_S):
                    return
        finally:
            self._heartbeat_finished(generation, stop)

    # ----- inference -----
    def set_recognition_configuration_provider(
        self,
        provider: Callable[[], bool],
        *,
        recheck: _RecheckReadiness | None = None,
    ) -> None:
        """Attach authenticated cloud readiness before capture starts.

        ``recheck`` asks for a readiness check now; a recovered heartbeat calls it.
        """
        self._recognition_recheck = recheck
        self._recognition_manager.set_configuration_provider(provider)

    def _request_recognition_recheck(self, force: bool = False) -> None:
        recheck = self._recognition_recheck
        if recheck is None:
            return
        try:
            if force:
                recheck(force=True)
            else:
                recheck()
        except Exception as e:  # noqa: BLE001 — the readiness poll keeps its own schedule
            logger.warning("recognition re-check request failed: %s", type(e).__name__)

    def recognize_clip(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Send one reach clip through the current authenticated transport."""
        with self._result_transport_lock:
            transport = self._result_transport
        if transport is None:
            raise RuntimeError("no authenticated cloud transport is active")
        result: dict[str, Any] = transport.recognize_clip(payload)
        return result

    def refresh_recognition_models(self, retry_failed: bool) -> None:
        """Re-evaluate cloud readiness and bundled palms after a check concludes."""
        self._recognition_manager.refresh_models(retry_failed=retry_failed)

    def _queue_camera_result(self, payload: dict[str, object]) -> None:
        """Persist a local text result and wake delivery without another LAN sweep."""
        with self._result_transport_lock:
            camera = self._connected_store.get(str(payload.get("camera_id") or ""))
            if camera is not None and camera.counting_owner is not None:
                raise RuntimeError("view_only cameras cannot queue inventory events")
            transport = self._result_transport
        try:
            if transport is None:
                raise RuntimeError("no authenticated result journal is active")
            transport.enqueue_result(payload)
        except Exception:
            # The event monitor deliberately catches recognition failures so a
            # bad model frame cannot tear down camera capture. A journal write
            # is different: the event is now unsaved and cannot be replayed.
            # Publish a persistent health fault before re-raising through that
            # catch boundary so Electron and the operator cannot see "active".
            if self._runtime is not None:
                self._runtime.set_monitoring_fault(_RESULT_JOURNAL_FAULT)
            raise
        if self._runtime is not None:
            self._runtime.clear_monitoring_fault_if(_RESULT_JOURNAL_FAULT)
        self._delivery_ready.set()

    @staticmethod
    def _observation_aliases(camera: Any) -> list[str]:
        aliases = camera_aliases(
            cloud_provider=getattr(camera, "cloud_provider", None),
            cloud_device_id=getattr(camera, "cloud_device_id", None),
            mac=getattr(camera, "mac", None),
            onvif_epr=getattr(camera, "onvif_epr", None),
            ip=getattr(camera, "ip", None),
        )
        identity_key = getattr(camera, "identity_key", "")
        if identity_key:
            aliases.insert(0, identity_key)
        return list(dict.fromkeys(aliases))

    def _matching_view_rows(self, camera: Any) -> list[ConnectedCamera]:
        aliases = self._observation_aliases(camera)
        return [
            saved
            for saved in self._connected_store.all(include_view_only=True)
            if saved.counting_owner is not None
            and bool(set(aliases) & set(self._observation_aliases(saved)))
            and not strong_identities_conflict(aliases, self._observation_aliases(saved))
        ]

    def _view_only_observation(self, camera: Any) -> bool:
        return bool(self._matching_view_rows(camera))

    @staticmethod
    def _credential_alias_list(
        current: ConnectedCamera, previous: ConnectedCamera | None = None
    ) -> list[str]:
        canonical_aliases: list[str | None] = []
        if previous is not None:
            canonical_aliases.append(previous.identity_key)
        canonical_aliases.extend(
            camera_aliases(
                cloud_provider=current.cloud_provider,
                cloud_device_id=current.cloud_device_id,
                mac=current.mac,
                onvif_epr=current.onvif_epr,
                ip=current.ip,
            )
        )
        if previous is not None:
            canonical_aliases.extend(
                camera_aliases(
                    cloud_provider=previous.cloud_provider,
                    cloud_device_id=previous.cloud_device_id,
                    mac=previous.mac,
                    onvif_epr=previous.onvif_epr,
                    ip=previous.ip,
                )
            )

        legacy_aliases = [current.mac, current.ip]
        if previous is not None:
            legacy_aliases.append(previous.ip)
        legacy_aliases.extend(
            [
                urlsplit(current.onvif_xaddr).hostname if current.onvif_xaddr else None,
                urlsplit(previous.onvif_xaddr).hostname
                if previous is not None and previous.onvif_xaddr
                else None,
            ]
        )
        return list(
            dict.fromkeys(
                alias
                for alias in [*canonical_aliases, *legacy_aliases]
                if alias and alias != current.identity_key
            )
        )

    def _reconcile_connected(self, discovered: list[Any]) -> None:
        """Refresh persisted addresses from unique current identity observations."""
        alias_index: dict[str, list[Any]] = {}
        for camera in discovered:
            for alias in self._observation_aliases(camera):
                alias_index.setdefault(alias, []).append(camera)

        self._credential_aliases = {}
        saved = self._connected_store.all()
        # An address alone cannot replace a saved strong device identity.
        match_aliases = {
            camera.camera_id: [
                alias
                for alias in self._observation_aliases(camera)
                if camera.identity_key.startswith("ip:") or not alias.startswith("ip:")
            ]
            for camera in saved
        }
        matches: dict[str, Any] = {}
        for previous in saved:
            if previous.camera_id in self._pending_reassociations:
                continue
            prior_aliases = match_aliases[previous.camera_id]
            candidates = {
                id(camera): camera
                for alias in prior_aliases
                for camera in alias_index.get(alias, [])
            }
            if len(candidates) == 1:
                candidate = next(iter(candidates.values()))
                observed = self._observation_aliases(candidate)
                prior_strong = {a for a in prior_aliases if not a.startswith("ip:")}
                observed_strong = {a for a in observed if not a.startswith("ip:")}
                address_ambiguous = any(
                    strong_identities_conflict(observed, self._observation_aliases(neighbor))
                    for neighbor in alias_index.get(f"ip:{getattr(candidate, 'ip', None)}", [])
                )
                if (
                    not address_ambiguous
                    and not strong_identities_conflict(prior_aliases, observed)
                    and (not (prior_strong or observed_strong) or prior_strong & observed_strong)
                ):
                    matches[previous.camera_id] = candidate

        # A DHCP swap is safe only when both stable identities were uniquely
        # rediscovered. If one move is blocked, retain every move depending on
        # its old address too; never leave two saved cameras pointing at one.
        while True:
            previous_count = len(matches)
            for camera_id, candidate in list(matches.items()):
                observed_aliases = set(self._observation_aliases(candidate))
                for other in saved:
                    if other.camera_id == camera_id:
                        continue
                    if not set(self._observation_aliases(other)) & observed_aliases:
                        continue
                    other_candidate = matches.get(other.camera_id)
                    if (
                        set(match_aliases[other.camera_id]) & observed_aliases
                        or other_candidate is None
                        or not getattr(other_candidate, "ip", None)
                        or other_candidate.ip == getattr(candidate, "ip", None)
                    ):
                        matches.pop(camera_id)
                        break
            if len(matches) == previous_count:
                break

        updates: list[tuple[ConnectedCamera, ConnectedCamera, list[str]]] = []
        for previous in saved:
            if previous.camera_id in self._pending_reassociations:
                continue
            matched = matches.get(previous.camera_id)

            current = previous
            if matched is not None:
                try:
                    identity_key = getattr(matched, "identity_key", "") or camera_identity(
                        cloud_provider=getattr(matched, "cloud_provider", None),
                        cloud_device_id=getattr(matched, "cloud_device_id", None),
                        mac=getattr(matched, "mac", None),
                        onvif_epr=getattr(matched, "onvif_epr", None),
                        ip=getattr(matched, "ip", None),
                    )
                    current = replace(
                        previous,
                        identity_key=identity_key,
                        mac=getattr(matched, "mac", None) or previous.mac,
                        onvif_epr=getattr(matched, "onvif_epr", None) or previous.onvif_epr,
                        ip=getattr(matched, "ip", None),
                        # A discovery miss at the same IP is unknown, not removed.
                        onvif_xaddr=getattr(matched, "onvif_xaddr", None)
                        or (
                            previous.onvif_xaddr
                            if getattr(matched, "ip", None) == previous.ip
                            else None
                        ),
                        cloud_provider=getattr(matched, "cloud_provider", None)
                        or previous.cloud_provider,
                        cloud_device_id=getattr(matched, "cloud_device_id", None)
                        or previous.cloud_device_id,
                    )
                except ValueError:
                    return

            self._credential_aliases[previous.camera_id] = self._credential_alias_list(previous)
            if current != previous:
                # Pin each login from its ORIGINAL aliases before changing any
                # address. The new IP may still name another camera's old key.
                source_aliases = list(
                    dict.fromkeys(
                        alias
                        for alias in [previous.identity_key, *self._credential_alias_list(previous)]
                        if alias != current.identity_key
                    )
                )
                try:
                    credentials = self._store.get_camera_credentials_for(
                        current.identity_key,
                        source_aliases,
                        retain_aliases=True,
                    )
                    canonical = self._store.get_camera_credentials_for(current.identity_key, [])
                    if credentials != canonical:
                        if self._runtime is not None:
                            self._runtime.set_storage_warning(
                                "The saved camera login could not be upgraded. "
                                "Unlock this computer's credential store, then retry."
                            )
                        return
                except Exception as error:
                    logger.warning("camera identity migration deferred (%s)", type(error).__name__)
                    return
                updates.append((previous, current, source_aliases))

        # Swapped addresses must be persisted together; a failed second write
        # must not leave two durable camera IDs pointing at the same endpoint.
        self._connected_store.upsert_many([current for _old, current, _aliases in updates])
        for previous, current, source_aliases in updates:
            self._credential_aliases[current.camera_id] = self._credential_alias_list(
                current, previous
            )
            if current.ip != previous.ip or current.onvif_xaddr != previous.onvif_xaddr:
                self._event_monitor_manager.interrupt({current.camera_id})
            try:
                self._store.retire_camera_credential_aliases(current.identity_key, source_aliases)
            except Exception as error:
                logger.warning("camera login alias cleanup deferred (%s)", type(error).__name__)

    def _camera_credentials(self, cam: ConnectedCamera) -> tuple[str, str] | None:
        """Read credentials by stable identity, with validated legacy aliases.

        Returns ``None`` when the keychain could not be READ, which is a different
        thing from a camera having no credentials stored. Both used to come back as
        ``("", "")``: a locked or unavailable keychain then behaved exactly like a
        wrong password — the camera failed to connect, nothing said why, and the
        obvious next step ("re-enter the login") could not fix it.
        """
        try:
            creds = self._store.get_camera_credentials_for(
                cam.identity_key,
                self._credential_aliases.get(cam.camera_id, self._credential_alias_list(cam)),
            )
        except Exception as exc:
            # Log the exception TYPE, never its text, and never a traceback. A keyring
            # backend puts the failing operation in its message, which can carry the
            # credential itself — and the redacting filter only catches `key=value`
            # shapes, so `... password hunter2` would sail through into the log file.
            # The type is what makes this diagnosable; the rest is a liability.
            logger.error(
                "could not read saved login for camera %s from the OS keychain (%s)",
                cam.camera_id,
                type(exc).__name__,
            )
            return None
        if not creds:
            # Legitimately nothing stored — an open camera, or one never connected.
            return "", ""
        return creds.get("username", ""), creds.get("password", "")

    def _resolve_stream_for_monitor(self, camera_id: str) -> Any | None:
        if not self._reassociations_checked or camera_id in self._pending_reassociations:
            return None
        camera = self._connected_store.get(camera_id)
        return (
            self._resolve_connected_stream(camera)
            if (camera is not None and camera.counting_owner is None)
            else None
        )

    def _cancel_trial_expiry_timer(self) -> None:
        # Invalidate even a callback that has already started waiting for the
        # cycle lock. cancel() alone cannot fence it after a workspace relink.
        self._trial_expiry_generation += 1
        timer = self._trial_expiry_timer
        self._trial_expiry_timer = None
        if timer is not None:
            timer.cancel()

    def _schedule_trial_expiry(self, *, expired_ids: set[str] | None = None) -> None:
        self._cancel_trial_expiry_timer()
        if self._closing or self._workspace_switching:
            return
        now = self._now()
        deadlines = [
            deadline
            for camera in self._connected_store.all()
            if camera.monitoring_box is not None
            if expired_ids is None or camera.camera_id not in expired_ids
            if (deadline := monitoring_deadline(camera.monitoring_access_expires_at, now=now))
            is not None
        ]
        if not deadlines:
            return
        timer = threading.Timer(
            # Windows waits cannot exceed TIMEOUT_MAX. Recheck distant deadlines
            # every six hours; the callback rearms while the trial remains valid.
            min(6 * 60 * 60.0, max(0.0, (min(deadlines) - now).total_seconds())),
            self._expire_trial_cameras,
            kwargs={"generation": self._trial_expiry_generation},
        )
        timer.daemon = True
        self._trial_expiry_timer = timer
        if self._closing:
            self._cancel_trial_expiry_timer()
            return
        timer.start()

    def _expire_trial_cameras(self, *, generation: int | None = None) -> None:
        with self._cycle_activity_lock:
            if (
                (generation is not None and generation != self._trial_expiry_generation)
                or self._workspace_switching
                or self._closing
            ):
                return
            now = self._now()
            expired_ids: set[str] = set()
            for camera in self._connected_store.all():
                deadline = monitoring_deadline(camera.monitoring_access_expires_at, now=now)
                if deadline is None or deadline > now or camera.monitoring_box is None:
                    continue
                expired_ids.add(camera.camera_id)
                self._camera_inference_config.pop(camera.camera_id, None)
                try:
                    self._connected_store.upsert(replace(camera, monitoring_box=None))
                except OSError:
                    # The target filter still stops capture if the disk is full.
                    # Retry persistence on the next cycle, never loop a zero timer.
                    logger.warning("could not save expired trial camera %s", camera.camera_id)
            try:
                if expired_ids:
                    self._sync_event_monitors()
                    if self._runtime is not None:
                        self._runtime.restore_connected(
                            self._connected_store.all(include_view_only=True)
                        )
            finally:
                # Includes restored deadlines when the cloud is unreachable, and
                # the next camera after the earliest deadline has passed.
                self._schedule_trial_expiry(expired_ids=expired_ids)

    def _apply_camera_config(self, transport: Any) -> None:
        """Reconcile local monitoring areas to what the cloud says they are.

        The drawn rectangle decides the local inventory area, and it used to
        be written once by the connect wizard and never
        revisited. The web app happily let an admin edit it afterwards, wrote the
        change to `zones`, and nothing carried it to the machine doing the
        cropping — so a privacy control that looked adjustable was not.

        The cloud is authoritative here. A camera the cloud does not list is one
        this helper should no longer be watching (paused, deactivated, or
        unassigned from its room), so its area is cleared, which stops its
        monitor on the next sync. The connection details stay, so resuming does
        not mean redoing setup on site.

        An unreadable config keeps yesterday's answer, except that a stored
        trial deadline still stops monitoring while the cloud is unreachable.
        """
        self._expire_trial_cameras()
        config = transport.fetch_camera_config()
        if config is None:
            return

        boxes: dict[str, dict[str, float] | None] = {}
        deadlines: dict[str, str | None] = {}
        now = self._now()
        inference_config: dict[str, tuple[str, str]] = {}
        resume_markers: dict[str, str] = {}
        for entry in config:
            camera_id = entry.get("camera_id")
            if not isinstance(camera_id, str) or not camera_id:
                continue
            saved_camera = self._connected_store.get(camera_id)
            if saved_camera is not None and saved_camera.counting_owner is not None:
                continue
            raw_deadline = entry.get("monitoring_access_expires_at")
            deadline = raw_deadline if isinstance(raw_deadline, str) or raw_deadline is None else ""
            deadlines[camera_id] = deadline
            expires_at = monitoring_deadline(deadline, now=now)
            box = entry.get("monitoring_box")
            if expires_at is not None and expires_at <= now:
                box = None
            boxes[camera_id] = box if isinstance(box, dict) else None
            resume_marker = entry.get("monitoring_resumed_at")
            if isinstance(resume_marker, str):
                resume_markers[camera_id] = resume_marker
            room_id = entry.get("room_id")
            if not isinstance(room_id, str) or not room_id:
                # A camera without capture-time room context can prove liveness,
                # but it may not produce an inference result.
                continue
            revision = entry.get("monitoring_config_revision")
            if isinstance(box, dict) and isinstance(revision, str) and revision:
                inference_config[camera_id] = (room_id, revision)

        # Remembered per readable sync only, so an unreadable one keeps
        # yesterday's answer here exactly as it does for the areas below.
        self._cloud_unlisted_cameras = frozenset(
            camera.camera_id
            for camera in self._connected_store.all()
            if camera.camera_id not in boxes
        )
        # A paused or unlisted camera keeps its outline; one gone from here does not.
        self._recognition_manager.keep_scene_references(
            camera.camera_id for camera in self._connected_store.all()
        )

        targets_changed = (
            inference_config != self._camera_inference_config
            or resume_markers != self._camera_resume_markers
        )
        self._camera_inference_config = inference_config
        self._camera_resume_markers = resume_markers
        for camera in self._connected_store.all():
            desired = boxes.get(camera.camera_id)  # absent -> None -> stop watching
            deadline = deadlines.get(camera.camera_id)
            if camera.monitoring_box == desired and camera.monitoring_access_expires_at == deadline:
                continue
            targets_changed = True
            logger.info(
                "monitoring area for camera %s %s",
                camera.camera_id,
                "cleared by the cloud" if desired is None else "updated from the cloud",
            )
            self._connected_store.upsert(
                replace(camera, monitoring_box=desired, monitoring_access_expires_at=deadline)
            )

        # A cloud pause/resume or restored area changes setup readiness now,
        # even when the next network discovery is still minutes away.
        if self._runtime is not None:
            self._runtime.restore_connected(self._connected_store.all(include_view_only=True))

        if targets_changed:
            self._sync_event_monitors()
        self._schedule_trial_expiry()

    def _apply_reassociations(self, transport: Any, agent_id: str) -> None:
        from procuremate_agent.cloud.reassociation import connection_from_receipt

        # Older injected transports have no receipt seam; deployed transports do.
        fetch = getattr(transport, "fetch_reassociations", None)
        if fetch is None:
            self._reassociations_checked = True
            return
        receipts = fetch()
        if receipts is None:
            if not self._reassociations_checked and self._runtime is not None:
                self._runtime.set_monitoring_fault(_RECONNECT_CHECK_FAULT)
            return
        parsed = [connection_from_receipt(receipt, agent_id=agent_id) for receipt in receipts]
        if any(camera is None for camera in parsed):
            if self._runtime is not None:
                self._runtime.set_monitoring_fault(_RECONNECT_CHECK_FAULT)
            self._reassociations_checked = False
            return
        pending: list[ConnectedCamera] = []
        for camera in parsed:
            if camera is None:  # narrowed after the fail-closed batch validation
                continue
            old = self._connected_store.get(camera.camera_id)
            if any(
                saved.counting_owner is not None and same_saved_camera(saved, camera)
                for saved in self._connected_store.all(include_view_only=True)
            ):
                continue
            if old is not None and old.reassociation_request_id == camera.reassociation_request_id:
                continue
            self._pending_reassociations.add(camera.camera_id)
            self._event_monitor_manager.interrupt({camera.camera_id})
            self._recognition_manager.reset_camera(camera.camera_id)
            pending.append(camera)
        self._reassociations_checked = True
        for camera in pending:
            try:
                # Keep old credentials/config for recovery, but never use their
                # endpoint after the server has committed its replacement.
                if self._store.get_camera_credentials_for(camera.identity_key, []) is None:
                    continue
                self._connected_store.upsert(camera)
            except Exception as error:  # noqa: BLE001 — fail closed for this camera only
                logger.warning("camera reconnect persistence deferred (%s)", type(error).__name__)
                continue
            self._pending_reassociations.discard(camera.camera_id)
            # monitoring_box remains None until the ordinary authoritative config
            # read succeeds. A paused/removed camera can never resume from a receipt.
        if self._runtime is not None:
            self._runtime.clear_monitoring_fault_if(_RECONNECT_CHECK_FAULT)
            if self._pending_reassociations:
                self._runtime.set_monitoring_fault(_RECONNECT_SAVE_FAULT)
            else:
                self._runtime.clear_monitoring_fault_if(_RECONNECT_SAVE_FAULT)

    def _sync_event_monitors(self) -> None:
        from procuremate_agent.inference.event_monitor import MonitorTarget
        from procuremate_agent.inference.geometry import NormalizedBox

        targets: list[MonitorTarget] = []
        now = self._now()
        for camera in self._connected_store.all():
            if camera.camera_id in self._pending_reassociations:
                continue
            deadline = monitoring_deadline(camera.monitoring_access_expires_at, now=now)
            if deadline is not None and deadline <= now:
                continue
            raw_box = camera.monitoring_box
            try:
                # Persisted state is untrusted: an unexpected key raises TypeError
                # and an out-of-range box raises ValueError. Either way, skip only
                # the offending camera — one bad row must not stop every monitor.
                box = NormalizedBox(**raw_box) if raw_box is not None else None
            except (TypeError, ValueError) as e:
                logger.warning(
                    "skipping camera %s: stored monitoring area is unusable: %s: %s",
                    camera.camera_id,
                    type(e).__name__,
                    e,
                )
                continue
            room = self._camera_inference_config.get(camera.camera_id)
            targets.append(
                MonitorTarget(
                    camera_id=camera.camera_id,
                    monitoring_box=box,
                    room_id=room[0] if room is not None else None,
                    config_revision=room[1] if room is not None else None,
                    catalog_version=None,
                    monitoring_resumed_at=self._camera_resume_markers.get(camera.camera_id),
                )
            )
        if self._system_suspended.is_set() or not self._reassociations_checked:
            targets = []
        self._recognition_manager.sync_targets(targets)
        self._event_monitor_manager.sync(targets)

    def _publish_watch_states(self) -> None:
        """Tell the status window what each connected camera is actually doing.

        A saved login plus a discovery hit is not "Connected" in any sense the
        cloud recognises, and the window used to say so anyway while a stream
        failed for hours (#614). The verdict is derived (``inference/
        watch_state.py``) from the signals the helper already acts on: the
        heartbeat's active set, the monitor's failing set, and the cloud-synced
        monitoring areas. Nothing here changes what the cloud receives.
        """
        if self._runtime is None:
            return
        cameras = self._connected_store.all()
        self._runtime.set_watch_states(
            derive_watch_states(
                connected_ids=[camera.camera_id for camera in cameras],
                active_ids=set(self._event_monitor_manager.active_camera_ids())
                - self._pending_reassociations,
                capture_failing_ids=set(self._event_monitor_manager.capture_failing_camera_ids())
                | self._pending_reassociations,
                # The local area is the cloud's answer once a sync has applied
                # it; a camera the cloud left out is simply absent here.
                cloud_config={
                    camera.camera_id: camera.monitoring_box is not None
                    for camera in cameras
                    if camera.camera_id not in self._cloud_unlisted_cameras
                },
            )
        )

    def stop_event_monitors(self) -> bool:
        with self._cycle_activity_lock:
            self._cancel_trial_expiry_timer()
            return self._quiesce_event_monitors()

    def begin_shutdown(self, timeout_s: float = 6.0) -> bool:
        """Mark the agent closing before stopping camera capture."""
        self._closing = True
        self._cancel_trial_expiry_timer()
        return self._quiesce_event_monitors(timeout_s=timeout_s, permanent=True)

    def capture_stopped(self) -> bool:
        return self._event_monitor_manager.is_stopped() and self._recognition_manager.is_stopped()

    def _resolve_connected_stream(self, cam: Any) -> Any | None:
        """Re-resolve a playable stream for a connected camera, by type:
        cloud (provider mints a fresh URL), the saved RTSP target, or ONVIF when
        no validated target exists. Returns a StreamConfig-like or None.
        Cloud URLs are short-lived, so this is called fresh each inference cycle."""
        cloud_provider = getattr(cam, "cloud_provider", None)
        if cloud_provider:
            provider = self._cloud_providers.get(cloud_provider)
            device_id = getattr(cam, "cloud_device_id", None)
            if provider is None or not device_id:
                return None
            from procuremate_agent.cameras.onvif_client import StreamConfig

            return StreamConfig(
                video_reference=provider.stream_url(device_id), profile_token="cloud"
            )

        credentials = self._camera_credentials(cam)
        if credentials is None:
            # Do not fall through and dial the camera with blank credentials: that
            # produces an auth failure that blames the camera for a fault on this PC.
            logger.warning(
                "skipping camera %s this cycle — its saved login could not be read",
                cam.camera_id,
            )
            return None
        username, password = credentials
        rtsp_path = getattr(cam, "rtsp_path", None)
        if getattr(cam, "ip", None) and rtsp_path:
            from procuremate_agent.cameras.rtsp_probe import resolve_rtsp_stream
            from procuremate_agent.cameras.thumbnail import _default_capture_factory

            factory = self._capture_factory or _default_capture_factory
            # Setup validated this input. A sibling may have a different
            # resolution/crop; one failed read must not switch recognition or
            # rewrite durable settings. The monitor retries this same target
            # with its existing backoff. Only setup may select another stream.
            return resolve_rtsp_stream(
                cam.ip,
                username,
                password,
                capture_factory=factory,
                port=getattr(cam, "rtsp_port", None) or 554,
                paths=(rtsp_path,),
                scheme=getattr(cam, "rtsp_scheme", None) or "rtsp",
                # A refused saved login raises CameraLoginRejected to the monitor,
                # which waits for a new login instead of re-sending it (PM-573).
                check_login=self._rtsp_login_check,
            )
        if cam.onvif_xaddr:
            try:
                return self._resolve_stream(cam.onvif_xaddr, username, password)
            except Exception as error:  # noqa: BLE001 — never log credentialed errors
                if is_onvif_auth_rejection(error):
                    raise CameraLoginRejected("the camera rejected this login") from None
        if getattr(cam, "ip", None):
            logger.warning(
                "camera %s has no validated RTSP path; reconnect it before inference",
                cam.camera_id,
            )
        return None

    def _camera_hardware(self, cam: Any) -> tuple[str | None, str | None]:
        if self._runtime is None:
            return None, None
        return self._runtime.camera_hardware(camera_key(cam))

    @staticmethod
    def _to_report(
        cam: Any, hardware: tuple[str | None, str | None] = (None, None)
    ) -> dict[str, Any]:
        # Non-secret discovery fields only (never an RTSP URL).
        # The cloud only accepts discovery_method in {onvif, subnet, manual};
        # any other agent-side method (mdns/ssdp/usb/nvr) is omitted so the cloud
        # applies its own default rather than rejecting the report.
        # ``hardware`` is what this helper knows (a camera login's reading first),
        # which outranks the discovery observation.
        method = getattr(getattr(cam, "method", None), "value", None)
        brand, model = hardware
        return {
            "agent_identity": getattr(cam, "identity_key", None),
            "mac_address": normalize_mac(getattr(cam, "mac", None)),
            "ip_address": getattr(cam, "ip", None),
            "brand": _report_text(brand or getattr(cam, "manufacturer", None)),
            "model": _report_text(model or getattr(cam, "model", None)),
            "onvif_service_url": getattr(cam, "onvif_xaddr", None),
            "onvif_epr": normalize_epr(getattr(cam, "onvif_epr", None)),
            "source": getattr(getattr(cam, "source", None), "value", None),
            "discovery_method": method if method in {"onvif", "subnet"} else None,
        }

    def run_forever(
        self,
        ident: Identity,
        cycle_interval_s: float,
        max_cycles: int | None = None,
        stop_event: threading.Event | None = None,
        authentication_required_event: threading.Event | None = None,
    ) -> None:
        shutdown = stop_event if stop_event is not None else self._stop_event
        if max_cycles is None:
            self._start_dedicated_heartbeat(ident, shutdown)
        n = 0
        try:
            while max_cycles is None or n < max_cycles:
                if shutdown is not None and shutdown.is_set():
                    return
                if (
                    authentication_required_event is not None
                    and authentication_required_event.is_set()
                ):
                    return
                self.run_cycle(ident)
                n += 1
                if (
                    authentication_required_event is not None
                    and authentication_required_event.is_set()
                ):
                    return
                if max_cycles is None or n < max_cycles:
                    deadline = self._monotonic() + cycle_interval_s
                    while self._monotonic() < deadline:
                        remaining = max(0.0, deadline - self._monotonic())
                        timeout = min(0.25, remaining)
                        if shutdown is not None:
                            if shutdown.wait(timeout):
                                return
                        else:
                            self._sleep(timeout)
                        if (
                            authentication_required_event is not None
                            and authentication_required_event.is_set()
                        ):
                            return
                        if self._event_ready.is_set():
                            self._event_ready.clear()
                            break
                        if self._delivery_ready.is_set():
                            self.deliver_queued_results(ident)
        finally:
            self._quiesce_dedicated_heartbeat()
            self.stop_event_monitors()


def _open_browser(url: str) -> None:
    """Open the local setup page. Non-fatal: the bridge is already serving, so
    a failure here just means the user navigates there manually."""
    import webbrowser

    try:
        webbrowser.open(url)
    except Exception as e:  # noqa: BLE001 — opening a browser must never crash the agent
        logger.warning("could not open browser (%s); open %s manually", type(e).__name__, url)


def _handle_existing_helper_instance(*, desktop_managed: bool, setup_url: str) -> int:
    """Handle a verified helper already owning the localhost setup bridge.

    A standalone launch keeps its historical behavior and opens the existing
    setup UI. The embedded runtime has no authority to launch a separate browser
    surface; it returns a stable conflict code so Electron can show one bounded,
    actionable recovery state instead of restarting the child indefinitely.
    """
    if desktop_managed:
        logger.error("desktop-managed helper conflict: another helper owns the setup bridge")
        return DESKTOP_HELPER_CONFLICT_EXIT_CODE
    _open_browser(setup_url)
    return 0


#: How often a bridge that failed to bind re-attempts the port.
BRIDGE_BIND_RETRY_SECONDS = 30.0

#: Fault shown while the local setup port is unavailable; cleared (only if
#: still current) when a bind retry succeeds.
BRIDGE_PORT_FAULT_MESSAGE = (
    "Local camera setup could not start because another program is using "
    "its connection. Close other Camera Helper windows and reopen this one."
)


def _retry_bridge_bind(
    bridge: Any,
    runtime: RuntimeState,
    *,
    port: int,
    sleep: Callable[[float], None] = time.sleep,
    stop_event: threading.Event | None = None,
    max_attempts: int | None = None,
) -> threading.Thread:
    """Keep trying to bind the local setup bridge after a failed launch bind.

    The common squatter on the setup port is another (usually exiting) Camera
    Helper instance. A one-shot bind meant this process could heartbeat for days
    with no local setup surface — the cloud hub showed ONLINE while the "Open
    Camera Helper setup" navigation dead-ended. Retrying turns that into a
    self-healing state: the moment the port frees, setup comes back and the
    monitoring fault clears.

    Returns the (daemon) retry thread; tests drive it with a fake ``sleep`` and
    bounded ``max_attempts``.
    """
    from procuremate_agent.bridge.server import BridgePortUnavailable

    def _loop() -> None:
        attempts = 0
        while max_attempts is None or attempts < max_attempts:
            attempts += 1
            if stop_event is not None and stop_event.is_set():
                return
            sleep(BRIDGE_BIND_RETRY_SECONDS)
            try:
                result = bridge.start()
            except BridgePortUnavailable:
                continue
            except Exception:  # noqa: BLE001 — retrying must never kill the agent
                logger.warning("bridge bind retry failed unexpectedly; will retry")
                continue
            if result is None:
                # Another *verified* Camera Helper now owns the port; it serves
                # the setup UI, so this instance stops competing for it.
                logger.info("bridge port %d adopted by a verified sibling; retry stopped", port)
                return
            runtime.clear_monitoring_fault_if(BRIDGE_PORT_FAULT_MESSAGE)
            logger.info("bridge recovered on port %d after %d retries", port, attempts)
            return

    thread = threading.Thread(target=_loop, name="bridge-bind-retry", daemon=True)
    thread.start()
    return thread


def _handle_bridge_port_unavailable(
    bridge: Any,
    runtime: RuntimeState,
    *,
    port: int,
    stop_event: threading.Event,
    desktop_managed: bool,
) -> int | None:
    """Choose the only safe recovery after an unverified process owns the port.

    A desktop parent may already have sent this child generation's capability to
    whatever owns the fixed port.  The embedded process must therefore exit and
    rotate that capability before any later bind.  The standalone legacy Helper
    has no privileged desktop endpoints, so it retains its background bind retry.
    """
    if desktop_managed:
        logger.error("desktop camera runtime could not own the local setup port")
        return DESKTOP_HELPER_CONFLICT_EXIT_CODE
    runtime.set_monitoring_fault(BRIDGE_PORT_FAULT_MESSAGE)
    logger.error("localhost bridge could not bind and no existing helper answered")
    _retry_bridge_bind(
        bridge,
        runtime,
        port=port,
        stop_event=stop_event,
    )
    return None


def _pair_resiliently(
    agent: Agent,
    runtime: RuntimeState,
    *,
    sleep: Callable[[float], None] = time.sleep,
    stop_event: threading.Event | None = None,
    max_backoff_s: float = 30.0,
    max_attempts: int | None = None,
    desktop_managed: bool = False,
) -> Identity:
    """Pair, surviving a flaky cloud connection.

    A pairing failure must NOT crash the process (which would also kill the
    bridge thread and show the user a raw Python traceback). The cloud is often
    momentarily unreachable right at launch (wifi/VPN still connecting). Keep the
    bridge serving, publish the connection state so the UI can show "connecting…",
    and retry with capped exponential backoff until pairing succeeds.

    ``max_attempts`` is for tests; production passes ``None`` (retry forever).
    """
    from procuremate_agent.cloud.transport import NonRetryableError, TransportError

    attempt = 0
    while max_attempts is None or attempt < max_attempts:
        if stop_event is not None and stop_event.is_set():
            raise ShutdownRequested
        try:
            ident = agent.ensure_paired()
            runtime.set_cloud_error(None)
            return ident
        except ShutdownRequested:
            raise
        except NonRetryableError as e:
            if e.code == "update_required":
                message = (
                    "ProcureMate Desktop must be updated before camera setup can continue. "
                    "Install the latest ProcureMate Desktop release."
                    if desktop_managed
                    else "Camera Helper update required — download and install the latest version."
                )
            elif e.code == "feature_disabled":
                message = "Camera setup is not available for this account yet."
            else:
                message = (
                    "Camera setup needs a fresh start — reopen Camera setup in "
                    "ProcureMate Desktop and try again."
                    if desktop_managed
                    else "Pairing needs a fresh start — restart the Camera Helper and try again."
                )
            runtime.set_cloud_error(message)
            logger.warning(
                "pairing attempt %d rejected (%s); retrying", attempt + 1, e.code or e.status
            )
            attempt += 1
            wait_s = min(max_backoff_s, 2.0 ** min(attempt, 5))
            if stop_event is not None:
                if stop_event.wait(wait_s):
                    raise ShutdownRequested from None
            else:
                sleep(wait_s)
        except (TransportError, RuntimeError) as e:
            # TransportError → cloud unreachable / 5xx. RuntimeError → pairing
            # timed out or a malformed pair_start body; retrying starts a fresh attempt.
            if isinstance(e, PairingTimeoutError):
                runtime.set_cloud_error(None)
            else:
                runtime.set_cloud_error(
                    "Can't reach ProcureMate yet — retrying. Check this computer's internet."
                )
            logger.warning(
                "pairing attempt %d failed (%s); retrying", attempt + 1, type(e).__name__
            )
            attempt += 1
            wait_s = min(max_backoff_s, 2.0 ** min(attempt, 5))
            if stop_event is not None:
                if stop_event.wait(wait_s):
                    raise ShutdownRequested from None
            else:
                sleep(wait_s)
    raise RuntimeError("pairing did not succeed within the allotted attempts")


def _run_agent_worker(
    agent: Agent,
    runtime: RuntimeState,
    *,
    cycle_interval_s: float,
    stop_event: threading.Event,
    authentication_required_event: threading.Event,
    pair: Callable[..., Identity] = _pair_resiliently,
    desktop_managed: bool = False,
) -> None:
    """Run monitoring and rotate a rejected cloud identity without losing events."""
    while not stop_event.is_set():
        ident = pair(agent, runtime, stop_event=stop_event, desktop_managed=desktop_managed)
        authentication_required_event.clear()
        agent.run_forever(
            ident,
            cycle_interval_s,
            stop_event=stop_event,
            authentication_required_event=authentication_required_event,
        )
        if stop_event.is_set() or not authentication_required_event.is_set():
            return
        if not agent.prepare_for_relink(expected_identity=ident):
            # Keep the rejected identity and stop this generation. The supervisor
            # supplies the bounded retry path; looping here would immediately reuse
            # the same token and could churn pairing/UI state without a safe reset.
            ambiguous = bool(getattr(agent, "identity_transition_ambiguous", lambda: False)())
            if not ambiguous:
                runtime.set_authentication_required(_IDENTITY_RESET_FAILED_MESSAGE)
            return


def _supervise_agent_worker(
    agent: Agent,
    runtime: RuntimeState,
    *,
    cycle_interval_s: float,
    stop_event: threading.Event,
    authentication_required_event: threading.Event,
    run: Callable[..., None] = _run_agent_worker,
    monotonic: Callable[[], float] = time.monotonic,
    max_restarts: int | None = None,
    healthy_after_s: float = _WORKER_HEALTHY_AFTER_S,
    desktop_managed: bool = False,
) -> None:
    """Keep monitoring alive for as long as the helper is running.

    Without this the worker could end quietly — by crashing, or by simply returning
    when ``run_forever`` stopped for a reason that was neither shutdown nor an auth
    rotation — while the status window carried on showing "Running". The shelves
    stopped being watched and nothing on screen, and nobody by email, said so.

    Restarts back off exponentially so a hard-failing dependency cannot spin, and the
    backoff resets once a run has survived long enough to count as healthy. The wait
    is on ``stop_event`` rather than ``sleep`` so quitting stays instant.
    """
    transient_fault = _DESKTOP_WORKER_RESTART_FAULT if desktop_managed else _WORKER_RESTART_FAULT
    terminal_fault = _DESKTOP_WORKER_TERMINAL_FAULT if desktop_managed else _WORKER_TERMINAL_FAULT
    attempt = 0
    restarts = 0
    generation = 0
    active_generation: int | None = None
    generation_lock = threading.Lock()

    def clear_recovered_fault(expected_generation: int) -> None:
        # An old timer must never erase a fault raised by a newer worker
        # generation. Exact-message clearing additionally preserves a
        # camera/storage fault that arrived while this worker stabilized.
        with generation_lock:
            if active_generation != expected_generation or stop_event.is_set():
                return
            runtime.clear_monitoring_fault_if(transient_fault)

    while not stop_event.is_set():
        generation += 1
        this_generation = generation
        with generation_lock:
            active_generation = this_generation

        healthy_timer: threading.Timer | None = None
        if restarts:
            healthy_timer = threading.Timer(
                healthy_after_s,
                clear_recovered_fault,
                args=(this_generation,),
            )
            healthy_timer.daemon = True
            healthy_timer.start()

        started_at = monotonic()
        try:
            run(
                agent,
                runtime,
                cycle_interval_s=cycle_interval_s,
                stop_event=stop_event,
                authentication_required_event=authentication_required_event,
                desktop_managed=desktop_managed,
            )
        except ShutdownRequested:
            return
        except Exception as exc:  # noqa: BLE001 — a crashed worker must come back, not vanish
            # Type, not text: this sits at the top of the monitoring stack, so the
            # message could carry a camera password from any dependency below it, and
            # the redaction filter only matches key=value shapes (see util.logging).
            logger.error("monitoring worker crashed; restarting (%s)", type(exc).__name__)
        else:
            if stop_event.is_set():
                return
            logger.error("monitoring worker exited unexpectedly; restarting")
        finally:
            with generation_lock:
                if active_generation == this_generation:
                    active_generation = None
            if healthy_timer is not None:
                healthy_timer.cancel()

        if stop_event.is_set():
            return
        if max_restarts is not None and restarts >= max_restarts:
            logger.error("monitoring worker restart limit reached; giving up")
            runtime.set_monitoring_fault(terminal_fault)
            return
        restarts += 1
        # A run that lasted is evidence the fault was transient, so start over from a
        # short delay instead of inheriting an hour-old backoff.
        healthy_run = monotonic() - started_at >= healthy_after_s
        if healthy_run:
            attempt = 0
        # Say so on the window, because nothing else will: the heartbeat runs on its
        # own thread and keeps reporting "online" right through a restart loop. A
        # one-off exit after a long healthy run remains a hidden blip; after a short
        # crash, the *next* worker clears this exact notice only once it stays alive
        # for the healthy window.
        runtime.set_monitoring_fault(None if healthy_run else transient_fault)
        delay = min(_WORKER_RESTART_BASE_S * (2**attempt), _WORKER_RESTART_MAX_S)
        attempt += 1
        logger.warning("restarting monitoring worker in %.1fs (restart #%d)", delay, restarts)
        if stop_event.wait(delay):
            return


def _run_ready_supervised_agent_worker(
    agent: Agent,
    runtime: RuntimeState,
    *,
    cycle_interval_s: float,
    stop_event: threading.Event,
    authentication_required_event: threading.Event,
    desktop_managed: bool = False,
    supervise: Callable[..., None] = _supervise_agent_worker,
) -> None:
    """Run the supervisor behind an explicit, fail-closed readiness boundary.

    The bridge is intentionally available before ``Agent`` construction.  Electron
    therefore must not treat a responsive ``/desktop/state`` endpoint as replacement
    health until this wrapper has actually entered the worker lifecycle.  ``finally``
    makes an unexpected supervisor escape revoke readiness before the process can be
    mistaken for a working camera runtime.
    """
    runtime.set_monitoring_worker_ready(True)
    try:
        supervise(
            agent,
            runtime,
            cycle_interval_s=cycle_interval_s,
            stop_event=stop_event,
            authentication_required_event=authentication_required_event,
            desktop_managed=desktop_managed,
        )
    finally:
        runtime.set_monitoring_worker_ready(False)


def main(argv: list[str] | None = None) -> int:
    # Before any HTTPS: the frozen Mac Helper trusts its own CA bundle (WS8-D4).
    use_bundled_ca_certificates()
    args = sys.argv[1:] if argv is None else argv
    if args == ["--capture-worker"]:
        from procuremate_agent.cameras.capture_worker import main as capture_main

        return capture_main()
    background_launch = args == ["--background"]
    desktop_managed = args == ["--desktop-managed"]
    if args == ["--version"]:
        from procuremate_agent.version import __version__

        print(f"ProcureMate Camera Helper {__version__}")
        return 0
    if args == ["--self-test-video-io"]:
        from procuremate_agent.diagnostics import opencv_video_io_information

        print("HELPER OPENCV VIDEO IO\n" + opencv_video_io_information())
        return 0
    if args == ["--self-test"]:
        from procuremate_agent.diagnostics import run_self_test

        result = run_self_test()
        print(
            "SELF-TEST OK "
            f"version={result['version']} imports={result['imports']} "
            f"onnxruntime={result['onnxruntime']} sqlite={result['sqlite']} "
            f"jpeg={result['jpeg']} hand_model={result['hand_model']} "
            f"ffmpeg={result['ffmpeg']} phone_setup_tls={result['phone_setup_tls']} "
            f"tls_trust={result['tls_trust']}"
        )
        return 0
    if args == ["--self-test-io"]:
        from procuremate_agent.diagnostics import IOSelfTestError, run_io_self_test

        try:
            io_result = run_io_self_test(
                https_url=os.environ.get(
                    "PROCUREMATE_SELF_TEST_HTTPS_URL", "https://www.procuremateai.com/api/health"
                )
            )
        except IOSelfTestError as error:
            print(f"SELF-TEST IO FAILED {error.stage}: {error}", file=sys.stderr)
            return 1
        except Exception:
            print("SELF-TEST IO FAILED internal: self-test could not complete", file=sys.stderr)
            return 1
        print("SELF-TEST IO OK " + " ".join(f"{key}={value}" for key, value in io_result.items()))
        return 0
    if args and not background_launch and not desktop_managed:
        print(
            "usage: procuremate-agent "
            "[--background | --desktop-managed | --version | --self-test | --self-test-io "
            "| --self-test-video-io]",
            file=sys.stderr,
        )
        return 2

    desktop_token = os.environ.get("PROCUREMATE_DESKTOP_TOKEN") if desktop_managed else None
    if desktop_managed and (desktop_token is None or len(desktop_token) < 32):
        print(
            "desktop-managed mode requires a secure parent control token",
            file=sys.stderr,
        )
        return 2

    from procuremate_agent.bridge.server import BridgeDeps, BridgePortUnavailable, BridgeServer
    from procuremate_agent.cameras.credentials import CredentialStore
    from procuremate_agent.cameras.onvif_client import resolve_stream
    from procuremate_agent.cloud.buffer import OfflineBuffer
    from procuremate_agent.cloud.transport import CloudTransport
    from procuremate_agent.cloud_cameras.registry import build_providers
    from procuremate_agent.config import AgentConfig
    from procuremate_agent.discovery.cloud_discovery import discover_cloud
    from procuremate_agent.discovery.combined import (
        _scan_subnet,
        discover_cameras,
        prioritize_subnet_host,
    )
    from procuremate_agent.discovery.sweep_policy import SubnetSweepGate
    from procuremate_agent.evidence.recording import LocalEvidenceRecorder
    from procuremate_agent.evidence.store import EvidenceStore, run_prune_loop
    from procuremate_agent.models.sync import ModelSyncManager

    stop_event = threading.Event()
    authentication_required_event = threading.Event()
    show_status_window_event = threading.Event()
    stop_reasons = _StopReasonHolder()
    _install_signal_handlers(stop_event, on_signal=lambda: stop_reasons.record("signal"))

    cfg = AgentConfig.from_env()
    # The desktop payload keeps the PyInstaller console bootloader so Electron
    # can inherit a private stdout pipe for the bind proof. Electron launches
    # it with windowsHide=True, so no console window is shown to the operator.
    # Start the rotating file log before anything else can fail — it is what the
    # status window's "View logs" action reveals, and the only diagnostic a user
    # can send us. Best-effort: returns None if the data dir is not writable.
    enable_file_logging()
    if not desktop_managed:
        from procuremate_agent.startup import (
            StartupRegistrationError,
            register_current_user_startup,
        )

        try:
            register_current_user_startup()
        except StartupRegistrationError as exc:
            logger.warning("automatic startup registration skipped: %s", exc)
    cfg.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != "nt":
        os.chmod(cfg.state_dir, 0o700)
    store = CredentialStore()
    buffer = OfflineBuffer(
        cfg.buffer_db_path,
        capacity=cfg.offline_buffer_capacity,
    )
    _purge_legacy_evidence_journal(cfg.pending_inference_db_path)
    shutdown = _ShutdownCoordinator(
        stop_event,
        buffer=buffer,
        stop_reasons=stop_reasons,
    )
    connected_store = ConnectedCameraStore(cfg.connected_cameras_path)
    runtime = RuntimeState(version=cfg.agent_version)
    dropped_total, dropped_since_report = buffer.drop_counts()
    runtime.set_drop_warning(
        total=dropped_total,
        since_report=dropped_since_report,
    )

    # Cloud camera providers (Nest/SDM, …) — empty unless vendor API creds are
    # configured (PROCUREMATE_NEST_*). Shared by discovery, the bridge (preview),
    # and inference (re-resolving the cloud stream each cycle).
    cloud_providers = build_providers()
    providers_by_name = {p.name: p for p in cloud_providers}

    subnet_gate = SubnetSweepGate(
        scan=_scan_subnet,
        interval_s=cfg.subnet_sweep_interval_s,
        sweep_requested=lambda: agent.consume_sweep_request(),
        setup_active=lambda: (
            runtime.any_preview_grabber_active()
            or bridge_deps.bridge_sessions.has_setup_session(runtime.paired_agent_id())
        ),
        capture_failing=lambda: agent.subnet_capture_failing(),
    )

    def discover() -> list[Any]:
        return discover_cameras(subnet=subnet_gate, cloud=lambda: discover_cloud(cloud_providers))

    def request_show_window() -> bool:
        show_status_window_event.set()
        return True

    def request_desktop_shutdown(reason: StopReason) -> bool:
        shutdown.request_stop(reason)
        return True

    # Start the localhost bridge + open its setup page BEFORE pairing, so
    # the user immediately sees a live UI (double-clicking the headless exe must do
    # something) and can continue through the secure cloud handoff.
    def evidence_scope() -> str | None:
        agent_id = runtime.snapshot().get("agent_id")
        return agent_id if isinstance(agent_id, str) and agent_id else None

    evidence_store = EvidenceStore(cfg.state_dir, scope_provider=evidence_scope)
    threading.Thread(
        target=run_prune_loop,
        args=(evidence_store, stop_event),
        name="evidence-prune",
        daemon=True,
    ).start()

    bridge_deps = BridgeDeps(
        runtime,
        resolve_stream=resolve_stream,
        credential_store=store,
        connected_store=connected_store,
        cloud_providers=providers_by_name,
        request_show_window=request_show_window,
        desktop_token=desktop_token,
        request_desktop_shutdown=request_desktop_shutdown if desktop_managed else None,
        request_desktop_workspace_switch=None,
        # Local-only before/after evidence (PM-475): stored under the state
        # dir, pruned on construction and hourly, served from /evidence/* here.
        evidence_store=evidence_store,
        check_rtsp_login=check_rtsp_login,
    )
    bridge = BridgeServer(
        bridge_deps,
        port=cfg.bridge_port,
    )
    from procuremate_agent.phone_setup.manager import PhoneSetupManager
    from procuremate_agent.phone_setup.pending import PendingSetupStore

    phone_setup: PhoneSetupManager | None = None
    shutdown.attach_bridge(bridge)
    try:
        try:
            bridge_result = bridge.start()
        except BridgePortUnavailable:
            # Monitoring and manual-code pairing remain useful even when another
            # local application owns the setup port. Keep the native window alive
            # with a plain-language recovery action instead of silently exiting —
            # and keep retrying the bind, because the usual squatter is a dying
            # sibling Helper whose exit frees the port minutes later. Without the
            # retry this process heartbeats forever while every "Open Camera
            # Helper setup" click dead-ends on a port nothing listens on.
            bind_failure_exit = _handle_bridge_port_unavailable(
                bridge,
                runtime,
                port=cfg.bridge_port,
                stop_event=stop_event,
                desktop_managed=desktop_managed,
            )
            if bind_failure_exit is not None:
                return bind_failure_exit
        else:
            if bridge_result is None:
                # The port belongs to another verified Camera Helper instance.
                # Don't start a second discovery/inference loop. Standalone keeps
                # opening the verified sibling's UI; the embedded child reports a
                # stable conflict to its Electron parent without opening a browser.
                logger.info("an instance is already running")
                return _handle_existing_helper_instance(
                    desktop_managed=desktop_managed,
                    setup_url=f"http://127.0.0.1:{cfg.bridge_port}/setup",
                )
            if desktop_managed:
                # Electron must not send its control capability to this fixed
                # loopback port until its own child proves that start() bound it.
                # The windowed PyInstaller payload keeps stdout writable when
                # Electron creates the parent-only pipe.
                assert desktop_token is not None
                if not _emit_desktop_readiness(desktop_token):
                    logger.error("desktop readiness channel is unavailable")
                    return 1

        run_id = str(uuid4())
        run_started_at = _utc_now_iso()
        previous_exit: PreviousExit | None = None
        run_state = RunStateStore(cfg.state_dir / "run-state.json")
        try:
            previous_exit = run_state.begin(run_id)
            run_started_at = run_state.started_at
        except OSError as error:
            logger.warning("run-state begin failed (%s)", type(error).__name__)
        shutdown.attach_run_state(run_state)

        def authentication_required(_error: Any) -> None:
            runtime.set_authentication_required(_AUTHENTICATION_REQUIRED_MESSAGE)
            authentication_required_event.set()

        # One process-lifetime set of loss counters: transports are rebuilt per
        # cycle, and the Agent's heartbeat reports what all of them counted.
        silent_losses = LossCounters(SILENT_LOSS_CAUSES)
        camera_counters = CameraCounters()

        def transport_factory(token: str) -> CloudTransport:
            return CloudTransport(
                cfg.cloud_url,
                token,
                agent_version=cfg.agent_version,
                buffer=buffer,
                stop_event=stop_event,
                on_authentication_required=authentication_required if token else None,
                silent_losses=silent_losses,
            )

        agent = Agent(
            agent_version=cfg.agent_version,
            cloud_url=cfg.cloud_url,
            transport_factory=transport_factory,
            retire_identity=lambda token: retire_identity_fn(
                cfg.cloud_url, token, agent_version=cfg.agent_version, stop_event=stop_event
            ),
            store=store,
            discover=discover,
            resolve_stream=resolve_stream,
            connected_store=connected_store,
            runtime=runtime,
            evidence_recorder=(
                LocalEvidenceRecorder(bridge_deps.evidence_store)
                if bridge_deps.evidence_store is not None
                else None
            ),
            cloud_providers=providers_by_name,
            offline_result_count=buffer.count,
            unreported_dropped_result_count=lambda: buffer.drop_counts()[1],
            parked_result_count=buffer.parked_count,
            relink_notes=RelinkNoteStore(cfg.relink_note_path),
            remember_evidence_scope=(
                bridge_deps.evidence_store.remember_previous_scope
                if bridge_deps.evidence_store is not None
                else None
            ),
            login_refusals_path=cfg.state_dir / "camera-login-refusals.json",
            scene_references_dir=cfg.state_dir / "scene",
            lens_fallback_dir=cfg.state_dir / "lens",
            pair_poll_interval_s=cfg.pair_poll_interval_s,
            stop_event=stop_event,
            silent_losses=silent_losses,
            camera_counters=camera_counters,
            run_id=run_id,
            run_started_at=run_started_at,
            previous_exit=previous_exit,
        )
        shutdown.attach_final_report(agent.send_final_heartbeat)
        shutdown.attach_capture_shutdown(
            agent.begin_shutdown,
            stopped=agent.capture_stopped,
        )
        bridge_deps.request_new_pairing_code = agent.request_new_pairing_code
        bridge_deps.request_scan_now = agent.request_scan_now
        bridge_deps.request_sync_now = agent.request_sync_now
        bridge_deps.setup_check_activity = agent.setup_check_activity
        bridge_deps.last_read_refusal = agent.last_read_refusal
        bridge_deps.on_camera_login_confirmed = agent.camera_login_confirmed

        from procuremate_agent.discovery.combined import CombinedDiscoveryResult
        from procuremate_agent.discovery.target import TargetResult, inspect_target

        def request_scan_host(host: str) -> TargetResult:
            result = inspect_target(host)
            if result.camera is not None:
                runtime.set_discovered(
                    CombinedDiscoveryResult(
                        [result.camera],
                        completed_methods=frozenset(),
                        subnet_scanned_hosts=frozenset(),
                    )
                )
                prioritize_subnet_host(host)
                agent.request_scan_now()
            return result

        bridge_deps.request_scan_host = request_scan_host
        bridge_deps.authorize_browser = agent.authorize_browser
        bridge_deps.authorize_evidence = agent.authorize_evidence
        bridge_deps.enable_camera_view = agent.enable_camera_view
        bridge_deps.release_camera_view = agent.release_camera_view
        bridge_deps.live_frame = agent.live_camera_frame

        def phone_scope() -> tuple[str, CloudTransport] | None:
            state = runtime.snapshot()
            agent_id = state.get("agent_id")
            if (
                not state.get("paired")
                or state.get("authentication_required")
                or not isinstance(agent_id, str)
            ):
                return None
            token = agent.current_token()
            return (agent_id, transport_factory(token)) if token else None

        phone_setup = PhoneSetupManager(
            bridge_deps,
            pending=PendingSetupStore(cfg.state_dir / "phone-setup-pending.json"),
            scope=phone_scope,
            stop_event=stop_event,
            finish=agent.finish_phone_setup,
        )

        def set_system_suspended(suspended: bool) -> bool:
            assert phone_setup is not None
            phone_setup.suspend(suspended)
            return agent.set_system_suspended(suspended)

        bridge_deps.request_system_suspended = set_system_suspended
        phone_setup.start()

        def request_workspace_switch() -> WorkspaceSwitchResult:
            result = agent.request_workspace_switch()
            if not result.accepted:
                return result
            # Revoke browser access only after the identity transition committed.
            # An evidence-backed refusal keeps both the old link and its local session.
            bridge_deps.bridge_sessions.clear()
            assert phone_setup is not None
            phone_setup.close_listener()
            runtime.set_authentication_required(
                "Switching workspace — creating a fresh secure link."
            )
            authentication_required_event.set()
            return result

        def request_desktop_workspace_switch() -> tuple[bool, str | None]:
            result = request_workspace_switch()
            return result.accepted, result.reason

        def request_status_window_workspace_switch() -> bool:
            return request_workspace_switch().accepted

        if desktop_managed:
            bridge_deps.request_desktop_workspace_switch = request_desktop_workspace_switch

        def update_token() -> str | None:
            try:
                token = agent.current_token()
            except Exception:  # noqa: BLE001 — update checks must never stop monitoring
                return None
            return token or None

        def refresh_cloud_configuration(ready: bool) -> None:
            agent.refresh_recognition_models(retry_failed=ready)
            if not ready:
                message = model_sync.snapshot()["message"]
                if message:
                    runtime.set_recognition_state(ready=False, fault=message)

        # Palms ship with Desktop. Only authenticated cloud configuration is
        # fetched; missing configuration never selects a local model fallback.
        model_sync = ModelSyncManager(
            cloud_url=cfg.cloud_url,
            token_provider=update_token,
            agent_version=cfg.agent_version,
            stop_event=stop_event,
            on_configuration_changed=refresh_cloud_configuration,
        )
        agent.set_recognition_configuration_provider(
            model_sync.cloud_recognition_ready, recheck=model_sync.request_check_now
        )
        model_sync.start()

        def _agent_worker() -> None:
            try:
                _run_ready_supervised_agent_worker(
                    agent,
                    runtime,
                    cycle_interval_s=cfg.cycle_interval_s,
                    stop_event=stop_event,
                    authentication_required_event=authentication_required_event,
                    desktop_managed=desktop_managed,
                )
            except ShutdownRequested:
                pass
            except Exception:  # noqa: BLE001 — a dead worker must not vanish silently
                logger.exception("agent worker stopped")

        worker = threading.Thread(target=_agent_worker, name="agent-worker", daemon=True)
        shutdown.attach_worker(worker)
        worker.start()

        if desktop_managed:
            logger.info("camera runtime is managed by the ProcureMate desktop app")
            stop_event.wait()
            logger.info("desktop app requested camera runtime shutdown")
        else:
            from procuremate_agent.updater import UpdateManager

            update_manager = UpdateManager(
                cloud_url=cfg.cloud_url,
                current_version=cfg.agent_version,
                state_dir=cfg.state_dir,
                token_provider=update_token,
                stop_event=stop_event,
            )
            update_manager.start()

            from procuremate_agent.ui.status_window import run_status_window

            run_status_window(
                runtime,
                cloud_url=cfg.cloud_url,
                update_manager=update_manager,
                stop_event=stop_event,
                request_new_pairing_code=agent.request_new_pairing_code,
                request_scan_now=agent.request_scan_now,
                request_workspace_switch=request_status_window_workspace_switch,
                show_window_event=show_status_window_event,
                auto_open_browser=not background_launch,
                start_minimized=background_launch,
            )
            shutdown.request_stop("app_quit")
            logger.info("status window closed; exiting")
        return 0
    finally:
        if phone_setup is not None:
            phone_setup.close()
        shutdown.close()


if __name__ == "__main__":
    sys.exit(main())
