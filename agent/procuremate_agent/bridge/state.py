"""Thread-safe in-process state shared by the run loop and the localhost bridge.

The run loop is the writer for discovery + pairing; the bridge reads that state
to answer ``/state`` and writes validated streams/credentials when the user enters
a camera login. One ``RuntimeState`` instance is shared between both threads and
guarded by a single lock.

Secrets policy: a camera login is validated and held in memory until a preview
decodes, then saved to the OS keychain via ``CredentialStore``. Credentials are
never logged.
"""

from __future__ import annotations

import secrets
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from procuremate_agent.discovery.identity import (
    camera_aliases,
    camera_identity,
    strong_identities_conflict,
)
from procuremate_agent.discovery.models import DiscoveryMethod
from procuremate_agent.inference.watch_state import WATCH_STATES

_EVICT_AFTER_COMPLETE_MISSES = 3
DEFAULT_PREVIEW_LEASE_SECONDS = 30.0
DEFAULT_PREVIEW_MAX_AGE_SECONDS = 3.0


def camera_key(cam: Any) -> str:
    """Stable identity for a camera across the bridge ⇄ cloud boundary.

    Current discovery carries the canonical ``identity_key``. The helper fallback
    keeps older injected callers compatible while deriving the same canonical
    identity rather than maintaining a second MAC-or-IP rule.
    """
    identity_key = getattr(cam, "identity_key", None)
    if identity_key:
        return str(identity_key)
    try:
        return camera_identity(
            cloud_provider=getattr(cam, "cloud_provider", None),
            cloud_device_id=getattr(cam, "cloud_device_id", None),
            mac=getattr(cam, "mac", None),
            onvif_epr=getattr(cam, "onvif_epr", None),
            ip=getattr(cam, "ip", None),
        )
    except ValueError:
        return ""


@dataclass
class CameraView:
    """Non-secret per-camera view exposed in ``/state``."""

    key: str
    identity_key: str
    discovery_index: int
    discovery_total: int
    ip: str
    mac: str | None
    onvif_epr: str | None
    onvif_xaddr: str | None
    brand: str | None
    model: str | None
    needs_credentials: bool
    preview_available: bool
    preview_starting: bool
    preview_ready: bool
    connected: bool
    monitoring_configured: bool
    # Cloud cameras only: the vendor provider key (e.g. "nest"). None for LAN
    # cameras. Lets the prod UI skip the login form for pre-authenticated cams.
    cloud_provider: str | None = None
    # What the monitoring worker is actually doing with a connected camera
    # (see inference/watch_state.py). None until the run loop has published a
    # verdict, and always None for a camera that is not connected. ``connected``
    # alone is local state — a saved login plus a discovery hit — and the
    # window must not call that "Connected" (#614).
    watch_state: str | None = None
    view_only: bool = False
    view_authorized: bool = False


@dataclass
class _Cam:
    key: str
    identity_key: str
    ip: str
    mac: str | None
    onvif_epr: str | None
    onvif_xaddr: str | None
    brand: str | None
    model: str | None
    needs_credentials: bool
    open_ports: tuple[int, ...] = ()
    cloud_provider: str | None = None
    cloud_device_id: str | None = None
    method: DiscoveryMethod = DiscoveryMethod.ONVIF
    complete_misses: int = 0


