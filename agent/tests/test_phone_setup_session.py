from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.bridge.server import BridgeDeps
from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.cloud.state import ConnectedCameraStore
from procuremate_agent.phone_setup.pending import PendingSetupStore
from procuremate_agent.phone_setup.session import PhoneSetupSession

AGENT = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"
ASSERTION = "signed-phone-purpose-assertion-for-test"
NONCE = "a" * 64


class Credentials:
    def set_camera_credentials_for(self, *args: Any) -> None:
        raise AssertionError("no camera IO expected")


@pytest.fixture
def harness(tmp_path: Path) -> tuple[PhoneSetupSession, list[dict[str, Any]], dict[str, Any]]:
    receipt: dict[str, Any] = {
        "id": SESSION,
        "agent_id": AGENT,
        "state": "ready",
        "expires_at": datetime.fromtimestamp(time.time() + 120, UTC).isoformat(),
        "prepared": None,
        "endpoint": None,
        "committed_camera_id": None,
    }
    updates: list[dict[str, Any]] = []

    def update(command: dict[str, Any]) -> dict[str, Any]:
        updates.append(command)
        if command["action"] == "authorize":
            return {**receipt, "state": "authorized"}
        return {**receipt, "state": "revoked"}

    runtime = RuntimeState(version="0.2.1")
    deps = BridgeDeps(
        runtime,
        resolve_stream=lambda *_: None,
        credential_store=Credentials(),
        connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
    )
    session = PhoneSetupSession(
        receipt,
        deps,
        update=update,
        pending=PendingSetupStore(tmp_path / "pending.json"),
        scope_valid=lambda: True,
    )
    return session, updates, receipt


def authorize(session: PhoneSetupSession, nonce: str = NONCE) -> dict[str, Any]:
    reply = session.dispatch("/authorize", {"assertion": ASSERTION, "client_nonce": nonce}, None)
    assert reply.status == 200
    return json.loads(reply.body)


def test_unauthorized_request_never_reads_discovery_or_changes_local_state(harness: Any) -> None:
    session, updates, _ = harness
    assert session.dispatch("/cameras", {}, None).status == 401
    assert session.dispatch("/credentials", {"password": "no"}, "app-bearer").status == 401
    assert updates == []


def test_authorization_lost_reply_retries_same_local_connection_only(harness: Any) -> None:
    session, updates, _ = harness
    first = authorize(session)
    assert authorize(session) == first
    assert len(updates) == 1
    assert updates[0]["action"] == "authorize"
    assert updates[0]["session_id"] == SESSION
    assert (
        session.dispatch(
            "/authorize", {"assertion": ASSERTION, "client_nonce": "b" * 64}, None
        ).status
        == 409
    )
    assert session.dispatch("/cameras", {}, first["token"]).status == 200


@pytest.mark.parametrize(
    "wrong", [{"agent_id": "foreign"}, {"id": "foreign"}, {"state": "ready"}, {"state": "revoked"}]
)
def test_misbound_cloud_authorization_never_mints_local_grant(
    harness: Any, wrong: dict[str, Any]
) -> None:
    session, _, receipt = harness
    session.update = lambda _: {**receipt, "state": "authorized", **wrong}
    assert (
        session.dispatch("/authorize", {"assertion": ASSERTION, "client_nonce": NONCE}, None).status
        == 409
    )


def test_cloud_failure_cannot_be_mistaken_for_authorization(harness: Any) -> None:
    session, _, _ = harness
    session.update = lambda _: None
    assert (
        session.dispatch("/authorize", {"assertion": ASSERTION, "client_nonce": NONCE}, None).status
        == 503
    )


def test_revocation_and_scope_change_invalidate_existing_token(harness: Any) -> None:
    session, _, _ = harness
    token = authorize(session)["token"]
    session.scope_valid = lambda: False
    assert session.dispatch("/cameras", {}, token).status == 410
    session.scope_valid = lambda: True
    assert session.dispatch("/cameras", {}, token).status == 410


def test_close_releases_only_owned_previews_and_leaves_existing_connections(harness: Any) -> None:
    session, updates, _ = harness
    token = authorize(session)["token"]
    before = session.deps.connected_store.all()
    assert session.dispatch("/close", {}, token).status == 200
    assert updates[-1]["action"] == "revoke"
    assert session.deps.connected_store.all() == before
    assert session.dispatch("/cameras", {}, token).status == 410


