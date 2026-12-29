"""The localhost bridge HTTP server.

Binds to loopback only and accepts only localhost or 127.0.0.1 on its bound port.
An Origin allowlist limits browser callers to ProcureMate pages. Setup controls
and snapshots require a paired Helper and a cloud-verified setup session. Evidence
also accepts a cloud-verified local session scoped to that exact event.
While unpaired, /state exposes the per-launch token only to refresh the pairing
link through /pairing/refresh; it cannot authorize controls or images.

All handlers are best-effort and credential-safe: a camera login is validated and
held in memory until a preview decodes, then saved to the OS keychain; never logged.
"""

# The self-contained setup assets intentionally keep CSS/HTML strings intact.
# ruff: noqa: E501

from __future__ import annotations

import base64
import html
import http.client
import json
import os
import re
import secrets
import socket
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import parse_qs, unquote, urlencode, urlsplit
from uuid import UUID

from procuremate_agent.bridge.preview import DEFAULT_FPS, FrameGrabber
from procuremate_agent.bridge.setup_check import ReadRefusal, SetupCheckStore
from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.cameras.jpeg import encode_preview_jpeg
from procuremate_agent.cameras.onvif_client import is_onvif_auth_rejection
from procuremate_agent.cameras.rtsp_login import LoginChecker
from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected, resolve_rtsp_stream
from procuremate_agent.cameras.thumbnail import _default_capture_factory
from procuremate_agent.cloud.reassociation import connection_from_preview
from procuremate_agent.cloud.state import (
    ConnectedCameraStore,
    normalized_monitoring_box,
)
from procuremate_agent.discovery.identity import normalize_mac
from procuremate_agent.discovery.target import TargetResult
from procuremate_agent.evidence.store import EVIDENCE_MAX_PAIRS_PER_EVENT, EvidenceStore
from procuremate_agent.run_state import STOP_REASONS, StopReason
from procuremate_agent.util.logging import get_logger

if TYPE_CHECKING:
    from procuremate_agent.cameras.onvif_client import StreamConfig
    from procuremate_agent.inference.event_monitor import LiveCameraFrame

logger = get_logger("agent.bridge.server")

DEFAULT_PORT = 47615
MAX_JSON_BODY_BYTES = 64 * 1024
_MAX_REJECTED_BODY_DRAIN_BYTES = 4 * MAX_JSON_BODY_BYTES
_REJECTED_BODY_DRAIN_CHUNK_BYTES = 16 * 1024
_REJECTED_BODY_DRAIN_TIMEOUT_SECONDS = 0.25
SETUP_SESSION_SECONDS = 30 * 60
EVIDENCE_SESSION_SECONDS = 5 * 60
PREVIEW_REAPER_INTERVAL_SECONDS = 1.0
_WORKSPACE_SWITCH_REFUSAL_REASONS = frozenset(
    {"pending_evidence", "capture_wont_stop", "not_paired", "internal"}
)

#: Production origins plus the origin of PROCUREMATE_CLOUD_URL when set.
#: Set that variable to http://localhost:3000 for local web development.
_BASE_ALLOWED = (
    "https://www.procuremateai.com",
    "https://procuremateai.com",
)


class BridgePortUnavailable(RuntimeError):
    """The configured loopback port is occupied by something other than this helper."""


class BridgeSessionStore:
    """Cloud-verified browser grants: setup access or one exact evidence event.

    The default scope is setup. An evidence token must be checked with its exact
    request id, so it can never satisfy a setup or live-preview session check.
    """

    def __init__(self, *, clock: Callable[[], float] = time.time) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._sessions: dict[str, tuple[float, str, str | None]] = {}

    def issue(
        self, expires_at: float, agent_id: str, *, evidence_request_id: str | None = None
    ) -> str:
        if expires_at <= self._clock():
            raise ValueError("bridge authorization has already expired")
        if not agent_id:
            raise ValueError("bridge session must be bound to an agent")
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._prune_locked()
            self._sessions[token] = (expires_at, agent_id, evidence_request_id)
        return token

    def valid(
        self, token: str | None, agent_id: str | None, *, evidence_request_id: str | None = None
    ) -> bool:
        if not token or not agent_id:
            return False
        with self._lock:
            self._prune_locked()
            session = self._sessions.get(token)
            return bool(
                session is not None
                and session[0] > self._clock()
                and secrets.compare_digest(session[1], agent_id)
                and session[2] == evidence_request_id
            )

    def has_setup_session(self, agent_id: str | None) -> bool:
        with self._lock:
            self._prune_locked()
            return bool(agent_id) and any(
                session[1] == agent_id and session[2] is None for session in self._sessions.values()
            )

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()

    def _prune_locked(self) -> None:
        now = self._clock()
        expired = [token for token, session in self._sessions.items() if session[0] <= now]
        for token in expired:
            self._sessions.pop(token, None)


class _ExclusiveThreadingHTTPServer(ThreadingHTTPServer):
    """Prevent Windows from letting two helpers listen on the same port."""

    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _is_whole_frame_box(box: dict[str, Any]) -> bool:
    """True when a monitoring box covers (nearly) the entire picture.

    ≥95% of both dimensions is not a drawn area — it is the retired silent
    default. Junk values are not this function's problem; ConnectedCamera
    validates shape and bounds right after.
    """
    try:
        width = float(box.get("width", 0))
        height = float(box.get("height", 0))
    except (TypeError, ValueError):
        return False
    return width >= 0.95 and height >= 0.95


def _existing_bridge_running(host: str, port: int) -> bool:
    """Verify a bind collision is another Camera Helper, not an unrelated app."""
    connection = http.client.HTTPConnection(host, port, timeout=0.5)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        if response.status != 200:
            return False
        body = json.loads(response.read())
        return bool(
            isinstance(body, dict)
            and body.get("running") is True
            and isinstance(body.get("version"), str)
        )
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        connection.close()


# Vercel preview hosts for *our* project ("frontend") in *our* team
# ("main-pm-app"): ``frontend-<deploy-hash>-main-pm-app.vercel.app`` or the
# branch alias ``frontend-git-<branch>-main-pm-app.vercel.app``. Anchored on
# both ends on purpose — a bare ``endswith("-pm-app.vercel.app")`` let any
# Vercel team whose slug ends in "-pm-app" pass.
_PREVIEW_HOST_RE = re.compile(r"frontend-(?:[a-z0-9]+|git-[a-z0-9-]+)-main-pm-app\.vercel\.app")


def _is_safe_health_origin(origin: str | None) -> bool:
    """Allow a non-secret liveness probe from secure web pages.

    ``/health`` intentionally exposes only ``running`` and the helper version. This
    lets ProcureMate preview pages distinguish an absent helper from a helper
    that is correctly refusing a different deployment origin. Camera state,
    the pairing link, the bridge token, previews, and all mutations remain on
    the strict allowlist.
    """
    if not origin:
        return False
    parts = urlsplit(origin)
    hostname = parts.hostname or ""
    return bool(
        parts.scheme == "https"
        and parts.netloc
        and (
            hostname in {"procuremateai.com", "www.procuremateai.com"}
            or _PREVIEW_HOST_RE.fullmatch(hostname) is not None
        )
        and not parts.username
        and not parts.password
        and not parts.path
        and not parts.query
        and not parts.fragment
    )


def _configured_setup_url() -> str:
    """The camera page this running helper is configured to trust."""
    cloud = os.environ.get("PROCUREMATE_CLOUD_URL", "https://www.procuremateai.com").rstrip("/")
    return f"{cloud}/camera/connect"


def allowed_origins() -> set[str]:
    """The set of browser origins the bridge will serve.

    Always the production origins, plus the origin of ``PROCUREMATE_CLOUD_URL``
    when set. Set it to ``http://localhost:3000`` for local web development.
    """
    origins = set(_BASE_ALLOWED)
    cloud = os.environ.get("PROCUREMATE_CLOUD_URL")
    if cloud:
        parts = urlsplit(cloud)
        if parts.scheme and parts.netloc:
            origins.add(f"{parts.scheme}://{parts.netloc}")
    return origins


class BridgeDeps:
    """Everything the handlers need, injected so the server is unit-testable."""

    def __init__(
        self,
        state: RuntimeState,
        *,
        resolve_stream: Callable[..., Any],
        credential_store: Any,
        connected_store: ConnectedCameraStore,
        capture_factory: Callable[[str], Any] = _default_capture_factory,
        encode_jpeg: Callable[[Any], bytes | None] = encode_preview_jpeg,
        preview_fps: float = DEFAULT_FPS,
        cloud_providers: dict[str, Any] | None = None,
        request_new_pairing_code: Callable[[], bool] | None = None,
        request_scan_now: Callable[[], bool] | None = None,
        request_sync_now: Callable[[], bool] | None = None,
        setup_check_activity: Callable[[str], dict[str, int]] | None = None,
        last_read_refusal: Callable[[str], ReadRefusal | None] | None = None,
        request_scan_host: Callable[[str], TargetResult] | None = None,
        authorize_browser: Callable[[str], float] | None = None,
        authorize_evidence: Callable[[str, str], float] | None = None,
        enable_camera_view: Callable[[str, str], str | None] | None = None,
        release_camera_view: Callable[[str], str | None] | None = None,
        bridge_sessions: BridgeSessionStore | None = None,
        request_show_window: Callable[[], bool] | None = None,
        desktop_token: str | None = None,
        request_desktop_shutdown: Callable[[StopReason], bool] | None = None,
        request_system_suspended: Callable[[bool], bool] | None = None,
        request_desktop_workspace_switch: Callable[[], tuple[bool, str | None]] | None = None,
        evidence_store: EvidenceStore | None = None,
        check_rtsp_login: LoginChecker | None = None,
        on_camera_login_confirmed: Callable[[set[str]], None] | None = None,
        live_frame: Callable[[str], LiveCameraFrame] | None = None,
    ) -> None:
        # Production passes the real RTSP login check; tests dial fake hosts.
        self.check_rtsp_login = check_rtsp_login
        # Wakes monitors that stopped retrying a refused login (PM-573).
        # Setup proved a camera login works (new one saved, or the saved one
        # works again): monitors waiting out a refusal retry now (PM-573).
        self.on_camera_login_confirmed = on_camera_login_confirmed
        self.live_frame = live_frame
        self.state = state
        self.resolve_stream = resolve_stream
        self.credential_store = credential_store
        self.connected_store = connected_store
        self.capture_factory = capture_factory
        self.credential_validation_lock = threading.Lock()
        self.target_scan_lock = threading.Lock()
        self.encode_jpeg = encode_jpeg
        self.preview_fps = preview_fps
        # name -> CloudCameraProvider, for resolving cloud (vendor-cloud) streams.
        self.cloud_providers = cloud_providers or {}
        self.request_new_pairing_code = request_new_pairing_code
        self.request_scan_now = request_scan_now
        self.request_sync_now = request_sync_now
        self.setup_check_activity = setup_check_activity
        self.last_read_refusal = last_read_refusal
        self.setup_checks = SetupCheckStore()
        self.request_scan_host = request_scan_host
        self.authorize_browser = authorize_browser
        self.authorize_evidence = authorize_evidence
        self.enable_camera_view = enable_camera_view
        self.release_camera_view = release_camera_view
        self.bridge_sessions = bridge_sessions or BridgeSessionStore()
        self.request_show_window = request_show_window
        self.desktop_token = desktop_token
        self.request_desktop_shutdown = request_desktop_shutdown
        self.request_system_suspended = request_system_suspended
        self.request_desktop_workspace_switch = request_desktop_workspace_switch
        # Local-only before/after evidence for camera events (PM-475). None in
        # harnesses that never serve /evidence.
        self.evidence_store = evidence_store


def _start_grabber(deps: BridgeDeps, key: str, video_reference: str | Callable[[], str]) -> bool:
    """Start a background frame-grabber for ``key`` (once, under the concurrency
    cap) so /snapshot can return the latest frame instantly."""
    deps.state.expire_idle_grabbers()
    token = deps.state.reserve_grabber(key)
    if token is None:
        # ``None`` means either this exact preview is already running (success)
        # or every bounded preview slot belongs to another camera (failure).
        return deps.state.preview_grabber_active(key)

    def on_frame(jpeg: bytes) -> None:
        deps.state.store_grabber_frame(token, jpeg)

    def on_unavailable() -> None:
        deps.state.clear_grabber_frame(token)

    grabber = FrameGrabber(
        video_reference,
        on_frame,
        capture_factory=deps.capture_factory,
        encode_jpeg=deps.encode_jpeg,
        fps=deps.preview_fps,
        check_login=deps.check_rtsp_login,
        on_unavailable=on_unavailable,
        on_exit=lambda: deps.state.finish_grabber(token),
    )
    if not deps.state.register_grabber(token, grabber):
        grabber.stop()
        return False
    grabber.start()
    return True


def check_camera_credentials(
    deps: BridgeDeps, key: str, username: str, password: str
) -> dict[str, Any]:
    """Shared Desktop/phone proof and keychain save; never returns login material."""
    reasons: list[str] = []
    ok, preview_started = _validate_credentials(deps, key, username, password, reasons.append)
    if ok:
        camera = deps.state.get_camera(key)
        # A successful "See live view" is the moment the user has proved
        # the login works. Persist it now, rather than waiting for the
        # later room/monitoring step: refreshing setup or updating the
        # Helper must never make them type the same camera password again.
        # Vendor-cloud cameras own their authentication elsewhere and do
        # not need an empty camera-login record in the OS keychain.
        saved = False
        if camera is not None and not camera.cloud_provider:
            try:
                deps.credential_store.set_camera_credentials_for(
                    camera.identity_key, username, password
                )
                saved = True
            except Exception as error:  # noqa: BLE001 — preserve live preview
                # Never log exception text: keyring backends may include
                # values from the failed operation in their messages.
                logger.warning(
                    "validated camera login could not be saved (%s)",
                    type(error).__name__,
                )
                deps.state.set_storage_warning(
                    "The camera login worked, but Windows could not save it. "
                    + (
                        "Restart camera monitoring in ProcureMate and try again."
                        if deps.desktop_token is not None
                        else "Open Camera Helper and try again."
                    )
                )
        if saved:
            _confirm_camera_login(deps, key)
    result: dict[str, Any] = {"ok": ok, "preview_started": preview_started}
    if not ok:
        result["error"] = "camera_login_unavailable"
        if reasons:
            result["reason"] = _connection_failure_reason(reasons)
    return result


def _connection_failure_reason(reasons: list[str]) -> str:
    for reason in (
        "capture_cleanup_pending",
        "camera_check_busy",
        "camera_keychain_unavailable",
        "camera_auth_rejected",
        "stream_blank",
        "stream_no_frames",
        "stream_timeout",
        "stream_not_open",
        "unknown_camera",
    ):
        if reason in reasons:
            return reason
    return "camera_login_unavailable"


def _stream_reads_frame(
    deps: BridgeDeps, video_reference: str, capture_factory: Callable[[str], Any] | None = None
) -> bool:
    """Open ``video_reference`` and confirm one frame can be read. Never raises;
    the credentialed URL is never logged."""
    cap: Any | None = None
    try:
        cap = (capture_factory or deps.capture_factory)(video_reference)
        if not cap.isOpened():
            return False
        ok, frame = cap.read()
        return bool(ok) and frame is not None
    except Exception:  # noqa: BLE001
        return False
    finally:
        if cap is not None:
            try:
                cap.release()
            except Exception:  # noqa: BLE001
                pass


def _validate_credentials(
    deps: BridgeDeps,
    key: str,
    username: str,
    password: str,
    report: Callable[[str], None] = lambda _reason: None,
) -> tuple[bool, bool]:
    # A timed-out client can retry while native IO is unwinding. Do not pile up
    # capture threads or let overlapping logins overwrite each other's stream.
    if not deps.credential_validation_lock.acquire(blocking=False):
        report("camera_check_busy")
        return False, False
    try:
        return _validate_credentials_once(deps, key, username, password, report)
    finally:
        deps.credential_validation_lock.release()


def _validate_credentials_once(
    deps: BridgeDeps,
    key: str,
    username: str,
    password: str,
    report: Callable[[str], None] = lambda _reason: None,
) -> tuple[bool, bool]:
    """Resolve the camera's RTSP stream with the given login and confirm one frame
    can be read. On success, cache the validated stream + creds in state (memory
    only). Returns ``(login_valid, preview_started)``. Never logs the
    credentials/URL.

    Two resolution paths, tried in order: (1) ONVIF GetStreamUri when the camera
    advertised an ONVIF service; (2) RTSP path-probing for cameras found by the
    subnet sweep (RTSP on, ONVIF off) — also a fallback when ONVIF resolves but
    its stream won't open. This is what lets most P2P/budget cameras connect."""
    cam = deps.state.get_camera(key)
    from procuremate_agent.cameras.frame_probe import diagnostic_factory

    factory = diagnostic_factory(deps.capture_factory, report)
    if cam is None:
        report("unknown_camera")
        return False, False
    deadline = time.monotonic() + 25.0

    # Cloud camera: pre-authenticated via the agent's vendor API creds. Ignore any
    # entered login; mint a fresh stream URL from the provider and verify a frame.
    if cam.cloud_provider:
        provider = deps.cloud_providers.get(cam.cloud_provider)
        if provider is None or not cam.cloud_device_id:
            return False, False
        try:
            url = provider.stream_url(cam.cloud_device_id)
        except Exception:  # noqa: BLE001 — offline / unsupported / token issue
            return False, False
        if time.monotonic() >= deadline or not _stream_reads_frame(deps, url, factory):
            return False, False
        if time.monotonic() >= deadline:
            return False, False
        from procuremate_agent.cameras.onvif_client import StreamConfig

        cloud_cfg = StreamConfig(video_reference=url, profile_token="cloud")
        deps.state.set_stream(key, cloud_cfg, username, password)
        preview_started = _start_grabber(
            deps, key, lambda: provider.stream_url(cam.cloud_device_id)
        )
        return True, preview_started

    cfg: StreamConfig | None = None
    if cam.onvif_xaddr:
        try:
            candidate = deps.resolve_stream(cam.onvif_xaddr, username, password)
        except Exception as error:  # noqa: BLE001 — no raw credentialed exception text
            if is_onvif_auth_rejection(error):
                report("camera_auth_rejected")
                return False, False
            candidate = None
        if (
            candidate is not None
            and time.monotonic() < deadline
            and _stream_reads_frame(deps, candidate.video_reference, factory)
        ):
            cfg = candidate

    if cfg is None and getattr(cam, "ip", None):
        # No ONVIF, or ONVIF didn't yield a working stream: probe RTSP paths
        # directly with the entered login (resolve_rtsp_stream verifies a frame).
        ports = cam.open_ports or (554,)
        for port in ports:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                cfg = resolve_rtsp_stream(
                    cam.ip,
                    username,
                    password,
                    capture_factory=factory,
                    port=port,
                    probe_budget_seconds=remaining,
                    check_login=deps.check_rtsp_login,
                )
            except CameraLoginRejected:
                # Every port and path shares this login. Re-sending it is what
                # locked a Tapo camera against its correct login (PM-573).
                report("camera_auth_rejected")
                return False, False
            if cfg is not None:
                break

    if cfg is None or time.monotonic() >= deadline:
        return False, False
    deps.state.set_stream(key, cfg, username, password)
    # Start the background grabber so /snapshot has a frame to serve.
    preview_started = _start_grabber(deps, key, cfg.video_reference)
    return True, preview_started


def _confirm_camera_login(deps: BridgeDeps, key: str) -> None:
    """Tell the monitors of the saved cameras behind ``key`` that its login works."""
    cam = deps.state.get_camera(key)
    if deps.on_camera_login_confirmed is None or cam is None:
        return
    mac = normalize_mac(getattr(cam, "mac", None))
    ip = getattr(cam, "ip", None)
    camera_ids = {
        saved.camera_id
        for saved in deps.connected_store.all()
        if saved.identity_key == cam.identity_key
        or (mac is not None and saved.mac == mac)
        or (ip is not None and saved.ip == ip)
    }
    if not camera_ids:
        return
    try:
        deps.on_camera_login_confirmed(camera_ids)
    except Exception as error:  # noqa: BLE001 — the login itself already worked
        logger.warning("waking camera monitors failed (%s)", type(error).__name__)


