from __future__ import annotations

import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest

from procuremate_agent.bridge.server import BridgeDeps
from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.phone_setup import manager as module
from procuremate_agent.phone_setup.manager import PhoneSetupManager
from procuremate_agent.phone_setup.pending import PendingSetup, PendingSetupStore

AGENT = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"
CAMERA = "33333333-3333-4333-8333-333333333333"
ROOM = "44444444-4444-4444-8444-444444444444"
BOX = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}


class Transport:
    def __init__(self) -> None:
        self.receipt: dict[str, Any] | None = None
        self.failed = False
        self.updates: list[dict[str, Any]] = []

    def phone_setup_session(self, session_id: str | None = None) -> dict[str, Any] | None:
        return None if self.failed else {"session": self.receipt, "cameras": []}

    def phone_setup_update(self, body: dict[str, Any]) -> dict[str, Any] | None:
        self.updates.append(body)
        if self.receipt is not None:
            self.receipt = {
                **self.receipt,
                "state": "ready" if body["action"] == "endpoint" else "revoked",
            }
        return self.receipt

    def fetch_camera_config(self) -> list[dict[str, Any]]:
        return [{"camera_id": CAMERA, "room_id": ROOM, "monitoring_box": BOX}]


class Listener:
    def __init__(self, *args: Any) -> None:
        self.port = 49152
        self.started = False
        self.closed = False

    def start(self) -> None:
        self.started = True

    def close(self) -> None:
        self.closed = True


@pytest.fixture
def rig(tmp_path: Path, monkeypatch: Any) -> tuple[PhoneSetupManager, Transport, Mock]:
    monkeypatch.setattr(module, "PhoneSetupServer", Listener)
    deps = BridgeDeps(
        RuntimeState(version="0.2.1"),
        resolve_stream=lambda *_: None,
        credential_store=Mock(),
        connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
    )
    transport = Transport()
    finish = Mock(return_value=True)
    manager = PhoneSetupManager(
        deps,
        pending=PendingSetupStore(tmp_path / "pending.json"),
        scope=lambda: (AGENT, transport),
        stop_event=threading.Event(),
        finish=finish,
        address=lambda: "192.168.1.20",
    )
    return manager, transport, finish


def arm(transport: Transport) -> None:
    transport.receipt = {
        "id": SESSION,
        "agent_id": AGENT,
        "state": "armed",
        "expires_at": datetime.fromtimestamp(time.time() + 120, UTC).isoformat(),
        "prepared": None,
        "endpoint": None,
        "committed_camera_id": None,
    }


def test_no_listener_until_cloud_arms_exact_helper(rig: Any) -> None:
    manager, transport, _ = rig
    manager.poll_once()
    assert manager.server is None
    arm(transport)
    transport.receipt["agent_id"] = ROOM
    manager.poll_once()
    assert manager.server is None and transport.updates == []
    transport.receipt["agent_id"] = AGENT
    manager.poll_once()
    assert manager.server.started
    assert transport.updates[0]["action"] == "endpoint"
    assert len(transport.updates[0]["endpoint"]["certificate_sha256"]) == 64
    manager.close()


@pytest.mark.parametrize("cause", ["network", "cancel", "sleep", "scope", "stop"])
def test_loss_of_authorization_closes_listener(rig: Any, cause: str) -> None:
    manager, transport, _ = rig
    arm(transport)
    manager.poll_once()
    server, session = manager.server, manager.session
    if cause == "network":
        transport.failed = True
    if cause == "cancel":
        transport.receipt["state"] = "revoked"
    if cause == "sleep":
        manager.suspend(True)
    if cause == "scope":
        manager.scope = lambda: None
    if cause == "stop":
        manager.stop_event.set()
    manager.poll_once()
    assert server.closed and session.closed.is_set() and manager.server is None
    manager.close()


def test_restart_never_rotates_pin_or_reuses_consumed_authorization(rig: Any) -> None:
    manager, transport, _ = rig
    arm(transport)
    transport.receipt["state"] = "authorized"
    manager.poll_once()
    assert manager.server is None
    assert transport.updates == [{"session_id": SESSION, "action": "revoke"}]


def test_committed_journal_reconciles_before_new_setup_and_clears_only_after_local_receipt(
    rig: Any,
) -> None:
    manager, transport, finish = rig
    pending = PendingSetup(
        AGENT, SESSION, ROOM, BOX, ConnectedCamera(CAMERA, "AA:BB:CC:DD:EE:FF", ip="192.168.1.50")
    )
    manager.pending.prepare(pending)
    arm(transport)
    transport.receipt.update(
        {
            "state": "committed",
            "committed_camera_id": CAMERA,
            "prepared": {"camera_id": CAMERA, "room_id": ROOM, "monitoring_box": BOX},
        }
    )
    finish.return_value = False
    manager.poll_once()
    assert manager.pending.read() == pending
    assert manager.deps.connected_store.all() == []
    finish.return_value = True
    manager.poll_once()
    assert manager.pending.read() is None
    assert finish.call_count == 2
    manager.poll_once()
    assert finish.call_count == 2


def test_foreign_pending_journal_is_never_applied_or_deleted(rig: Any) -> None:
    manager, transport, finish = rig
    pending = PendingSetup(
        ROOM, SESSION, ROOM, BOX, ConnectedCamera(CAMERA, "AA:BB:CC:DD:EE:FF", ip="192.168.1.50")
    )
    manager.pending.prepare(pending)
    manager.poll_once()
    assert manager.pending.read() == pending
    finish.assert_not_called()


def test_slow_endpoint_publication_cannot_block_desktop_shutdown(rig: Any) -> None:
    manager, transport, _ = rig
    arm(transport)
    entered, release, closed = threading.Event(), threading.Event(), threading.Event()
    original = transport.phone_setup_update

    def slow(body: dict[str, Any]) -> dict[str, Any] | None:
        entered.set()
        assert release.wait(3)
        return original(body)

    transport.phone_setup_update = slow
    worker = threading.Thread(target=manager.poll_once)
    worker.start()
    assert entered.wait(1)
    closer = threading.Thread(target=lambda: (manager.close(), closed.set()))
    closer.start()
    try:
        assert closed.wait(0.5)
    finally:
        release.set()
        worker.join(2)
        closer.join(2)
    assert manager.server is None
