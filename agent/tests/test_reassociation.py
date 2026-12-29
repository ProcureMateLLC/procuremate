from __future__ import annotations

import threading
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from procuremate_agent.cloud.reassociation import connection_from_preview, connection_from_receipt
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.main import Agent

AGENT = "b5630000-0000-4000-8000-000000000001"
CAMERA = "b5660000-0000-4000-8000-000000000001"
REQUEST = "b5670000-0000-4000-8000-000000000001"


def owner_for(connected: ConnectedCameraStore) -> SimpleNamespace:
    effects: list[object] = []
    targets: list[Any] = []
    owner = SimpleNamespace(
        _connected_store=connected,
        _runtime=None,
        _now=lambda: datetime(2026, 5, 29, 14, tzinfo=UTC),
        _cycle_activity_lock=threading.RLock(),
        _closing=False,
        _workspace_switching=False,
        _trial_expiry_timer=None,
        _trial_expiry_generation=0,
        _reassociations_checked=False,
        _pending_reassociations=set(),
        _system_suspended=threading.Event(),
        _camera_inference_config={},
        _camera_resume_markers={},
        _cloud_unlisted_cameras=frozenset(),
        _store=SimpleNamespace(
            get_camera_credentials_for=lambda *_args: {"username": "u", "password": "p"}
        ),
        _event_monitor_manager=SimpleNamespace(
            interrupt=lambda ids: effects.append(ids), sync=lambda value: targets.append(value)
        ),
        _recognition_manager=SimpleNamespace(
            reset_camera=lambda camera_id: effects.append(camera_id),
            sync_targets=lambda _targets: None,
            keep_scene_references=lambda _camera_ids: None,
        ),
        effects=effects,
        targets=targets,
    )
    owner._sync_event_monitors = lambda: Agent._sync_event_monitors(owner)
    owner._expire_trial_cameras = lambda: Agent._expire_trial_cameras(owner)
    owner._schedule_trial_expiry = lambda **kwargs: Agent._schedule_trial_expiry(owner, **kwargs)
    owner._cancel_trial_expiry_timer = lambda: Agent._cancel_trial_expiry_timer(owner)
    return owner


def receipt() -> dict[str, Any]:
    return {
        "agent_id": AGENT,
        "saved_camera_id": CAMERA,
        "request_id": REQUEST,
        "saved_snapshot": {"ip_address": "192.168.1.9", "mac_address": None, "onvif_epr": None},
        "local_connection": {
            "ip": "192.168.1.9",
            "identity_key": "ip:192.168.1.9",
            "mac": None,
            "onvif_epr": None,
            "rtsp_port": 8554,
            "rtsp_scheme": "rtsp",
            "rtsp_path": "/stream1",
        },
    }


@pytest.mark.parametrize(
    "change",
    [
        {"agent_id": "other"},
        {"request_id": "bad"},
        {"saved_snapshot": {"ip_address": "192.168.1.10"}},
        {
            "local_connection": {
                "ip": "192.168.1.9",
                "identity_key": "ip:192.168.1.9",
                "rtsp_path": "/stream?password=secret",
            }
        },
    ],
)
def test_receipts_refuse_foreign_malformed_or_credentialed_targets(change: dict[str, Any]) -> None:
    assert connection_from_receipt({**receipt(), **change}, agent_id=AGENT) is None


def test_receipt_cannot_restore_a_monitoring_area() -> None:
    data = receipt()
    data["local_connection"]["monitoring_box"] = {"x": 0, "y": 0, "width": 1, "height": 1}
    result = connection_from_receipt(data, agent_id=AGENT)
    assert result is not None
    assert result.monitoring_box is None


@pytest.mark.parametrize("mac", [None, "AA:BB:CC:DD:EE:FF"])
def test_onvif_identity_survives_discovery_and_receipt(mac: str | None) -> None:
    from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod

    camera = DiscoveredCamera(
        ip="192.168.1.9",
        mac=mac,
        onvif_epr="urn:uuid:camera",
        onvif_xaddr="http://192.168.1.9/onvif",
        method=DiscoveryMethod.ONVIF,
    )
    report = Agent._to_report(camera)
    assert report["onvif_epr"] == "urn:uuid:camera"
    data = receipt()
    data["saved_snapshot"].update(
        mac_address=mac,
        onvif_epr=report["onvif_epr"],
        onvif_service_url=report["onvif_service_url"],
    )
    data["local_connection"].update(
        mac=mac, onvif_epr=camera.onvif_epr, identity_key=camera.identity_key
    )
    result = connection_from_receipt(data, agent_id=AGENT)
    assert result is not None
    assert result.identity_key == camera.identity_key
    assert result.onvif_epr == camera.onvif_epr