def _start_saved_preview(
    deps: BridgeDeps, key: str, report: Callable[[str], None] = lambda _reason: None
) -> tuple[bool, bool]:
    """Open a live preview with credentials already held in the local keychain.

    This is the seamless path for editing an existing camera's monitoring area:
    the browser never receives the saved login, and the helper re-validates a
    real frame before exposing the token-gated snapshot.
    """
    cam = deps.state.get_camera(key)
    if cam is None:
        return False, False
    if cam.cloud_provider:
        return _validate_credentials(deps, key, "", "", report)

    get_credentials = getattr(deps.credential_store, "get_camera_credentials_for", None)
    if not callable(get_credentials):
        return False, False
    aliases = [
        str(value)
        for value in (
            getattr(cam, "mac", None),
            getattr(cam, "ip", None),
            urlsplit(getattr(cam, "onvif_xaddr", "") or "").hostname,
        )
        if value
    ]
    try:
        credentials = get_credentials(cam.identity_key, aliases)
    except Exception as error:  # noqa: BLE001 — keychain failures are recoverable in the UI
        logger.warning("saved camera login could not be read (%s)", type(error).__name__)
        report("camera_keychain_unavailable")
        return False, False
    if not isinstance(credentials, dict):
        return False, False
    username = credentials.get("username")
    password = credentials.get("password")
    if not isinstance(username, str) or not isinstance(password, str):
        return False, False
    return _validate_credentials(deps, key, username, password, report)


def _status_page_html(snap: dict[str, Any]) -> str:
    """Minimal self-contained status page (no external assets). Refreshes itself so
    the pairing link / paired state stays current. All interpolated values are
    HTML-escaped."""
    connect_url = html.escape(_configured_setup_url(), quote=True)
    version = html.escape(str(snap.get("version", "")))
    pairing_url = snap.get("pairing_url")
    n_cams = len(snap.get("cameras", []))

    cloud_error = snap.get("cloud_error")
    authentication_required = snap.get("authentication_required")
    if authentication_required:
        status_block = (
            f"<p class='warn'>{html.escape(str(authentication_required))}</p>"
            f"<p><a href='{connect_url}'>Open camera setup →</a></p>"
        )
    elif snap.get("paired"):
        status_block = (
            f"<p class='ok'>✓ Connected to your account.</p>"
            f"<p>{n_cams} camera(s) found. Continue setup in the ProcureMate web app:</p>"
            f"<p><a href='{connect_url}'>Open camera setup →</a></p>"
        )
    elif cloud_error:
        # Cloud unreachable while pairing — the agent is retrying, not dead.
        status_block = (
            f"<p class='warn'>{html.escape(str(cloud_error))}</p>"
            "<p>This page refreshes automatically once the connection is back.</p>"
        )
    elif pairing_url:
        safe_pairing_url = html.escape(str(pairing_url), quote=True)
        status_block = (
            "<p>Finish sign-in in your browser to link this Helper to your "
            "signed-in workspace.</p>"
            f"<p><a href='{safe_pairing_url}'>Finish sign-in in your browser →</a></p>"
        )
    else:
        status_block = "<p>Starting up… this page will refresh automatically.</p>"

    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        "<meta http-equiv='refresh' content='5'>"
        "<title>ProcureMate Camera Helper</title>"
        # Same design tokens as /setup/style.css (and the web app's design.css),
        # inlined because this page must render standalone with zero assets.
        "<style>:root{color-scheme:light dark;--pm-bg:#fff;--pm-surface:#f7f7f7;--pm-ink:#222;"
        "--pm-ink-2:#717171;--pm-line:#ddd;--pm-aqua-deep:#0b7d83;--pm-warn:#a8650a;--pm-pos:#008a05}"
        "@media(prefers-color-scheme:dark){:root{--pm-bg:#00153f;--pm-surface:#0a1f4d;"
        "--pm-ink:#f2f5fb;--pm-ink-2:#aeb9d8;--pm-line:#2a3962;--pm-aqua-deep:#7cf2f5;"
        "--pm-warn:#d58415;--pm-pos:#07b10d}}"
        "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;"
        "max-width:32rem;margin:4rem auto;padding:0 1.5rem;background:var(--pm-bg);"
        "color:var(--pm-ink);line-height:1.5}"
        "h1{font-size:1.25rem;font-weight:800;letter-spacing:-0.018em}"
        ".ok{color:var(--pm-pos);font-weight:600}.warn{color:var(--pm-warn);font-weight:600}"
        "a{color:var(--pm-aqua-deep);font-weight:600}"
        "footer{margin-top:2rem;color:var(--pm-ink-2);font-size:.85rem}</style></head><body>"
        "<h1>ProcureMate Camera Helper is running</h1>"
        f"{status_block}"
        f"<footer>Version {version}. Keep this app running to monitor your cameras.</footer>"
        "</body></html>"
    )


_SETUP_PRIVACY_NOTE = (
    "Camera logins stay on this computer. Camera clips may be analyzed in ProcureMate’s cloud."
)


def _setup_page_html(snap: dict[str, Any], *, desktop_managed: bool = False) -> str:
    """Self-contained entry page for the same-origin camera setup journey.

    The Helper, not the public website, owns this page so modern browser local-
    network permission gates never sit between the UI and its loopback APIs.
    Camera controls are added by the same-origin script after cloud authorization;
    this initial document always leaves the user with one truthful next action.
    """
    cloud_url = _configured_setup_url()
    pairing_url = snap.get("pairing_url")
    agent_id = snap.get("agent_id")
    if isinstance(pairing_url, str) and pairing_url:
        # The Helper drives: the cloud claim URL (?pair=<agent_id>) built by the
        # pairing loop links this unpaired Helper into the signed-in workspace.
        cloud_target: str | None = pairing_url
    elif snap.get("paired") and isinstance(agent_id, str) and agent_id:
        cloud_target = f"{cloud_url}?{urlencode({'agent_id': agent_id})}"
    else:
        cloud_target = None

    connect_url = html.escape(cloud_target if cloud_target else cloud_url, quote=True)
    version = html.escape(str(snap.get("version", "")))
    product_name = "ProcureMate Desktop" if desktop_managed else "Camera Helper"
    product_name_html = html.escape(product_name)
    sign_in_heading = (
        "Finish sign-in in ProcureMate" if desktop_managed else "Finish sign-in in your browser"
    )
    if snap.get("paired"):
        status = (
            f"<p class='eyebrow'><span class='status-dot'></span>{product_name_html} connected</p>"
            "<h1>Opening camera setup…</h1>"
            f"<p class='lede'>{product_name_html} is securely continuing in your ProcureMate "
            "workspace.</p>"
            f"<a class='primary connect-action' href='{connect_url}' "
            "aria-label='This computer connects to your ProcureMate workspace'>"
            "Open ProcureMate if it does not continue</a>"
            f"<p class='privacy-note'>{html.escape(_SETUP_PRIVACY_NOTE)}</p>"
        )
    elif isinstance(pairing_url, str) and pairing_url:
        status = (
            f"<p class='eyebrow'><span class='status-dot'></span>{product_name_html} ready</p>"
            f"<h1>{sign_in_heading}</h1>"
            f"<p class='lede'>{product_name_html} is securely linking this computer to your "
            "signed-in ProcureMate workspace automatically.</p>"
            f"<a class='primary connect-action' href='{connect_url}' "
            "aria-label='This computer connects to your ProcureMate workspace'>"
            "If nothing opened, click here</a>"
            f"<p class='privacy-note'>{html.escape(_SETUP_PRIVACY_NOTE)}</p>"
        )
    else:
        status = (
            "<p class='eyebrow'><span class='status-dot is-waiting'></span>Starting</p>"
            "<h1>Starting secure setup…</h1>"
            "<p class='lede'>This page will be ready as soon as ProcureMate creates its "
            "secure connection.</p>"
            "<a class='secondary' href='/setup'>Check again</a>"
        )

    cameras_url = html.escape(
        urlsplit(_configured_setup_url())._replace(path="/camera", query="", fragment="").geturl(),
        quote=True,
    )
    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>ProcureMate Camera Setup</title>"
        "<link rel='stylesheet' href='/setup/style.css'>"
        "<script src='/setup/app.js' defer></script>"
        f"</head><body data-cloud-url='{html.escape(_configured_setup_url(), quote=True)}' "
        f"data-auto-cloud-url='{connect_url if cloud_target else ''}'>"
        "<nav class='setup-return' aria-label='Return to ProcureMate'>"
        f"<a class='back-button' href='{cameras_url}'>&larr; Back to Cameras</a></nav>"
        "<main id='setup-root' class='connect-shell'>"
        "<div class='brand-lockup'><div class='brand' aria-label='ProcureMate'>"
        "<img class='brand-mark' src='/setup/assets/mark.png' alt=''>"
        "<img class='brand-wordmark' src='/setup/assets/wordmark.png' alt='ProcureMate'></div><span class='brand-product'>"
        f"<span class='brand-dot'></span>{product_name_html}</span></div>"
        "<section class='card connect-card'>"
        f"{status}"
        f"<p class='foot'>{product_name_html} v{version} · Keep it running to monitor inventory.</p>"
        "</section></main></body></html>"
    )


# Packaged with every installer; setup never needs a network font or logo request.
_SETUP_ASSET_DIR = Path(__file__).with_name("assets")
_SETUP_CSS = (_SETUP_ASSET_DIR / "style.css").read_bytes()
_SETUP_ASSETS = {
    "dm-sans-latin.woff2": "font/woff2",
    "manrope-latin.woff2": "font/woff2",
    "wordmark.png": "image/png",
    "mark.png": "image/png",
}