def test_unexpected_fields_and_remote_scan_are_rejected_before_io(harness: Any) -> None:
    session, updates, _ = harness
    token = authorize(session)["token"]
    assert session.dispatch("/cameras", {"arbitrary": "url"}, token).status == 422
    assert session.dispatch("/scan", {"host": "8.8.8.8"}, token).status == 422
    assert len(updates) == 1


def test_prepare_requires_fresh_frame_and_persists_noncounting_before_cloud(
    harness: Any, monkeypatch: Any
) -> None:
    from types import SimpleNamespace

    from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
    from procuremate_agent.phone_setup import session as module

    session, updates, receipt = harness
    camera_id = "33333333-3333-4333-8333-333333333333"
    room = "44444444-4444-4444-8444-444444444444"
    box = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}
    runtime = session.deps.state
    runtime.set_discovered(
        [
            DiscoveredCamera(
                ip="192.168.1.50", mac="AA:BB:CC:DD:EE:FF", method=DiscoveryMethod.SUBNET
            )
        ]
    )
    local = runtime.snapshot()["cameras"][0]
    session.refresh(
        receipt, [{"id": camera_id, "identity_key": local["identity_key"], "ip": local["ip"]}]
    )
    token = authorize(session)["token"]
    key = local["key"]
    frame_token: list[int] = []

    def prove(*args: Any) -> dict[str, Any]:
        runtime.set_stream(
            key,
            SimpleNamespace(
                video_reference="rtsp://synthetic:login@192.168.1.50/stream1", profile_token="one"
            ),
            "synthetic",
            "login",
        )
        reserved = runtime.reserve_grabber(key)
        assert reserved is not None
        frame_token.append(reserved)
        runtime.store_grabber_frame(reserved, b"synthetic-jpeg")
        return {"ok": True, "preview_started": True}

    monkeypatch.setattr(module, "check_camera_credentials", prove)
    session.deps.credential_store.get_camera_credentials_for = lambda *_: {
        "username": "synthetic",
        "password": "login",
    }
    assert (
        session.dispatch(
            "/credentials", {"key": key, "username": "synthetic", "password": "login"}, token
        ).status
        == 200
    )

    def prepare(command: dict[str, Any]) -> dict[str, Any]:
        assert command["action"] == "prepare"
        updates.append(command)
        persisted = session.pending.read()
        assert persisted is not None and persisted.connection.camera_id == camera_id
        assert persisted.connection.monitoring_box is None
        assert session.deps.connected_store.all() == []
        assert "synthetic" not in session.pending.path.read_text()
        return {
            **receipt,
            "state": "prepared",
            "prepared": {"camera_id": camera_id, "room_id": room, "monitoring_box": box},
        }

    session.update = prepare
    body = {"key": key, "room_id": room, "monitoring_box": box}
    assert session.dispatch("/prepare", body, token).status == 200
    runtime.clear_grabber_frame(frame_token[0])
    assert session.dispatch("/preview", {"key": key}, token).status == 409
    assert session.dispatch("/prepare", body, token).status == 409
    assert len(updates) == 2  # Authorization and exactly one fresh preparation.
    session.close()


def test_ambiguous_cloud_camera_identity_is_not_selectable(harness: Any) -> None:
    from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod

    session, _, receipt = harness
    session.deps.state.set_discovered(
        [
            DiscoveredCamera(
                ip="192.168.1.50", mac="AA:BB:CC:DD:EE:FF", method=DiscoveryMethod.SUBNET
            )
        ]
    )
    local = session.deps.state.snapshot()["cameras"][0]
    candidate = {
        "id": "33333333-3333-4333-8333-333333333333",
        "ip": local["ip"],
        "identity_key": local["identity_key"],
    }
    session.refresh(receipt, [candidate, {**candidate, "id": AGENT}])
    assert session.cameras() == []
    session.refresh(receipt, [{**candidate, "ip": "192.168.1.51"}])
    assert session.cameras() == []


def test_rejected_unsolicited_authorization_cannot_poison_real_phone_retry(harness: Any) -> None:
    session, _, receipt = harness
    session.update = lambda _: {**receipt, "state": "rejected"}
    assert (
        session.dispatch("/authorize", {"assertion": ASSERTION, "client_nonce": NONCE}, None).status
        == 409
    )
    session.update = lambda _: {**receipt, "state": "authorized"}
    assert authorize(session, "b" * 64)["token"]