def test_durable_apply_retries_disk_failure_and_survives_restart_without_restarting_twice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "connections.json"
    connected = ConnectedCameraStore(path)
    original = ConnectedCamera(
        camera_id=CAMERA,
        mac=None,
        ip="192.168.1.2",
        monitoring_box={"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
    )
    connected.upsert(original)
    owner = owner_for(connected)
    transport = SimpleNamespace(fetch_reassociations=lambda: [deepcopy(receipt())])
    persist = connected._persist_candidate
    monkeypatch.setattr(
        connected, "_persist_candidate", lambda _rows: (_ for _ in ()).throw(OSError("disk"))
    )
    Agent._apply_reassociations(owner, transport, AGENT)  # type: ignore[arg-type]
    assert connected.get(CAMERA) == original
    assert ConnectedCameraStore(path).get(CAMERA) == original
    monkeypatch.setattr(connected, "_persist_candidate", persist)
    Agent._apply_reassociations(owner, transport, AGENT)  # type: ignore[arg-type]
    saved = connected.get(CAMERA)
    assert saved is not None and saved.ip == "192.168.1.9" and saved.monitoring_box is None
    assert saved.reassociation_request_id == REQUEST
    owner = owner_for(ConnectedCameraStore(path))
    Agent._apply_reassociations(owner, transport, AGENT)  # type: ignore[arg-type]
    assert owner.effects == []
    assert len(owner._connected_store.all()) == 1


def test_unavailable_keychain_never_replaces_saved_camera(tmp_path: Path) -> None:
    connected = ConnectedCameraStore(tmp_path / "camera.json")
    old = ConnectedCamera(camera_id=CAMERA, mac=None, ip="192.168.1.2")
    connected.upsert(old)
    owner = owner_for(connected)
    owner._store.get_camera_credentials_for = lambda *_args: None
    Agent._apply_reassociations(
        owner, SimpleNamespace(fetch_reassociations=lambda: [receipt()]), AGENT
    )  # type: ignore[arg-type]
    assert connected.get(CAMERA) == old


@pytest.mark.parametrize("failure", ["keychain-missing", "keychain-error", "disk"])
def test_committed_reconnect_fences_old_active_endpoint_through_failure_and_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    path = tmp_path / "camera.json"
    connected = ConnectedCameraStore(path)
    box = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}
    old = ConnectedCamera(camera_id=CAMERA, mac=None, ip="192.168.1.2", monitoring_box=box)
    connected.upsert(old)
    owner = owner_for(connected)
    transport = SimpleNamespace(
        fetch_reassociations=lambda: [receipt()],
        fetch_camera_config=lambda: [{"camera_id": CAMERA, "monitoring_box": box}],
    )
    if failure == "disk":
        monkeypatch.setattr(
            connected, "_persist_candidate", lambda _rows: (_ for _ in ()).throw(OSError("disk"))
        )
    elif failure == "keychain-error":
        owner._store.get_camera_credentials_for = lambda *_args: (_ for _ in ()).throw(
            RuntimeError("locked")
        )
    else:
        owner._store.get_camera_credentials_for = lambda *_args: None
    Agent._apply_reassociations(owner, transport, AGENT)  # type: ignore[arg-type]
    assert owner.effects == [{CAMERA}, CAMERA]
    assert connected.get(CAMERA) == old
    Agent._apply_camera_config(owner, transport)  # type: ignore[arg-type]
    owner._sync_event_monitors()
    assert owner.targets[-1] == []
    assert Agent._resolve_stream_for_monitor(owner, CAMERA) is None  # type: ignore[arg-type]
    # Cloud outage after the committed receipt cannot remove its per-camera fence.
    transport.fetch_reassociations = lambda: None
    Agent._apply_reassociations(owner, transport, AGENT)  # type: ignore[arg-type]
    owner._sync_event_monitors()
    assert owner.targets[-1] == []
    # Even when a failed disk write could not persist the fence, restart must
    # read current receipts before starting any saved endpoint.
    restarted = owner_for(ConnectedCameraStore(path))
    Agent._apply_reassociations(restarted, transport, AGENT)  # type: ignore[arg-type]
    Agent._apply_camera_config(restarted, transport)  # type: ignore[arg-type]
    restarted._sync_event_monitors()
    assert restarted.targets[-1] == []
    transport.fetch_reassociations = lambda: [receipt()]
    Agent._apply_reassociations(restarted, transport, AGENT)  # type: ignore[arg-type]
    Agent._apply_camera_config(restarted, transport)  # type: ignore[arg-type]
    restarted._sync_event_monitors()
    assert [target.camera_id for target in restarted.targets[-1]] == [CAMERA]
    assert restarted._connected_store.get(CAMERA).ip == "192.168.1.9"


@pytest.mark.parametrize("has_onvif", [True, False])
def test_credential_receipt_recovers_through_validated_onvif_only(has_onvif: bool) -> None:
    data = receipt()
    data["local_connection"]["rtsp_path"] = "/user=admin_password=private-secret_channel=1"
    if has_onvif:
        data["saved_snapshot"]["onvif_service_url"] = "http://192.168.1.9/onvif"
    result = connection_from_receipt(data, agent_id=AGENT)
    if not has_onvif:
        assert result is None
        return
    assert result is not None
    assert result.camera_id == CAMERA and result.reassociation_request_id == REQUEST
    assert result.onvif_xaddr == "http://192.168.1.9/onvif"
    assert (result.rtsp_port, result.rtsp_scheme, result.rtsp_path) == (None, None, None)
    assert result.monitoring_box is None


def test_credential_preview_keeps_onvif_camera_without_stream_path() -> None:
    from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod

    camera = DiscoveredCamera(
        ip="192.168.1.9",
        method=DiscoveryMethod.ONVIF,
        onvif_xaddr="http://192.168.1.9/onvif",
    )
    stream = SimpleNamespace(
        video_reference="rtsp://192.168.1.9/user=admin_password=private-secret_channel=1"
    )
    result = connection_from_preview(camera, stream, camera_id=CAMERA, monitoring_box=None)
    assert result.camera_id == CAMERA and result.onvif_xaddr == camera.onvif_xaddr
    assert (result.rtsp_port, result.rtsp_scheme, result.rtsp_path) == (None, None, None)