_SETUP_JS = """
(function () {
  'use strict';
  // Retire saved custom names without disturbing room or watched-area choices.
  try { sessionStorage.removeItem('procuremate-camera-profile-names'); } catch (error) {}
  try { localStorage.removeItem('procuremate-camera-profile-names'); } catch (error) {}
  var CHECK_RETURN_KEY = 'procuremate-camera-check-return';
  var activeSetupCheck = null;
  var SESSION_KEY = 'procuremate-camera-setup-session';
  var DATA_KEY = 'procuremate-camera-setup-data';
  var ROOMS_KEY = 'procuremate-camera-room-choices';
  var AREAS_KEY = 'procuremate-camera-area-choices';
  var AGENT_KEY = 'procuremate-camera-agent-id';
  var REFRESH_KEY = 'procuremate-camera-setup-refreshed-at';
  var root = document.getElementById('setup-root');
  var cloudUrl = document.body.dataset.cloudUrl || 'https://www.procuremateai.com/camera/connect';
  var previewRefreshes = new Map();
  var previewRecoveryAfter = new Map();
  var previewGeneration = 0;
  var renderedStateKey = null;
  var discoveryTimer = null;
  var activePreviewSession = null;
  var recoveringPreviews = new Set();
  var activeDrawing = null;
  var pendingSetupActions = 0;
  var workspaceRefreshReady = false;
  var manualHostDraft = '';
  var manualResult = null;
  var manualSearch = null;
  var manualSequence = 0;
  var MANUAL_KEY = 'procuremate-camera-manual-address';
  var privacyChoices = new Set();
  var editingAreas = new Set();
  var enlargedAreas = new Set();
  var focusedAreaKey = null;
  // Saved cameras whose stored login the camera definitively refused (PM-573).
  var loginUpdates = new Set();
  // A locked camera refuses even its correct login until it restarts (PM-573).
  var SAVED_LOGIN_REFUSED = 'The camera refused its saved login. If its password changed, enter the new Camera Account login. ' +
    'If not, unplug the camera for 10 seconds, plug it back in, and enter the login again.';
  // Last truthful facts for the 3-step checklist. Mirrors the shared journey
  // rule (ui/journey.py / apps/web/lib/cameras/setup-journey.ts): step 1 done
  // when paired, step 2 done when cameras are discovered, step 3 done when a
  // camera is assigned — which this page knows locally via connected cameras.
  var lastJourney = { paired: false, discovered: 0, connected: 0 };
  var lastLinkingState = null;
  var bridgeToken = null;
  var STEP_TITLES = {
    1: 'Account linked',
    2: 'Find cameras',
    3: 'Set up camera'
  };

  function journeySteps() {
    var done = {
      1: Boolean(lastJourney.paired),
      2: lastJourney.discovered > 0,
      3: lastJourney.connected > 0
    };
    var active = !done[1] ? 1 : !done[2] ? 2 : 3;
    return [1, 2, 3].map(function (id) {
      return { id: id, state: done[id] ? 'done' : id === active ? 'active' : 'todo' };
    });
  }

  function stepsHeader(currentStep) {
    var items = journeySteps().map(function (step) {
      var classes = 'setup-step is-' + step.state;
      var icon = step.state === 'done' ? '\\u2713' : String(step.id);
      var inner = "<span class='setup-step-icon' aria-hidden='true'>" + icon + "</span>" +
        "<span class='setup-step-title'>" + escapeHtml(step.id === 1 && !lastJourney.paired ? 'Link account' : STEP_TITLES[step.id]) + "</span>";
      if (step.state === 'done' && step.id === 1 && step.id !== currentStep) {
        return "<button type='button' class='" + classes + "' data-step-target='" +
          step.id + "'>" + inner + "</button>";
      }
      return "<div class='" + classes + "'" +
        (step.id === currentStep ? " aria-current='step'" : '') + ">" + inner + "</div>";
    }).join('');
    return "<nav class='setup-steps' aria-label='Camera setup progress'>" + items + "</nav>";
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function decode(value) {
    try {
      var normalized = value.replaceAll('-', '+').replaceAll('_', '/');
      var binary = atob(normalized);
      var bytes = Uint8Array.from(binary, function (character) {
        return character.charCodeAt(0);
      });
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (_error) {
      return null;
    }
  }

  function encode(value) {
    var bytes = new TextEncoder().encode(JSON.stringify(value));
    var binary = '';
    bytes.forEach(function (byte) {
      binary += String.fromCharCode(byte);
    });
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  // Machine codes a person could otherwise see verbatim (e.g. a replayed
  // #complete leg rendering the /connect error directly).
  var ERROR_TEXT = {
    camera_view_busy: 'The camera runtime is busy. Try again in a moment.',
    camera_view_pending_evidence: 'This computer still has saved activity to sync. Let it finish syncing, then try again.',
    camera_view_rejected: 'View access expired or the camera changed. Refresh camera status and try again.',
    release_unavailable: 'Camera setup could not release this camera. Restart ProcureMate Desktop, then try again.',
    helper_not_paired: 'This computer is not linked to your ProcureMate workspace yet. Finish sign-in, then try again.',
    authorization_rejected: 'ProcureMate could not confirm this setup link. Open camera setup again from ProcureMate while signed in as an owner or manager.',
    invalid_camera_id: 'Camera setup sent an invalid camera. Reopen camera setup and try again.',
    reconnect_login_not_saved: 'The camera login could not be saved securely. Unlock this computer’s credential store, then retry. Your previous saved camera is unchanged.',
    capture_cleanup_pending: 'Video recovery is blocked because the previous session has not stopped. Restart ProcureMate Desktop, then retry. New video sessions are held until cleanup finishes.',
    camera_check_busy: 'A camera connection check is still finishing. Wait a moment, then retry.',
    camera_keychain_unavailable: 'The saved camera login could not be read. Unlock this computer’s credential store, then retry.',
    camera_auth_rejected: 'The camera rejected the local Camera Account login. Check that username and password in the camera app. If they are correct, unplug the camera for 10 seconds, then retry.',
    stream_not_open: 'The video stream could not be opened. Check the local Camera Account, RTSP streaming, and the camera’s privacy mode. Close other live views, then retry.',
    stream_no_frames: 'The stream opened but delivered no video frames. Close other live views and check the camera’s privacy mode, then retry.',
    stream_blank: 'The camera delivered blank video. Open or uncover the camera and check its privacy mode, then retry.',
    stream_timeout: 'The video decoder stopped responding. The attempt was closed safely. Check the camera’s network and power, then retry.',
    scan_in_progress: 'A camera check is already running. Wait a moment, then try again.',
    scan_failed: 'The camera check could not finish. Check this computer’s network and try again.',
    monitoring_area_required: 'Draw a box around the shelf to watch before starting.',
    monitoring_area_invalid: 'The drawn watch area could not be used. Draw the box again.',
    monitoring_area_full_frame:
      'The watch area covers the whole picture. Draw a box around just the shelf.'
  };

  var CHECK_TEXT = {
    starting: 'Starting the camera. This takes up to a minute.',
    waiting: 'Watching. Take one item off the shelf now, and keep your hand in view.',
    reading: 'Got it. ProcureMate is reading that shelf action…',
    seen: 'It works. ProcureMate saw that shelf action, and its card is waiting in Needs review. Confirm it there, or choose that nothing changed if you put the item back.',
    read_empty: 'ProcureMate read the clip but did not see an item move. Take the item fully off the shelf, in view of the camera, then try again.',
    held_to_lens: 'It looked like the item was held up to the camera. Take it off the shelf the normal way, then try again.',
    not_deep_enough: 'We saw a hand, but it did not reach far enough into the shelf area to count. Redraw the shelf area so it covers the whole shelf, ends included, then take one item off the shelf normally.',
    hands_outside: 'We see hands, but not inside the shelf area. Redraw the shelf area around the shelf people take from.',
    hands_unclear: 'Hands at the shelf are not clear enough yet. Check the lighting and camera focus, keep hands in view, then take one item off the shelf normally.',
    no_hands: 'We have not seen a hand yet. Make sure the shelf, and the hands taking from it, are in view of the camera.',
    no_stream: 'The camera’s video is not reaching this computer. Check that the camera is on and connected, then try again.',
    not_enabled: 'ProcureMate has not started this camera on this computer. The plan’s camera allowance may be full, or the camera is paused. Open Cameras to check it.',
    not_ready: 'Camera reading is not ready on this computer yet.',
    expired: 'The check stopped after 10 minutes. Try again, or skip for now.',
    read_failed: {
      network: 'This computer could not reach ProcureMate. Check its internet connection, then try again.',
      ai_credit_exhausted: 'This month’s AI credit is used up, so ProcureMate cannot read the camera. An owner or manager can add credit in Settings → AI usage.',
      plan_required: 'Camera reading needs the Pro plan with a free camera slot. An owner can check Settings → Billing.',
      camera_inactive: 'This camera is paused in ProcureMate. Resume it in Camera settings, then try again.',
      camera_room_invalid: 'This camera has no room. Run camera setup again and choose its room.',
      room_unknown: 'This camera has no room. Run camera setup again and choose its room.',
      monitoring_config_changed: 'The shelf area or room just changed. Try again.',
      camera_not_found: 'Another computer is running this camera. Finish setup on that computer.',
      rate_limited: 'Too many reads at once. Wait a minute, then try again.',
      helper_update_required: 'Update ProcureMate Desktop, then try again.',
      contract: 'Update ProcureMate Desktop, then try again.',
      cut: 'This computer could not prepare the clip. Restart ProcureMate Desktop, then try again.',
      busy: 'This computer is still reading earlier shelf actions. Wait a minute, then try again.',
      reset: 'The camera restarted while reading. Try again.',
      timeout: 'ProcureMate could not read that shelf action. Try again; if it keeps happening, contact support.'
    }
  };

  async function request(path, options) {
    var response = await fetch(path, options);
    var body = await response.json().catch(function (problem) {
      if (problem && problem.name === 'AbortError') throw problem;
      return null;
    });
    if (!response.ok || !body || body.ok === false) {
      var rawError = body && body.error;
      var message = typeof rawError === 'string'
        ? rawError
        : rawError && typeof rawError.message === 'string'
          ? rawError.message
          : null;
      if (body && ERROR_TEXT[body.reason]) message = body.reason;
      if (message && ERROR_TEXT[message]) message = ERROR_TEXT[message];
      if (message === 'camera_login_unavailable') {
        message = 'Could not open this camera. Check that it is on the same network and ' +
          'that its camera login is correct. For Tapo, check the Tapo app’s Camera Account setting.';
      }
      var failure = new Error(message || 'Camera Helper could not continue.');
      failure.status = response.status;
      failure.code = typeof rawError === 'string' ? rawError
        : rawError && typeof rawError.code === 'string' ? rawError.code : null;
      failure.reason = body && typeof body.reason === 'string' ? body.reason : null;
      throw failure;
    }
    return body;
  }

  function sessionHeaders(session) {
    return { 'Content-Type': 'application/json', 'X-Bridge-Session': session };
  }

  async function authorizeWhenPaired(assertion) {
    var lastError = null;
    for (var attempt = 0; attempt < 12; attempt += 1) {
      try {
        return await request('/authorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assertion: assertion })
        });
      } catch (problem) {
        lastError = problem;
        await new Promise(function (resolve) { window.setTimeout(resolve, 1000); });
      }
    }
    throw lastError || new Error('Camera Helper did not finish linking.');
  }

  function cameraIdentity(camera) {
    var info = camera && camera.device_info;
    if (info && typeof info === 'object' && typeof info.agent_identity === 'string') {
      return info.agent_identity;
    }
    if (camera && camera.mac_address) {
      return 'mac:' + String(camera.mac_address).replaceAll('-', ':').toUpperCase();
    }
    if (camera && camera.ip_address) return 'ip:' + camera.ip_address;
    return '';
  }

  function cloudIndex(setup) {
    var index = new Map();
    var ambiguous = new Set();
    (setup.cameras || []).forEach(function (camera) {
      // A new computer may discover only an IP while the saved camera keeps
      // its stronger ONVIF/MAC identity. Match either, only when unambiguous.
      var keys = [cameraIdentity(camera)];
      if (camera.mac_address) keys.push('mac:' + normalizedMac(camera.mac_address));
      if (camera.ip_address) keys.push('ip:' + camera.ip_address);
      keys.forEach(function (key) {
        if (!key || ambiguous.has(key)) return;
        if (index.has(key) && index.get(key) !== camera) {
          index.delete(key);
          ambiguous.add(key);
        } else {
          index.set(key, camera);
        }
      });
    });
    return index;
  }

  // A camera dismissed on the Cameras page stays hidden here too, so both lists
  // agree. "Camera N of M" counts only the cameras shown.
  function visibleCameras(cameras, index) {
    var visible = (cameras || []).filter(function (camera) {
      var cloud = index.get(camera.key);
      return !(cloud && cloud.dismissed === true);
    });
    return visible.map(function (camera, position) {
      return Object.assign({}, camera, { discovery_index: position + 1, discovery_total: visible.length });
    });
  }

  function roomChoices() {
    try {
      var stored = JSON.parse(sessionStorage.getItem(ROOMS_KEY) || '{}');
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    } catch (_error) {
      return {};
    }
  }

  function rememberRoomChoice(key, value) {
    var choices = roomChoices();
    choices[key] = String(value == null ? '' : value);
    sessionStorage.setItem(ROOMS_KEY, JSON.stringify(choices));
  }

  function clearRoomChoice(key) {
    var choices = roomChoices();
    delete choices[key];
    sessionStorage.setItem(ROOMS_KEY, JSON.stringify(choices));
  }

  // The drawn watch area, per camera, normalized 0..1 against the live view.
  // Kept in sessionStorage like the room choice so a discovery re-render does
  // not erase a box the user already drew.
  function areaChoices() {
    try {
      var stored = JSON.parse(sessionStorage.getItem(AREAS_KEY) || '{}');
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    } catch (_error) {
      return {};
    }
  }

  function rememberAreaChoice(key, box) {
    var choices = areaChoices();
    choices[key] = box;
    sessionStorage.setItem(AREAS_KEY, JSON.stringify(choices));
  }

  function clearAreaChoice(key) {
    var choices = areaChoices();
    delete choices[key];
    sessionStorage.setItem(AREAS_KEY, JSON.stringify(choices));
  }

  function storedAreaChoice(key) {
    var box = areaChoices()[key];
    if (!box || typeof box !== 'object') return null;
    var values = [box.x, box.y, box.width, box.height];
    for (var i = 0; i < values.length; i += 1) {
      if (typeof values[i] !== 'number' || !isFinite(values[i])) return null;
    }
    return box;
  }

  // Setup may only finish with a box somebody actually drew: present, big
  // enough to mean something, and NOT the whole picture. A whole-frame box is
  // what the old flow silently saved, and it is the single largest source of
  // false detections — never accept it as a drawn area.
  function drawnAreaProblem(box) {
    if (!box) {
      return 'Draw a box on the live view around the shelf you want watched.';
    }
    var values = [box.x, box.y, box.width, box.height];
    if (values.some(function (value) { return typeof value !== 'number' || !isFinite(value); }) ||
        box.x < 0 || box.y < 0 || box.x + box.width > 1 || box.y + box.height > 1) {
      return 'That watch area is invalid. Draw a new box around the shelf.';
    }
    if (box.width < 0.05 || box.height < 0.05) {
      return 'That box is too small to watch. Drag a bigger box around the shelf.';
    }
    if (box.width >= 0.95 && box.height >= 0.95) {
      return 'That box covers the whole picture. Drag a box around just the shelf you want watched.';
    }
    return '';
  }

  function normalizedMac(value) {
    return String(value == null ? '' : value).replaceAll('-', ':').toUpperCase();
  }

  function otherHelperCamera(local, otherCameras) {
    // A camera discovered here whose cloud row belongs to a different helper.
    var mac = local && local.mac ? normalizedMac(local.mac) : '';
    var ip = local && local.ip ? String(local.ip) : '';
    var matches = (otherCameras || []).filter(function (entry) {
      if (!entry || typeof entry !== 'object') return false;
      if (mac && entry.mac_address && normalizedMac(entry.mac_address) === mac) return true;
      return Boolean(ip && entry.ip_address && String(entry.ip_address) === ip);
    });
    return matches.length ? matches[0] : null;
  }

  function cameraName(local, cloud, setup) {
    var rooms = (setup && setup.rooms) || [];
    var saved = local.connected && local.monitoring_configured;
    var selectedId = saved ? '' : preselectedRoomId(local, setup, cloud);
    var selectedRoom = rooms.find(function (room) { return room.id === selectedId; });
    if (selectedRoom && (!cloud || selectedRoom.id !== cloud.room_id)) return selectedRoom.name;
    // The cloud numbers all cameras in a room, including cameras on other computers.
    if (cloud && cloud.room_id && typeof cloud.label === 'string' && cloud.label.trim()) {
      return cloud.label.trim();
    }
    if (selectedRoom) return selectedRoom.name;
    var assignedRoom = cloud && rooms.find(function (room) { return room.id === cloud.room_id; });
    if (assignedRoom) return assignedRoom.name;
    return cloud ? 'Unassigned camera' : 'Camera ' + (Number(local.discovery_index) || 1);
  }

  function areaBoxMarkup(rawKey, savedBox) {
    var box = arguments.length > 1 ? savedBox : storedAreaChoice(rawKey);
    if (!box) return '';
    if (drawnAreaProblem(box)) return '';
    return "<div class='area-box' data-area-box='" +
      escapeHtml(JSON.stringify(box)) + "'></div>";
  }

  function areaStatusText(rawKey, savedBox) {
    var box = arguments.length > 1 ? savedBox : storedAreaChoice(rawKey);
    if (box && !drawnAreaProblem(box)) {
      return 'Watch area saved. Drag again to change it.';
    }
    return 'No area drawn yet.';
  }

  function cameraIdentityBlock(local, cloud, setup) {
    // Room name and discovery position identify the camera. Network details
    // mean nothing to the person doing setup and read as something broken;
    // the live view below is how they tell one camera from another.
    var position = Number(local.discovery_index) || 1;
    var total = Number(local.discovery_total) || 1;
    var hardware = ((local.brand || '') + (local.model ? ' ' + local.model : '')).trim() || 'Network camera';
    return "<header class='camera-heading'><div><p class='camera-number'>Camera " + position + " of " + total + "</p>" +
      "<h2 class='camera-name'>" + escapeHtml(cameraName(local, cloud, setup)) +
      "</h2><p>" + escapeHtml(hardware) + "</p></div></header>";
  }

  function previewUrl(key, session) {
    return '/snapshot/' + encodeURIComponent(key) + '?session=' +
      encodeURIComponent(session) + '&t=' + Date.now();
  }

  function stopPreviewRefresh() {
    previewGeneration += 1;
    activePreviewSession = null;
    var previous = previewRefreshes;
    previewRefreshes = new Map();
    previous.forEach(function (refresh, preview) {
      window.clearTimeout(refresh.timer);
      preview.onload = null;
      preview.onerror = null;
      preview.removeAttribute('src');
    });
  }

  function stopOpenPreviews() {
    stopSetupCheck();
    var session = activePreviewSession;
    if (!session) return;
    var keys = new Set();
    root.querySelectorAll('[data-preview-key]').forEach(function (preview) {
      if (preview.dataset.previewKey) keys.add(preview.dataset.previewKey);
    });
    keys.forEach(function (key) {
      fetch('/preview/stop', {
        method: 'POST',
        headers: sessionHeaders(session),
        body: JSON.stringify({ key: key }),
        keepalive: true
      }).catch(function () { /* The server-side lease is the fallback. */ });
    });
    stopPreviewRefresh();
    stopDiscoveryRefresh();
  }

  function stopDiscoveryRefresh() {
    if (discoveryTimer !== null) window.clearTimeout(discoveryTimer);
    discoveryTimer = null;
  }

  function setupInteractionActive() {
    if (activeDrawing || pendingSetupActions > 0) return true;
    var focused = document.activeElement;
    if (focused && root.contains(focused) && focused.closest('form, .camera-details, .area-frame')) return true;
    // Credentials exist only in the DOM. Manual addresses already survive a
    // re-render through their input handler; a saved address must not block preview.
    return Array.from(root.querySelectorAll('.login-form input'))
      .some(function (input) { return Boolean(input.value); });
  }

  function scheduleDiscoveryRefresh(session, milliseconds) {
    stopDiscoveryRefresh();
    discoveryTimer = window.setTimeout(function () {
      discoveryTimer = null;
      // A full re-render replaces .area-frame and would kill a drag mid-drawing
      // (background discovery runs on a timer). Wait for the hand to lift.
      if (setupInteractionActive()) {
        scheduleDiscoveryRefresh(session, 1000);
        return;
      }
      load(session, true).catch(renderError);
    }, milliseconds || 1500);
  }

  function recoverPreview(preview) {
    if (!activePreviewSession || !previewRefreshes.has(preview)) return;
    var key = preview.dataset.previewKey;
    var now = Date.now();
    if (now < (previewRecoveryAfter.get(key) || 0)) return;
    // Recovery re-renders the card. Keep the cooldown across those renders so
    // an unavailable frame cannot cause a tight start/state/snapshot loop.
    previewRecoveryAfter.set(key, now + 3000);
    var card = preview.closest('.camera-card');
    restartPreview(
      key,
      activePreviewSession,
      card && card.querySelector('.form-error')
    );
  }

  function startPreviewRefresh(session) {
    stopPreviewRefresh();
    activePreviewSession = session;
    root.querySelectorAll('[data-preview-key]').forEach(function (preview) {
      var refresh = { timer: null };
      previewRefreshes.set(preview, refresh);
      function current() { return previewRefreshes.get(preview) === refresh; }
      function finish(failed) {
        if (!current()) return;
        window.clearTimeout(refresh.timer);
        // Do not leave an old image looking live after the stream stops.
        preview.style.visibility = failed ? 'hidden' : '';
        if (!failed) previewRecoveryAfter.delete(preview.dataset.previewKey);
        refresh.timer = window.setTimeout(function () {
          if (!current()) return;
          preview.src = previewUrl(preview.dataset.previewKey, session);
          refresh.timer = window.setTimeout(timedOut, 3000);
        }, failed ? 1000 : 125);
      }
      function timedOut() {
        if (!current()) return;
        preview.removeAttribute('src');
        finish(true);
        recoverPreview(preview);
      }
      // Wait for load/error before requesting again: replacing an unfinished
      // img.src cancels that frame and can freeze a slower connection forever.
      preview.onload = function () { finish(false); };
      preview.onerror = function () { finish(true); };
      if (preview.complete) finish(!preview.naturalWidth);
      else refresh.timer = window.setTimeout(timedOut, 3000);
    });
  }

  function previewErrorMessage(message) {
    if (message === 'preview_capacity_reached') {
      return 'Six live views are already open. Finish one of those cameras, then try this preview again.';
    }
    if (message === 'saved_preview_unavailable') {
      return 'The live view could not be opened. Check the camera power and network, then try again.';
    }
    return 'The live view could not be opened. Check that the camera is online, then try again.';
  }

  function restartPreview(key, session, error) {
    if (!key || recoveringPreviews.has(key)) return Promise.resolve();
    var generation = previewGeneration;
    recoveringPreviews.add(key);
    if (error) error.textContent = '';
    return request('/preview/start', {
      method: 'POST',
      headers: sessionHeaders(session),
      body: JSON.stringify({ key: key })
    }).then(function () {
      if (generation !== previewGeneration) return;
      // The saved login works again, so stop asking for a new one.
      loginUpdates.delete(key);
      return load(session);
    }).catch(function (problem) {
      if (generation !== previewGeneration) return;
      if (problem.code === 'camera_view_rejected') {
        // The lease ended; replace the ready card instead of retrying its images.
        return load(session).catch(renderError);
      }
      if (problem && problem.reason === 'camera_auth_rejected') {
        // The camera refused the saved login: offer the login form. Retrying
        // the same login is what kept cameras locked (PM-573).
        loginUpdates.add(key);
        return load(session);
      }
      if (error) error.textContent = previewErrorMessage(problem.message);
    }).finally(function () {
      recoveringPreviews.delete(key);
    });
  }

  function stopSetupCheck() {
    if (activeSetupCheck && activeSetupCheck.timer !== null) window.clearTimeout(activeSetupCheck.timer);
    activeSetupCheck = null;
  }

  function shell(content, nav) {
    if (!nav || !nav.keepCheck) stopSetupCheck();
    stopPreviewRefresh();
    stopDiscoveryRefresh();
    var steps = nav && nav.steps ? stepsHeader(nav.currentStep || 0) : '';
    var back = nav && nav.backStep
      ? "<button type='button' class='back-button' data-step-target='" + nav.backStep +
        "'>\\u2190 Back</button>"
      : '';
    root.className = 'setup-shell';
    workspaceRefreshReady = false;
    renderedStateKey = null;
    root.innerHTML =
      "<div class='brand-lockup'><div class='brand' aria-label='ProcureMate'>" +
      "<img class='brand-mark' src='/setup/assets/mark.png' alt=''>" +
      "<img class='brand-wordmark' src='/setup/assets/wordmark.png' alt='ProcureMate'></div><span class='brand-product'>" +
      "<span class='brand-dot'></span>Camera Helper</span></div>" +
      steps +
      "<section class='card'>" + back +
      content + "</section>";
    // CSP disallows style attributes in HTML. Apply validated coordinates through
    // the same CSSOM path as drawing, including after a saved preview is reopened.
    root.querySelectorAll('[data-area-box]').forEach(function (element) {
      var box = JSON.parse(element.dataset.areaBox);
      if (!drawnAreaProblem(box)) paintAreaBox(element.parentElement, box);
    });
  }

  function renderError(message) {
    shell(
      "<h1>Setup needs attention</h1><p class='error'>" + escapeHtml(message) + "</p>" +
      "<p>Your camera login is still saved on this computer.</p>" +
      "<a class='primary' href='/setup'>Try again</a>"
    );
  }

  // The camera counts changes from numbers a person confirmed, so the step
  // after setup is counting the shelf on this camera's starting-stock page.
  function startingStockLink(cameraId, primary) {
    if (!cameraId) return '';
    var url = cloudUrl.replace('/camera/connect',
      '/camera/' + encodeURIComponent(cameraId) + '/starting-stock');
    return "<a class='" + (primary ? 'primary' : 'secondary') + "' href='" + escapeHtml(url) +
      "'>Count what’s on the shelf</a>";
  }

  function renderComplete(hasMoreCameras, skippedCheck, cameraId) {
    // A camera just finished /connect, so all three journey facts are locally
    // certain even when the confirming /state re-read was lost.
    lastJourney.paired = true;
    if (lastJourney.discovered < 1) lastJourney.discovered = 1;
    if (lastJourney.connected < 1) lastJourney.connected = 1;
    var returnUrl = escapeHtml(cloudUrl.replace('/camera/connect', '/camera'));
    var countLink = startingStockLink(cameraId, !hasMoreCameras);
    shell(
      "<h1>Camera setup saved</h1>" +
      (skippedCheck ? "<p>You can run this check later from camera setup.</p>" : '') +
      (countLink
        ? "<p>Your camera is assigned to its room. Next, count what’s on the shelf so the camera starts from the right numbers.</p>"
        : "<p>Your camera is assigned to its room. Open Cameras to check monitoring status and finish any remaining setup.</p>") +
      "<div class='completion-actions'>" + (hasMoreCameras
        ? "<a class='primary' href='/setup'>Set up another camera</a>" + countLink +
          "<a class='secondary' href='" + returnUrl + "'>Open Cameras</a>"
        : (countLink || "<a class='primary' href='" + returnUrl + "'>Open Cameras</a>") +
          (countLink ? "<a class='secondary' href='" + returnUrl + "'>Open Cameras</a>" : '')) +
      "</div>",
      { steps: true, currentStep: 3, backStep: 2 }
    );
  }

  async function renderCheck(key, cameraId, hasMore) {
    stopSetupCheck();
    var check = {key: key, cameraId: cameraId, hasMore: hasMore, timer: null, restarted: false};
    activeSetupCheck = check;
    var session = sessionStorage.getItem(SESSION_KEY);
    function paint(result) {
      if (activeSetupCheck !== check) return;
      var statusKey = JSON.stringify([result.verdict, result.reason, result.fault]);
      if (check.renderedStatus === statusKey) return;
      check.renderedStatus = statusKey;
      var verdict = result.verdict;
      var text = verdict === 'read_failed'
        ? CHECK_TEXT.read_failed[result.reason] || CHECK_TEXT.read_failed.timeout
        : verdict === 'not_ready' ? result.fault || CHECK_TEXT.not_ready
          : CHECK_TEXT[verdict] || CHECK_TEXT.starting;
      var actions = "<button class='secondary' type='button' data-check-action='skip'>Skip for now</button>";
      if (['read_empty', 'read_failed', 'held_to_lens', 'no_hands', 'expired'].includes(verdict))
        actions += "<button class='secondary' type='button' data-check-action='retry'>Try again</button>";
      if (['not_deep_enough', 'hands_outside', 'hands_unclear'].includes(verdict))
        actions += "<button class='primary' type='button' data-check-action='redraw'>Redraw the shelf area</button>";
      if (verdict === 'seen') {
        actions += startingStockLink(cameraId, true);
        actions += "<a class='secondary' href='" + escapeHtml(cloudUrl.replace('/camera/connect', '/camera')) + "'>Open Cameras</a>";
        if (hasMore) actions += "<a class='secondary' href='/setup'>Set up another camera</a>";
      }
      shell("<h1>Last step: take one item off the shelf</h1>" +
        "<p>Take one item off the watched shelf, the way staff normally do. This page shows what the camera saw.</p>" +
        "<p role='status' class='" + (verdict === 'seen' ? 'ok' : '') + "'>" + escapeHtml(text) + "</p>" +
        "<div class='completion-actions'>" + actions + "</div>",
        {steps: true, currentStep: 3, backStep: 2, keepCheck: true});
    }
    async function start() {
      await request('/setup-check/start', {method: 'POST', headers: sessionHeaders(session),
        body: JSON.stringify({camera_id: cameraId})});
    }
    function schedule() {
      if (activeSetupCheck === check) check.timer = window.setTimeout(poll, 1500);
    }
    async function poll() {
      check.timer = null;
      if (activeSetupCheck !== check) return;
      try {
        var result = await request('/setup-check?camera_id=' + encodeURIComponent(cameraId),
          {headers: {'X-Bridge-Session': session}});
        if (activeSetupCheck !== check) return;
        paint(result);
        if (result.verdict === 'seen' || result.verdict === 'expired') return;
      } catch (problem) {
        if (activeSetupCheck !== check) return;
        if (problem.status === 404) {
          if (check.restarted) { renderComplete(hasMore, false, cameraId); return; }
          check.restarted = true;
          try { await start(); }
          catch (_problem) {
            if (activeSetupCheck === check) renderComplete(hasMore, false, cameraId);
            return;
          }
        } else {
          paint({verdict: 'read_failed', reason: 'network'});
        }
      }
      schedule();
    }
    paint({verdict: 'starting'});
    try { await start(); }
    catch (_problem) {
      if (activeSetupCheck === check) renderComplete(hasMore, false, cameraId);
      return;
    }
    schedule();
  }

  function renderPaused() {
    // The compensation leg already paused the cloud camera; say exactly that.
    shell(
      "<h1>Setup didn&#039;t finish</h1>" +
      "<p class='error'>The camera was paused in ProcureMate, so it is not watching yet.</p>" +
      "<p>Your camera login is saved on this computer. Try again to finish setup without re-entering it.</p>" +
      "<a class='primary' href='/setup'>Try again</a>"
    );
  }

  // Two buildings can each have a "Supply" room, so the picker names the
  // building whenever the rooms span more than one. The camera keeps the room's
  // own name (data-room-name), as it does on the web.
  function roomOptions(rooms, selectedRoomId) {
    var list = rooms || [];
    var buildings = new Set(list.map(function (room) { return room.building_name || ''; }));
    var named = buildings.size > 1;
    return list.map(function (room) {
      var selected = selectedRoomId && room.id === selectedRoomId ? ' selected' : '';
      var label = named && room.building_name ? room.building_name + ' · ' + room.name : room.name;
      return "<option value='" + escapeHtml(room.id) + "'" + selected +
        " data-room-name='" + escapeHtml(room.name) + "'>" + escapeHtml(label) + "</option>";
    }).join('');
  }

  function replacementCameraId(setup, roomId) {
    var target = setup && setup.replace_camera_id;
    return target && (setup.cameras || []).some(function (camera) {
      return camera.id === target && camera.room_id === roomId;
    }) ? target : '';
  }

  function startLabel(replacement) {
    return replacement ? 'Replace camera and start watching' : 'Start watching';
  }

  function savedRoomId(cloud, setup) {
    if (!cloud || cloud.dismissed || (cloud.status !== 'active' && cloud.status !== 'paused')) return '';
    return ((setup && setup.rooms) || []).some(function (room) { return room.id === cloud.room_id; })
      ? cloud.room_id : '';
  }

  function savedSetupArea(cloud, setup) {
    return savedRoomId(cloud, setup) && !drawnAreaProblem(cloud.monitoring_box)
      ? cloud.monitoring_box : null;
  }

  function setupAreaChoice(key, cloud, setup) {
    // Keep cloud defaults out of local drafts: a refreshed/revoked assignment
    // must not leave yesterday's area looking like a deliberate user choice.
    return Object.prototype.hasOwnProperty.call(areaChoices(), key)
      ? storedAreaChoice(key) : savedSetupArea(cloud, setup);
  }

  function preselectedRoomId(local, setup, cloud) {
    // The user's own (possibly cleared) choice wins. Otherwise retain a valid
    // saved assignment before considering the wizard's preferred room.
    var choices = roomChoices();
    if (Object.prototype.hasOwnProperty.call(choices, local.key)) return choices[local.key];
    return savedRoomId(cloud, setup) || (setup && setup.preferred_room_id) || '';
  }

  function beginAreaEdit(key, cloud) {
    if (!cloud || !cloud.monitoring_box) return;
    rememberAreaChoice(key, cloud.monitoring_box);
    editingAreas.add(key);
  }

  function cancelAreaEdit(key) {
    editingAreas.delete(key);
    clearAreaChoice(key);
  }

  function loginFormMarkup(key) {
    return "<form class='login-form'><label>Username<input name='username' autocomplete='username' placeholder='Camera username' autocapitalize='none' spellcheck='false'></label>" +
      "<label for='password-" + key + "'>Password</label><div class='password-field'><input id='password-" + key + "' name='password' type='password' autocomplete='current-password' placeholder='Camera password'>" +
      "<button class='password-toggle' type='button' aria-label='Show camera password' aria-pressed='false'>Show</button></div>" +
      "<button class='primary' type='submit'>See live view</button><p class='form-error' role='alert'></p></form>";
  }

  function viewAccessMarkup(other, agentId) {
    return (other && other.view_assertion
      ? "<button class='primary view-only-button' type='button' data-camera-id='" + escapeHtml(other.id) + "'>View camera only</button>" : '') +
      "<a class='secondary' href='" + escapeHtml(cloudUrl + '?agent_id=' + encodeURIComponent(agentId)) + "'>Refresh camera status</a>";
  }

  var FALLBACK_CLIP_CONSENT = {
    "version": "clips-gemini-2026-10",
    "detail": "When someone reaches into the shelf area you choose, short image clips of that action, including nearby context around the shelf, may be sent through ProcureMate’s cloud to Google Gemini to identify the product. These images can include hands or people near the shelf.",
    "video_note": "Continuous video stays on the facility computer."
  };

  function clipConsent(setup) {
    var consent = setup && setup.clip_consent;
    if (consent && typeof consent.version === 'string' &&
        /^[a-z0-9][a-z0-9-]{2,63}$/.test(consent.version) &&
        typeof consent.detail === 'string' && consent.detail.length > 0 && consent.detail.length <= 1000 &&
        typeof consent.video_note === 'string' && consent.video_note.length > 0 && consent.video_note.length <= 200) {
      return consent;
    }
    return FALLBACK_CLIP_CONSENT;
  }

  function releaseViewMarkup() {
    return "<p>Stopped using the computer that counted this camera? In ProcureMate, open Settings &gt; Cameras and choose Disconnect runtime on that computer’s row (it is the one not marked This computer), then choose Stop viewing here. This computer can then take over.</p><button class='secondary view-only-release-button' type='button'>Stop viewing here</button>";
  }

  function areaSizeButton(key) {
    return "<button class='secondary area-size-button' type='button' aria-expanded='" +
      (enlargedAreas.has(key) ? 'true' : 'false') + "'>" +
      (enlargedAreas.has(key) ? 'Normal size' : 'Enlarge') + '</button>';
  }

  function cameraCard(local, cloud, setup, session, agentId) {
    var consent = clipConsent(setup);
    var key = escapeHtml(local.key);
    var rooms = (setup && setup.rooms) || [];
    var identity = cameraIdentityBlock(local, cloud, setup);
    if (local.view_only) {
      if (!local.view_authorized) {
        return "<article class='camera-card' data-key='" + key + "'>" + identity +
          "<p class='ok'>View only on this computer</p><p>Inventory counting stays on the original computer. Open a new secure live view, or refresh camera status if access expired.</p>" +
          viewAccessMarkup(otherHelperCamera(local, setup && setup.other_cameras), agentId) + releaseViewMarkup() +
          "<p class='form-error' role='alert'></p></article>";
      }
      var viewing = local.preview_ready
        ? "<div class='area-frame' data-area-readonly><img class='preview' data-preview-key='" + key +
          "' src='" + previewUrl(local.key, session) + "' alt='Local live camera view. This computer does not count inventory.' draggable='false'></div>"
        : local.preview_starting ? "<p data-preview-waiting>Opening live view…</p>"
        : (loginUpdates.has(local.key) ? "<p class='form-error'>" + SAVED_LOGIN_REFUSED + "</p>" : '') +
          "<button class='secondary preview-start-button' type='button'>Use saved camera login</button>" + loginFormMarkup(key);
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<p class='ok'>View only on this computer</p><p>Inventory counting stays on the original computer. Room and watched area settings stay there too.</p>" +
        viewing + (local.preview_ready || local.preview_starting
          ? "<button class='secondary preview-stop-button' type='button'>Close live view</button>" : '') + releaseViewMarkup() +
        "<p class='form-error' role='alert'></p></article>";
    }
    if (!cloud) {
      var other = otherHelperCamera(local, setup && setup.other_cameras);
      if (other) {
        return "<article class='camera-card' data-key='" + key + "'>" + identity +
          "<p>The original computer keeps counting this camera. You can view it here without changing its room, watched area or inventory.</p>" +
          (other.owner_online === false ? "<p>The computer that counted this camera has not connected recently. If it is no longer used, open Settings &gt; Cameras in ProcureMate and choose Disconnect runtime on its row, then choose Refresh camera status. This computer then takes over counting.</p>" : '') +
          viewAccessMarkup(other, agentId) +
          "<p class='form-error' role='alert'></p></article>";
      }
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<p>Preparing this camera in ProcureMate. Refresh the workspace list in a moment.</p>" +
        "<a class='secondary' href='" +
        escapeHtml(cloudUrl + '?agent_id=' + encodeURIComponent(agentId)) +
        "'>Refresh workspace cameras</a></article>";
    }
    if (editingAreas.has(local.key) && local.preview_ready) {
      return "<article class='camera-card' data-key='" + key + "' data-camera-id='" +
        escapeHtml(cloud.id) + "'>" + identity +
        "<h2>Edit watched area</h2><p>Draw one box around the stock to watch, ends included. Keep hands and product labels clearly visible, with room around the box for items entering or leaving.</p>" +
        "<div class='area-frame" + (enlargedAreas.has(local.key) ? " is-enlarged" : "") + "' data-area-key='" + key + "'>" +
        "<img class='preview' data-preview-key='" + key + "' src='" + previewUrl(local.key, session) +
        "' alt='Live view. Redraw the box around the shelves to watch.' draggable='false'>" +
        areaBoxMarkup(local.key) + "</div>" + areaSizeButton(local.key) + "<p class='area-status' role='status'>" + areaStatusText(local.key) + "</p>" +
        "<p>" + (cloud.status === 'paused' ? 'This camera stays paused.' : 'Monitoring uses the current area until you save.') + "</p>" +
        "<button class='primary save-area-button' type='button'>Save watched area</button> " +
        "<button class='secondary cancel-area-button' type='button'>Cancel</button>" +
        "<p class='form-error' role='alert'></p></article>";
    }
    // Pausing clears the runtime's active area, not the saved camera setup.
    var savedPausedSetup = cloud.status === 'paused' && savedSetupArea(cloud, setup);
    if (local.connected && (local.monitoring_configured || savedPausedSetup) &&
        (cloud.status === 'active' || cloud.status === 'paused')) {
      var savedPreview = local.preview_ready
        ? "<div class='area-frame" + (enlargedAreas.has(local.key) ? " is-enlarged" : "") + "' data-area-readonly>" +
          "<img class='preview' data-preview-key='" + key + "' src='" + previewUrl(local.key, session) +
          "' alt='Live camera view with the saved monitoring area outlined.' draggable='false'>" +
          areaBoxMarkup(local.key, cloud.monitoring_box) + "</div>" + areaSizeButton(local.key) +
          "<p>Check that the cabinet and the product label are inside the outlined area.</p>"
        : local.preview_starting
          ? "<div data-preview-waiting><p>Opening live view…</p></div>"
          : loginUpdates.has(local.key)
            ? "<p class='form-error' role='alert'>" + SAVED_LOGIN_REFUSED + "</p>" + loginFormMarkup(key)
            : "<button class='primary preview-start-button' type='button'>Check live view</button>";
      return "<article class='camera-card is-ready' data-key='" + key + "'>" + identity +
        "<p class='ok'>Setup saved</p>" +
        savedPreview + "<button class='secondary edit-area-button' type='button'>Edit watched area</button>" +
        (cloud.status === 'active' ? "<button class='secondary shelf-check-button' type='button' data-camera-id='" +
          escapeHtml(cloud.id) + "'>Try a shelf action</button>" : '') +
        "<p class='form-error' role='alert'></p></article>";
    }
    if (!local.preview_ready && local.preview_starting) {
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<div class='identify' data-preview-waiting><h3>Opening live view…</h3>" +
        "<p>Camera Helper is waiting for the first real frame. This usually takes a few seconds.</p></div></article>";
    }
    if (!local.preview_ready && local.preview_available && loginUpdates.has(local.key)) {
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<div class='identify is-locked'><h3>Camera login needed</h3>" +
        "<p class='form-error' role='alert'>" + SAVED_LOGIN_REFUSED + "</p></div>" +
        loginFormMarkup(key) + "</article>";
    }
    if (!local.preview_ready && local.preview_available) {
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<div class='identify is-locked'><h3>Live view is not open</h3>" +
        "<p>The camera login is saved. Restart the view to identify this camera.</p>" +
        "<button class='secondary preview-start-button' type='button'>Restart live view</button>" +
        "<p class='form-error' role='alert'></p></div></article>";
    }
    if (!local.preview_ready) {
      return "<article class='camera-card' data-key='" + key + "'>" + identity +
        "<div class='camera-layout'><div class='identify preview-placeholder'>" +
        "<svg class='camera-icon' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.5' aria-hidden='true'>" +
        "<rect x='3' y='6' width='13' height='12' rx='3'/><path d='m16 10 5-3v10l-5-3'/></svg>" +
        "<h3>Your live view will appear here</h3><p>Connect to see what this camera sees and choose the shelf to watch.</p></div>" +
        "<div class='camera-details'><h3>Open this camera’s live view</h3>" +
        "<p>Use the camera login from its app or settings.</p>" +
        loginFormMarkup(key) +
        "<details class='login-help'><summary>Where do I find this login?</summary>" +
        "<p>This is the camera’s login, which may be different from your ProcureMate account. Check its app for a local camera account, or ask the person who installed it.</p>" +
        "<p>For a non-Tapo camera, turn on ONVIF in its settings and scan again. Some cameras reject an unfamiliar video-stream address even when the login is correct; ONVIF lets Desktop ask the camera for its stream address. If ONVIF is unavailable and the correct login is refused, contact ProcureMate support for a compatibility check.</p></details>" +
        "<p class='privacy-note'>Your camera login stays on this computer.</p></div></div></article>";
    }
    var snapshot = previewUrl(local.key, session);
    var selectedRoom = preselectedRoomId(local, setup, cloud);
    var selectedArea = setupAreaChoice(local.key, cloud, setup);
    var usingSavedArea = !Object.prototype.hasOwnProperty.call(areaChoices(), local.key) &&
      Boolean(savedSetupArea(cloud, setup));
    var replacing = replacementCameraId(setup, selectedRoom);
    var options = roomOptions(rooms, selectedRoom);
    var reconnectOptions = (setup.cameras || []).filter(function (saved) {
      return saved.reconnect_allowed && saved.id !== cloud.id && saved.ip_address !== local.ip;
    }).map(function (saved) {
      return "<option value='" + escapeHtml(saved.id) + "'>" + escapeHtml(saved.label +
        ' — ' + (saved.room_name || 'No room') + ' — ' + saved.ip_address +
        (saved.status === 'paused' ? ' (paused)' : '')) + "</option>";
    }).join('');
    var reconnectControls = cloud.status === 'discovered' && !cloud.room_id && reconnectOptions
      ? "<details class='additional-camera'><summary>Is this a saved camera with a new IP?</summary>" +
        "<p>Confirm the live view is the same physical camera. Its history, room, and watched area will stay with the saved camera. Paused cameras stay paused.</p>" +
        "<label>Saved camera<select name='reconnect_camera_id'><option value=''>Choose the saved camera</option>" + reconnectOptions + "</select></label>" +
        "<button class='secondary reconnect-camera-button' type='button'>This is the same camera — reconnect</button></details>"
      : '';
    var roomSetup = "<div class='identify is-locked'><h3>Create a room before starting</h3>" +
      "<p>Add the room this camera will watch, then return here to finish setup.</p>" +
      "<a class='secondary' href='" + escapeHtml(cloudUrl.replace('/camera/connect', '/locations')) +
      "'>Manage rooms in ProcureMate</a></div>";
    return "<article class='camera-card' data-key='" + key + "' data-camera-id='" +
      escapeHtml(cloud.id) + "'>" + identity +
      "<div class='camera-layout'><div class='identify'><h3>" +
      (usingSavedArea ? 'Check your saved watched area' : 'Choose the shelf to watch') + "</h3>" +
      (usingSavedArea
        ? "<p>Confirm this is the same camera and the box still covers the stock to watch. Drag again if the camera moved.</p>"
        : "<p>Draw one box around the stock to watch, ends included.</p>") +
      "<p>Point the camera at a staff-only supply shelf, away from customers, residents and patients, and never at a medication room.</p>" +
      "<p>Keep hands and product labels clearly visible, with room around the box for items entering or leaving.</p>" +
      "<div class='area-frame' data-area-key='" + key + "'>" +
      "<img class='preview' data-preview-key='" + key + "' src='" + snapshot +
      "' alt='Live view. Drag a box around the shelf to watch.' draggable='false'>" +
      areaBoxMarkup(local.key, selectedArea) + "</div>" +
      "<p class='area-status' role='status'>" + areaStatusText(local.key, selectedArea) + "</p>" +
      "<p class='area-hint'>Need to identify the camera? Stand in view or briefly cover its lens.</p></div>" +
      "<div class='camera-details'>" +
      (options
        ? "<label>Room<select name='room_id'><option value=''>Choose a room</option>" +
          options + "</select></label>" +
          "<p class='replacement-note'" + (replacing ? '' : ' hidden') + ">The selected camera will stop watching this room when you replace it.</p>" +
          "<label class='ack'><input name='privacy' type='checkbox'" + (privacyChoices.has(local.key) ? " checked" : "") +
          " data-consent-version='" + escapeHtml(consent.version) + "'> " +
          escapeHtml(consent.detail) + " " + escapeHtml(consent.video_note) + "</label>" +
          "<button class='primary start-button' type='button'>" + startLabel(replacing) + "</button>"
        : roomSetup) +
      reconnectControls + "<p class='form-error' role='alert'></p></div></div></article>";
  }

  function setupStateKey(state, setup, session) {
    // Diagnostics change on every sample but do not change the setup card.
    return JSON.stringify([state.agent_id, state.cameras, state.scanning,
      state.scan_requested, setup, session]);
  }

  function renderState(state, setup, session) {
    sessionStorage.setItem(AGENT_KEY, state.agent_id);
    var index = cloudIndex(setup);
    var cameras = visibleCameras(state.cameras, index);
    if (focusedAreaKey) cameras = cameras.filter(function (camera) { return camera.key === focusedAreaKey; });
    var hiddenCount = (state.cameras || []).length - cameras.length;
    var searchedCamera = manualResult && manualResult.status === 'candidate_found'
      ? index.get(manualResult.camera_key) : null;
    var removedSearchMatch = searchedCamera && searchedCamera.dismissed === true
      ? searchedCamera : null;
    if (!manualHostDraft) {
      try {
        var savedHost = JSON.parse(sessionStorage.getItem(MANUAL_KEY) || 'null');
        if (savedHost && savedHost.agentId === state.agent_id) manualHostDraft = savedHost.host;
      } catch (_error) {}
    }
    lastJourney.paired = true;
    lastJourney.discovered = cameras.length;
    lastJourney.connected = cameras.filter(function (camera) {
      return Boolean(camera.connected);
    }).length;
    var hasSavedCamera = cameras.some(function (camera) {
      var cloud = index.get(camera.key);
      return camera.connected && camera.monitoring_configured && cloud && cloud.status === 'active';
    });
    var continueAction = hasSavedCamera
      ? "<div class='setup-continue completion-actions'><a class='primary' href='" +
        escapeHtml(cloudUrl.replace('/camera/connect', '/camera')) +
        "'>Continue to Cameras</a><p>Check monitoring status in Cameras.</p></div>"
      : '';
    var manualControls =
      "<div class='empty-actions'><button class='secondary scan-button' type='button'>Scan again</button></div>" +
      "<form class='manual-camera-form'><label for='manual-camera-host'>Camera IP address</label>" +
      "<input id='manual-camera-host' name='host' inputmode='decimal' autocomplete='off' placeholder='192.168.1.120' value='" + escapeHtml(manualHostDraft) + "' required>" +
      "<button class='primary' type='submit'" + (manualSearch ? ' disabled' : '') + ">Find this camera</button>" +
      (manualSearch ? "<button class='secondary cancel-search-button' type='button'>Cancel check</button>" : '') +
      "<p class='form-error' role='status'>" + escapeHtml(manualSearch ? 'Checking this camera…' : manualResultMessage(removedSearchMatch)) + "</p>" +
      (removedSearchMatch ? "<button type='button' class='secondary restore-camera-button' data-camera-id='" + escapeHtml(removedSearchMatch.id) + "'>Restore this camera</button>" : '') +
      "<details class='login-help'><summary>Using a Tapo camera?</summary><p>In Tapo, open camera Settings → Advanced Settings → Camera Account. Create or check the separate local camera login there; it is different from your Tapo cloud login. Then retry here.</p></details></form>";
    var hiddenCameras = (setup.cameras || []).filter(function (camera) { return camera.dismissed; });
    var hiddenControls = hiddenCameras.length
      ? "<details class='additional-camera'><summary>Hidden cameras (" + hiddenCameras.length + ")</summary>" +
        hiddenCameras.map(function (camera) {
          return "<p>" + escapeHtml(camera.label || 'Hidden camera') + " <button type='button' class='secondary restore-camera-button' data-camera-id='" + escapeHtml(camera.id) + "'>Restore camera</button></p>";
        }).join('') + '</details>' : '';
    var cards = cameras.map(function (camera) {
      return (manualResult && manualResult.camera_key === camera.key
        ? "<p class='ok'>Camera found at the address you entered. Check its live view below.</p>" : '') +
        cameraCard(camera, index.get(camera.key), setup, session, state.agent_id);
    }).join('');
    if (!cards && hiddenCount > 0) {
      cards = "<div class='empty'><h2>No cameras to set up</h2>" +
        "<p>The cameras found here were hidden on the Cameras page. Restore one there to set it up.</p>" +
        manualControls + "</div>";
    } else if (!cards) {
      cards = "<div class='empty'><h2>" +
        (state.scanning || state.scan_requested ? 'Looking for cameras…' : 'No cameras found yet') +
        "</h2><p>Camera Helper keeps looking automatically. Make sure the camera is plugged in and on the same Wi-Fi or network as this computer.</p>" +
        manualControls + "</div>";
    } else {
      cards += "<details class='additional-camera'" + (manualSearch || manualResult ? ' open' : '') + "><summary>Can't see another camera?</summary>" +
        "<p>Scan again. If it still does not appear, someone technical can enter its network address below.</p>" + manualControls +
        "</details>";
    }
    shell(
      "<h1>Connect your cameras</h1>" +
      "<p>Open the live view, choose a shelf, and connect it to a room.</p>" +
      (setup.reconnect_completed ? "<p role='status'>The saved camera now has its new address. Desktop will verify the saved receipt and recover monitoring with its existing settings. Check Cameras for a fresh monitoring status.</p>" : '') +
      continueAction +
      "<div class='camera-list'>" + cards + "</div>" +
      hiddenControls +
      "<p><a class='secondary' href='" + escapeHtml(cloudUrl + '?agent_id=' + encodeURIComponent(state.agent_id)) + "'>Refresh cameras and rooms</a></p>" +
      "<p class='foot'>Keep Camera Helper running after setup.</p>",
      { steps: true, currentStep: cameras.length ? 3 : 2, backStep: 1 }
    );
    if (state.scanning || state.scan_requested || root.querySelector('[data-preview-waiting]')) {
      scheduleDiscoveryRefresh(session, 1500);
    }
    startPreviewRefresh(session);
    renderedStateKey = setupStateKey(state, setup, session);
    workspaceRefreshReady = true;
  }

  function manualResultMessage(removedSearchMatch) {
    if (!manualResult) return '';
    if (removedSearchMatch) return 'This camera was removed. Restore it to continue setup.';
    if (manualResult.message) return manualResult.message;
    var messages = {
      candidate_found: 'A camera video service was found. Open its live view to identify the camera.',
      video_service_refused: 'The camera answered, but its video service refused the connection. Check local streaming in its camera app, then retry.',
      video_service_unavailable: 'The device answered, but no supported video service answered. Check local streaming in its camera app, then retry.',
      camera_unreachable: 'This address did not answer. Check the camera’s current IP, power, and network, then retry.'
    };
    return messages[manualResult.status] || 'The camera check could not finish. Try again.';
  }

  function cancelManualSearch() {
    manualSequence += 1;
    if (manualSearch) manualSearch.abort();
    manualSearch = null;
    manualResult = null;
  }

  function renderLinking(state, errorMessage) {
    lastLinkingState = state || null;
    if (state) {
      lastJourney.paired = Boolean(state.paired);
      if (Array.isArray(state.cameras)) {
        lastJourney.discovered = state.cameras.length;
        lastJourney.connected = state.cameras.filter(function (camera) {
          return Boolean(camera.connected);
        }).length;
      }
      if (state.agent_id) sessionStorage.setItem(AGENT_KEY, state.agent_id);
      if (state.bridge_token) bridgeToken = state.bridge_token;
    }
    var content;
    if (state && state.paired) {
      var agentId = state.agent_id || sessionStorage.getItem(AGENT_KEY) || '';
      var reopen = escapeHtml(
        agentId ? cloudUrl + '?agent_id=' + encodeURIComponent(agentId) : cloudUrl
      );
      content = "<h1>This computer is linked</h1>" +
        "<p>This computer is securely linked to your ProcureMate workspace. " +
        'Camera logins stay on this computer. Camera clips may be analyzed in ProcureMate’s cloud.</p>' +
        "<a class='primary' href='" + reopen + "'>Continue camera setup</a>";
    } else if (state && state.pairing_url) {
      content = "<h1>Finish sign-in in ProcureMate</h1>" +
        '<p>Open your signed-in ProcureMate workspace to link this computer to it ' +
        'automatically.</p>' +
        "<div class='linking-actions'><a class='primary' href='" +
        escapeHtml(state.pairing_url) +
        "'>Finish sign-in in ProcureMate</a>" +
        "<button type='button' class='secondary refresh-code-button'>Get a fresh setup link</button></div>" +
        "<p class='form-error' role='alert'>" + escapeHtml(errorMessage || '') + '</p>';
    } else {
      content = '<h1>Reconnect to continue</h1>' +
        '<p>Camera Helper could not confirm its account link from here. Restart setup to ' +
        'continue; nothing saved on this computer is lost.</p>' +
        "<a class='primary' href='/setup'>Restart setup</a>";
    }
    shell(content, { steps: true, currentStep: 1 });
  }

  async function showLinking(session) {
    var state = null;
    try {
      state = await request(
        '/state',
        session ? { headers: { 'X-Bridge-Session': session } } : {}
      );
    } catch (_problem) {
      state = null; // degrade to the recover view; never clear local state
    }
    renderLinking(state);
  }

  function navigate(step) {
    stopSetupCheck();
    var session = sessionStorage.getItem(SESSION_KEY);
    if (step === 1 || !session) return showLinking(session).catch(renderError);
    // Always re-fetch /state instead of trusting a stale render. Expired
    // workspace data degrades to the linking step; nothing local is cleared.
    return load(session)
      .catch(function (_problem) { return showLinking(session); })
      .catch(renderError);
  }

  async function pollPairingState(attempts) {
    // A refresh re-arms the same claim URL's expiry (or, after an expired
    // attempt, a whole new URL appears), so wait for the worker to finish the
    // cloud call — a live setup link with no refresh still in flight.
    var state = null;
    for (var attempt = 0; attempt < attempts; attempt += 1) {
      try {
        state = await request('/state', {});
        if (state.pairing_url && !state.pairing_refreshing) return state;
      } catch (_problem) {
        state = null;
      }
      await new Promise(function (resolve) { window.setTimeout(resolve, 1000); });
    }
    return state || request('/state', {});
  }

  function refreshPairingLink(button) {
    return request('/pairing/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': bridgeToken || '' },
      body: '{}'
    }).then(function () {
      return pollPairingState(8);
    }).then(function (state) {
      renderLinking(state);
    }).catch(function (problem) {
      button.disabled = false;
      renderLinking(
        lastLinkingState,
        problem.message === 'refresh_rejected'
          ? 'This computer no longer needs a setup link. Reopen camera setup to continue.'
          : problem.message
      );
    });
  }

  async function load(session, background, signal) {
    var generation = previewGeneration;
    var state;
    try {
      state = await request('/state', {
        headers: { 'X-Bridge-Session': session }, signal: signal
      });
    } catch (problem) {
      if (generation !== previewGeneration) return;
      throw problem;
    }
    if (generation !== previewGeneration) return;
    if (state.agent_id) sessionStorage.setItem(AGENT_KEY, state.agent_id);
    var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || 'null');
    if (!setup || !Array.isArray(setup.cameras) || !Array.isArray(setup.rooms)) {
      throw new Error('Workspace setup data expired. Continue in ProcureMate again.');
    }
    if (background && setupInteractionActive()) {
      scheduleDiscoveryRefresh(session, 1000);
      return;
    }
    if (background && renderedStateKey === setupStateKey(state, setup, session)) {
      if (state.scanning || state.scan_requested || root.querySelector('[data-preview-waiting]')) {
        scheduleDiscoveryRefresh(session, 1500);
      }
      return;
    }
    renderState(state, setup, session);
  }

  async function remainingUnconfiguredCameras(session, finishedKey) {
    // Best-effort count for the completion screen; never block completion on it.
    try {
      var state = await request('/state', { headers: { 'X-Bridge-Session': session } });
      if (state.agent_id) sessionStorage.setItem(AGENT_KEY, state.agent_id);
      var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || 'null') || {};
      return visibleCameras(state.cameras, cloudIndex(setup)).filter(function (camera) {
        if (camera.key === finishedKey || camera.connected) return false;
        return !otherHelperCamera(camera, setup.other_cameras);
      }).length;
    } catch (_error) {
      return 0;
    }
  }

  async function finishComplete(session, complete) {
    var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
    var cloud = cloudIndex(setup).get(complete.key);
    if (cloud && cloud.id === complete.camera_id) {
      cloud.monitoring_box = complete.monitoring_box;
      cloud.status = 'active';
      sessionStorage.setItem(DATA_KEY, JSON.stringify(setup));
    }
    clearRoomChoice(complete.key);
    clearAreaChoice(complete.key);
    privacyChoices.delete(complete.key);
    var remaining = await remainingUnconfiguredCameras(session, complete.key);
    await renderCheck(complete.key, complete.camera_id, remaining > 0);
  }

  async function compensateFailedConnect(session, complete, problem) {
    // The cloud already activated this camera; a failed local persist must not
    // leave it active-but-unwatched until liveness decays. First re-check the
    // helper's own state (the failure may have been a lost response); if the
    // commit genuinely did not land, hand the browser to the cloud pause leg.
    var agentId = sessionStorage.getItem(AGENT_KEY);
    try {
      var state = await request('/state', { headers: { 'X-Bridge-Session': session } });
      if (state.agent_id) {
        agentId = state.agent_id;
        sessionStorage.setItem(AGENT_KEY, state.agent_id);
      }
      var persisted = (state.cameras || []).some(function (camera) {
        return camera.key === complete.key && camera.connected;
      });
      if (persisted) {
        await finishComplete(session, complete);
        return;
      }
    } catch (_error) {
      // The helper could not answer; fall through with the remembered identity.
    }
    if (!agentId || !complete.camera_id) {
      renderError(problem.message);
      return;
    }
    window.location.href = cloudUrl + '?pause=' + encodeURIComponent(encode({
      agent_id: agentId,
      camera_id: complete.camera_id,
      key: complete.key
    }));
  }

  root.addEventListener('submit', function (event) {
    var manual = event.target.closest('.manual-camera-form');
    if (manual) {
      event.preventDefault();
      if (manualSearch) return;
      var manualButton = manual.querySelector('button');
      var manualError = manual.querySelector('.form-error');
      var manualHost = manual.querySelector("[name='host']").value.trim();
      manualHostDraft = manualHost;
      sessionStorage.setItem(MANUAL_KEY, JSON.stringify({
        agentId: sessionStorage.getItem(AGENT_KEY), host: manualHost
      }));
      var manualSession = sessionStorage.getItem(SESSION_KEY);
      var sequence = ++manualSequence;
      var controller = new AbortController();
      manualSearch = controller;
      manualResult = null;
      var timeout = window.setTimeout(function () { controller.abort(); }, 30000);
      manualButton.disabled = true;
      manualError.textContent = 'Checking this camera…';
      request('/scan', {
        method: 'POST',
        headers: sessionHeaders(manualSession),
        signal: controller.signal,
        body: JSON.stringify({ host: manualHost })
      }).then(function (result) {
        if (sequence !== manualSequence || result.host !== manualHost) return;
        manualResult = result;
      }).catch(function (problem) {
        if (sequence !== manualSequence) return;
        manualResult = { message: problem.name === 'AbortError'
          ? 'The camera check timed out. Check its current IP and network, then retry.'
          : problem.message === 'invalid_camera_address'
            ? 'Enter an address on this computer’s local network.' : problem.message };
      }).finally(function () {
        window.clearTimeout(timeout);
        if (sequence !== manualSequence) return;
        manualSearch = null;
        manualButton.disabled = false;
        load(manualSession).catch(function () { manualError.textContent = manualResultMessage(); });
      });
      return;
    }
    var form = event.target.closest('.login-form');
    if (!form) return;
    event.preventDefault();
    var card = form.closest('.camera-card');
    var error = form.querySelector('.form-error');
    var button = form.querySelector("button[type='submit']");
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Connecting…';
    pendingSetupActions += 1;
    error.textContent = '';
    var data = new FormData(form);
    var session = sessionStorage.getItem(SESSION_KEY);
    var credentialController = new AbortController();
    var credentialTimeout = window.setTimeout(function () {
      credentialController.abort();
    }, 45000);
    request('/credentials', {
      method: 'POST',
      headers: sessionHeaders(session),
      signal: credentialController.signal,
      body: JSON.stringify({
        key: card.dataset.key,
        username: data.get('username') || '',
        password: data.get('password') || ''
      })
    }).then(function () {
      loginUpdates.delete(card.dataset.key);
      return load(session, false, credentialController.signal);
    }).catch(function (problem) {
      if (problem.code === 'camera_view_rejected') {
        return load(session, false, credentialController.signal).catch(renderError);
      }
      error.textContent = problem && problem.name === 'AbortError'
        ? 'The camera check took too long. Try again. For Tapo, use the separate camera ' +
          'account from the Tapo app’s Camera Account setting.'
        : problem.message;
      button.disabled = false;
      button.textContent = 'See live view';
    }).finally(function () {
      window.clearTimeout(credentialTimeout);
      pendingSetupActions -= 1;
    });
  });

  root.addEventListener('input', function (event) {
    if (event.target.closest('.manual-camera-form')) {
      manualHostDraft = event.target.value;
      sessionStorage.setItem(MANUAL_KEY, JSON.stringify({agentId: sessionStorage.getItem(AGENT_KEY), host: manualHostDraft}));
      cancelManualSearch();
      var manualForm = event.target.closest('.manual-camera-form');
      manualForm.querySelector('button').disabled = false;
      manualForm.querySelector('.form-error').textContent = '';
      return;
    }
    var editedCard = event.target.closest('.camera-card');
    var editedError = editedCard && editedCard.querySelector('.form-error');
    if (editedError) editedError.textContent = '';
    var privacy = event.target.closest("input[name='privacy']");
    if (privacy) {
      var key = privacy.closest('.camera-card').dataset.key;
      if (privacy.checked) privacyChoices.add(key);
      else privacyChoices.delete(key);
      return;
    }
    var roomField = event.target.closest("select[name='room_id']");
    if (roomField) {
      var roomCard = roomField.closest('.camera-card');
      if (roomCard && roomCard.dataset.key) {
        rememberRoomChoice(roomCard.dataset.key, roomField.value);
        var heading = roomCard.querySelector('.camera-name');
        var selected = roomField.selectedOptions && roomField.selectedOptions[0];
        if (heading) heading.textContent = roomField.value && selected
          ? selected.dataset.roomName : 'Unassigned camera';
        var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
        var replacement = replacementCameraId(setup, roomField.value);
        var startButton = roomCard.querySelector('.start-button');
        var note = roomCard.querySelector('.replacement-note');
        if (startButton) startButton.textContent = startLabel(replacement);
        if (note) note.hidden = !replacement;
      }
      return;
    }
  });

  // Drawing the watch area: pointer events so the same drag works with a
  // mouse, a trackpad, or a finger on a phone held in the supply room.
  //
  // Coordinates normalize against .area-frame's rect, and that IS frame space:
  // the preview img inside it has width:100% and no height clamp (max-height is
  // reset for .area-frame .preview), so the element box always equals the
  // painted image — no letterboxing, no bars, no skew for 4:3 or square
  // cameras. If a height clamp ever returns, this math must map through the
  // image's content box instead.
  function drawnBoxFromDrag(drawing, event) {
    var rect = drawing.frame.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    var clamp = function (value) { return Math.min(1, Math.max(0, value)); };
    var startX = clamp((drawing.startX - rect.left) / rect.width);
    var startY = clamp((drawing.startY - rect.top) / rect.height);
    var endX = clamp((event.clientX - rect.left) / rect.width);
    var endY = clamp((event.clientY - rect.top) / rect.height);
    var round = function (value) { return Math.round(value * 10000) / 10000; };
    return {
      x: round(Math.min(startX, endX)),
      y: round(Math.min(startY, endY)),
      width: round(Math.abs(endX - startX)),
      height: round(Math.abs(endY - startY))
    };
  }

  function paintAreaBox(frame, box) {
    var element = frame.querySelector('.area-box');
    if (!element) {
      element = document.createElement('div');
      element.className = 'area-box';
      frame.appendChild(element);
    }
    element.style.left = (box.x * 100).toFixed(2) + '%';
    element.style.top = (box.y * 100).toFixed(2) + '%';
    element.style.width = (box.width * 100).toFixed(2) + '%';
    element.style.height = (box.height * 100).toFixed(2) + '%';
    return element;
  }

  function setAreaStatus(frame, message) {
    var card = frame.closest('.camera-card');
    var status = card && card.querySelector('.area-status');
    if (status) status.textContent = message;
  }

  root.addEventListener('pointerdown', function (event) {
    var frame = event.target.closest && event.target.closest('.area-frame');
    if (!frame || (frame.dataset && frame.dataset.areaReadonly !== undefined)) return;
    event.preventDefault();
    activeDrawing = { frame: frame, startX: event.clientX, startY: event.clientY };
    if (frame.setPointerCapture) {
      try { frame.setPointerCapture(event.pointerId); } catch (_error) { /* capture is best-effort */ }
    }
    var box = drawnBoxFromDrag(activeDrawing, event);
    if (box) paintAreaBox(frame, box);
  });

  function restorePriorAreaBox(frame, key) {
    var kept = storedAreaChoice(key);
    var element = frame.querySelector('.area-box');
    if (kept) paintAreaBox(frame, kept);
    else if (element) element.remove();
  }

  function finishAreaDrag(event) {
    if (!activeDrawing) return;
    var drawing = activeDrawing;
    activeDrawing = null;
    var box = drawnBoxFromDrag(drawing, event);
    if (!box) return;
    var key = drawing.frame.dataset.areaKey;
    var problem = drawnAreaProblem(box);
    if (problem) {
      // A slip of the finger, or a corner-to-corner whole-picture drag: never
      // store a box that "Start watching" would refuse — say why immediately
      // and keep whatever was saved before. When a good area IS still saved,
      // the status must say so, or a stray tap reads as "your area is broken"
      // while Start watching would happily proceed.
      var kept = storedAreaChoice(key);
      restorePriorAreaBox(drawing.frame, key);
      setAreaStatus(
        drawing.frame,
        kept && !drawnAreaProblem(kept) ? 'Kept your saved area. ' + problem : problem
      );
      return;
    }
    rememberAreaChoice(key, box);
    paintAreaBox(drawing.frame, box);
    setAreaStatus(drawing.frame, areaStatusText(key));
    var card = drawing.frame.closest('.camera-card');
    var error = card && card.querySelector('.form-error');
    if (error && error.textContent) error.textContent = '';
  }

  function abandonAreaDrag() {
    if (!activeDrawing) return;
    var drawing = activeDrawing;
    activeDrawing = null;
    var key = drawing.frame.dataset.areaKey;
    restorePriorAreaBox(drawing.frame, key);
    setAreaStatus(drawing.frame, areaStatusText(key));
  }

  // Move/release listeners live on window, not root: if pointer capture was
  // unavailable and the press ends outside the page, a root-only listener
  // would leave activeDrawing armed — the next stray click anywhere would
  // then commit a box nobody drew. Blur abandons the drag for the same reason.
  window.addEventListener('pointermove', function (event) {
    if (!activeDrawing) return;
    var box = drawnBoxFromDrag(activeDrawing, event);
    if (box) paintAreaBox(activeDrawing.frame, box);
  });
  window.addEventListener('pointerup', finishAreaDrag);
  window.addEventListener('pointercancel', abandonAreaDrag);
  window.addEventListener('blur', abandonAreaDrag);
  window.addEventListener('pagehide', stopOpenPreviews);
  function refreshWorkspaceIfIdle() {
    // Focus can return during a signed handoff's local commit. Only the idle
    // camera list may refresh; pending setup and its receipts must stay put.
    if (!workspaceRefreshReady) return;
    // Returning to a live view must not stop it. Keep discovery/state polling
    // independent so expired access still removes the preview normally.
    if (previewRefreshes.size > 0 || root.querySelector('[data-preview-waiting]')) return;
    // A focus refresh must not discard a pending check or its rejected-login
    // form and make the user send the same refused login again (PM-573).
    if (recoveringPreviews.size > 0 || loginUpdates.size > 0) return;
    var agentId = sessionStorage.getItem(AGENT_KEY);
    var refreshedAt = Number(sessionStorage.getItem(REFRESH_KEY) || 0);
    if (!agentId || !sessionStorage.getItem(SESSION_KEY) || setupInteractionActive() ||
        Date.now() - refreshedAt < 30000) return;
    pendingSetupActions += 1;
    stopOpenPreviews();
    // Focus precedes the click: do not accept a camera action on this old page
    // while its replacement is already loading.
    root.querySelectorAll('button').forEach(function (button) { button.disabled = true; });
    window.location.replace(cloudUrl + '?agent_id=' + encodeURIComponent(agentId));
  }
  window.addEventListener('focus', refreshWorkspaceIfIdle);
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    refreshWorkspaceIfIdle();
    if (workspaceRefreshReady && pendingSetupActions === 0 && !activePreviewSession) {
      var session = sessionStorage.getItem(SESSION_KEY);
      if (session) startPreviewRefresh(session);
    }
  });

  root.addEventListener('click', function (event) {
    var releaseView = event.target.closest('.view-only-release-button');
    if (releaseView) {
      if (releaseView.disabled) return;
      var releaseCard = releaseView.closest('.camera-card');
      var releaseSession = sessionStorage.getItem(SESSION_KEY);
      releaseView.disabled = true;
      pendingSetupActions += 1;
      request('/view-only/release', {
        method: 'POST', headers: sessionHeaders(releaseSession),
        body: JSON.stringify({key: releaseCard.dataset.key})
      }).then(function () { return load(releaseSession); }).catch(function (problem) {
        releaseCard.querySelector('.form-error').textContent = problem.message;
        releaseView.disabled = false;
      }).finally(function () { pendingSetupActions -= 1; });
      return;
    }
    var viewOnly = event.target.closest('.view-only-button');
    if (viewOnly) {
      if (viewOnly.disabled) return;
      var viewCard = viewOnly.closest('.camera-card');
      var viewSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
      var sibling = (viewSetup.other_cameras || []).find(function (camera) { return camera.id === viewOnly.dataset.cameraId; });
      if (!sibling || !sibling.view_assertion) return;
      viewOnly.disabled = true;
      pendingSetupActions += 1;
      var viewSession = sessionStorage.getItem(SESSION_KEY);
      request('/view-only', {
        method: 'POST', headers: sessionHeaders(viewSession),
        body: JSON.stringify({ key: viewCard.dataset.key, assertion: sibling.view_assertion })
      }).then(function () { return load(viewSession); }).catch(function (problem) {
        viewCard.querySelector('.form-error').textContent = problem.message;
        viewOnly.disabled = false;
      }).finally(function () { pendingSetupActions -= 1; });
      return;
    }
    var stopPreview = event.target.closest('.preview-stop-button');
    if (stopPreview) {
      stopPreview.disabled = true;
      var stopCard = stopPreview.closest('.camera-card');
      var stopSession = sessionStorage.getItem(SESSION_KEY);
      request('/preview/stop', {
        method: 'POST', headers: sessionHeaders(stopSession), body: JSON.stringify({ key: stopCard.dataset.key })
      }).then(function () { return load(stopSession); }).catch(function (problem) {
        stopCard.querySelector('.form-error').textContent = problem.message;
        stopPreview.disabled = false;
      });
      return;
    }
    var reconnectButton = event.target.closest('.reconnect-camera-button');
    if (reconnectButton) {
      var reconnectCard = reconnectButton.closest('.camera-card');
      var reconnectSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
      var savedId = reconnectCard.querySelector("[name='reconnect_camera_id']").value;
      var savedCamera = (reconnectSetup.cameras || []).find(function (camera) { return camera.id === savedId; });
      var candidateCamera = (reconnectSetup.cameras || []).find(function (camera) { return camera.id === reconnectCard.dataset.cameraId; });
      var reconnectError = reconnectCard.querySelector('.form-error');
      if (!savedCamera || !candidateCamera || !reconnectSetup.reconnect_token) {
        reconnectError.textContent = 'Choose the saved camera. If it is missing, refresh cameras and rooms first.';
        return;
      }
      reconnectButton.disabled = true;
      pendingSetupActions += 1;
      request('/reconnect/prepare', {
        method: 'POST', headers: sessionHeaders(sessionStorage.getItem(SESSION_KEY)),
        body: JSON.stringify({ key: reconnectCard.dataset.key })
      }).then(function (result) {
        window.location.href = cloudUrl + '?reconnect=' + encodeURIComponent(encode({
          request_id: crypto.randomUUID(), agent_id: sessionStorage.getItem(AGENT_KEY),
          saved_camera_id: savedId, candidate_camera_id: candidateCamera.id,
          expected_saved: savedCamera.reconnect_snapshot, expected_candidate: candidateCamera.reconnect_snapshot,
          local_connection: result.local_connection, token: reconnectSetup.reconnect_token
        }));
      }).catch(function (problem) {
        reconnectError.textContent = problem.message;
        reconnectButton.disabled = false;
        pendingSetupActions -= 1;
      });
      return;
    }
    var restoreCamera = event.target.closest('.restore-camera-button');
    if (restoreCamera) {
      var restoreSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
      var restoreAgent = sessionStorage.getItem(AGENT_KEY);
      if (!restoreSetup.restore_token) {
        window.location.href = cloudUrl + '?agent_id=' + encodeURIComponent(restoreAgent);
        return;
      }
      restoreCamera.disabled = true;
      pendingSetupActions += 1;
      window.location.href = cloudUrl + '?restore=' + encodeURIComponent(encode({
        agent_id: restoreAgent, camera_id: restoreCamera.dataset.cameraId, token: restoreSetup.restore_token
      }));
      return;
    }
    var cancelSearch = event.target.closest('.cancel-search-button');
    if (cancelSearch) {
      cancelManualSearch();
      load(sessionStorage.getItem(SESSION_KEY)).catch(renderError);
      return;
    }
    var toggle = event.target.closest('.password-toggle');
    if (toggle) {
      var password = toggle.closest('.password-field').querySelector('input');
      var show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', show ? 'Hide camera password' : 'Show camera password');
      toggle.setAttribute('aria-pressed', String(show));
      return;
    }
    // Step-checklist + Back navigation: completed steps and the Back control
    // both carry data-step-target and re-fetch /state; nothing local is cleared.
    var stepTarget = event.target.closest('[data-step-target]');
    if (stepTarget) {
      navigate(Number(stepTarget.dataset.stepTarget));
      return;
    }
    var refresh = event.target.closest('.refresh-code-button');
    if (refresh) {
      refresh.disabled = true;
      refreshPairingLink(refresh);
      return;
    }
    var checkAction = event.target.closest('[data-check-action]');
    if (checkAction && activeSetupCheck) {
      var checking = activeSetupCheck;
      var action = checkAction.dataset.checkAction;
      if (action === 'skip') renderComplete(checking.hasMore, true, checking.cameraId);
      else if (action === 'retry') renderCheck(checking.key, checking.cameraId, checking.hasMore);
      else if (action === 'redraw') {
        sessionStorage.setItem(CHECK_RETURN_KEY, JSON.stringify({key: checking.key, camera_id: checking.cameraId}));
        var checkSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
        beginAreaEdit(checking.key, cloudIndex(checkSetup).get(checking.key));
        navigate(3).then(function () {
          return restartPreview(checking.key, sessionStorage.getItem(SESSION_KEY), null);
        });
      }
      return;
    }
    var shelfCheck = event.target.closest('.shelf-check-button');
    if (shelfCheck) {
      var checkKey = shelfCheck.closest('.camera-card').dataset.key;
      remainingUnconfiguredCameras(sessionStorage.getItem(SESSION_KEY), checkKey).then(function (remaining) {
        return renderCheck(checkKey, shelfCheck.dataset.cameraId, remaining > 0);
      });
      return;
    }
    var areaSize = event.target.closest('.area-size-button');
    if (areaSize) {
      var sizeCard = areaSize.closest('.camera-card');
      var sizeKey = sizeCard.dataset.key;
      var enlarge = !enlargedAreas.has(sizeKey);
      if (enlarge) enlargedAreas.add(sizeKey);
      else enlargedAreas.delete(sizeKey);
      sizeCard.querySelector('.area-frame').classList.toggle('is-enlarged', enlarge);
      areaSize.setAttribute('aria-expanded', String(enlarge));
      areaSize.textContent = enlarge ? 'Normal size' : 'Enlarge';
      return;
    }
    var editArea = event.target.closest('.edit-area-button');
    var cancelArea = event.target.closest('.cancel-area-button');
    var saveArea = event.target.closest('.save-area-button');
    if (editArea || cancelArea || saveArea) {
      var areaButton = editArea || cancelArea || saveArea;
      if (areaButton.disabled) return;
      var areaCard = areaButton.closest('.camera-card');
      var areaKey = areaCard.dataset.key;
      if (cancelArea) {
        focusedAreaKey = null;
        cancelAreaEdit(areaKey);
        navigate(3);
      } else if (editArea) {
        var areaSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
        beginAreaEdit(areaKey, cloudIndex(areaSetup).get(areaKey));
        editArea.disabled = true;
        restartPreview(areaKey, sessionStorage.getItem(SESSION_KEY), areaCard.querySelector('.form-error'))
          .finally(function () { editArea.disabled = false; });
      } else {
        var editSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
        if (!editSetup.area_edit_token) {
          areaCard.querySelector('.form-error').textContent = 'Reopen camera setup in ProcureMate to refresh this edit session.';
          return;
        }
        var editedBox = storedAreaChoice(areaKey);
        var editedProblem = drawnAreaProblem(editedBox);
        if (editedProblem) {
          areaCard.querySelector('.form-error').textContent = editedProblem;
          return;
        }
        saveArea.disabled = true;
        pendingSetupActions += 1;
        window.location.href = cloudUrl + '?area=' + encodeURIComponent(encode({
          camera_id: areaCard.dataset.cameraId, key: areaKey, monitoring_box: editedBox, edit_token: editSetup.area_edit_token
        }));
      }
      return;
    }
    var scan = event.target.closest('.scan-button');
    var previewStart = event.target.closest('.preview-start-button');
    var start = event.target.closest('.start-button');
    var session = sessionStorage.getItem(SESSION_KEY);
    if (scan) {
      scan.disabled = true;
      request('/scan', {
        method: 'POST',
        headers: sessionHeaders(session),
        body: '{}'
      }).then(function () {
        scheduleDiscoveryRefresh(session, 1500);
      }).catch(renderError);
      return;
    }
    if (previewStart) {
      var previewCard = previewStart.closest('.camera-card');
      previewStart.disabled = true;
      restartPreview(
        previewCard.dataset.key,
        session,
        previewCard.querySelector('.form-error')
      ).finally(function () { previewStart.disabled = false; });
      return;
    }
    if (!start || start.disabled) return;
    var card = start.closest('.camera-card');
    var roomField = card.querySelector("[name='room_id']");
    var room = roomField.value;
    var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
    var replacement = replacementCameraId(setup, room);
    var privacy = card.querySelector("[name='privacy']");
    var accepted = privacy.checked;
    var error = card.querySelector('.form-error');
    var currentCamera = (setup.cameras || []).find(function (camera) { return camera.id === card.dataset.cameraId; });
    var area = setupAreaChoice(card.dataset.key, currentCamera, setup);
    var areaProblem = drawnAreaProblem(area);
    if (!room) { error.textContent = 'Choose a room.'; return; }
    if (areaProblem) { error.textContent = areaProblem; return; }
    if (!accepted) { error.textContent = 'Confirm how camera clips are used before starting.'; return; }
    start.disabled = true;
    start.textContent = 'Saving setup…';
    pendingSetupActions += 1;
    var statePromise = request('/state', { headers: { 'X-Bridge-Session': session } });
    statePromise.then(function (state) {
      var payload = {
        agent_id: state.agent_id,
        camera_id: card.dataset.cameraId,
        key: card.dataset.key,
        room_id: room,
        monitoring_box: area,
        consent_version: privacy.dataset.consentVersion
      };
      if (typeof setup.finish_token === 'string') payload.finish_token = setup.finish_token;
      if (replacement) payload.replace_camera_id = replacement;
      window.location.href = cloudUrl + '?finish=' + encodeURIComponent(encode(payload));
    }).catch(function (problem) {
      error.textContent = problem.message;
      start.disabled = false;
      start.textContent = startLabel(replacement);
      pendingSetupActions -= 1;
    });
  });

  // A preview that was healthy can lose its RTSP stream later. Image errors do
  // not bubble, so listen in the capture phase and use the authenticated saved-
  // credential endpoint to recover instead of polling a permanent 409 forever.
  root.addEventListener('error', function (event) {
    var preview = event.target.closest && event.target.closest('[data-preview-key]');
    if (!preview) return;
    recoverPreview(preview);
  }, true);

  async function openRequestedArea(session) {
    var setup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
    var cameraId = setup.edit_camera_id;
    if (!cameraId) return;
    // This is a navigation hint, never an authorization. Match it against the
    // signed-in workspace snapshot and this computer's own discovered cameras.
    delete setup.edit_camera_id;
    sessionStorage.setItem(DATA_KEY, JSON.stringify(setup));
    var state = await request('/state', {headers: sessionHeaders(session)});
    var index = cloudIndex(setup);
    var local = visibleCameras(state.cameras, index).find(function (camera) {
      var cloud = index.get(camera.key);
      return cloud && cloud.id === cameraId && !camera.view_only;
    });
    if (!local) throw new Error('This camera is not available to edit on this computer. Open Cameras on the computer that monitors it.');
    var cloud = index.get(local.key);
    if (cloud.status !== 'active' && cloud.status !== 'paused') return;
    focusedAreaKey = local.key;
    beginAreaEdit(local.key, cloud);
    if (!local.preview_ready) await restartPreview(local.key, session, null);
  }

  async function initialize() {
    var fragment = new URLSearchParams(window.location.hash.slice(1));
    var assertion = fragment.get('assertion');
    var setupValue = fragment.get('setup');
    var completeValue = fragment.get('complete');
    var pausedValue = fragment.get('paused');
    var areaSavedValue = fragment.get('area_saved');
    if (window.location.hash) history.replaceState(null, '', '/setup');
    if (setupValue) {
      var setup = decode(setupValue);
      if (setup) {
        sessionStorage.setItem(DATA_KEY, JSON.stringify(setup));
        sessionStorage.setItem(REFRESH_KEY, String(Date.now()));
      }
    }
    if (assertion) {
      var authorization = await authorizeWhenPaired(assertion);
      sessionStorage.setItem(SESSION_KEY, authorization.session);
    }
    var session = sessionStorage.getItem(SESSION_KEY);
    var autoCloudUrl = document.body.dataset.autoCloudUrl;
    if (areaSavedValue) {
      if (!session) throw new Error('Secure setup expired. Continue in ProcureMate again.');
      var areaSaved = decode(areaSavedValue);
      if (!areaSaved || drawnAreaProblem(areaSaved.monitoring_box)) throw new Error('The saved area was invalid. Reopen camera setup.');
      var savedSetup = JSON.parse(sessionStorage.getItem(DATA_KEY) || '{}');
      var savedCloud = cloudIndex(savedSetup).get(areaSaved.key);
      if (!savedCloud || savedCloud.id !== areaSaved.camera_id) throw new Error('Camera changed. Reopen camera setup.');
      savedCloud.monitoring_box = areaSaved.monitoring_box;
      sessionStorage.setItem(DATA_KEY, JSON.stringify(savedSetup));
      cancelAreaEdit(areaSaved.key);
      var checkReturn = null;
      try { checkReturn = JSON.parse(sessionStorage.getItem(CHECK_RETURN_KEY) || 'null'); } catch (_problem) {}
      if (checkReturn && checkReturn.key === areaSaved.key && checkReturn.camera_id === areaSaved.camera_id) {
        sessionStorage.removeItem(CHECK_RETURN_KEY);
        var remaining = await remainingUnconfiguredCameras(session, areaSaved.key);
        await renderCheck(areaSaved.key, areaSaved.camera_id, remaining > 0);
      } else await load(session);
      return;
    }
    if (completeValue) {
      if (!session) throw new Error('Secure setup expired. Continue in ProcureMate again.');
      var complete = decode(completeValue);
      if (!complete) throw new Error('Camera setup result was invalid.');
      try {
        await request('/connect', {
          method: 'POST',
          headers: sessionHeaders(session),
          body: JSON.stringify(complete)
        });
      } catch (problem) {
        await compensateFailedConnect(session, complete, problem);
        return;
      }
      await finishComplete(session, complete);
      return;
    }
    if (pausedValue) {
      renderPaused();
      return;
    }
    // A bare Desktop entry may follow removal in the same window. A valid
    // local session does not make its cached workspace snapshot current.
    if (autoCloudUrl && (!session || (!assertion && !setupValue))) {
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(DATA_KEY);
      window.location.replace(autoCloudUrl);
      return;
    }
    if (session) {
      await openRequestedArea(session);
      try {
        await load(session);
      } catch (problem) {
        sessionStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem(DATA_KEY);
        if (autoCloudUrl) {
          window.location.replace(autoCloudUrl);
          return;
        }
        throw problem;
      }
      return;
    }
    window.setTimeout(function () { window.location.replace('/setup'); }, 1000);
  }

  initialize().catch(renderError);
})();
""".encode()

