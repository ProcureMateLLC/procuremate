"""Purpose-specific operations shared with the existing camera bridge/runtime."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from collections.abc import Callable, Set
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from procuremate_agent.bridge.server import BridgeDeps, check_camera_credentials
from procuremate_agent.cloud.reassociation import connection_from_preview
from procuremate_agent.cloud.state import normalized_monitoring_box, same_saved_camera
from procuremate_agent.phone_setup.pending import PendingSetup, PendingSetupStore
from procuremate_agent.phone_setup.server import SetupReply
from procuremate_agent.phone_setup.tls import private_ipv4

Update = Callable[[dict[str, Any]], dict[str, Any] | None]


def expiry(receipt: dict[str, Any]) -> float:
    parsed = datetime.fromisoformat(str(receipt["expires_at"]).replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("setup expiry must include timezone")
    return parsed.timestamp()


def fields(body: dict[str, Any], required: set[str], optional: Set[str] = frozenset()) -> None:
    if not required <= body.keys() or body.keys() - required - optional:
        raise ValueError("invalid fields")


def text_field(body: dict[str, Any], name: str, maximum: int, *, empty: bool = False) -> str:
    value = body.get(name)
    if not isinstance(value, str) or len(value) > maximum or (not value and not empty):
        raise ValueError("invalid field")
    return value


class PhoneSetupSession:
    def __init__(
        self,
        receipt: dict[str, Any],
        deps: BridgeDeps,
        *,
        update: Update,
        pending: PendingSetupStore,
        scope_valid: Callable[[], bool],
    ) -> None:
        self.id = str(UUID(receipt["id"]))
        self.agent_id = str(UUID(receipt["agent_id"]))
        self.expires_at = expiry(receipt)
        remaining = self.expires_at - time.time()
        if not 0 < remaining <= 300:
            raise ValueError("invalid setup lifetime")
        self.deadline = time.monotonic() + remaining
        self.deps, self.update, self.pending, self.scope_valid = deps, update, pending, scope_valid
        self.closed = threading.Event()
        self._operation_lock = threading.Lock()
        self._token: str | None = None
        self._authorization_id = str(uuid4())
        self._authorization_digest: str | None = None
        self._candidates: list[dict[str, Any]] = []
        self._owned_previews: set[str] = set()
        self._last_verified = time.monotonic()
        self._preview_lock = threading.Lock()

    def refresh(self, receipt: dict[str, Any], candidates: list[dict[str, Any]]) -> None:
        if (
            receipt.get("id") != self.id
            or receipt.get("agent_id") != self.agent_id
            or receipt.get("state") not in {"ready", "authorized", "prepared"}
            or expiry(receipt) != self.expires_at
        ):
            self.close()
            return
        self._candidates = candidates[:250]
        self._last_verified = time.monotonic()

    def active(self) -> bool:
        if (
            self.closed.is_set()
            or time.time() >= self.expires_at
            or time.monotonic() >= self.deadline
            or time.monotonic() - self._last_verified > 15
            or not self.scope_valid()
        ):
            self.close()
            return False
        return True

    def close(self) -> None:
        self.closed.set()
        with self._preview_lock:
            for key in self._owned_previews:
                self.deps.state.stop_grab(key)
            self._owned_previews.clear()

    def _command(self, action: str, **values: Any) -> dict[str, Any] | None:
        receipt = self.update({"session_id": self.id, "action": action, **values})
        if receipt is None:
            return None
        if receipt.get("id") != self.id or receipt.get("agent_id") != self.agent_id:
            return {"state": "rejected"}
        self._last_verified = time.monotonic()
        return receipt

    def dispatch(self, path: str, body: dict[str, Any], token: str | None) -> SetupReply:
        if not self.active():
            return SetupReply.json(410, {"error": "setup_expired"})
        if not self._operation_lock.acquire(blocking=False):
            return SetupReply.json(409, {"error": "setup_busy"})
        try:
            if path == "/authorize":
                return self._authorize(body)
            if not self._token or not token or not secrets.compare_digest(token, self._token):
                return SetupReply.json(401, {"error": "setup_authorization_required"})
            result = self._operate(path, body)
            if path == "/close":
                return result
            if not self.active():
                return SetupReply.json(410, {"error": "setup_expired"})
            return result
        except (ValueError, TypeError, KeyError):
            return SetupReply.json(422, {"error": "invalid_setup_request"})
        finally:
            # Credentials may finish after cancellation. Tear down any preview
            # that operation started; never leak a reader past session expiry.
            if self.closed.is_set():
                self.close()
            self._operation_lock.release()

    def _authorize(self, body: dict[str, Any]) -> SetupReply:
        fields(body, {"assertion", "client_nonce"})
        assertion = text_field(body, "assertion", 4096)
        nonce = text_field(body, "client_nonce", 64)
        if len(assertion) < 32 or re.fullmatch(r"[0-9a-f]{64}", nonce) is None:
            raise ValueError("invalid authorization")
        digest = hashlib.sha256(json.dumps([assertion, nonce]).encode()).hexdigest()
        if self._authorization_digest is not None and self._authorization_digest != digest:
            return SetupReply.json(409, {"error": "setup_already_authorized"})
        # Preserve an identical authorization attempt across a lost cloud reply.
        self._authorization_digest = digest
        if self._token is None:
            receipt = self._command(
                "authorize", assertion=assertion, authorization_id=self._authorization_id
            )
            if receipt is None:
                return SetupReply.json(503, {"error": "cloud_unavailable"})
            if receipt.get("state") != "authorized" or not self.active():
                self._authorization_digest = None
                self._authorization_id = str(uuid4())
                return SetupReply.json(409, {"error": "setup_authorization_rejected"})
            self._token = secrets.token_urlsafe(32)
        return SetupReply.json(200, {"token": self._token})

    def cameras(self) -> list[dict[str, Any]]:
        cameras = []
        for local in self.deps.state.snapshot()["cameras"]:
            if local["connected"] or local["view_only"] or local["cloud_provider"]:
                continue
            matches = [
                candidate
                for candidate in self._candidates
                if candidate.get("identity_key") == local["identity_key"]
                and candidate.get("ip") == local["ip"]
            ]
            if len(matches) != 1 or not isinstance(matches[0].get("id"), str):
                continue
            cameras.append(
                {key: local[key] for key in ("key", "ip", "brand", "model", "needs_credentials")}
                | {"id": matches[0]["id"]}
            )
        return cameras

    def _camera(self, key: str) -> dict[str, Any]:
        matches = [camera for camera in self.cameras() if camera["key"] == key]
        if len(matches) != 1:
            raise ValueError("camera unavailable or identity ambiguous")
        return matches[0]

    def _operate(self, path: str, body: dict[str, Any]) -> SetupReply:
        if path == "/cameras":
            fields(body, set())
            return SetupReply.json(200, {"cameras": self.cameras()})
        if path == "/close":
            fields(body, set())
            self.close()
            self._command("revoke")
            return SetupReply.json(200, {"ok": True})
        if path == "/scan":
            fields(body, set(), {"host"})
            host = text_field(body, "host", 15) if "host" in body else ""
            if host and not private_ipv4(host):
                raise ValueError("private camera address required")
            if host and self.deps.request_scan_host is not None:
                if not self.deps.target_scan_lock.acquire(blocking=False):
                    return SetupReply.json(409, {"error": "scan_in_progress"})
                try:
                    scan_result = self.deps.request_scan_host(host)
                    return SetupReply.json(200, {"status": scan_result.status})
                finally:
                    self.deps.target_scan_lock.release()
            if not host and self.deps.request_scan_now and self.deps.request_scan_now():
                return SetupReply.json(202, {"ok": True})
            return SetupReply.json(503, {"error": "scan_unavailable"})
        key = text_field(body, "key", 512)
        camera = self._camera(key)
        if path == "/credentials":
            fields(body, {"key", "username", "password"})
            username = text_field(body, "username", 256, empty=True)
            password = text_field(body, "password", 1024, empty=True)
            with self._preview_lock:
                if self.deps.state.preview_grabber_active(key) and key not in self._owned_previews:
                    return SetupReply.json(409, {"error": "preview_in_use"})
                # One phone may own one preview; changing cameras releases its reader.
                for previous in self._owned_previews - {key}:
                    self.deps.state.stop_grab(previous)
                self._owned_previews = {key}
            result = check_camera_credentials(self.deps, key, username, password)
            if self.closed.is_set():
                self.deps.state.stop_grab(key)
            return SetupReply.json(200, result)
        if path == "/preview":
            fields(body, {"key"})
            if key not in self._owned_previews:
                return SetupReply.json(409, {"error": "preview_required"})
            self.deps.state.touch_grab(key)
            frame = self.deps.state.fresh_preview(key)
            return (
                SetupReply(200, frame[0], "image/jpeg")
                if frame
                else SetupReply.json(409, {"error": "fresh_preview_required"})
            )
        if path == "/prepare":
            fields(body, {"key", "room_id", "monitoring_box"})
            room_id = str(UUID(text_field(body, "room_id", 36)))
            box = normalized_monitoring_box(body["monitoring_box"])
            if box["width"] >= 0.95 and box["height"] >= 0.95:
                raise ValueError("draw a watched area")
            frame = self.deps.state.fresh_preview(key)
            validated = self.deps.state.get_validated_connection(key)
            if key not in self._owned_previews or frame is None or validated is None:
                return SetupReply.json(409, {"error": "fresh_preview_required"})
            local, stream, credentials = validated
            if credentials is None:
                return SetupReply.json(409, {"error": "camera_login_not_saved"})
            saved = self.deps.credential_store.get_camera_credentials_for(local.identity_key, [])
            if saved != {"username": credentials[0], "password": credentials[1]}:
                return SetupReply.json(409, {"error": "camera_login_not_saved"})
            connection = connection_from_preview(
                local, stream, camera_id=camera["id"], monitoring_box=None
            )
            if any(
                same_saved_camera(existing, connection)
                for existing in self.deps.connected_store.all(include_view_only=True)
            ):
                return SetupReply.json(409, {"error": "camera_already_connected"})
            pending = PendingSetup(self.agent_id, self.id, room_id, box, connection)
            if not self.active():
                return SetupReply.json(410, {"error": "setup_expired"})
            # Local persistence precedes the cloud prepare/commit boundary.
            self.pending.prepare(pending)
            # Keychain or filesystem IO may have taken seconds. Measure the
            # latest decoded frame again at the actual cloud prepare boundary.
            frame = self.deps.state.fresh_preview(key)
            if frame is None or not self.active():
                return SetupReply.json(409, {"error": "fresh_preview_required"})
            receipt = self._command(
                "prepare",
                camera_id=connection.camera_id,
                room_id=room_id,
                monitoring_box=box,
                frame_age_ms=frame[1] * 1000,
            )
            expected = {
                "camera_id": connection.camera_id,
                "room_id": room_id,
                "monitoring_box": box,
            }
            if receipt is None:
                return SetupReply.json(503, {"error": "cloud_unavailable"})
            if receipt.get("state") != "prepared" or receipt.get("prepared") != expected:
                return SetupReply.json(409, {"error": "setup_prepare_rejected"})
            return SetupReply.json(200, {"ok": True})
        return SetupReply.json(404, {"error": "unknown_setup_operation"})
