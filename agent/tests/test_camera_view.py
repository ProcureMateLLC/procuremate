"""View-only grants, legacy conversion and runtime exclusion; no camera/network IO."""

from __future__ import annotations

import json
import threading
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.cloud.view_only import view_connection
from procuremate_agent.main import _K_IDENTITY, Agent, Identity

CAMERA = "44444444-4444-4444-8444-444444444444"
OWNER = "55555555-5555-4555-8555-555555555555"
VIEWER = "11111111-1111-4111-8111-111111111111"
MAC = "02:00:00:00:00:04"
BOX = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}


def receipt():
    return {
        "camera_id": CAMERA,
        "owner_agent_id": OWNER,
        "ip": "10.0.0.4",
        "mac": MAC,
        "onvif_epr": None,
        "expires_at": (datetime.now(UTC) + timedelta(minutes=5)).isoformat(),
    }


def local_camera():
    return SimpleNamespace(
        ip="10.0.0.4",
        mac=MAC,
        identity_key=f"mac:{MAC}",
        onvif_epr=None,
        onvif_xaddr=None,
        cloud_provider=None,
        cloud_device_id=None,
    )


@pytest.mark.parametrize(
    "changes",
    [
        {"owner_agent_id": VIEWER},
        {"expires_at": "2026-01-01T00:00:00Z"},
        {"expires_at": "2099-01-01T00:00:00"},
        {"mac": "02:00:00:00:00:09"},
        {"camera_id": "invalid"},
        {"expires_at": None},
    ],
)
def test_refuses_invalid_or_changed_identity_receipts(changes):
    with pytest.raises(ValueError):
        view_connection({**receipt(), **changes}, local_camera(), agent_id=VIEWER)


def test_changed_ip_requires_the_same_strong_identity():
    camera = local_camera()
    camera.ip = "10.0.0.99"
    assert view_connection(receipt(), camera, agent_id=VIEWER).ip == camera.ip
    camera.mac = None
    with pytest.raises(ValueError):
        view_connection(receipt(), camera, agent_id=VIEWER)


@pytest.fixture
def viewer(tmp_path):
    connected = ConnectedCameraStore(tmp_path / "connected.json")
    connected.upsert(ConnectedCamera(camera_id=CAMERA, mac=MAC, ip="10.0.0.4", monitoring_box=BOX))
    runtime = RuntimeState()
    runtime.mark_paired(VIEWER)
    runtime.set_discovered([local_camera()])
    runtime.restore_connected(connected.all())
    calls = []
    pending = []
    transport = SimpleNamespace(
        authorize_camera_view=lambda assertion: calls.append(("authorize", assertion)) or receipt(),
        enqueue_result=lambda payload: calls.append(("result", payload)),
        heartbeat=lambda payload: calls.append(("heartbeat", payload)) or True,
        dropped_results=lambda: (0, 0),
        acknowledge_dropped_results=lambda _count: None,
        fetch_camera_config=lambda: [
            {
                "camera_id": CAMERA,
                "monitoring_box": BOX,
                "room_id": "room",
                "monitoring_config_revision": "v1",
            }
        ],
        fetch_room_catalog=lambda room: calls.append(("catalog", room)),
    )
    identity = json.dumps({"version": 2, "agent_id": VIEWER, "token": "test-token"})
    store = SimpleNamespace(get_secret=lambda name: identity if name == _K_IDENTITY else None)
    agent = Agent(
        agent_version="test",
        cloud_url="https://example.test",
        store=store,
        connected_store=connected,
        runtime=runtime,
        discover=lambda: [],
        resolve_stream=lambda *_args, **_kwargs: None,
        transport_factory=lambda _token: transport,
        offline_result_count=lambda: len(pending),
        camera_view_lock_timeout_s=0.01,
    )
    agent._result_transport = transport
    yield agent, connected, runtime, transport, calls, pending
    agent._quiesce_dedicated_heartbeat()
    agent._event_monitor_manager.close(timeout_s=2)
    agent._recognition_manager.stop(timeout_s=2, permanent=True)