# The standalone helper remains a supported migration surface, while Electron
# owns every user-visible window in desktop-managed mode. Reuse the exact same
# tested setup logic and change only its product label for that embedded shell.
_DESKTOP_SETUP_JS = _SETUP_JS.replace(b"Camera Helper", b"ProcureMate Desktop")


# ── Local evidence viewer (PM-475) ──────────────────────────────────────────
#
# The before/after pictures behind a camera entry are stored on this machine
# today; this page is where a person looks at them. ProcureMate's cloud
# entry links here with a signed assertion for this exact event. The page swaps
# it for an evidence-only session; it cannot authorize setup or live previews.

_EVIDENCE_JS = b"""
(function () {
  'use strict';

  var mount = document.getElementById('evidence');
  var requestId = mount ? mount.getAttribute('data-request-id') : null;

  function say(message) {
    if (mount) mount.innerHTML = '<p class="evidence-note">' + message + '</p>';
  }

  async function request(path, options) {
    var response = await fetch(path, options);
    var body = await response.json().catch(function () { return null; });
    if (!response.ok || !body || body.ok === false) {
      throw new Error('unavailable');
    }
    return body;
  }

  async function authorize(assertion) {
    var lastError = null;
    for (var attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await request('/evidence-authorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assertion: assertion, agent_request_id: requestId })
        });
      } catch (problem) {
        lastError = problem;
        await new Promise(function (resolve) { window.setTimeout(resolve, 700); });
      }
    }
    throw lastError || new Error('unavailable');
  }

  function render(session, pairs) {
    if (!pairs) {
      say('No pictures are stored for this event any more. Evidence is kept on this computer for a limited time and then removed.');
      return;
    }
    var html = '';
    for (var i = 0; i < pairs; i += 1) {
      var before = '/evidence/' + requestId + '/' + i + '/before.jpg?session=' + encodeURIComponent(session);
      var after = '/evidence/' + requestId + '/' + i + '/after.jpg?session=' + encodeURIComponent(session);
      html += '<div class="evidence-pair">' +
        '<figure><img src="' + before + '" alt="Before"><figcaption>Before</figcaption></figure>' +
        '<figure><img src="' + after + '" alt="After"><figcaption>After</figcaption></figure>' +
        '</div>';
    }
    mount.innerHTML = html;
    mount.addEventListener('click', function (event) {
      var target = event.target;
      if (target && target.tagName === 'IMG') target.classList.toggle('is-large');
    });
  }

  async function initialize() {
    if (!requestId) { say('This evidence link is incomplete.'); return; }
    var fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    var assertion = fragment.get('assertion');
    var back = document.getElementById('evidence-back');
    var returnTo = fragment.get('returnTo');
    if (back && returnTo) {
      try {
        var trusted = new URL(back.href);
        var destination = new URL(returnTo, trusted);
        if (destination.origin === trusted.origin &&
            destination.pathname === '/inventory/review' &&
            !destination.username && !destination.password) {
          back.href = destination.href;
        }
      } catch (_) { /* Keep the configured review destination. */ }
    }
    if (assertion) {
      // Do not leave the credential sitting in the address bar / history.
      window.history.replaceState(null, '', window.location.pathname);
    }
    if (!assertion) {
      say('Open this page from ProcureMate on the facility computer - the link there carries the authorization this page needs.');
      return;
    }
    var authorization;
    try {
      authorization = await authorize(assertion);
    } catch (problem) {
      say('ProcureMate could not authorize this page. Go back and use the View evidence link again.');
      return;
    }
    var session = authorization.session;
    try {
      var meta = await request('/evidence/' + requestId + '/meta?session=' + encodeURIComponent(session));
      render(session, meta.pairs | 0);
    } catch (problem) {
      say('The pictures for this event could not be read.');
    }
  }

  initialize().catch(function () { say('Something went wrong loading this evidence.'); });
})();
"""


