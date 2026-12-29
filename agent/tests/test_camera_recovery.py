"""Regression receipts for stream continuity and saved camera identity."""

from __future__ import annotations

import logging
import threading
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.inference.event_monitor import CameraEventMonitor, MonitorTarget
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.recognition_worker import RecognitionWorker
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer

from .test_event_monitor import FakeCapture, _bg
from .test_main import FakeConnectedStore, FakeCycleTransport, FakeStore, make_agent


def test_reconnect_never_reuses_lookback_from_previous_stream() -> None:
    buffer = RollingFrameBuffer()
    observed: list[int] = []
    failures: list[str] = []
    monitor = CameraEventMonitor(
        MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.5, 0.5)),
        resolve_stream=lambda: SimpleNamespace(video_reference="fixture"),
        capture_factory=lambda _: FakeCapture([_bg()]),
        stop_event=threading.Event(),
        frame_buffer=buffer,
        frame_interval_s=0,
        on_video_frame=lambda *_: observed.append(buffer.stats().frames),
        on_capture_failure=failures.append,
    )
    assert monitor.run_stream_once() == 1
    assert monitor.run_stream_once() == 1
    assert observed == [1, 1]
    assert buffer.stats().frames == 0
    assert failures == ["camera", "camera"]


def test_stream_break_cancels_inflight_and_queued_recognition() -> None:
    entered, release, completed = threading.Event(), threading.Event(), threading.Event()
    accepted: list[float] = []

    def process(work):
        if work.t == 1:
            entered.set()
            assert release.wait(3)
        if work.is_current:
            accepted.append(work.t)
        if work.t == 3:
            completed.set()

    target = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.5, 0.5), "room", "revision")
    worker = RecognitionWorker(process=process)
    frame = np.zeros((2, 2, 3), dtype=np.uint8)
    buffer = RollingFrameBuffer()
    try:
        worker.sync_targets([target])
        worker.submit_frame(target, frame, buffer, 1)
        assert entered.wait(1)
        worker.submit_frame(target, frame, buffer, 2)
        worker.reset_camera("camera")
        assert worker.snapshot().queued_frames == 0
        worker.submit_frame(target, frame, buffer, 3)
        release.set()
        assert completed.wait(1)
        assert accepted == [3]
    finally:
        release.set()
        assert worker.stop(timeout_s=2)