def test_converts_legacy_then_restart_and_stale_config_cannot_start_counting(viewer):
    agent, connected, runtime, transport, calls, _pending = viewer
    assert agent.enable_camera_view("signed-view", f"mac:{MAC}") is None
    assert connected.all() == []
    assert runtime.snapshot()["cameras"][0]["view_only"] is True
    assert runtime.snapshot()["cameras"][0]["connected"] is False
    assert runtime.snapshot()["cameras"][0]["monitoring_configured"] is False
    agent._connected_store = ConnectedCameraStore(connected._path)
    agent._apply_camera_config(transport)
    agent._reassociations_checked = True
    agent._sync_event_monitors()
    agent._send_heartbeat(transport)
    assert agent._resolve_stream_for_monitor(CAMERA) is None
    assert agent._camera_inference_config == {}
    assert not [call for call in calls if call[0] == "catalog"]
    heartbeat = next(data for name, data in calls if name == "heartbeat")
    assert heartbeat["camera_ids"] == heartbeat["active_camera_ids"] == []
    with pytest.raises(RuntimeError, match="view_only"):
        agent._queue_camera_result({"camera_id": CAMERA, "delta": -1})
    assert not [call for call in calls if call[0] == "result"]


def test_pending_evidence_refuses_conversion_without_discarding_it(viewer):
    agent, connected, _runtime, _transport, calls, pending = viewer
    pending.append({"camera_id": CAMERA, "agent_request_id": "prior-event"})
    assert agent.enable_camera_view("signed-view", f"mac:{MAC}") == "camera_view_pending_evidence"
    assert connected.get(CAMERA).counting_owner is None
    assert len(pending) == 1
    assert calls == []


def test_auth_rejection_keeps_existing_state_and_never_claims_a_camera(viewer):
    agent, connected, _runtime, transport, calls, _pending = viewer

    def reject(_assertion):
        raise RuntimeError("private transport detail")

    transport.authorize_camera_view = reject
    assert agent.enable_camera_view("rejected-view", f"mac:{MAC}") == "camera_view_rejected"
    assert connected.get(CAMERA).counting_owner is None
    assert not calls


def test_store_failure_cannot_report_a_successful_conversion(viewer, monkeypatch):
    agent, connected, _runtime, _transport, _calls, _pending = viewer

    def fail(_candidate):
        raise OSError("disk unavailable")

    monkeypatch.setattr(connected, "_persist_candidate", fail)
    assert agent.enable_camera_view("signed-view", f"mac:{MAC}") == "camera_view_rejected"
    assert connected.get(CAMERA).counting_owner is None


def test_inflight_heartbeat_finishes_before_owner_recheck_and_role_commit(viewer):
    agent, connected, _runtime, transport, calls, _pending = viewer
    entered, release, checked = threading.Event(), threading.Event(), threading.Event()
    original_heartbeat, original_authorize = transport.heartbeat, transport.authorize_camera_view

    def heartbeat(payload):
        if not entered.is_set():
            entered.set()
            assert release.wait(3)
        return original_heartbeat(payload)

    def authorize(assertion):
        checked.set()
        assert release.is_set()
        return original_authorize(assertion)

    transport.heartbeat, transport.authorize_camera_view = heartbeat, authorize
    agent._start_dedicated_heartbeat(Identity(VIEWER, "test-token"), None)
    assert entered.wait(2)
    result = []
    worker = threading.Thread(
        target=lambda: result.append(agent.enable_camera_view("signed-view", f"mac:{MAC}"))
    )
    worker.start()
    try:
        assert not checked.wait(0.05)
        release.set()
        worker.join(3)
        assert result == [None]
        assert checked.is_set() and connected.all() == []
        deadline = time.monotonic() + 2
        while len([c for c in calls if c[0] == "heartbeat"]) < 2 and time.monotonic() < deadline:
            time.sleep(0.005)
        heartbeats = [data for name, data in calls if name == "heartbeat"]
        assert heartbeats[-1]["camera_ids"] == []
    finally:
        release.set()
        worker.join(3)


def test_reassociation_receipt_cannot_promote_the_view(viewer, monkeypatch):
    agent, connected, _runtime, transport, _calls, _pending = viewer
    assert agent.enable_camera_view("signed-view", f"mac:{MAC}") is None
    stale = replace(connected.get(CAMERA), counting_owner=None, reassociation_request_id="old")
    monkeypatch.setattr(
        "procuremate_agent.cloud.reassociation.connection_from_receipt",
        lambda *_args, **_kwargs: stale,
    )
    transport.fetch_reassociations = lambda: [{}]
    agent._apply_reassociations(transport, VIEWER)
    assert connected.get(CAMERA).counting_owner == OWNER
    assert connected.all() == []


def test_view_discovery_cannot_reclaim_a_revoked_original_owner(viewer):
    agent, _connected, _runtime, _transport, _calls, _pending = viewer
    assert agent.enable_camera_view("signed-view", f"mac:{MAC}") is None
    camera = local_camera()
    assert agent._view_only_observation(camera)
    camera.ip = "10.0.0.99"
    assert agent._view_only_observation(camera)
    camera.mac = "02:00:00:00:00:09"
    camera.identity_key = f"mac:{camera.mac}"
    assert not agent._view_only_observation(camera)