def _evidence_page_html(request_id: str) -> str:
    """The viewer document. Served to a plain navigation (like /setup): the
    page itself is harmless chrome, and every image behind it is session-gated.
    """
    safe_id = html.escape(request_id, quote=True)
    review_url = html.escape(
        urlsplit(_configured_setup_url())
        ._replace(path="/inventory", query="tab=needs_review", fragment="")
        .geturl(),
        quote=True,
    )
    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>Camera evidence</title>"
        "<link rel='stylesheet' href='/setup/style.css'>"
        "<style>"
        ".evidence-wrap{max-width:920px;margin:0 auto;padding:24px}"
        ".evidence-pair{display:flex;gap:12px;margin:0 0 18px}"
        ".evidence-pair figure{flex:1;margin:0}"
        ".evidence-pair img{width:100%;border-radius:10px;border:1px solid #d6dae5;cursor:zoom-in}"
        ".evidence-pair img.is-large{position:fixed;inset:24px;width:auto;height:auto;"
        "max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);margin:auto;z-index:40;"
        "cursor:zoom-out;background:#fff;box-shadow:0 12px 48px rgba(0,20,63,.35)}"
        ".evidence-pair figcaption{font-size:12px;color:#5a6478;margin-top:4px;text-align:center}"
        ".evidence-note{color:#5a6478}"
        "</style></head><body><div class='evidence-wrap'>"
        f"<a id='evidence-back' class='back-button' href='{review_url}'>&larr; Back to inventory review</a>"
        "<h1>Before &amp; after</h1>"
        "<p class='evidence-note'>Selected before-and-after views from this camera event. "
        "Recognition may use additional views that are not saved here. "
        "They are stored only on this computer and are removed automatically after a few days.</p>"
        f"<div id='evidence' data-request-id='{safe_id}'><p class='evidence-note'>Loading&hellip;</p></div>"
        "</div><script src='/evidence.js'></script></body></html>"
    )