class RuntimeState:
    """Shared agent state. All access is serialized by an internal lock."""

    def __init__(
        self,
        *,
        version: str = "",
        bridge_token: str | None = None,
        max_previews: int = 6,
        preview_lease_seconds: float = DEFAULT_PREVIEW_LEASE_SECONDS,
        preview_clock: Callable[[], float] = time.monotonic,
        view_clock: Callable[[], float] = time.time,
    ) -> None:
        if preview_lease_seconds <= 0:
            raise ValueError("preview_lease_seconds must be positive")
        self._lock = threading.Lock()
        self._version = version
        self._bridge_token = bridge_token or secrets.token_urlsafe(24)
        self._paired = False
        self._agent_id: str | None = None
        # The cloud claim URL (<cloud>/camera/connect?pair=<agent_id>) the
        # browser must visit to link this unpaired helper.
        self._pairing_url: str | None = None
        self._pairing_url_expired = False
        self._pairing_refreshing = False
        self._scanning = False
        self._scan_requested = False
        # Last cloud-connection problem (e.g. can't reach ProcureMate while
        # pairing). Surfaced so the UI shows "connecting…" instead of crashing.
        self._cloud_error: str | None = None
        # Set by the worker supervisor when the monitoring loop crashed or returned
        # early. Without it a crash-looping helper kept heart-beating on its own thread,
        # so every surface — this window, the /camera screen, the offline sweep — read
        # "online" while nothing was actually being watched.
        self._monitoring_fault: str | None = None
        # The localhost bridge starts before the Agent is constructed so setup is
        # immediately available.  That responsive bridge is not proof that the
        # monitoring worker exists yet, though.  Desktop migration keeps the
        # legacy helper recoverable until this explicit worker-ready boundary.
        self._monitoring_worker_ready = False
        # A decoded frame proves that capture is alive, but not that ProcureMate
        # can understand it. Readiness requires cloud recognition confirmed for
        # this link, cloud configuration, the clip transport, and the bundled
        # palm detector loaded. There are no on-device recognition models.
        # Keep this distinct from ``monitoring_fault``: a slow readiness check
        # must not trigger watchdog
        # restart loops that repeatedly kill the download. Not ready without a
        # fault means starting: the models are still being verified.
        self._recognition_ready = False
        self._recognition_fault: str | None = None
        self._authentication_required: str | None = None
        # Why the helper is asking to be linked again (a discarded cloud identity),
        # so the pairing screen after a revoke or workspace switch does not read
        # like a first install. Cleared the moment a link succeeds.
        self._relink_note: dict[str, Any] | None = None
        self._storage_warning: str | None = None
        # Persistent snapshot fields reserved for the offline-loss telemetry seam.
        # Task 7 supplies their values from the durable local buffer.
        self._dropped_results_total = 0
        self._dropped_results_since_report = 0
        self._cams: dict[str, _Cam] = {}
        # key -> validated StreamConfig (holds the credentialed RTSP URL — in-memory only)
        self._streams: dict[str, Any] = {}
        # key -> (username, password) entered by the user — in-memory only
        self._creds: dict[str, tuple[str, str]] = {}
        self._connected: set[str] = set()
        self._view_only: set[str] = set()
        self._view_authorizations: dict[str, float] = {}
        self._view_clock = view_clock
        self._monitoring_configured: set[str] = set()
        # key -> cloud camera id for every connected camera the runtime matched,
        # so a verdict published by camera id can reach the right row.
        self._camera_ids: dict[str, str] = {}
        # cloud camera id -> watch state, published whole by the run loop.
        self._watch_states: dict[str, str] = {}
        self._diagnostics_provider: Callable[[], dict[str, object]] | None = None
        # Live preview: a background grabber per camera stores the latest JPEG here;
        # /snapshot returns it instantly. Bound the number of concurrent grabbers
        # (each holds one RTSP connection) so many cameras can't pile up captures.
        self._max_previews = max_previews
        self._preview_lease_seconds = preview_lease_seconds
        self._preview_clock = preview_clock
        self._frames: dict[str, bytes] = {}
        self._frame_at: dict[str, float] = {}
        self._next_grab_token = 0
        self._grab_tokens: dict[str, int] = {}
        self._grab_token_keys: dict[int, str] = {}
        self._grab_last_seen: dict[int, float] = {}
        self._grabbers: dict[str, Any] = {}  # key -> FrameGrabber, so it can be stopped
        self._retiring_grabbers: dict[int, str] = {}

    # ----- identity / lifecycle (run-loop writes) -----
    @property
    def bridge_token(self) -> str:
        return self._bridge_token

    @property
    def version(self) -> str:
        return self._version

    def is_paired(self) -> bool:
        """Read pairing alone without collecting runtime diagnostics."""
        with self._lock:
            return self._paired

    def authentication_required(self) -> bool:
        """Read the auth gate without collecting camera diagnostics during shutdown."""
        with self._lock:
            return self._authentication_required is not None

    def set_pairing_url(self, url: str) -> None:
        with self._lock:
            self._pairing_url = url
            self._pairing_url_expired = False

    def mark_pairing_url_expired(self) -> None:
        """Clear the expired setup link, expose recovery, and finish the refresh indicator."""
        with self._lock:
            self._pairing_url = None
            self._pairing_url_expired = True
            self._pairing_refreshing = False

    def set_pairing_refreshing(self, refreshing: bool) -> None:
        with self._lock:
            self._pairing_refreshing = refreshing

    def mark_paired(self, agent_id: str) -> None:
        if not agent_id:
            raise ValueError("agent_id must not be empty")
        with self._lock:
            if self._agent_id != agent_id:
                self._view_authorizations.clear()
            self._paired = True
            self._agent_id = agent_id
            self._pairing_url = None
            self._pairing_url_expired = False
            self._pairing_refreshing = False
            self._authentication_required = None
            self._relink_note = None

    def set_relink_note(self, note: dict[str, Any] | None) -> None:
        """Record (or clear) why a fresh link is being asked for."""
        with self._lock:
            self._relink_note = dict(note) if note is not None else None

    def mark_relinking(self) -> None:
        """Expose a fresh pairing state without discarding camera configuration."""
        with self._lock:
            self._view_authorizations.clear()
            self._paired = False
            self._agent_id = None
            self._pairing_url = None
            self._pairing_url_expired = False
            self._pairing_refreshing = False

    def set_scanning(self, scanning: bool) -> None:
        with self._lock:
            self._scanning = scanning
            if scanning:
                self._scan_requested = False

    def set_scan_requested(self, requested: bool) -> None:
        """Expose a queued discovery cycle before the worker starts scanning."""
        with self._lock:
            self._scan_requested = requested

    def set_cloud_error(self, message: str | None) -> None:
        with self._lock:
            self._cloud_error = message

    def clear_cloud_error_if(self, expected: str) -> bool:
        """Clear the cloud error only if it is still the exact message the caller set.

        The heartbeat loop and the pairing loop both publish here; a recovery on
        one path must not erase a different, newer message from the other.
        """
        with self._lock:
            if self._cloud_error != expected:
                return False
            self._cloud_error = None
            return True

    def set_monitoring_fault(self, message: str | None) -> None:
        """Record (or clear) the monitoring loop having stopped doing its job."""
        with self._lock:
            self._monitoring_fault = message

    def set_monitoring_worker_ready(self, ready: bool) -> None:
        """Publish whether the supervised monitoring worker is actually running."""
        with self._lock:
            self._monitoring_worker_ready = ready

    def set_recognition_state(self, *, ready: bool, fault: str | None) -> None:
        """Publish whether cloud recognition and local capture are ready.

        ``ready`` is a proof boundary, not a progress hint: it may be true only
        when cloud recognition is confirmed for the current link, the clip
        transport exists and the bundled palm detector has loaded.
        Not ready without a fault means still starting, which Desktop shows as
        starting rather than as a problem. A fault is always a user-safe
        explanation of what is actually wrong.
        """
        if ready and fault is not None:
            raise ValueError("ready recognition cannot carry a fault")
        if fault is not None and not fault.strip():
            raise ValueError("a recognition fault must explain itself")
        with self._lock:
            self._recognition_ready = ready
            self._recognition_fault = fault

    def clear_monitoring_fault_if(self, expected: str) -> bool:
        """Clear the fault only if it is still the exact message the caller set.

        A recovery path must not erase a different, newer fault that arrived
        while it was waiting.
        """
        with self._lock:
            if self._monitoring_fault != expected:
                return False
            self._monitoring_fault = None
            return True

    def set_authentication_required(self, message: str | None) -> None:
        with self._lock:
            self._authentication_required = message

    def set_storage_warning(self, message: str | None) -> None:
        with self._lock:
            self._storage_warning = message

    def set_drop_warning(self, *, total: int, since_report: int) -> None:
        """Publish durable buffer-loss counts without exposing dropped payloads."""
        if total < 0 or since_report < 0:
            raise ValueError("drop warning counts must be non-negative")
        with self._lock:
            self._dropped_results_total = total
            self._dropped_results_since_report = since_report

    # ----- discovery (run-loop writes) -----
    def set_discovered(self, cameras: list[Any]) -> None:
        """Merge one discovery observation with a three-complete-miss grace.

        ``CombinedDiscoveryResult`` is list-compatible and adds exact subnet
        coverage. Plain lists remain supported and represent a complete legacy
        observation.
        """
        completed_methods = getattr(cameras, "completed_methods", None)
        subnet_scanned_hosts = getattr(cameras, "subnet_scanned_hosts", None)
        with self._lock:
            existing = self._cams
            fresh: dict[str, _Cam] = {}
            observed_existing: set[str] = set()
            stopped: list[Any] = []
            occupied_keys = (
                set(existing)
                | set(self._streams)
                | set(self._creds)
                | self._connected
                | set(self._frames)
                | set(self._grab_tokens)
                | set(self._grabbers)
            )
            for key, identity_key, cam, previous_key in self._observation_keys(
                cameras,
                existing,
                occupied_keys=occupied_keys,
            ):
                if previous_key is not None:
                    observed_existing.add(previous_key)
                    self._migrate_runtime_key(previous_key, key)
                prev = existing.get(previous_key) if previous_key is not None else None
                ip = str(getattr(cam, "ip", "") or "")
                onvif_xaddr = getattr(cam, "onvif_xaddr", None) or (
                    prev.onvif_xaddr if prev is not None and prev.ip == ip else None
                )
                address_changed = prev is not None and (
                    prev.ip != ip or prev.onvif_xaddr != onvif_xaddr
                )
                if address_changed:
                    self._streams.pop(key, None)
                    self._frames.pop(key, None)
                    self._frame_at.pop(key, None)
                    grabber = self._detach_grabber_locked(key)
                    if grabber is not None:
                        stopped.append(grabber)
                method_value = getattr(cam, "method", None)
                if not isinstance(method_value, str):
                    method = prev.method if prev is not None else DiscoveryMethod.ONVIF
                else:
                    try:
                        method = DiscoveryMethod(method_value)
                    except ValueError:
                        method = prev.method if prev is not None else DiscoveryMethod.ONVIF
                stream = self._streams.get(key)
                fresh[key] = _Cam(
                    key=key,
                    identity_key=identity_key,
                    ip=ip,
                    mac=getattr(cam, "mac", None) or (prev.mac if prev else None),
                    onvif_epr=getattr(cam, "onvif_epr", None) or (prev.onvif_epr if prev else None),
                    onvif_xaddr=onvif_xaddr,
                    # What a camera login read (GetDeviceInformation) outranks what
                    # discovery advertises, so a rescan's scope text never overwrites
                    # it; otherwise keep whatever an earlier scan or login learned.
                    brand=getattr(stream, "manufacturer", None)
                    or getattr(cam, "manufacturer", None)
                    or (prev.brand if prev else None),
                    model=getattr(stream, "model", None)
                    or getattr(cam, "model", None)
                    or (prev.model if prev else None),
                    needs_credentials=(
                        False
                        if key in self._creds
                        else bool(getattr(cam, "requires_credentials", True))
                    ),
                    open_ports=tuple(
                        port
                        for port in getattr(cam, "open_ports", ())
                        if isinstance(port, int)
                        and not isinstance(port, bool)
                        and 1 <= port <= 65535
                    )
                    or (prev.open_ports if prev is not None else ()),
                    cloud_provider=getattr(cam, "cloud_provider", None),
                    cloud_device_id=getattr(cam, "cloud_device_id", None),
                    method=method,
                    complete_misses=0,
                )

            for key, prev in existing.items():
                if key in observed_existing:
                    continue
                complete = self._is_complete_miss(
                    prev,
                    completed_methods=completed_methods,
                    subnet_scanned_hosts=subnet_scanned_hosts,
                )
                misses = prev.complete_misses + 1 if complete else prev.complete_misses
                if misses < _EVICT_AFTER_COMPLETE_MISSES:
                    prev.complete_misses = misses
                    fresh[key] = prev
                    continue
                self._streams.pop(key, None)
                self._creds.pop(key, None)
                self._connected.discard(key)
                self._view_only.discard(key)
                self._view_authorizations.pop(key, None)
                self._monitoring_configured.discard(key)
                self._camera_ids.pop(key, None)
                self._frames.pop(key, None)
                self._frame_at.pop(key, None)
                grabber = self._detach_grabber_locked(key)
                if grabber is not None:
                    stopped.append(grabber)

            self._cams = fresh
        # Stop outside the lock (.stop() just sets an Event).
        for grabber in stopped:
            grabber.stop()

    @classmethod
    def _observation_keys(
        cls,
        cameras: list[Any],
        existing: dict[str, _Cam],
        *,
        occupied_keys: set[str] | None = None,
    ) -> list[tuple[str, str, Any, str | None]]:
        """Assign stable, collision-safe bridge keys to one observation set."""
        records = [
            (index, camera_key(camera), camera)
            for index, camera in enumerate(cameras)
            if camera_key(camera)
        ]
        assigned: dict[int, str] = {}
        matched_by_index: dict[int, _Cam] = {}
        observed_aliases: dict[str, list[int]] = {}
        existing_aliases: dict[str, list[_Cam]] = {}
        for index, _, camera in records:
            for alias in cls._camera_aliases(camera):
                observed_aliases.setdefault(alias, []).append(index)
        for prior in existing.values():
            for alias in cls._camera_aliases(prior):
                existing_aliases.setdefault(alias, []).append(prior)

        proposed: dict[int, _Cam] = {}
        for index, _, camera in records:
            matched = cls._match_existing_camera(
                camera,
                observed_aliases=observed_aliases,
                existing_aliases=existing_aliases,
            )
            if matched is not None:
                proposed[index] = matched
        proposal_counts: dict[str, int] = {}
        for matched in proposed.values():
            proposal_counts[matched.key] = proposal_counts.get(matched.key, 0) + 1
        matched_by_index = {
            index: matched
            for index, matched in proposed.items()
            if proposal_counts[matched.key] == 1
        }
        effective_identities = {
            index: (
                matched_by_index[index].identity_key
                if index in matched_by_index
                and cls._identity_precedence(matched_by_index[index].identity_key)
                < cls._identity_precedence(identity_key)
                else identity_key
            )
            for index, identity_key, _ in records
        }

        reserved_keys = set(existing) if occupied_keys is None else set(occupied_keys)
        used_keys: set[str] = set()
        by_identity: dict[str, list[tuple[int, Any]]] = {}
        for index, _, camera in records:
            by_identity.setdefault(effective_identities[index], []).append((index, camera))

        for identity_key in sorted(by_identity):
            pending = by_identity[identity_key]

            def assignment_order(
                item: tuple[int, Any],
                canonical_identity: str = identity_key,
            ) -> tuple[int, tuple[str, str, str, str, str]]:
                matched = matched_by_index.get(item[0])
                owns_canonical_key = matched is not None and matched.key == canonical_identity
                return (
                    0 if owns_canonical_key else 1,
                    cls._collision_sort_key(item[1]),
                )

            for index, camera in sorted(
                pending,
                key=assignment_order,
            ):
                matched_prior: _Cam | None = matched_by_index.get(index)
                key_candidates = [identity_key]
                if matched_prior is not None:
                    key_candidates.append(matched_prior.key)
                key_candidates.extend(cls._alternate_keys(camera, identity_key))
                key = next(
                    (
                        candidate
                        for candidate in key_candidates
                        if candidate not in used_keys
                        and (
                            candidate not in reserved_keys
                            or (matched_prior is not None and candidate == matched_prior.key)
                        )
                    ),
                    None,
                )
                if key is None:
                    # Only malformed duplicate observations can exhaust every
                    # identity alias; keep their ordering deterministic.
                    key = f"{identity_key}#{index + 1}"
                assigned[index] = key
                used_keys.add(key)

        return [
            (
                assigned[index],
                effective_identities[index],
                camera,
                matched_by_index[index].key if index in matched_by_index else None,
            )
            for index, identity_key, camera in records
        ]

    @classmethod
    def _match_existing_camera(
        cls,
        camera: Any,
        *,
        observed_aliases: dict[str, list[int]],
        existing_aliases: dict[str, list[_Cam]],
    ) -> _Cam | None:
        """Match one prior camera only through aliases unique on both sides."""
        aliases = cls._camera_aliases(camera)
        strong_aliases = [alias for alias in aliases if not alias.startswith("ip:")]
        strong_matches: dict[str, _Cam] = {}
        saw_existing_strong_alias = False
        for alias in strong_aliases:
            candidates = existing_aliases.get(alias, [])
            if candidates:
                saw_existing_strong_alias = True
            if len(observed_aliases.get(alias, [])) != 1 or len(candidates) != 1:
                continue
            candidate = candidates[0]
            if cls._strong_identities_conflict(camera, candidate):
                return None
            strong_matches[candidate.key] = candidate

        if len(strong_matches) == 1:
            return next(iter(strong_matches.values()))
        if len(strong_matches) > 1 or saw_existing_strong_alias:
            return None

        ip_aliases = [alias for alias in aliases if alias.startswith("ip:")]
        if len(ip_aliases) != 1:
            return None
        ip_alias = ip_aliases[0]
        candidates = existing_aliases.get(ip_alias, [])
        if len(observed_aliases.get(ip_alias, [])) != 1 or len(candidates) != 1:
            return None
        candidate = candidates[0]
        if cls._strong_identities_conflict(camera, candidate):
            return None
        return candidate

    @staticmethod
    def _camera_aliases(camera: Any) -> list[str]:
        return camera_aliases(
            cloud_provider=getattr(camera, "cloud_provider", None),
            cloud_device_id=getattr(camera, "cloud_device_id", None),
            mac=getattr(camera, "mac", None),
            onvif_epr=getattr(camera, "onvif_epr", None),
            ip=getattr(camera, "ip", None),
        )

    @classmethod
    def _strong_identities_conflict(cls, left: Any, right: Any) -> bool:
        left_aliases = cls._camera_aliases(left)
        right_aliases = cls._camera_aliases(right)
        for prefix in ("cloud:", "mac:", "onvif:"):
            left_identity = {alias for alias in left_aliases if alias.startswith(prefix)}
            right_identity = {alias for alias in right_aliases if alias.startswith(prefix)}
            if left_identity and right_identity and left_identity.isdisjoint(right_identity):
                return True
        return False

    @staticmethod
    def _identity_precedence(identity_key: str) -> int:
        for precedence, prefix in enumerate(("cloud:", "mac:", "onvif:", "ip:")):
            if identity_key.startswith(prefix):
                return precedence
        return 4

    def _migrate_runtime_key(self, previous_key: str, key: str) -> None:
        """Move every key-indexed runtime value when identity precedence improves."""
        for retiring_token, retiring_key in self._retiring_grabbers.items():
            if retiring_key == previous_key:
                self._retiring_grabbers[retiring_token] = key
        if previous_key == key:
            return
        if previous_key in self._streams:
            self._streams[key] = self._streams.pop(previous_key)
        if previous_key in self._creds:
            self._creds[key] = self._creds.pop(previous_key)
        if previous_key in self._frames:
            self._frames[key] = self._frames.pop(previous_key)
            self._frame_at[key] = self._frame_at.pop(previous_key, 0)
        token = self._grab_tokens.pop(previous_key, None)
        if token is not None:
            self._grab_tokens[key] = token
            self._grab_token_keys[token] = key
        if previous_key in self._grabbers:
            self._grabbers[key] = self._grabbers.pop(previous_key)
        if previous_key in self._connected:
            self._connected.remove(previous_key)
            self._connected.add(key)
        if previous_key in self._view_only:
            self._view_only.remove(previous_key)
            self._view_only.add(key)
        if previous_key in self._view_authorizations:
            self._view_authorizations[key] = self._view_authorizations.pop(previous_key)
        if previous_key in self._monitoring_configured:
            self._monitoring_configured.remove(previous_key)
            self._monitoring_configured.add(key)
        if previous_key in self._camera_ids:
            self._camera_ids[key] = self._camera_ids.pop(previous_key)

    @staticmethod
    def _alternate_keys(camera: Any, identity_key: str) -> list[str]:
        aliases = camera_aliases(
            cloud_provider=getattr(camera, "cloud_provider", None),
            cloud_device_id=getattr(camera, "cloud_device_id", None),
            mac=getattr(camera, "mac", None),
            onvif_epr=getattr(camera, "onvif_epr", None),
            ip=getattr(camera, "ip", None),
        )
        epr_aliases = [alias for alias in aliases if alias.startswith("onvif:")]
        others = [alias for alias in aliases if not alias.startswith("onvif:")]
        return [alias for alias in [*epr_aliases, *others] if alias != identity_key]

    @staticmethod
    def _collision_sort_key(camera: Any) -> tuple[str, str, str, str, str]:
        return (
            str(getattr(camera, "onvif_epr", None) or "\uffff"),
            str(getattr(camera, "cloud_provider", None) or "\uffff"),
            str(getattr(camera, "cloud_device_id", None) or "\uffff"),
            str(getattr(camera, "mac", None) or "\uffff"),
            str(getattr(camera, "ip", None) or "\uffff"),
        )

    @staticmethod
    def _is_complete_miss(
        camera: _Cam,
        *,
        completed_methods: Any,
        subnet_scanned_hosts: frozenset[str] | None,
    ) -> bool:
        if completed_methods is None:
            return True
        if camera.method not in completed_methods:
            return False
        if camera.method is not DiscoveryMethod.SUBNET:
            return True
        return subnet_scanned_hosts is None or camera.ip in subnet_scanned_hosts

    def get_camera(self, key: str) -> _Cam | None:
        with self._lock:
            return self._cams.get(key)

    def camera_hardware(self, key: str) -> tuple[str | None, str | None]:
        """Brand and model for one camera as this helper knows them, a login's reading first."""
        with self._lock:
            cam = self._cams.get(key)
            return (cam.brand, cam.model) if cam is not None else (None, None)

    # ----- credentials / stream (bridge writes) -----
    def set_stream(self, key: str, stream: Any, username: str, password: str) -> None:
        """Cache a validated stream + the raw creds for ``key`` (in memory only).
        Also enriches brand/model from the resolved stream when available."""
        with self._lock:
            self._streams[key] = stream
            self._creds[key] = (username, password)
            cam = self._cams.get(key)
            if cam is not None:
                cam.brand = getattr(stream, "manufacturer", None) or cam.brand
                cam.model = getattr(stream, "model", None) or cam.model
                cam.needs_credentials = False

    def get_credentials(self, key: str) -> tuple[str, str] | None:
        with self._lock:
            return self._creds.get(key)

    def get_validated_connection(self, key: str) -> tuple[_Cam, Any, tuple[str, str] | None] | None:
        """Return one camera's validated preview state, or ``None``.

        The stream is the proof that credential validation read a frame for this
        exact key. Route handlers use this seam instead of reaching into the
        runtime's private maps.
        """
        with self._lock:
            camera = self._cams.get(key)
            stream = self._streams.get(key)
            if camera is None or stream is None:
                return None
            return camera, stream, self._creds.get(key)

    def mark_connected(self, key: str, *, monitoring_configured: bool = False) -> None:
        with self._lock:
            if key in self._view_only:
                return
            self._connected.add(key)
            if monitoring_configured:
                self._monitoring_configured.add(key)

    def mark_disconnected(self, camera: Any) -> None:
        """Clear UI monitoring state for every unambiguous alias of ``camera``."""
        aliases = set(self._camera_aliases(camera))
        identity_key = getattr(camera, "identity_key", "")
        if identity_key:
            aliases.add(str(identity_key))
        camera_id = getattr(camera, "camera_id", None)
        with self._lock:
            if isinstance(camera_id, str):
                self._watch_states.pop(camera_id, None)
            for key, discovered in self._cams.items():
                discovered_aliases = set(self._camera_aliases(discovered))
                discovered_aliases.update((key, discovered.identity_key))
                if aliases & discovered_aliases:
                    self._connected.discard(key)
                    self._monitoring_configured.discard(key)
                    self._camera_ids.pop(key, None)

    def restore_connected(self, cameras: list[Any]) -> None:
        """Restore persisted monitoring flags after current discovery.

        Matching uses the existing canonical identity/alias vocabulary. A
        persisted row is restored only when its aliases identify exactly one
        current camera; ambiguous observations intentionally restore neither.
        """
        with self._lock:
            restored: set[str] = set()
            view_only: set[str] = set()
            configured: set[str] = set()
            camera_ids: dict[str, str] = {}
            for connected in cameras:
                connected_aliases = set(self._camera_aliases(connected))
                identity_key = getattr(connected, "identity_key", "")
                if identity_key:
                    connected_aliases.add(str(identity_key))
                    if not str(identity_key).startswith("ip:"):
                        connected_aliases = {
                            alias for alias in connected_aliases if not alias.startswith("ip:")
                        }
                matches: list[str] = []
                for key, discovered in self._cams.items():
                    discovered_aliases = set(self._camera_aliases(discovered))
                    discovered_aliases.update((key, discovered.identity_key))
                    if connected_aliases & discovered_aliases and not strong_identities_conflict(
                        list(connected_aliases), list(discovered_aliases)
                    ):
                        matches.append(key)
                if len(matches) == 1:
                    if getattr(connected, "counting_owner", None) is not None:
                        view_only.add(matches[0])
                        continue
                    restored.add(matches[0])
                    if getattr(connected, "monitoring_box", None) is not None:
                        configured.add(matches[0])
                    camera_id = getattr(connected, "camera_id", None)
                    if isinstance(camera_id, str) and camera_id:
                        camera_ids[matches[0]] = camera_id
            self._view_only = view_only
            self._connected = restored - view_only
            self._monitoring_configured = configured - view_only
            self._camera_ids = {
                key: value for key, value in camera_ids.items() if key not in view_only
            }

    def watch_state_for(self, camera_id: str) -> str | None:
        with self._lock:
            return self._watch_states.get(camera_id)

    def recognition_state(self) -> tuple[bool, str | None]:
        with self._lock:
            return self._recognition_ready, self._recognition_fault

    def paired_agent_id(self) -> str | None:
        with self._lock:
            return self._agent_id if self._paired else None

    def set_watch_states(self, states: Mapping[str, str]) -> None:
        """Publish what each connected camera is actually doing, by cloud camera id.

        The run loop derives these from the monitoring worker's own signals
        (``inference/watch_state.py``) and publishes the whole picture at once;
        a camera absent from ``states`` has no verdict. Only the known
        vocabulary is accepted, because the window renders these words.
        """
        for camera_id, state in states.items():
            if state not in WATCH_STATES:
                raise ValueError(f"unknown watch state {state!r} for camera {camera_id}")
        with self._lock:
            self._watch_states = dict(states)

    def authorize_view(self, key: str, expires_at: float) -> None:
        """A preview grant expires independently of the permanent no-count restriction."""
        with self._lock:
            if key not in self._view_only or expires_at <= self._view_clock():
                raise ValueError("camera view authorization is unavailable")
            self._view_authorizations[key] = expires_at

    def revoke_view(self, key: str) -> None:
        with self._lock:
            self._view_authorizations.pop(key, None)

    def view_access_allowed(self, key: str) -> bool:
        with self._lock:
            return self._view_access_allowed_locked(key)

    def _view_access_allowed_locked(self, key: str) -> bool:
        return (
            key not in self._view_only or self._view_authorizations.get(key, 0) > self._view_clock()
        )

    def _watch_state_locked(self, key: str) -> str | None:
        if key not in self._connected:
            return None
        camera_id = self._camera_ids.get(key)
        return self._watch_states.get(camera_id) if camera_id is not None else None

    # ----- live preview frames (bridge) -----
    def reserve_grabber(self, key: str) -> int | None:
        """Reserve one preview generation and return its opaque token.

        Frames and registration use the token rather than a captured camera key.
        If discovery promotes an IP identity to MAC/ONVIF while a grabber starts
        or emits a frame, the token follows the camera atomically under this
        state's lock.
        """
        with self._lock:
            if not self._view_access_allowed_locked(key):
                return None
            if (
                key in self._grab_tokens
                or key in self._retiring_grabbers.values()
                or len(self._grab_tokens) + len(self._retiring_grabbers) >= self._max_previews
            ):
                return None
            self._next_grab_token += 1
            token = self._next_grab_token
            self._grab_tokens[key] = token
            self._grab_token_keys[token] = key
            self._grab_last_seen[token] = self._preview_clock()
            return token

    def register_grabber(self, token: int, grabber: Any) -> bool:
        """Attach a constructed grabber to its still-active preview generation."""
        with self._lock:
            key = self._grab_token_keys.get(token)
            if key is None or self._grab_tokens.get(key) != token:
                return False
            self._grabbers[key] = grabber
            return True

    def preview_grabber_active(self, key: str) -> bool:
        """Return whether ``key`` owns a current preview generation."""
        with self._lock:
            return key in self._grab_tokens

    def touch_grab(self, key: str) -> bool:
        """Renew an active preview lease after an authenticated browser poll."""
        with self._lock:
            token = self._grab_tokens.get(key)
            if token is None:
                return False
            self._grab_last_seen[token] = self._preview_clock()
            return True

    def expire_idle_grabbers(self) -> int:
        """Stop previews whose setup page has stopped polling.

        Detach every expired generation under the state lock, then signal its
        grabber outside the lock. A reserved-but-not-yet-registered generation
        is still released; its later registration will fail closed.
        """
        now = self._preview_clock()
        with self._lock:
            expired_keys = [
                key
                for key, token in self._grab_tokens.items()
                if now - self._grab_last_seen.get(token, now) >= self._preview_lease_seconds
                or not self._view_access_allowed_locked(key)
            ]
            grabbers = [self._detach_grabber_locked(key) for key in expired_keys]
        for grabber in grabbers:
            if grabber is not None:
                grabber.stop()
        return len(expired_keys)

    def any_preview_grabber_active(self) -> bool:
        with self._lock:
            return bool(self._grabbers)

    def stop_all_grabbers(self) -> int:
        """Release every preview slot and stop every live RTSP grabber."""
        with self._lock:
            keys = list(self._grab_tokens)
            grabbers = [self._detach_grabber_locked(key) for key in keys]
        for grabber in grabbers:
            if grabber is not None:
                grabber.stop()
        return len(keys)

    def stop_grab(self, key: str) -> None:
        with self._lock:
            grabber = self._detach_grabber_locked(key)
        # .stop() just sets an Event — call it outside the lock.
        if grabber is not None:
            grabber.stop()

    def finish_grabber(self, token: int) -> None:
        """Release a slot when its exact grabber generation exits naturally."""
        with self._lock:
            self._retiring_grabbers.pop(token, None)
            key = self._grab_token_keys.get(token)
            if key is None or self._grab_tokens.get(key) != token:
                return
            self._detach_grabber_locked(key, retiring=False)

    def store_grabber_frame(self, token: int, jpeg: bytes) -> bool:
        """Store a frame only while its exact preview generation is active."""
        with self._lock:
            key = self._grab_token_keys.get(token)
            if key is None or self._grab_tokens.get(key) != token:
                return False
            self._frames[key] = jpeg
            self._frame_at[key] = time.monotonic()
            return True

    def clear_grabber_frame(self, token: int) -> bool:
        """Remove a stale frame only for the active preview generation."""
        with self._lock:
            key = self._grab_token_keys.get(token)
            if key is None or self._grab_tokens.get(key) != token:
                return False
            self._frames.pop(key, None)
            self._frame_at.pop(key, None)
            return True

    def _detach_grabber_locked(self, key: str, *, retiring: bool = True) -> Any | None:
        token = self._grab_tokens.pop(key, None)
        if retiring and token is not None and key in self._grabbers:
            self._retiring_grabbers[token] = key
        if token is not None:
            self._grab_token_keys.pop(token, None)
            self._grab_last_seen.pop(token, None)
        self._frames.pop(key, None)
        self._frame_at.pop(key, None)
        return self._grabbers.pop(key, None)

    def fresh_preview(
        self, key: str, *, max_age_s: float = DEFAULT_PREVIEW_MAX_AGE_SECONDS
    ) -> tuple[bytes, float] | None:
        """Read bytes and age atomically; setup never serves a stale frame."""
        with self._lock:
            jpeg = self._frames.get(key)
            age = time.monotonic() - self._frame_at.get(key, 0)
            if jpeg is None or not 0 <= age <= max_age_s:
                return None
            return jpeg, age

    def has_fresh_preview(self, key: str, *, max_age_s: float = 10) -> bool:
        with self._lock:
            return (
                key in self._frames and time.monotonic() - self._frame_at.get(key, 0) <= max_age_s
            )

    # ----- snapshot (bridge reads) -----
    def set_diagnostics_provider(self, provider: Callable[[], dict[str, object]]) -> None:
        with self._lock:
            self._diagnostics_provider = provider

    def snapshot(self) -> dict[str, Any]:
        """The ``/state`` payload. Never includes the bridge token's secret value
        unless the caller adds it (the server only returns it to allowed origins)."""
        # Read only scalar metrics, outside the bridge lock. In particular this
        # must never wait for the recognition manager's model-loading lock.
        with self._lock:
            provider = self._diagnostics_provider
        diagnostics: dict[str, object] | None = None
        if provider is not None:
            try:
                diagnostics = provider()
            except Exception:
                diagnostics = {"unavailable": True}
        with self._lock:
            # Discovery callbacks can arrive in a different order on every scan.
            # A stable identity sort keeps "Camera 1 of N" attached to the same
            # physical device instead of making the user's labels jump around.
            ordered_cameras = sorted(self._cams.values(), key=lambda camera: camera.key)
            discovery_total = len(ordered_cameras)
            now = time.monotonic()
            ready_keys = {
                key
                for key, captured_at in self._frame_at.items()
                if key in self._frames and 0 <= now - captured_at <= DEFAULT_PREVIEW_MAX_AGE_SECONDS
            }
            cams = [
                CameraView(
                    key=c.key,
                    identity_key=c.identity_key,
                    discovery_index=index,
                    discovery_total=discovery_total,
                    ip=c.ip,
                    mac=c.mac,
                    onvif_epr=c.onvif_epr,
                    onvif_xaddr=c.onvif_xaddr,
                    brand=c.brand,
                    model=c.model,
                    needs_credentials=c.needs_credentials,
                    preview_available=c.key in self._streams,
                    preview_starting=c.key in self._grab_tokens and c.key not in ready_keys,
                    preview_ready=c.key in ready_keys,
                    connected=c.key in self._connected,
                    monitoring_configured=c.key in self._monitoring_configured,
                    cloud_provider=c.cloud_provider,
                    watch_state=self._watch_state_locked(c.key),
                    view_only=c.key in self._view_only,
                    view_authorized=(
                        c.key in self._view_only and self._view_access_allowed_locked(c.key)
                    ),
                )
                for index, c in enumerate(ordered_cameras, start=1)
            ]
            return {
                "running": True,
                "version": self._version,
                "paired": self._paired,
                "agent_id": self._agent_id,
                "pairing_url": self._pairing_url,
                # Legacy wire key: the desktop supervisor (apps/desktop
                # helper-supervisor.ts) reads "pairing_code_expired" to mean the
                # pairing/claim window lapsed. The pairing-code concept is gone
                # (PM-481) but the key name must stay for that contract.
                "pairing_code_expired": self._pairing_url_expired,
                "pairing_refreshing": self._pairing_refreshing,
                "scanning": self._scanning,
                "scan_requested": self._scan_requested,
                "cloud_error": self._cloud_error,
                "monitoring_fault": self._monitoring_fault,
                "monitoring_worker_ready": self._monitoring_worker_ready,
                "recognition_ready": self._recognition_ready,
                "recognition_fault": self._recognition_fault,
                "authentication_required": self._authentication_required,
                "relink_note": dict(self._relink_note) if self._relink_note else None,
                "storage_warning": self._storage_warning,
                "dropped_results_total": self._dropped_results_total,
                "dropped_results_since_report": self._dropped_results_since_report,
                "diagnostics": diagnostics,
                "cameras": [vars(c) for c in cams],
            }