def test_view_expiry_reaps_preview_and_restart_requires_a_new_grant():
    clock = [100.0]
    runtime = RuntimeState(view_clock=lambda: clock[0])
    camera = local_camera()
    saved = ConnectedCamera(camera_id=CAMERA, mac=MAC, ip=camera.ip, counting_owner=OWNER)
    runtime.mark_paired(VIEWER)
    runtime.set_discovered([camera])
    runtime.restore_connected([saved])
    assert not runtime.view_access_allowed(camera.identity_key)
    assert runtime.reserve_grabber(camera.identity_key) is None
    runtime.authorize_view(camera.identity_key, 101)
    token = runtime.reserve_grabber(camera.identity_key)
    assert token is not None
    stopped = []
    assert runtime.register_grabber(token, SimpleNamespace(stop=lambda: stopped.append(True)))
    assert runtime.store_grabber_frame(token, b"synthetic-local-frame")
    clock[0] = 102
    assert runtime.expire_idle_grabbers() == 1
    assert stopped == [True]
    assert runtime.fresh_preview(camera.identity_key) is None
    runtime.authorize_view(camera.identity_key, 103)
    runtime.mark_relinking()
    runtime.mark_paired("another-workspace-helper")
    assert not runtime.view_access_allowed(camera.identity_key)
    restarted = RuntimeState()
    restarted.set_discovered([camera])
    restarted.restore_connected([saved])
    assert restarted.snapshot()["cameras"][0]["view_only"] is True
    assert restarted.snapshot()["cameras"][0]["view_authorized"] is False


def test_release_reenables_reporting_without_starting_counting(viewer):
    agent, connected, runtime, transport, calls, _pending = viewer
    key = f"mac:{MAC}"
    connected.upsert(replace(connected.get(CAMERA), camera_id="legacy-duplicate"))
    assert agent.enable_camera_view("signed-view", key) is None
    assert key in runtime._view_authorizations
    assert agent.release_camera_view(key) is None
    assert not agent._view_only_observation(local_camera())
    assert key not in runtime._view_authorizations
    assert connected.all(include_view_only=True) == []
    assert agent._event_ready.is_set()
    agent._discover = lambda: [local_camera()]
    transport.report_discovered = lambda cameras: calls.append(("discovered", cameras))
    transport.flush = lambda: None
    agent.run_cycle(Identity(agent_id=VIEWER, token="test-token"))
    reported = [data for name, data in calls if name == "discovered"]
    assert len(reported) == 1 and len(reported[0]) == 1
    # Even a stale cloud config cannot supply the missing local counting row.
    assert agent._event_monitor_manager.active_camera_ids() == []
    assert agent._resolve_stream_for_monitor(CAMERA) is None
    assert runtime.snapshot()["cameras"][0]["connected"] is False


@pytest.mark.parametrize("method", ["enable", "release"])
def test_camera_view_actions_share_bounded_lock_wait(viewer, method):
    agent, _connected, _runtime, _transport, _calls, _pending = viewer
    acquired, release = threading.Event(), threading.Event()

    def hold():
        with agent._cycle_activity_lock:
            acquired.set()
            release.wait(2)

    worker = threading.Thread(target=hold)
    worker.start()
    assert acquired.wait(1)
    try:
        result = (
            agent.enable_camera_view("signed-view", f"mac:{MAC}")
            if method == "enable"
            else agent.release_camera_view(f"mac:{MAC}")
        )
        assert result == "camera_view_busy"
    finally:
        release.set()
        worker.join(2)


@pytest.mark.parametrize("case", ["unknown", "counting", "unpaired", "switching", "disk"])
def test_release_refuses_without_destroying_existing_restrictions(viewer, monkeypatch, case):
    agent, connected, runtime, _transport, _calls, _pending = viewer
    key = f"mac:{MAC}"
    if case != "counting":
        assert agent.enable_camera_view("signed-view", key) is None
    before = connected.all(include_view_only=True)
    if case == "unpaired":
        monkeypatch.setattr(agent, "_load_identity", lambda: None)
    if case == "switching":
        agent._workspace_switching = True
    if case == "disk":

        def fail(_ids):
            raise OSError("private disk path")

        monkeypatch.setattr(connected, "remove_view_only", fail)
    assert (
        agent.release_camera_view("missing" if case == "unknown" else key) == "camera_view_rejected"
    )
    assert connected.all(include_view_only=True) == before
    if case != "counting":
        assert runtime.snapshot()["cameras"][0]["view_only"] is True