def make_handler(deps: BridgeDeps) -> type[BaseHTTPRequestHandler]:
    allowed = allowed_origins()

    class Handler(BaseHTTPRequestHandler):
        # Silence the default stderr request logging (and never log query strings,
        # which carry the preview token).
        def log_message(self, *args: Any) -> None:  # noqa: D401, ANN401
            return

        # ----- helpers -----
        def _host_ok(self) -> bool:
            hosts = self.headers.get_all("Host") or []
            if len(hosts) != 1:
                return False
            host = hosts[0]
            # urlsplit strips some control characters; reject them before parsing.
            if any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in host):
                return False
            try:
                parts = urlsplit(f"http://{host}")
                address = self.server.server_address
                return bool(
                    isinstance(address, tuple)
                    and len(address) >= 2
                    and parts.netloc == host
                    and parts.hostname in {"127.0.0.1", "localhost"}
                    and parts.port == address[1]
                    and parts.username is None
                    and parts.password is None
                    and not parts.path
                    and not parts.query
                    and not parts.fragment
                )
            except ValueError:
                return False

        def _cors(self, *, health_probe: bool = False) -> None:
            origin = self.headers.get("Origin")
            if origin is None or "\r" in origin or "\n" in origin:
                return
            if origin in allowed or (health_probe and _is_safe_health_origin(origin)):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header(
                    "Access-Control-Allow-Headers",
                    "Content-Type, X-Bridge-Token, X-Bridge-Session, X-Desktop-Token",
                )
                self.send_header("Access-Control-Allow-Private-Network", "true")

        def _is_local_setup_origin(self) -> bool:
            """Accept only this server's exact loopback browser context.

            Same-origin GET fetches omit ``Origin``. In that case, Fetch Metadata
            supplies a browser-controlled proof that the request came from this
            page rather than from a cross-site script. Direct clients without
            either signal remain denied.
            """
            origin = self.headers.get("Origin")
            if origin:
                candidate = origin
            else:
                if not (
                    self.headers.get("Sec-Fetch-Site") == "same-origin"
                    and self.headers.get("Sec-Fetch-Mode") == "cors"
                    and self.headers.get("Sec-Fetch-Dest") == "empty"
                ):
                    return False
                host = self.headers.get("Host")
                if not host:
                    return False
                candidate = f"http://{host}"
            try:
                parts = urlsplit(candidate)
                address = self.server.server_address
                if not isinstance(address, tuple) or len(address) < 2:
                    return False
                port = address[1]
                return bool(
                    parts.scheme == "http"
                    and parts.hostname in {"127.0.0.1", "localhost"}
                    and parts.port == port
                    and not parts.username
                    and not parts.password
                    and not parts.path
                    and not parts.query
                    and not parts.fragment
                )
            except ValueError:
                return False

        def _browser_origin_allowed(self) -> bool:
            return self.headers.get("Origin") in allowed or self._is_local_setup_origin()

        def _json(
            self,
            status: int,
            body: dict[str, Any],
            *,
            health_probe: bool = False,
            close_connection: bool = False,
        ) -> None:
            data = json.dumps(body).encode("utf-8")
            if close_connection:
                self.close_connection = True
            self.send_response(status)
            self._cors(health_probe=health_probe)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

        def _token_ok(self, supplied: str | None) -> bool:
            # Constant-time compare so the token can't be recovered by timing the
            # bootstrap pairing-link refresh gate.
            if not supplied:
                return False
            return secrets.compare_digest(supplied, deps.state.bridge_token)

        def _session_ok(self, supplied: str | None) -> bool:
            agent_id = deps.state.paired_agent_id()
            return agent_id is not None and deps.bridge_sessions.valid(supplied, agent_id)

        def _paired(self) -> bool:
            return deps.state.is_paired()

        def _access_ok(self, path: str) -> bool:
            if self._paired():
                return self._session_ok(self.headers.get("X-Bridge-Session"))
            return path == "/pairing/refresh" and self._token_ok(self.headers.get("X-Bridge-Token"))

        def _desktop_ok(self) -> bool:
            """Authenticate the owning desktop main process.

            The token exists only for a desktop-managed launch and is passed to
            the child process without ever being exposed through preload or the
            renderer. Browser authorization remains on its existing origin +
            workspace-session boundary.
            """
            expected = deps.desktop_token
            supplied = self.headers.get("X-Desktop-Token")
            if not expected or not supplied:
                return False
            return secrets.compare_digest(supplied, expected)

        def _validate_body_length(self) -> bool:
            try:
                content_length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._json(422, {"error": "invalid_content_length"})
                return False
            if content_length < 0:
                self._json(422, {"error": "invalid_content_length"})
                return False
            if content_length > MAX_JSON_BODY_BYTES:
                self._discard_rejected_body(content_length)
                self._json(
                    413,
                    {"error": "payload_too_large"},
                    close_connection=True,
                )
                return False
            return True

        def _discard_rejected_body(self, content_length: int) -> None:
            """Drain a modest rejected upload so Windows can deliver the error.

            Closing a TCP connection with unread request bytes can turn the close
            into a reset on Windows, racing the small JSON response. Only bodies
            near the legitimate limit are drained: an absurd advertised length
            is rejected immediately, and a total deadline prevents a trickling
            client from holding a request thread indefinitely.
            """
            if content_length > _MAX_REJECTED_BODY_DRAIN_BYTES:
                return

            remaining = content_length
            deadline = time.monotonic() + _REJECTED_BODY_DRAIN_TIMEOUT_SECONDS
            previous_timeout = self.connection.gettimeout()
            try:
                while remaining > 0:
                    timeout = deadline - time.monotonic()
                    if timeout <= 0:
                        return
                    self.connection.settimeout(timeout)
                    chunk = self.rfile.read(min(remaining, _REJECTED_BODY_DRAIN_CHUNK_BYTES))
                    if not chunk:
                        return
                    remaining -= len(chunk)
            except (OSError, TimeoutError):
                return
            finally:
                try:
                    self.connection.settimeout(previous_timeout)
                except OSError:
                    pass

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            try:
                parsed = json.loads(self.rfile.read(length) or b"{}")
            except (ValueError, TypeError):
                return {}
            return parsed if isinstance(parsed, dict) else {}

        # ----- verbs -----
        def do_OPTIONS(self) -> None:  # noqa: N802
            if not self._host_ok():
                self._json(403, {"error": "forbidden_host"}, close_connection=True)
                return
            origin = self.headers.get("Origin")
            path = urlsplit(self.path).path
            is_health_probe = path == "/health" and _is_safe_health_origin(origin)
            if origin not in allowed and not is_health_probe:
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(204)
            self._cors(health_probe=is_health_probe)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if not self._host_ok():
                self._json(403, {"error": "forbidden_host"}, close_connection=True)
                return
            path = urlsplit(self.path).path
            if path.startswith("/desktop/live-frame/"):
                self._handle_desktop_live_frame(path)
                return
            if path == "/desktop/state":
                if not self._desktop_ok():
                    self._json(403, {"error": "desktop_authorization_required"})
                    return
                snap = deps.state.snapshot()
                snap.pop("bridge_token", None)
                self._json(200, snap)
                return
            if path == "/setup-check":
                self._handle_setup_check()
                return
            if path == "/state":
                # A real fetch always sends Origin; require it to be allowlisted so
                # another site can't read the pairing link / bridge token.
                if not self._browser_origin_allowed():
                    self._json(403, {"error": "forbidden_origin"})
                    return
                snap = deps.state.snapshot()
                if snap.get("paired"):
                    if not self._session_ok(self.headers.get("X-Bridge-Session")):
                        self._json(403, {"error": "workspace_authorization_required"})
                        return
                else:
                    snap["bridge_token"] = deps.state.bridge_token
                self._json(200, snap)
                return
            if path.startswith("/snapshot/"):
                self._handle_snapshot(path)
                return
            if path == "/evidence.js":
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(_EVIDENCE_JS)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(_EVIDENCE_JS)
                return
            if path.startswith("/evidence/"):
                self._handle_evidence(path)
                return
            if path == "/health":
                origin = self.headers.get("Origin")
                if origin is not None and origin not in allowed:
                    # A ProcureMate preview on the same computer only needs to
                    # know that a helper answered. Do not disclose its version
                    # or any other fingerprintable detail cross-origin.
                    self.send_response(204)
                    self._cors(health_probe=True)
                    self.send_header("Content-Length", "0")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    return
                self._json(
                    200,
                    {"running": True, "version": deps.state.version},
                    health_probe=True,
                )
                return
            if path == "/setup":
                self._serve_setup_page()
                return
            if path == "/setup/style.css":
                self.send_response(200)
                self.send_header("Content-Type", "text/css; charset=utf-8")
                self.send_header("Content-Length", str(len(_SETUP_CSS)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(_SETUP_CSS)
                return
            if path.startswith("/setup/assets/"):
                name = path.removeprefix("/setup/assets/")
                content_type = _SETUP_ASSETS.get(name)
                if content_type is None:
                    self._json(404, {"error": "not_found"})
                    return
                asset = (_SETUP_ASSET_DIR / name).read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(asset)))
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(asset)
                return
            if path == "/setup/app.js":
                setup_script = _DESKTOP_SETUP_JS if deps.desktop_token is not None else _SETUP_JS
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(setup_script)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(setup_script)
                return
            if path == "/show":
                if deps.request_show_window is not None:
                    try:
                        deps.request_show_window()
                    except Exception as error:  # noqa: BLE001 — window restore is best-effort
                        logger.warning("show-window action failed (%s)", type(error).__name__)
                self.send_response(302)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            if path == "/":
                # Same-origin HTML status page — the fallback for browsers that
                # block the cross-origin localhost fetch (Private Network Access).
                # The user can navigate here directly and still follow the setup
                # link to finish sign-in at the web app.
                self._serve_status_page()
                return
            self._json(404, {"error": "not_found"})

        def _serve_status_page(self) -> None:
            snap = deps.state.snapshot()
            html = _status_page_html(snap).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.send_header("Cache-Control", "no-store")
            # This page may show the pairing link; never let another site frame it.
            self.send_header("X-Frame-Options", "DENY")
            self.end_headers()
            self.wfile.write(html)

        def _serve_setup_page(self) -> None:
            document = _setup_page_html(
                deps.state.snapshot(), desktop_managed=deps.desktop_token is not None
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(document)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; base-uri 'none'; form-action 'self' "
                f"{urlsplit(_configured_setup_url()).scheme}://"
                f"{urlsplit(_configured_setup_url()).netloc}; frame-ancestors 'none'; "
                "object-src 'none'; img-src 'self' blob:; style-src 'self'; "
                "script-src 'self'; connect-src 'self'",
            )
            self.end_headers()
            self.wfile.write(document)

        def _handle_evidence(self, path: str) -> None:
            """Local-only before/after evidence (PM-475).

            /evidence/<id>            -> viewer page (plain navigation, like /setup)
            /evidence/<id>/meta       -> pair count (session-gated)
            /evidence/<id>/<n>/<side>.jpg -> one image (session-gated, like snapshots)

            Paired reads require either the existing administrator setup session
            or a cloud-verified grant for this exact event. Evidence grants never
            authorize setup or live images. The store also rejects traversal ids.
            """
            store = deps.evidence_store
            segments = [part for part in path.split("/") if part][1:]
            if store is None or not segments:
                self._json(404, {"error": "not_found"})
                return
            request_id = unquote(segments[0])
            if len(segments) == 1:
                document = _evidence_page_html(request_id).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(document)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(document)
                return

            query = parse_qs(urlsplit(self.path).query)
            supplied = (query.get("session") or query.get("token") or [""])[0]
            granted = False
            agent_id = deps.state.snapshot().get("agent_id")
            if self._paired():
                setup_ok = self._session_ok(supplied)
                granted = isinstance(agent_id, str) and deps.bridge_sessions.valid(
                    supplied, agent_id, evidence_request_id=request_id
                )
                authorized = setup_ok or granted
            else:
                authorized = False
            if not authorized:
                self._json(403, {"error": "bad_token"})
                return
            if granted and isinstance(agent_id, str):
                store.adopt_for_grant(request_id, expected_scope=agent_id)

            if len(segments) == 2 and segments[1] == "meta":
                self._json(200, {"ok": True, "pairs": store.pair_count(request_id)})
                return
            if len(segments) == 3 and segments[2] in ("before.jpg", "after.jpg"):
                try:
                    index = int(segments[1])
                except ValueError:
                    self._json(404, {"error": "not_found"})
                    return
                if index < 0 or index >= EVIDENCE_MAX_PAIRS_PER_EVENT:
                    self._json(404, {"error": "not_found"})
                    return
                jpeg = store.read(request_id, index, segments[2].removesuffix(".jpg"))
                if jpeg is None:
                    self._json(404, {"error": "not_found"})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(jpeg)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(jpeg)
                return
            self._json(404, {"error": "not_found"})

        def _handle_desktop_live_frame(self, path: str) -> None:
            if not self._desktop_ok():
                self._json(403, {"error": "desktop_authorization_required"})
                return
            camera_id = path.removeprefix("/desktop/live-frame/")
            query = parse_qs(urlsplit(self.path).query)
            agent_id = (query.get("agentId") or [""])[0]
            try:
                if str(UUID(camera_id)) != camera_id or str(UUID(agent_id)) != agent_id:
                    raise ValueError("invalid identity")
            except ValueError:
                self._json(422, {"error": "invalid_camera_identity"})
                return
            unavailable = {"cameraId": camera_id, "state": "unavailable"}
            snap = deps.state.snapshot()
            if (
                not snap.get("paired")
                or snap.get("agent_id") != agent_id
                or snap.get("authentication_required")
                or deps.live_frame is None
            ):
                self._json(200, unavailable)
                return
            frame = deps.live_frame(camera_id)
            current = deps.state.snapshot()
            if (
                not current.get("paired")
                or current.get("agent_id") != agent_id
                or current.get("authentication_required")
            ):
                self._json(200, unavailable)
                return
            payload: dict[str, Any] = {"cameraId": camera_id, "state": frame.state}
            if frame.state == "live":
                if (
                    not frame.jpeg
                    or len(frame.jpeg) > 2 * 1024 * 1024
                    or frame.captured_at is None
                    or not 0 <= time.time() - frame.captured_at < 5
                ):
                    self._json(200, {"cameraId": camera_id, "state": "offline"})
                    return
                payload.update(
                    dataUrl="data:image/jpeg;base64,"
                    + base64.b64encode(frame.jpeg).decode("ascii"),
                    capturedAt=datetime.fromtimestamp(frame.captured_at, UTC).isoformat(),
                )
            self._json(200, payload)

        def _handle_snapshot(self, path: str) -> None:
            # Single-JPEG snapshot of the latest grabbed frame. The local setup page polls
            # this (a plain image/jpeg renders in every browser, unlike MJPEG
            # multipart). Token-gated via the query param (an <img> can't set
            # headers). 409 until the grabber has produced a first frame.
            # URL-decode: the web client encodeURIComponent()s the key, so a MAC's
            # colons arrive as %3A. Without unquote the lookup key wouldn't match
            # the stored "AA:BB:.." key and every snapshot would 409.
            key = unquote(path[len("/snapshot/") :])
            query = parse_qs(urlsplit(self.path).query)
            supplied = (query.get("session") or query.get("token") or [""])[0]
            authorized = self._paired() and self._session_ok(supplied)
            if not authorized:
                self._json(403, {"error": "bad_token"})
                return
            if not deps.state.view_access_allowed(key):
                deps.state.stop_grab(key)
                self._json(403, {"error": "camera_view_rejected"})
                return
            deps.state.touch_grab(key)
            frame = deps.state.fresh_preview(key)
            if frame is None:
                self._json(409, {"error": "no_frame"})
                return
            jpeg, _age = frame
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(jpeg)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(jpeg)
            except (BrokenPipeError, ConnectionResetError):
                pass  # client navigated away mid-write — normal

        def do_POST(self) -> None:  # noqa: N802
            if not self._host_ok():
                try:
                    rejected_length = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    rejected_length = 0
                if rejected_length > 0:
                    self._discard_rejected_body(rejected_length)
                self._json(403, {"error": "forbidden_host"}, close_connection=True)
                return
            path = urlsplit(self.path).path
            if not self._validate_body_length():
                return
            content_length = int(self.headers.get("Content-Length") or 0)
            if path in (
                "/desktop/shutdown",
                "/desktop/workspace-switch",
                "/desktop/suspend",
                "/desktop/resume",
            ):
                # Control calls have no payload. Drain bounded request bytes
                # before replying, including an unauthorized caller's empty
                # JSON body, so Windows does not reset the response on close.
                self._discard_rejected_body(content_length)
            if path in ("/desktop/suspend", "/desktop/resume"):
                if not self._desktop_ok():
                    self._json(403, {"ok": False, "error": "desktop_authorization_required"})
                    return
                power_callback = deps.request_system_suspended
                if power_callback is None:
                    self._json(503, {"ok": False, "error": "desktop_control_unavailable"})
                    return
                accepted = power_callback(path == "/desktop/suspend")
                self._json(200 if accepted else 409, {"ok": accepted})
                return
            if path == "/desktop/shutdown":
                if not self._desktop_ok():
                    self._json(403, {"ok": False, "error": "desktop_authorization_required"})
                    return
                callback = deps.request_desktop_shutdown
                if callback is None:
                    self._json(503, {"ok": False, "error": "desktop_control_unavailable"})
                    return
                reasons = parse_qs(urlsplit(self.path).query, keep_blank_values=True).get(
                    "reason", []
                )
                reason: StopReason = next(
                    (candidate for candidate in STOP_REASONS if reasons == [candidate]), "unknown"
                )
                try:
                    accepted = callback(reason)
                except Exception:  # noqa: BLE001 — control failure must stay local
                    accepted = False
                if not accepted:
                    self._json(409, {"ok": False, "error": "shutdown_rejected"})
                    return
                self._json(200, {"ok": True})
                return
            if path == "/desktop/workspace-switch":
                if not self._desktop_ok():
                    self._json(403, {"ok": False, "error": "desktop_authorization_required"})
                    return
                workspace_switch_callback = deps.request_desktop_workspace_switch
                if workspace_switch_callback is None:
                    self._json(
                        503,
                        {
                            "ok": False,
                            "error": "desktop_control_unavailable",
                            "reason": "internal",
                        },
                    )
                    return
                try:
                    accepted, refusal_reason = workspace_switch_callback()
                except Exception:  # noqa: BLE001 — control failure must stay local
                    accepted, refusal_reason = False, "internal"
                if not accepted:
                    safe_reason = (
                        refusal_reason
                        if refusal_reason in _WORKSPACE_SWITCH_REFUSAL_REASONS
                        else "internal"
                    )
                    self._json(
                        409,
                        {
                            "ok": False,
                            "error": "workspace_switch_rejected",
                            "reason": safe_reason,
                        },
                    )
                    return
                self._json(200, {"ok": True})
                return
            if not self._browser_origin_allowed():
                self._discard_rejected_body(content_length)
                self._json(403, {"error": "forbidden_origin"})
                return
            if path == "/authorize":
                self._handle_authorize()
                return
            if path == "/evidence-authorize":
                self._handle_evidence_authorize()
                return
            if not self._paired() and path != "/pairing/refresh":
                self._discard_rejected_body(content_length)
                self._json(409, {"ok": False, "error": "helper_not_paired"})
                return
            if not self._access_ok(path):
                self._discard_rejected_body(content_length)
                self._json(
                    403,
                    {
                        "error": (
                            "workspace_authorization_required" if self._paired() else "bad_token"
                        )
                    },
                )
                return
            if path == "/setup-check/start":
                self._handle_setup_check_start()
                return
            if path == "/credentials":
                self._handle_credentials()
                return
            if path == "/view-only/release":
                self._handle_view_release()
                return
            if path == "/view-only":
                self._handle_view_only()
                return
            if path == "/preview/start":
                self._handle_preview_start()
                return
            if path == "/preview/stop":
                self._handle_preview_stop()
                return
            if path == "/connect":
                self._handle_connect()
                return
            if path == "/reconnect/prepare":
                self._handle_reconnect_prepare()
                return
            if path == "/disconnect":
                self._handle_disconnect()
                return
            if path == "/pairing/refresh":
                self._handle_pairing_refresh()
                return
            if path == "/scan":
                self._handle_scan_request()
                return
            self._json(404, {"error": "not_found"})

        def _handle_evidence_authorize(self) -> None:
            if not self._paired():
                self._discard_rejected_body(int(self.headers.get("Content-Length") or 0))
                self._json(409, {"ok": False, "error": "helper_not_paired"})
                return
            if deps.authorize_evidence is None:
                self._json(503, {"ok": False, "error": "authorization_unavailable"})
                return
            body = self._read_json()
            assertion, request_id = body.get("assertion"), body.get("agent_request_id")
            if (
                not isinstance(assertion, str)
                or not 1 <= len(assertion) <= 4096
                or not isinstance(request_id, str)
                or re.fullmatch(r"[A-Za-z0-9_-]{1,64}", request_id) is None
            ):
                self._json(422, {"ok": False, "error": "invalid_evidence_authorization"})
                return
            try:
                agent_id = deps.state.snapshot().get("agent_id")
                if not isinstance(agent_id, str) or not agent_id:
                    raise RuntimeError("paired helper identity is unavailable")
                expires_at = min(
                    deps.authorize_evidence(assertion, request_id),
                    time.time() + EVIDENCE_SESSION_SECONDS,
                )
                current = deps.state.snapshot()
                if not current.get("paired") or current.get("agent_id") != agent_id:
                    raise RuntimeError("paired helper identity changed")
                session = deps.bridge_sessions.issue(
                    expires_at, agent_id, evidence_request_id=request_id
                )
            except Exception as error:  # noqa: BLE001 — rejected grants never expose assertions
                logger.warning("evidence authorization rejected (%s)", type(error).__name__)
                self._json(403, {"ok": False, "error": "authorization_rejected"})
                return
            self._json(200, {"ok": True, "session": session, "expires_at": expires_at})

        def _handle_authorize(self) -> None:
            if not self._paired():
                self._discard_rejected_body(int(self.headers.get("Content-Length") or 0))
                self._json(409, {"ok": False, "error": "helper_not_paired"})
                return
            if deps.authorize_browser is None:
                self._json(503, {"ok": False, "error": "authorization_unavailable"})
                return
            assertion = str(self._read_json().get("assertion") or "")
            if not assertion:
                self._json(422, {"ok": False, "error": "assertion_required"})
                return
            try:
                snap = deps.state.snapshot()
                agent_id = snap.get("agent_id")
                if not isinstance(agent_id, str) or not agent_id:
                    raise RuntimeError("paired helper identity is unavailable")
                assertion_expires_at = deps.authorize_browser(assertion)
                expires_at = max(assertion_expires_at, time.time() + SETUP_SESSION_SECONDS)
                session = deps.bridge_sessions.issue(expires_at, agent_id)
            except Exception as error:  # noqa: BLE001 — cloud rejection is an expected boundary
                logger.warning("browser bridge authorization rejected (%s)", type(error).__name__)
                self._json(403, {"ok": False, "error": "authorization_rejected"})
                return
            self._json(200, {"ok": True, "session": session, "expires_at": expires_at})

        def _handle_view_release(self) -> None:
            key = self._read_json().get("key")
            if not isinstance(key, str) or not key:
                self._json(422, {"ok": False, "error": "missing_fields"})
                return
            if deps.release_camera_view is None:
                self._json(503, {"ok": False, "error": "release_unavailable"})
                return
            reason = deps.release_camera_view(key)
            if reason is not None:
                safe_reason = reason if reason == "camera_view_busy" else "camera_view_rejected"
                self._json(409, {"ok": False, "error": safe_reason})
                return
            self._json(200, {"ok": True})

        def _handle_view_only(self) -> None:
            body = self._read_json()
            assertion, key = body.get("assertion"), body.get("key")
            if not self._paired() or deps.enable_camera_view is None:
                self._json(409, {"ok": False, "error": "camera_view_rejected"})
                return
            if (
                not isinstance(assertion, str)
                or not 32 <= len(assertion) <= 4096
                or not isinstance(key, str)
                or not key
            ):
                self._json(422, {"ok": False, "error": "camera_view_rejected"})
                return
            reason = deps.enable_camera_view(assertion, key)
            if reason is not None:
                safe_reason = (
                    reason
                    if reason in {"camera_view_busy", "camera_view_pending_evidence"}
                    else "camera_view_rejected"
                )
                self._json(409, {"ok": False, "error": safe_reason})
                return
            self._json(200, {"ok": True})

        def _handle_pairing_refresh(self) -> None:
            if deps.request_new_pairing_code is None:
                self._json(503, {"ok": False, "error": "refresh_unavailable"})
                return
            try:
                requested = deps.request_new_pairing_code()
            except Exception as error:  # noqa: BLE001 — action failures are recoverable
                logger.warning("pairing refresh action failed (%s)", type(error).__name__)
                requested = False
            if not requested:
                self._json(409, {"ok": False, "error": "refresh_rejected"})
                return
            self._json(200, {"ok": True})

        def _handle_scan_request(self) -> None:
            body = self._read_json()
            host = str(body.get("host") or "").strip()
            if host:
                if deps.request_scan_host is None:
                    self._json(503, {"ok": False, "error": "scan_unavailable"})
                    return
                if not deps.target_scan_lock.acquire(blocking=False):
                    self._json(409, {"ok": False, "error": "scan_in_progress"})
                    return
                request_id = secrets.token_hex(16)
                try:
                    result = deps.request_scan_host(host)
                    if result.status == "invalid_camera_address":
                        self._json(422, {"ok": False, "error": result.status})
                        return
                    key = ""
                    if result.camera is not None:
                        # RuntimeState may retain an older key after identity
                        # promotion. Return the exact card for this requested host.
                        matching = [
                            cam
                            for cam in deps.state.snapshot()["cameras"]
                            if cam.get("ip") == result.camera.ip
                        ]
                        if len(matching) == 1:
                            key = matching[0]["key"]
                    self._json(
                        200,
                        {
                            "ok": True,
                            "request_id": request_id,
                            "host": host,
                            "status": result.status,
                            "camera_key": key,
                        },
                    )
                except Exception as error:  # noqa: BLE001 — never expose raw socket errors
                    logger.warning("target camera search failed (%s)", type(error).__name__)
                    self._json(503, {"ok": False, "error": "scan_failed"})
                finally:
                    deps.target_scan_lock.release()
                return
            elif deps.request_scan_now is None:
                self._json(503, {"ok": False, "error": "scan_unavailable"})
                return
            try:
                requested = deps.request_scan_now is not None and deps.request_scan_now()
            except Exception as error:  # noqa: BLE001 — action failures are recoverable
                logger.warning("camera scan action failed (%s)", type(error).__name__)
                requested = False
            if not requested:
                self._json(409, {"ok": False, "error": "scan_rejected"})
                return
            self._json(202, {"ok": True})

        def _handle_credentials(self) -> None:
            body = self._read_json()
            key = str(body.get("key") or "")
            username = str(body.get("username") or "")
            password = str(body.get("password") or "")
            if not key:
                self._json(422, {"ok": False, "error": "missing_key"})
                return
            if not deps.state.view_access_allowed(key):
                self._json(409, {"ok": False, "error": "camera_view_rejected"})
                return
            result = check_camera_credentials(deps, key, username, password)
            self._json(200, result)

        def _handle_preview_start(self) -> None:
            body = self._read_json()
            key = str(body.get("key") or "")
            if not key:
                self._json(422, {"ok": False, "error": "missing_key"})
                return
            if not deps.state.view_access_allowed(key):
                self._json(409, {"ok": False, "error": "camera_view_rejected"})
                return
            if deps.state.get_camera(key) is None:
                self._json(404, {"ok": False, "error": "unknown_camera"})
                return
            reasons: list[str] = []
            credentials_valid, preview_started = _start_saved_preview(deps, key, reasons.append)
            if credentials_valid:
                _confirm_camera_login(deps, key)
            if not credentials_valid:
                failure: dict[str, Any] = {"ok": False, "error": "saved_preview_unavailable"}
                if reasons:
                    failure["reason"] = _connection_failure_reason(reasons)
                self._json(409, failure)
                return
            if not preview_started:
                self._json(503, {"ok": False, "error": "preview_capacity_reached"})
                return
            self._json(200, {"ok": True})

        def _handle_preview_stop(self) -> None:
            body = self._read_json()
            key = str(body.get("key") or "")
            if not key:
                self._json(422, {"ok": False, "error": "missing_key"})
                return
            deps.state.stop_grab(key)
            self._json(200, {"ok": True})

        def _handle_reconnect_prepare(self) -> None:
            body = self._read_json()
            key = str(body.get("key") or "")
            validated = deps.state.get_validated_connection(key)
            if validated is None or not deps.state.has_fresh_preview(key):
                self._json(409, {"ok": False, "error": "preview_required"})
                return
            camera, stream, credentials = validated
            if any(
                saved.counting_owner is not None and saved.identity_key == camera.identity_key
                for saved in deps.connected_store.all(include_view_only=True)
            ):
                self._json(409, {"ok": False, "error": "camera_view_only"})
                return
            if camera.cloud_provider:
                self._json(422, {"ok": False, "error": "local_camera_required"})
                return
            try:
                target = connection_from_preview(
                    camera, stream, camera_id="pending", monitoring_box=None
                )
                login = credentials or ("", "")
                deps.credential_store.set_camera_credentials_for(camera.identity_key, *login)
                if deps.credential_store.get_camera_credentials_for(camera.identity_key, []) != {
                    "username": login[0],
                    "password": login[1],
                }:
                    raise OSError("keychain verification failed")
            except Exception:  # noqa: BLE001 — keychain drivers have platform-specific failures
                self._json(409, {"ok": False, "error": "reconnect_login_not_saved"})
                return
            self._json(
                200,
                {
                    "ok": True,
                    "local_connection": {
                        "identity_key": target.identity_key,
                        "ip": target.ip,
                        "mac": target.mac,
                        "onvif_epr": target.onvif_epr,
                        "rtsp_port": target.rtsp_port,
                        "rtsp_scheme": target.rtsp_scheme,
                        "rtsp_path": target.rtsp_path,
                    },
                },
            )

        def _handle_connect(self) -> None:
            body = self._read_json()
            key = str(body.get("key") or "")
            camera_id = str(body.get("camera_id") or "")
            monitoring_box = body.get("monitoring_box")
            if not key or not camera_id:
                self._json(422, {"ok": False, "error": "missing_fields"})
                return
            try:
                parsed_id = UUID(camera_id)
                # Match the heartbeat's UUID validator: RFC variants, versions
                # 1-8, plus nil/max. A canonical string alone accepts invalid IDs.
                if str(parsed_id) != camera_id or (
                    parsed_id.int not in {0, (1 << 128) - 1}
                    and parsed_id.version not in range(1, 9)
                ):
                    raise ValueError("invalid camera id")
            except ValueError:
                self._json(422, {"ok": False, "error": "invalid_camera_id"})
                return
            if not isinstance(monitoring_box, dict):
                self._json(422, {"ok": False, "error": "monitoring_area_required"})
                return
            try:
                # Validate the box HERE, not via ConnectedCamera's constructor
                # below — its ValueError would be caught by the stream-fallback
                # handling and misreported as a stream problem (or re-raised).
                monitoring_box = normalized_monitoring_box(monitoring_box)
            except ValueError:
                self._json(422, {"ok": False, "error": "monitoring_area_invalid"})
                return
            if _is_whole_frame_box(monitoring_box):
                # The whole picture is not a drawn area — it is the old flow's
                # silent default, and the single largest source of false
                # detections. New connects must carry a box somebody drew;
                # ConnectedCamera stays permissive so already-deployed configs
                # keep restoring.
                self._json(422, {"ok": False, "error": "monitoring_area_full_frame"})
                return
            validated = deps.state.get_validated_connection(key)
            if validated is None:
                if deps.state.get_camera(key) is None:
                    self._json(404, {"ok": False, "error": "unknown_camera"})
                    return
                self._json(409, {"ok": False, "error": "preview_required"})
                return
            cam, stream, creds = validated
            if creds is not None:
                username, password = creds
                deps.credential_store.set_camera_credentials_for(
                    cam.identity_key, username, password
                )
            try:
                connected_camera = connection_from_preview(
                    cam, stream, camera_id=camera_id, monitoring_box=monitoring_box
                )
            except ValueError:
                self._json(409, {"ok": False, "error": "stream_target_not_persistable"})
                return
            saved_camera = deps.connected_store.get(camera_id)
            if saved_camera is not None:
                connected_camera.monitoring_access_expires_at = (
                    saved_camera.monitoring_access_expires_at
                )
            try:
                deps.connected_store.upsert(connected_camera)
            except ValueError:
                self._json(409, {"ok": False, "error": "camera_view_only"})
                return
            deps.state.mark_connected(key, monitoring_configured=monitoring_box is not None)
            # Preview is no longer needed once connected — stop the grabber to free
            # the slot + its RTSP connection (inference opens its own per cycle).
            deps.state.stop_grab(key)
            self._json(200, {"ok": True})

        def _handle_setup_check_start(self) -> None:
            body = self._read_json()
            if deps.setup_check_activity is None:
                self._json(503, {"ok": False, "error": "check_unavailable"})
                return
            camera_id = body.get("camera_id")
            connected = deps.connected_store.get(camera_id) if isinstance(camera_id, str) else None
            if connected is None:
                self._json(404, {"ok": False, "error": "unknown_camera"})
                return
            if connected.counting_owner is not None:
                self._json(409, {"ok": False, "error": "camera_view_only"})
                return
            deps.setup_checks.start(
                connected.camera_id, deps.setup_check_activity(connected.camera_id)
            )
            if deps.request_sync_now is not None:
                deps.request_sync_now()
            self._json(200, {"ok": True})

        def _handle_setup_check(self) -> None:
            if not self._browser_origin_allowed():
                self._json(403, {"error": "forbidden_origin"})
                return
            if not self._paired():
                self._json(409, {"ok": False, "error": "helper_not_paired"})
                return
            if not self._session_ok(self.headers.get("X-Bridge-Session")):
                self._json(403, {"error": "workspace_authorization_required"})
                return
            camera_id = parse_qs(urlsplit(self.path).query).get("camera_id", [""])[0]
            # A removed camera (including a workspace switch) cannot expose an old check.
            connected = deps.connected_store.get(camera_id)
            if (
                deps.setup_check_activity is None
                or connected is None
                or connected.counting_owner is not None
            ):
                self._json(404, {"ok": False, "error": "no_check"})
                return
            ready, fault = deps.state.recognition_state()
            refusal = deps.last_read_refusal(camera_id) if deps.last_read_refusal else None
            result = deps.setup_checks.status(
                camera_id,
                deps.setup_check_activity(camera_id),
                watch_state=deps.state.watch_state_for(camera_id),
                recognition_ready=ready,
                refusal=refusal,
            )
            if result is None:
                self._json(404, {"ok": False, "error": "no_check"})
                return
            self._json(
                200,
                {
                    "ok": True,
                    "verdict": result.verdict,
                    "reason": result.reason,
                    "elapsed_s": deps.setup_checks.elapsed_s(camera_id),
                    "fault": fault if result.verdict == "not_ready" else None,
                },
            )

        def _handle_disconnect(self) -> None:
            body = self._read_json()
            camera_id = str(body.get("camera_id") or "")
            if not camera_id:
                self._json(422, {"ok": False, "error": "missing_camera_id"})
                return
            connected = deps.connected_store.get(camera_id)
            if connected is None:
                self._json(200, {"ok": True})
                return
            if connected.counting_owner is not None:
                self._json(409, {"ok": False, "error": "camera_view_only"})
                return
            deps.connected_store.remove(camera_id)
            deps.state.mark_disconnected(connected)
            # Credentials intentionally remain in the keychain so compensated
            # cloud activation can be retried without asking for the password.
            self._json(200, {"ok": True})

    return Handler


