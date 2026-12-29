"""Listener lifetime and cloud-confirmed setup reconciliation. Default idle: no listener."""

from __future__ import annotations

import socket
import threading
from collections.abc import Callable
from typing import Any

from procuremate_agent.bridge.server import BridgeDeps
from procuremate_agent.cloud.transport import CloudTransport
from procuremate_agent.discovery.subnet_discovery import _configured_ipv4_interfaces
from procuremate_agent.phone_setup.pending import PendingSetup, PendingSetupStore
from procuremate_agent.phone_setup.server import PhoneSetupServer
from procuremate_agent.phone_setup.session import PhoneSetupSession, expiry
from procuremate_agent.phone_setup.tls import create_identity, private_ipv4
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.phone_setup")
Scope = tuple[str, CloudTransport]


def local_address() -> str | None:
    addresses = {
        str(interface.ip)
        for interface in _configured_ipv4_interfaces()
        if private_ipv4(str(interface.ip))
    }
    # UDP connect performs a local route lookup only; no packet is sent.
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect(("192.0.2.1", 9))
            selected = str(route.getsockname()[0])
        if selected in addresses:
            return selected
    except OSError:
        pass
    return next(iter(addresses)) if len(addresses) == 1 else None


class PhoneSetupManager:
    def __init__(
        self,
        deps: BridgeDeps,
        *,
        pending: PendingSetupStore,
        scope: Callable[[], Scope | None],
        stop_event: threading.Event,
        finish: Callable[[PendingSetup, dict[str, Any], list[dict[str, Any]]], bool],
        address: Callable[[], str | None] = local_address,
    ) -> None:
        self.deps, self.pending, self.scope, self.stop_event = deps, pending, scope, stop_event
        self.finish, self.address = finish, address
        self.session: PhoneSetupSession | None = None
        self.server: PhoneSetupServer | None = None
        self._closed = threading.Event()
        self._suspended = threading.Event()
        self._listener_lock = threading.RLock()
        self._thread: threading.Thread | None = None

    def suspend(self, suspended: bool) -> None:
        if suspended:
            self._suspended.set()
            self.close_listener()
        else:
            self._suspended.clear()

    def scope_valid(self, agent_id: str) -> bool:
        if self.stop_event.is_set() or self._closed.is_set() or self._suspended.is_set():
            return False
        current = self.scope()
        return current is not None and current[0] == agent_id

    def close_listener(self) -> None:
        with self._listener_lock:
            if self.session is not None:
                self.session.close()
            if self.server is not None:
                self.server.close()
            self.session = None
            self.server = None

    def close(self) -> None:
        self._closed.set()
        self.close_listener()
        if self._thread is not None:
            self._thread.join(timeout=2)

    def start(self) -> None:
        if self._thread is None:
            self._thread = threading.Thread(target=self._run, name="phone-setup", daemon=True)
            self._thread.start()

    def _run(self) -> None:
        try:
            while not self._closed.is_set() and not self.stop_event.is_set():
                try:
                    self.poll_once()
                except Exception:  # noqa: BLE001 — never print setup/credential payloads
                    self.close_listener()
                    logger.warning("phone setup unavailable; existing monitoring is unchanged")
                self._closed.wait(3 if self.session is not None else 15)
        finally:
            self.close_listener()

    def _reconcile(self, scope: Scope) -> None:
        agent_id, transport = scope
        pending = self.pending.read()
        if pending is None or pending.agent_id != agent_id:
            return
        result = transport.phone_setup_session(pending.session_id)
        receipt = result.get("session") if result else None
        if (
            not isinstance(receipt, dict)
            or receipt.get("id") != pending.session_id
            or receipt.get("agent_id") != agent_id
        ):
            return
        if receipt.get("state") in {"revoked", "expired"}:
            self.pending.clear(pending.session_id)
            return
        if receipt.get("state") == "committed":
            config = transport.fetch_camera_config()
            if (
                config is not None
                and self.scope_valid(agent_id)
                and self.finish(pending, receipt, config)
            ):
                self.pending.clear(pending.session_id)

    def poll_once(self) -> None:
        scope = self.scope()
        if scope is None or not self.scope_valid(scope[0]):
            self.close_listener()
            return
        agent_id, transport = scope
        self._reconcile(scope)
        result = transport.phone_setup_session()
        receipt = result.get("session") if result else None
        if (
            not isinstance(receipt, dict)
            or receipt.get("agent_id") != agent_id
            or not self.scope_valid(agent_id)
        ):
            self.close_listener()
            return
        if receipt.get("state") not in {"armed", "ready", "authorized", "prepared"}:
            self.close_listener()
            return
        candidates = result.get("cameras", []) if result else []
        if (
            not isinstance(candidates, list)
            or len(candidates) > 250
            or not all(isinstance(camera, dict) for camera in candidates)
        ):
            self.close_listener()
            return
        with self._listener_lock:
            if self.session is not None and (
                self.session.id != receipt.get("id") or not self.session.active()
            ):
                self.close_listener()
            current = self.session
        if current is not None:
            current.refresh(receipt, candidates)
            if not current.active():
                self.close_listener()
            return
        if receipt.get("state") != "armed":
            # Restart loses the ephemeral key. Do not replace a pin or nonce.
            transport.phone_setup_update({"session_id": receipt["id"], "action": "revoke"})
            return
        address = self.address()
        if address is None:
            return
        session = PhoneSetupSession(
            receipt,
            self.deps,
            update=transport.phone_setup_update,
            pending=self.pending,
            scope_valid=lambda: self.scope_valid(agent_id),
        )
        identity = create_identity(address, expiry(receipt))
        server = PhoneSetupServer(address, identity, session.dispatch)
        accepted = False
        try:
            # Cloud IO must never hold the shutdown/lifecycle lock.
            published = transport.phone_setup_update(
                {
                    "session_id": session.id,
                    "action": "endpoint",
                    "endpoint": {
                        "address": address,
                        "port": server.port,
                        "certificate_sha256": identity.certificate_sha256,
                    },
                }
            )
            if (
                published is None
                or published.get("state") != "ready"
                or published.get("id") != session.id
                or published.get("agent_id") != agent_id
            ):
                return
            session.refresh(published, candidates)
            with self._listener_lock:
                if not self.scope_valid(agent_id) or self.session is not None:
                    return
                self.session, self.server = session, server
                server.start()
                accepted = True
        finally:
            if not accepted:
                session.close()
                server.close()