@pytest.mark.parametrize("ambiguous", [False, True])
def test_disagreeing_or_ambiguous_stable_identity_cannot_overwrite_saved_camera(ambiguous):
    saved = ConnectedCamera(
        camera_id="saved",
        identity_key="mac:02:00:00:00:00:01",
        mac="02:00:00:00:00:01",
        onvif_epr="urn:uuid:original",
        ip="10.0.0.2",
        monitoring_box={"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
    )
    connected = FakeConnectedStore([saved])
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    observations = [
        DiscoveredCamera(
            mac=saved.mac,
            ip="10.0.0.3",
            onvif_epr=saved.onvif_epr if ambiguous else "urn:uuid:other",
            method=DiscoveryMethod.ONVIF,
        )
    ]
    if ambiguous:
        observations.append(
            DiscoveredCamera(
                mac=saved.mac,
                ip="10.0.0.4",
                onvif_epr=saved.onvif_epr,
                method=DiscoveryMethod.ONVIF,
            )
        )
    agent._reconcile_connected(observations)
    assert connected.get("saved") == saved


@pytest.mark.parametrize("identity_source", ["mac", "onvif", "both"])
@pytest.mark.parametrize("legacy_credentials", [False, True])
def test_two_saved_cameras_can_exchange_addresses_without_exchanging_settings(
    tmp_path: Path,
    identity_source: str,
    legacy_credentials: bool,
) -> None:
    path = tmp_path / "connections.json"
    connected = ConnectedCameraStore(path)
    originals = [
        ConnectedCamera(
            camera_id=f"camera-{number}",
            mac=f"02:00:00:00:00:0{number}" if identity_source != "onvif" else None,
            onvif_epr=f"urn:uuid:camera-{number}" if identity_source != "mac" else None,
            ip=f"10.0.0.{number}",
            onvif_xaddr=f"http://10.0.0.{number}/onvif/device_service",
            rtsp_path=f"/stream{number}",
            monitoring_box={"x": 0.1 * number, "y": 0.1, "width": 0.5, "height": 0.5},
        )
        for number in (1, 2)
    ]
    store = FakeStore()
    for camera in originals:
        connected.upsert(camera)
        credential_key = camera.ip if legacy_credentials else camera.identity_key
        assert credential_key is not None
        store.camera_creds[credential_key] = {
            "username": camera.camera_id,
            "password": "fixture-password",
        }
    agent = make_agent(store=store, transport=FakeCycleTransport(), connected_store=connected)
    interrupted: list[set[str]] = []
    agent._event_monitor_manager = SimpleNamespace(interrupt=interrupted.append)

    # Both strong identities are unchanged. Only the DHCP addresses trade places.
    observations = [
        DiscoveredCamera(
            ip=other.ip,
            mac=camera.mac,
            onvif_epr=camera.onvif_epr,
            onvif_xaddr=other.onvif_xaddr,
            method=DiscoveryMethod.ONVIF,
        )
        for camera, other in zip(originals, reversed(originals), strict=True)
    ]
    agent._reconcile_connected(observations)

    restored = ConnectedCameraStore(path)
    assert len(restored.all()) == 2
    for camera, other in zip(originals, reversed(originals), strict=True):
        expected = replace(camera, ip=other.ip, onvif_xaddr=other.onvif_xaddr)
        assert connected.get(camera.camera_id) == restored.get(camera.camera_id) == expected
        assert agent._camera_credentials(expected) == (camera.camera_id, "fixture-password")
    assert interrupted == [{"camera-1"}, {"camera-2"}]
    assert set(store.camera_creds) == {camera.identity_key for camera in originals}


def test_address_swap_commits_both_endpoints_or_neither_on_disk_failure(tmp_path, monkeypatch):
    path = tmp_path / "connections.json"
    connected = ConnectedCameraStore(path)
    originals = [
        ConnectedCamera(
            camera_id=f"camera-{number}",
            mac=f"02:00:00:00:00:0{number}",
            ip=f"10.0.0.{number}",
        )
        for number in (1, 2)
    ]
    for camera in originals:
        connected.upsert(camera)
    attempted: list[list[ConnectedCamera]] = []

    def unavailable_disk(rows):
        attempted.append(list(rows.values()))
        raise OSError("disk full")

    monkeypatch.setattr(connected, "_persist_candidate", unavailable_disk)
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    with pytest.raises(OSError, match="disk full"):
        agent._reconcile_connected(
            [
                DiscoveredCamera(ip=other.ip, mac=camera.mac, method=DiscoveryMethod.SUBNET)
                for camera, other in zip(originals, reversed(originals), strict=True)
            ]
        )
    assert attempted == [
        [
            replace(camera, ip=other.ip)
            for camera, other in zip(originals, reversed(originals), strict=True)
        ]
    ]
    assert connected.all() == ConnectedCameraStore(path).all() == originals


@pytest.mark.parametrize("other_identity", ["ip-only", "shared-onvif"])
def test_new_address_claimed_by_an_ambiguous_saved_camera_is_not_reconciled(
    other_identity: str,
) -> None:
    saved = ConnectedCamera(
        camera_id="saved",
        mac="02:00:00:00:00:01",
        onvif_epr="urn:uuid:original",
        ip="10.0.0.1",
    )
    other = ConnectedCamera(
        camera_id="other",
        ip="10.0.0.2",
        mac="02:00:00:00:00:02" if other_identity == "shared-onvif" else None,
        onvif_epr=saved.onvif_epr if other_identity == "shared-onvif" else None,
    )
    connected = FakeConnectedStore([saved, other])
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    agent._reconcile_connected(
        [
            DiscoveredCamera(
                ip=other.ip,
                mac=saved.mac,
                onvif_epr=saved.onvif_epr,
                method=DiscoveryMethod.ONVIF,
            )
        ]
    )
    assert connected.all() == [saved, other]


@pytest.mark.parametrize("other_observation", ["missing", "conflicting", "ambiguous"])
def test_address_swap_requires_both_cameras_to_be_uniquely_rediscovered(other_observation: str):
    cameras = [
        ConnectedCamera(
            camera_id=f"camera-{number}",
            mac=f"02:00:00:00:00:0{number}",
            onvif_epr=f"urn:uuid:camera-{number}",
            ip=f"10.0.0.{number}",
        )
        for number in (1, 2)
    ]
    connected = FakeConnectedStore(cameras)
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    observations = [
        DiscoveredCamera(
            ip=cameras[1].ip,
            mac=cameras[0].mac,
            onvif_epr=cameras[0].onvif_epr,
            method=DiscoveryMethod.ONVIF,
        )
    ]
    if other_observation != "missing":
        observations.append(
            DiscoveredCamera(
                ip=cameras[0].ip,
                mac=cameras[1].mac,
                onvif_epr=(
                    "urn:uuid:unexpected"
                    if other_observation == "conflicting"
                    else cameras[1].onvif_epr
                ),
                method=DiscoveryMethod.ONVIF,
            )
        )
    if other_observation == "ambiguous":
        observations.append(
            DiscoveredCamera(
                ip="10.0.0.3",
                mac=cameras[1].mac,
                onvif_epr=cameras[1].onvif_epr,
                method=DiscoveryMethod.ONVIF,
            )
        )
    agent._reconcile_connected(observations)
    assert connected.all() == cameras


def test_conflicting_device_observations_at_one_new_address_do_not_replace_saved_endpoints():
    cameras = [
        ConnectedCamera(
            camera_id=f"camera-{number}",
            mac=f"02:00:00:00:00:0{number}",
            ip=f"10.0.0.{number}",
        )
        for number in (1, 2)
    ]
    connected = FakeConnectedStore(cameras)
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    agent._reconcile_connected(
        [
            DiscoveredCamera(ip="10.0.0.3", mac=camera.mac, method=DiscoveryMethod.SUBNET)
            for camera in cameras
        ]
    )
    assert connected.all() == cameras


def test_blocked_address_move_keeps_its_dependent_move_unchanged():
    cameras = [
        ConnectedCamera(
            camera_id=f"camera-{number}",
            mac=f"02:00:00:00:00:0{number}",
            ip=f"10.0.0.{number}",
        )
        for number in (1, 2, 3)
    ]
    connected = FakeConnectedStore(cameras)
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    # A can move only if B moves; B's proposed address still belongs to C,
    # which has not been rediscovered. Neither endpoint may be changed.
    agent._reconcile_connected(
        [
            DiscoveredCamera(ip=other.ip, mac=camera.mac, method=DiscoveryMethod.SUBNET)
            for camera, other in zip(cameras[:2], cameras[1:], strict=True)
        ]
    )
    assert connected.all() == cameras


def test_sleep_fences_capture_and_wake_preserves_saved_configuration():
    saved = ConnectedCamera(
        camera_id="saved",
        identity_key="ip:10.0.0.2",
        ip="10.0.0.2",
        mac=None,
        monitoring_box={"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
    )
    connected = FakeConnectedStore([saved])
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected)
    targets = []
    breaks = []
    agent._apply_reassociations(FakeCycleTransport(), "ag-1")
    agent._event_monitor_manager = SimpleNamespace(
        sync=targets.append, interrupt=lambda: breaks.append(True)
    )
    assert agent.set_system_suspended(True)
    agent._sync_event_monitors()
    assert targets[-1] == []
    assert agent.set_system_suspended(False)
    agent._sync_event_monitors()
    assert targets[-1][0].camera_id == "saved"
    assert len(breaks) == 2
    assert agent._event_ready.is_set()
    assert connected.get("saved") == saved


def test_desktop_suspend_and_resume_are_logged_once_per_change(caplog):
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
    agent._event_monitor_manager = SimpleNamespace(
        sync=lambda _targets: None, interrupt=lambda: None
    )
    with caplog.at_level(logging.INFO, logger="agent.main"):
        for suspended in (True, True, False, False, True):
            assert agent.set_system_suspended(suspended)
    lines = [
        record.getMessage()
        for record in caplog.records
        if record.getMessage().startswith("camera runtime ")
    ]
    assert lines == [
        "camera runtime suspended by desktop",
        "camera runtime resumed by desktop",
        "camera runtime suspended by desktop",
    ]


def test_ip_only_saved_camera_requires_explicit_reassociation_with_new_strong_identity():
    saved = ConnectedCamera(camera_id="saved", identity_key="ip:10.0.0.2", ip="10.0.0.2", mac=None)
    connected = FakeConnectedStore([saved])
    store = FakeStore()
    store.camera_creds[saved.identity_key] = {"username": "u", "password": "p"}
    agent = make_agent(store=store, transport=FakeCycleTransport(), connected_store=connected)
    agent._reconcile_connected(
        [DiscoveredCamera(ip=saved.ip, mac="02:00:00:00:00:01", method=DiscoveryMethod.SUBNET)]
    )
    assert connected.get("saved") == saved
    assert list(store.camera_creds) == [saved.identity_key]


@pytest.mark.parametrize("failure", ["keychain", "config"])
def test_identity_upgrade_failure_keeps_old_saved_login(failure, monkeypatch):
    saved = ConnectedCamera(
        camera_id="saved",
        identity_key="onvif:urn:uuid:camera",
        mac=None,
        onvif_epr="urn:uuid:camera",
        ip="10.0.0.2",
    )
    observed = DiscoveredCamera(
        ip="10.0.0.3",
        mac="02:00:00:00:00:01",
        onvif_epr=saved.onvif_epr,
        method=DiscoveryMethod.ONVIF,
    )
    connected = FakeConnectedStore([saved])
    store = FakeStore()
    store.camera_creds[saved.identity_key] = {"username": "u", "password": "p"}
    agent = make_agent(store=store, transport=FakeCycleTransport(), connected_store=connected)
    if failure == "keychain":

        def failed_copy(identity, aliases, *, retain_aliases=False):
            return store.camera_creds.get(saved.identity_key) if aliases else None

        monkeypatch.setattr(store, "get_camera_credentials_for", failed_copy)
        agent._reconcile_connected([observed])
    else:

        def failed_save(camera):
            raise OSError("disk full")

        monkeypatch.setattr(connected, "upsert_many", failed_save)
        with pytest.raises(OSError, match="disk full"):
            agent._reconcile_connected([observed])
    assert connected.get("saved") == saved
    assert store.camera_creds[saved.identity_key] == {"username": "u", "password": "p"}