class BridgeServer:
    """Owns the loopback HTTP server + its serving thread."""

    def __init__(
        self,
        deps: BridgeDeps,
        *,
        host: str = "127.0.0.1",
        port: int = DEFAULT_PORT,
        existing_bridge_probe: Callable[[str, int], bool] = _existing_bridge_running,
        preview_reaper_interval_seconds: float = PREVIEW_REAPER_INTERVAL_SECONDS,
    ) -> None:
        if preview_reaper_interval_seconds <= 0:
            raise ValueError("preview_reaper_interval_seconds must be positive")
        self._deps = deps
        self._host = host
        self._port = port
        self._existing_bridge_probe = existing_bridge_probe
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._preview_reaper_interval_seconds = preview_reaper_interval_seconds
        self._preview_reaper_stop = threading.Event()
        self._preview_reaper_thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        return self._httpd.server_address[1] if self._httpd else self._port

    def start(self) -> int | None:
        """Bind and serve, returning ``None`` only for a verified prior instance."""
        try:
            self._httpd = _ExclusiveThreadingHTTPServer(
                (self._host, self._port), make_handler(self._deps)
            )
        except OSError as error:
            if not self._existing_bridge_probe(self._host, self._port):
                raise BridgePortUnavailable(
                    f"Camera Helper could not open its local setup port {self._port}"
                ) from error
            logger.info("bridge port %d belongs to an existing Camera Helper", self._port)
            return None
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, name="bridge", daemon=True
        )
        self._thread.start()
        self._preview_reaper_stop.clear()
        self._preview_reaper_thread = threading.Thread(
            target=self._reap_idle_previews,
            name="bridge-preview-reaper",
            daemon=True,
        )
        self._preview_reaper_thread.start()
        logger.info("bridge listening on %s:%d", self._host, self.port)
        return self.port

    def stop(self) -> None:
        self._preview_reaper_stop.set()
        self._deps.state.stop_all_grabbers()
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2)
            self._thread = None
        # A request already inside its handler when shutdown began may have
        # reserved a preview after the first sweep. Fence that final race too.
        self._deps.state.stop_all_grabbers()
        if self._preview_reaper_thread is not None:
            self._preview_reaper_thread.join(timeout=2)
            self._preview_reaper_thread = None

    def _reap_idle_previews(self) -> None:
        while not self._preview_reaper_stop.wait(self._preview_reaper_interval_seconds):
            self._deps.state.expire_idle_grabbers()
