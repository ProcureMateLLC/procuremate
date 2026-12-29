"""Tests for the localhost bridge: shared state, MJPEG framing, and the HTTP
server (Origin allowlist, bridge-token gating, credential validation, connect).

The server tests spin a real loopback ``ThreadingHTTPServer`` on an ephemeral port
and drive it with urllib — all network/camera I/O is injected as fakes, so nothing
touches a real camera or the cloud.
"""

from __future__ import annotations

import http.client
import json
import os
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any, NoReturn

import numpy as np
import pytest

from procuremate_agent.bridge import server as bridge_server_module
from procuremate_agent.bridge.preview import FrameGrabber
from procuremate_agent.bridge.server import (
    MAX_JSON_BODY_BYTES,
    BridgeDeps,
    BridgePortUnavailable,
    BridgeServer,
    BridgeSessionStore,
    allowed_origins,
)
from procuremate_agent.bridge.state import RuntimeState, camera_key
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.discovery.combined import CombinedDiscoveryResult
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.target import TargetResult
from procuremate_agent.inference.event_monitor import LiveCameraFrame

PROD = "https://www.procuremateai.com"
EVIL = "https://evil.example.com"
PREVIEW = "https://frontend-abc123-main-pm-app.vercel.app"
CAM_MAC = "AA:BB:CC:DD:EE:FF"
CAM_KEY = f"mac:{CAM_MAC}"
CAM_ID = "22222222-2222-4222-8222-222222222222"


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------


@dataclass
class FakeStream:
    video_reference: str = "rtsp://u:p@192.168.1.50/stream"
    profile_token: str = "p0"
    manufacturer: str | None = "Acme"
    model: str | None = "Cam-1"
    is_nvr: bool = False


class FakeCap:
    """cv2.VideoCapture-like fake yielding a fixed list of frames then EOF."""

    def __init__(
        self, frames: list[Any], opened: bool = True, *, repeat_last: bool = False
    ) -> None:
        self._frames = list(frames)
        self._opened = opened
        self._repeat_last = repeat_last
        self._last_frame: Any | None = None
        self.released = False
        self.read_count = 0

    def isOpened(self) -> bool:  # noqa: N802 — mirror cv2 API
        return self._opened

    def read(self) -> tuple[bool, Any]:
        self.read_count += 1
        if self._frames:
            self._last_frame = self._frames.pop(0)
            return True, self._last_frame
        if self._repeat_last and self._last_frame is not None:
            time.sleep(0.01)  # model a network camera whose read blocks for the next frame
            return True, self._last_frame
        return False, None

    def release(self) -> None:
        self.released = True


class FakeCredentialStore:
    def __init__(self) -> None:
        self.saved: dict[str, tuple[str, str]] = {}

    def set_camera_credentials_for(self, identity_key: str, username: str, password: str) -> None:
        self.saved[identity_key] = (username, password)

    def get_camera_credentials_for(
        self, identity_key: str, aliases: list[str]
    ) -> dict[str, str] | None:
        value = self.saved.get(identity_key)
        if value is None:
            value = next((self.saved[alias] for alias in aliases if alias in self.saved), None)
        if value is None:
            return None
        return {"username": value[0], "password": value[1]}


def _frame() -> Any:
    return np.arange(8 * 8 * 3, dtype=np.uint8).reshape(8, 8, 3)


def make_discovered(*, manufacturer: str | None = None) -> DiscoveredCamera:
    return DiscoveredCamera(
        ip="192.168.1.50",
        mac=CAM_MAC,
        onvif_xaddr="http://192.168.1.50:80/onvif/device_service",
        manufacturer=manufacturer,
        method=DiscoveryMethod.ONVIF,
    )


def make_conflicting_discovered(epr_suffix: str, ip_suffix: int) -> DiscoveredCamera:
    return DiscoveredCamera(
        ip=f"192.168.1.{ip_suffix}",
        mac=CAM_MAC,
        onvif_epr=f"urn:uuid:{epr_suffix}",
        onvif_xaddr=f"http://192.168.1.{ip_suffix}:80/onvif/device_service",
        method=DiscoveryMethod.ONVIF,
    )


# ---------------------------------------------------------------------------
# state
# ---------------------------------------------------------------------------


class TestRuntimeState:
    def test_camera_key_prefers_mac_then_ip(self) -> None:
        assert camera_key(make_discovered()) == CAM_KEY
        no_mac = DiscoveredCamera(ip="10.0.0.9", method=DiscoveryMethod.ONVIF)
        assert camera_key(no_mac) == "ip:10.0.0.9"

    def test_snapshot_reflects_discovery_and_flags(self) -> None:
        st = RuntimeState(version="0.1.2")
        st.set_scanning(True)
        st.set_discovered([make_discovered()])
        snap = st.snapshot()
        assert snap["running"] is True
        assert snap["version"] == "0.1.2"
        assert snap["scanning"] is True
        assert snap["paired"] is False
        assert snap["monitoring_worker_ready"] is False
        # Starting: not ready, and nothing is wrong yet.
        assert snap["recognition_ready"] is False
        assert snap["recognition_fault"] is None
        assert snap["agent_id"] is None
        assert snap["dropped_results_total"] == 0
        assert snap["dropped_results_since_report"] == 0
        assert len(snap["cameras"]) == 1
        cam = snap["cameras"][0]
        assert cam["key"] == CAM_KEY
        assert cam["identity_key"] == CAM_KEY
        assert cam["onvif_epr"] is None
        assert cam["needs_credentials"] is True
        assert cam["preview_ready"] is False
        assert cam["connected"] is False

        st.set_monitoring_worker_ready(True)
        assert st.snapshot()["monitoring_worker_ready"] is True

        st.set_recognition_state(ready=True, fault=None)
        assert st.snapshot()["recognition_ready"] is True
        assert st.snapshot()["recognition_fault"] is None

    def test_recognition_state_is_starting_ready_or_an_explained_fault(self) -> None:
        st = RuntimeState()

        with pytest.raises(ValueError, match="cannot carry a fault"):
            st.set_recognition_state(ready=True, fault="still broken")
        with pytest.raises(ValueError, match="must explain itself"):
            st.set_recognition_state(ready=False, fault="  ")

        st.set_recognition_state(ready=False, fault="The model could not be loaded.")
        st.set_recognition_state(ready=False, fault=None)
        assert st.snapshot()["recognition_fault"] is None

    def test_snapshot_numbers_identical_cameras_with_stable_real_identifiers(self) -> None:
        st = RuntimeState()
        second = DiscoveredCamera(
            ip="192.168.1.51",
            mac="AA:BB:CC:DD:EE:02",
            manufacturer="Acme",
            model="Cam-1",
            method=DiscoveryMethod.ONVIF,
        )
        first = DiscoveredCamera(
            ip="192.168.1.50",
            mac="AA:BB:CC:DD:EE:01",
            manufacturer="Acme",
            model="Cam-1",
            method=DiscoveryMethod.ONVIF,
        )

        # Discovery order can change between scans. The labels must remain tied
        # to each camera's stable identity, not whichever response arrived first.
        st.set_discovered([second, first])
        initially = st.snapshot()["cameras"]
        st.set_discovered([first, second])
        rescanned = st.snapshot()["cameras"]

        assert [
            (
                camera["discovery_index"],
                camera["discovery_total"],
                camera["ip"],
                camera["mac"],
            )
            for camera in initially
        ] == [
            (1, 2, "192.168.1.50", "AA:BB:CC:DD:EE:01"),
            (2, 2, "192.168.1.51", "AA:BB:CC:DD:EE:02"),
        ]
        assert rescanned == initially

    def test_snapshot_carries_durable_drop_warning_counts(self) -> None:
        st = RuntimeState()

        st.set_drop_warning(total=17, since_report=4)

        snap = st.snapshot()
        assert snap["dropped_results_total"] == 17
        assert snap["dropped_results_since_report"] == 4

    def test_snapshot_carries_actionable_authentication_state(self) -> None:
        st = RuntimeState()

        st.mark_paired("agent-old")
        st.set_authentication_required("Link this Camera Helper again.")
        st.mark_relinking()

        relinking = st.snapshot()
        assert relinking["authentication_required"] == "Link this Camera Helper again."
        assert relinking["paired"] is False
        assert relinking["agent_id"] is None

        st.mark_paired("agent-123")
        assert st.snapshot()["authentication_required"] is None

    def test_pairing_url_published_then_cleared_on_pair(self) -> None:
        st = RuntimeState()
        st.set_pairing_url("https://cloud.test/camera/connect?pair=agent-123")
        assert st.snapshot()["pairing_url"] == "https://cloud.test/camera/connect?pair=agent-123"
        st.mark_paired("agent-123")
        snap = st.snapshot()
        assert snap["paired"] is True
        assert snap["agent_id"] == "agent-123"
        assert snap["pairing_url"] is None

    def test_expired_pairing_url_stays_actionable_until_a_replacement_arrives(self) -> None:
        st = RuntimeState()
        st.set_pairing_url("https://cloud.test/camera/connect?pair=agent-old")

        st.mark_pairing_url_expired()

        expired = st.snapshot()
        assert expired["paired"] is False
        assert expired["pairing_url"] is None
        # Legacy wire key: the desktop supervisor reads "pairing_code_expired"
        # to mean the claim window lapsed. The name must not change.
        assert expired["pairing_code_expired"] is True

        st.set_pairing_url("https://cloud.test/camera/connect?pair=agent-new")

        replaced = st.snapshot()
        assert replaced["pairing_url"] == "https://cloud.test/camera/connect?pair=agent-new"
        assert replaced["pairing_code_expired"] is False

    def test_pairing_refresh_progress_is_exposed_and_cleared_on_pair(self) -> None:
        st = RuntimeState()

        st.set_pairing_refreshing(True)
        assert st.snapshot()["pairing_refreshing"] is True

        st.mark_paired("agent-123")
        assert st.snapshot()["pairing_refreshing"] is False

    def test_set_stream_enriches_without_claiming_a_frame_is_ready(self) -> None:
        st = RuntimeState()
        st.set_discovered([make_discovered()])
        st.set_stream(CAM_KEY, FakeStream(), "admin", "pw")
        cam = st.snapshot()["cameras"][0]
        assert cam["preview_available"] is True
        assert cam["preview_starting"] is False
        assert cam["preview_ready"] is False
        assert cam["needs_credentials"] is False
        assert cam["brand"] == "Acme"
        assert st.get_credentials(CAM_KEY) == ("admin", "pw")

    def test_login_hardware_outranks_what_the_next_scan_advertises(self) -> None:
        st = RuntimeState()
        st.set_discovered([make_discovered(manufacturer="TP-IPC")])
        st.set_stream(CAM_KEY, FakeStream(manufacturer="TP-Link", model="Tapo C200"), "admin", "pw")

        st.set_discovered([make_discovered(manufacturer="TP-IPC")])

        assert st.snapshot()["cameras"][0]["brand"] == "TP-Link"
        assert st.camera_hardware(CAM_KEY) == ("TP-Link", "Tapo C200")

    def test_camera_hardware_of_an_unknown_camera_is_empty(self) -> None:
        st = RuntimeState()
        st.set_discovered([make_discovered(manufacturer="TP-IPC")])

        assert st.camera_hardware(CAM_KEY) == ("TP-IPC", None)
        assert st.camera_hardware("mac:00:00:00:00:00:01") == (None, None)

    def test_third_complete_miss_evicts_camera_and_stream(self) -> None:
        st = RuntimeState()
        st.set_discovered([make_discovered()])
        st.set_stream(CAM_KEY, FakeStream(), "u", "p")

        st.set_discovered([])
        assert [camera["key"] for camera in st.snapshot()["cameras"]] == [CAM_KEY]
        st.set_discovered([])
        assert [camera["key"] for camera in st.snapshot()["cameras"]] == [CAM_KEY]
        st.set_discovered([])

        assert st._streams.get(CAM_KEY) is None
        assert st.snapshot()["cameras"] == []

    def test_unscanned_subnet_host_does_not_increment_miss_count(self) -> None:
        st = RuntimeState()
        subnet_camera = DiscoveredCamera(
            ip="192.168.1.77",
            open_ports=[554],
            method=DiscoveryMethod.SUBNET,
        )
        st.set_discovered([subnet_camera])
        unscanned = CombinedDiscoveryResult(
            [],
            completed_methods=frozenset({DiscoveryMethod.SUBNET}),
            subnet_scanned_hosts=frozenset({"192.168.1.1"}),
        )

        for _ in range(4):
            st.set_discovered(unscanned)

        assert [camera["key"] for camera in st.snapshot()["cameras"]] == [
            subnet_camera.identity_key
        ]

    def test_partial_cloud_observation_updates_successes_without_missing_failures(
        self,
    ) -> None:
        available = DiscoveredCamera(
            ip="nest:available",
            method=DiscoveryMethod.CLOUD,
            requires_credentials=False,
            cloud_provider="nest",
            cloud_device_id="available",
        )
        unavailable = DiscoveredCamera(
            ip="other:unavailable",
            method=DiscoveryMethod.CLOUD,
            requires_credentials=False,
            cloud_provider="other",
            cloud_device_id="unavailable",
        )
        st = RuntimeState()
        st.set_discovered([available, unavailable])
        partial = CombinedDiscoveryResult(
            [available],
            completed_methods=frozenset({DiscoveryMethod.ONVIF, DiscoveryMethod.SUBNET}),
            subnet_scanned_hosts=frozenset(),
        )

        for _ in range(4):
            st.set_discovered(partial)

        assert {camera["identity_key"] for camera in st.snapshot()["cameras"]} == {
            available.identity_key,
            unavailable.identity_key,
        }

    def test_address_change_preserves_credentials_and_connection_but_invalidates_preview(
        self,
    ) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        st = RuntimeState()
        st.set_discovered([make_discovered()])
        st.set_stream(CAM_KEY, FakeStream(), "admin", "pw")
        st.mark_connected(CAM_KEY)
        token = st.reserve_grabber(CAM_KEY)
        assert token is not None
        assert st.store_grabber_frame(token, b"old-jpeg") is True
        grabber = _FakeGrabber()
        assert st.register_grabber(token, grabber) is True

        changed = make_discovered().model_copy(
            update={
                "ip": "192.168.1.99",
                "onvif_xaddr": "http://192.168.1.99:80/onvif/device_service",
            }
        )
        st.set_discovered([changed])

        assert st.get_credentials(CAM_KEY) == ("admin", "pw")
        assert st.fresh_preview(CAM_KEY) is None
        assert CAM_KEY not in st._streams
        assert CAM_KEY not in st._grab_tokens
        assert grabber.stopped is True
        cam = st.snapshot()["cameras"][0]
        assert cam["ip"] == "192.168.1.99"
        assert cam["preview_ready"] is False
        assert cam["connected"] is True

    @pytest.mark.parametrize("address_change", ["ip", "service"])
    def test_discovery_miss_keeps_preview_until_address_changes(self, address_change: str) -> None:
        class FakeGrabber:
            stopped = False

            def stop(self) -> None:
                self.stopped = True

        original = make_discovered()
        state = RuntimeState()
        state.set_discovered([original])
        state.set_stream(CAM_KEY, FakeStream(), "admin", "pw")
        state.mark_connected(CAM_KEY)
        token = state.reserve_grabber(CAM_KEY)
        assert token is not None
        assert state.store_grabber_frame(token, b"jpeg")
        grabber = FakeGrabber()
        assert state.register_grabber(token, grabber)
        connection = state.get_validated_connection(CAM_KEY)
        assert connection is not None

        missing = original.model_copy(
            update={
                "onvif_xaddr": None,
                "method": DiscoveryMethod.SUBNET,
            }
        )
        state.set_discovered([missing])
        kept = state.get_validated_connection(CAM_KEY)
        assert kept is not None
        assert kept[0].onvif_xaddr == original.onvif_xaddr
        assert kept[1:] == connection[1:]
        assert state._frames[CAM_KEY] == b"jpeg"
        assert state._grabbers[CAM_KEY] is grabber
        assert grabber.stopped is False

        state.set_discovered([original])
        assert state.get_validated_connection(CAM_KEY) is not None
        assert grabber.stopped is False

        changed = original.model_copy(
            update=(
                {"ip": "192.168.1.99", "onvif_xaddr": None}
                if address_change == "ip"
                else {"onvif_xaddr": "http://192.168.1.50:8080/onvif/device_service"}
            )
        )
        state.set_discovered([changed])
        assert state.get_validated_connection(CAM_KEY) is None
        assert CAM_KEY not in state._frames
        assert CAM_KEY not in state._grabbers
        assert grabber.stopped is True
        assert state.get_credentials(CAM_KEY) == ("admin", "pw")

    @pytest.mark.parametrize("initial_identity", ["ip", "onvif"])
    def test_identity_promotion_moves_all_runtime_state_to_mac_key(
        self, initial_identity: str
    ) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        epr = "urn:uuid:promoted-camera" if initial_identity == "onvif" else None
        initial = DiscoveredCamera(
            ip="192.168.1.50",
            onvif_epr=epr,
            onvif_xaddr="http://192.168.1.50:80/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        promoted = DiscoveredCamera(
            ip=initial.ip,
            mac=CAM_MAC,
            onvif_epr=epr,
            onvif_xaddr=initial.onvif_xaddr,
            method=DiscoveryMethod.ONVIF,
        )
        old_key = initial.identity_key
        stream = FakeStream()
        grabber = _FakeGrabber()
        st = RuntimeState()
        st.set_discovered([initial])
        st.set_stream(old_key, stream, "admin", "pw")
        st.mark_connected(old_key)
        token = st.reserve_grabber(old_key)
        assert token is not None
        assert st.store_grabber_frame(token, b"jpeg") is True
        assert st.register_grabber(token, grabber) is True
        st._cams[old_key].complete_misses = 2

        st.set_discovered([promoted])

        assert list(st._cams) == [CAM_KEY]
        assert st._cams[CAM_KEY].complete_misses == 0
        assert st._streams == {CAM_KEY: stream}
        assert st._creds == {CAM_KEY: ("admin", "pw")}
        assert st._connected == {CAM_KEY}
        assert st._frames == {CAM_KEY: b"jpeg"}
        assert st._grab_tokens == {CAM_KEY: token}
        assert st._grab_token_keys == {token: CAM_KEY}
        assert st._grabbers == {CAM_KEY: grabber}
        assert grabber.stopped is False
        assert st.store_grabber_frame(token, b"promoted-jpeg") is True
        assert st._frames == {CAM_KEY: b"promoted-jpeg"}
        assert old_key not in st._frames
        assert st.snapshot()["cameras"] == [
            {
                "key": CAM_KEY,
                "identity_key": CAM_KEY,
                "discovery_index": 1,
                "discovery_total": 1,
                "ip": "192.168.1.50",
                "mac": CAM_MAC,
                "onvif_epr": epr,
                "onvif_xaddr": "http://192.168.1.50:80/onvif/device_service",
                "brand": "Acme",
                "model": "Cam-1",
                "needs_credentials": False,
                "preview_available": True,
                "preview_starting": False,
                "preview_ready": True,
                "connected": True,
                "monitoring_configured": False,
                "cloud_provider": None,
                "watch_state": None,
                "view_only": False,
                "view_authorized": False,
            }
        ]

        st.set_discovered([initial])
        assert list(st._cams) == [CAM_KEY]
        assert st._streams == {CAM_KEY: stream}
        assert st._creds == {CAM_KEY: ("admin", "pw")}

        st.set_discovered([])
        st.set_discovered([])
        assert list(st._cams) == [CAM_KEY]
        st.set_discovered([])
        assert st.snapshot()["cameras"] == []
        assert grabber.stopped is True

    def test_identity_promotion_preserves_conflicting_camera_isolation(self) -> None:
        initial_a = DiscoveredCamera(
            ip="192.168.1.50",
            onvif_epr="urn:uuid:camera-a",
            onvif_xaddr="http://192.168.1.50:80/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        initial_b = DiscoveredCamera(
            ip="192.168.1.51",
            onvif_epr="urn:uuid:camera-b",
            onvif_xaddr="http://192.168.1.51:80/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        promoted_a = make_conflicting_discovered("camera-a", 50)
        promoted_b = make_conflicting_discovered("camera-b", 51)
        key_a = initial_a.identity_key
        key_b = initial_b.identity_key
        stream_a = FakeStream(video_reference="rtsp://camera-a")
        stream_b = FakeStream(video_reference="rtsp://camera-b")
        st = RuntimeState()
        st.set_discovered([initial_a, initial_b])
        st.set_stream(key_a, stream_a, "alice", "a-secret")
        st.set_stream(key_b, stream_b, "bob", "b-secret")
        token_a = st.reserve_grabber(key_a)
        token_b = st.reserve_grabber(key_b)
        assert token_a is not None
        assert token_b is not None
        assert st.store_grabber_frame(token_a, b"a-jpeg") is True
        assert st.store_grabber_frame(token_b, b"b-jpeg") is True

        st.set_discovered([promoted_b, promoted_a])

        assert {camera["onvif_epr"]: camera["key"] for camera in st.snapshot()["cameras"]} == {
            "urn:uuid:camera-a": CAM_KEY,
            "urn:uuid:camera-b": key_b,
        }
        assert st._streams == {CAM_KEY: stream_a, key_b: stream_b}
        assert st._creds == {
            CAM_KEY: ("alice", "a-secret"),
            key_b: ("bob", "b-secret"),
        }
        assert st._frames == {CAM_KEY: b"a-jpeg", key_b: b"b-jpeg"}

    def test_conflicting_canonical_identities_get_deterministic_collision_safe_keys(
        self,
    ) -> None:
        camera_a = make_conflicting_discovered("camera-a", 50)
        camera_b = make_conflicting_discovered("camera-b", 51)

        forward = RuntimeState()
        forward.set_discovered([camera_a, camera_b])
        reverse = RuntimeState()
        reverse.set_discovered([camera_b, camera_a])

        forward_keys = {
            camera["onvif_epr"]: camera["key"] for camera in forward.snapshot()["cameras"]
        }
        reverse_keys = {
            camera["onvif_epr"]: camera["key"] for camera in reverse.snapshot()["cameras"]
        }
        assert (
            forward_keys
            == reverse_keys
            == {
                "urn:uuid:camera-a": CAM_KEY,
                "urn:uuid:camera-b": "onvif:urn:uuid:camera-b",
            }
        )
        assert all(camera["identity_key"] == CAM_KEY for camera in forward.snapshot()["cameras"])
        assert forward.get_camera(CAM_KEY) is not None
        assert forward.get_camera("onvif:urn:uuid:camera-b") is not None

    def test_collision_safe_key_survives_a_partial_conflicting_observation(self) -> None:
        camera_a = make_conflicting_discovered("camera-a", 50)
        camera_b = make_conflicting_discovered("camera-b", 51)
        alternate_key = "onvif:urn:uuid:camera-b"
        st = RuntimeState()
        st.set_discovered([camera_a, camera_b])
        st.set_stream(alternate_key, FakeStream(), "admin", "pw")

        st.set_discovered([camera_b])

        assert st.get_credentials(alternate_key) == ("admin", "pw")
        assert {camera["onvif_epr"]: camera["key"] for camera in st.snapshot()["cameras"]} == {
            "urn:uuid:camera-a": CAM_KEY,
            "urn:uuid:camera-b": alternate_key,
        }

    def test_new_conflict_does_not_claim_existing_canonical_key_by_order(self) -> None:
        camera_a = make_conflicting_discovered("camera-a", 50)
        camera_b = make_conflicting_discovered("camera-b", 51)
        st = RuntimeState()
        st.set_discovered([camera_a])
        st.set_stream(CAM_KEY, FakeStream(), "admin", "pw")

        st.set_discovered([camera_b, camera_a])

        assert st.get_credentials(CAM_KEY) == ("admin", "pw")
        assert {camera["onvif_epr"]: camera["key"] for camera in st.snapshot()["cameras"]} == {
            "urn:uuid:camera-a": CAM_KEY,
            "urn:uuid:camera-b": "onvif:urn:uuid:camera-b",
        }


# ---------------------------------------------------------------------------
# preview
# ---------------------------------------------------------------------------


class TestFrameGrabber:
    @pytest.mark.parametrize("opened", [True, False])
    def test_rejected_login_stops_before_another_capture(self, opened: bool) -> None:
        from procuremate_agent.cameras.rtsp_login import LoginCheck

        cap = FakeCap([_frame()] if opened else [], opened=opened)
        captures: list[str] = []
        checks: list[tuple[Any, ...]] = []
        unavailable: list[bool] = []
        exited: list[bool] = []
        delays: list[float] = []

        def capture(reference: str) -> FakeCap:
            captures.append(reference)
            return cap

        def rejected(*args: Any) -> LoginCheck:
            assert cap.released
            assert unavailable == [True]
            checks.append(args)
            return LoginCheck.REJECTED

        count = FrameGrabber(
            "rtsp://camera%40user:typo%3Apass@[::1]:8554/selected?channel=2",
            lambda _jpeg: None,
            capture_factory=capture,
            encode_jpeg=lambda _frame: b"jpeg",
            check_login=rejected,
            sleep=delays.append,
            on_unavailable=lambda: unavailable.append(True),
            on_exit=lambda: exited.append(True),
        ).run()

        assert count == int(opened)
        assert len(captures) == 1
        assert checks == [("::1", 8554, "camera@user", "typo:pass", "/selected?channel=2")]
        assert delays == []
        assert exited == [True]

    @pytest.mark.parametrize("first_verdict", ["accepted", "unknown"])
    def test_rechecks_login_after_a_later_interruption(self, first_verdict: str) -> None:
        from procuremate_agent.cameras.rtsp_login import LoginCheck

        caps = [FakeCap([_frame()]), FakeCap([_frame()])]
        opened: list[str] = []
        checks: list[tuple[Any, ...]] = []
        verdicts = iter((LoginCheck(first_verdict), LoginCheck.REJECTED))

        def capture(reference: str) -> FakeCap:
            opened.append(reference)
            return caps[len(opened) - 1]

        def check(*args: Any) -> LoginCheck:
            checks.append(args)
            return next(verdicts)

        assert (
            FrameGrabber(
                "rtsp://user:pass@127.0.0.1/stream2",
                lambda _jpeg: None,
                capture_factory=capture,
                encode_jpeg=lambda _frame: b"jpeg",
                check_login=check,
                fps=0,
                sleep=lambda _seconds: None,
            ).run()
            == 2
        )
        assert len(opened) == 2
        assert len(checks) == 2
        assert all(cap.released for cap in caps)

    def test_successful_preview_never_rechecks_its_login(self) -> None:
        cap = FakeCap([_frame()])
        assert (
            FrameGrabber(
                "rtsp://user:pass@127.0.0.1/stream2",
                lambda _jpeg: None,
                capture_factory=lambda _ref: cap,
                encode_jpeg=lambda _frame: b"jpeg",
                check_login=lambda *_args: pytest.fail("no failed stream to check"),
                max_frames=1,
            ).run()
            == 1
        )

    def test_stores_one_jpeg_per_frame_then_releases(self) -> None:
        cap = FakeCap([_frame(), _frame()])
        frames: list[bytes] = []
        n = FrameGrabber(
            "rtsp://x",
            frames.append,
            capture_factory=lambda _ref: cap,
            encode_jpeg=lambda _f: b"\xff\xd8jpeg\xff\xd9",  # fake JPEG bytes
            sleep=lambda _s: None,
            max_frames=2,
        ).run()
        assert n == 2
        assert len(frames) == 2
        assert cap.released is True

    def test_drains_source_frames_while_capping_jpeg_publication(self) -> None:
        cap = FakeCap([_frame(), _frame(), _frame(), _frame()])
        frames: list[bytes] = []
        encoded: list[Any] = []
        timestamps = iter((0.0, 0.02, 0.04, 0.14))

        def encode(frame: Any) -> bytes:
            encoded.append(frame)
            return b"jpeg"

        count = FrameGrabber(
            "rtsp://x",
            frames.append,
            capture_factory=lambda _ref: cap,
            encode_jpeg=encode,
            fps=8,
            clock=lambda: next(timestamps),
            max_reads=4,
            max_reconnect_attempts=0,
        ).run()

        # All four source frames were consumed, preventing an RTSP backlog, but
        # only the first and newest due frame paid the JPEG encoding cost.
        assert cap.read_count == 4
        assert count == 2
        assert len(encoded) == 2
        assert frames == [b"jpeg", b"jpeg"]

    def test_unopenable_stream_stores_nothing(self) -> None:
        cap = FakeCap([], opened=False)
        frames: list[bytes] = []
        n = FrameGrabber(
            "rtsp://x",
            frames.append,
            capture_factory=lambda _ref: cap,
            encode_jpeg=lambda _f: b"x",
            sleep=lambda _s: None,
            max_reconnect_attempts=0,
        ).run()
        assert n == 0
        assert frames == []
        assert cap.released is True

    def test_reopens_after_read_failure_and_continues(self) -> None:
        first = FakeCap([_frame()])  # one frame, then a transient read failure
        second = FakeCap([_frame()])
        captures = iter((first, second))
        frames: list[bytes] = []
        reconnect_delays: list[float] = []
        n = FrameGrabber(
            "rtsp://x",
            frames.append,
            capture_factory=lambda _ref: next(captures),
            encode_jpeg=lambda _f: b"\xff\xd8\xff\xd9",
            sleep=reconnect_delays.append,
            fps=0,
            reconnect_delay_s=1.0,
            max_frames=2,
        ).run()
        assert n == 2
        assert frames == [b"\xff\xd8\xff\xd9", b"\xff\xd8\xff\xd9"]
        assert reconnect_delays == [1.0]
        assert first.released is True
        assert second.released is True

    def test_unopenable_stream_honors_reconnect_limit(self) -> None:
        captures = [FakeCap([], opened=False), FakeCap([], opened=False)]
        reconnect_delays: list[float] = []
        n = FrameGrabber(
            "rtsp://x",
            lambda _jpeg: None,
            capture_factory=lambda _ref: captures.pop(0),
            encode_jpeg=lambda _f: b"x",
            sleep=reconnect_delays.append,
            reconnect_delay_s=2.0,
            max_reconnect_attempts=1,
        ).run()
        assert n == 0
        assert reconnect_delays == [2.0]
        assert captures == []

    def test_capture_exception_is_contained_and_marks_preview_unavailable(self) -> None:
        exited: list[bool] = []
        unavailable: list[bool] = []

        def fail_capture(_ref: str) -> FakeCap:
            raise RuntimeError("camera backend failed")

        count = FrameGrabber(
            "rtsp://x",
            lambda _jpeg: None,
            capture_factory=fail_capture,
            encode_jpeg=lambda _frame: b"jpeg",
            max_reconnect_attempts=0,
            on_unavailable=lambda: unavailable.append(True),
            on_exit=lambda: exited.append(True),
        ).run()

        assert count == 0
        assert unavailable == [True]
        assert exited == [True]

    def test_reconnect_resolves_a_fresh_cloud_stream_url(self) -> None:
        references = iter(("rtsp://u:old@127.0.0.1/one", "rtsp://u:new@127.0.0.1/two"))
        opened: list[str] = []
        captures = iter((FakeCap([]), FakeCap([_frame()])))

        def capture(reference: str) -> FakeCap:
            opened.append(reference)
            return next(captures)

        count = FrameGrabber(
            lambda: next(references),
            lambda _jpeg: None,
            capture_factory=capture,
            check_login=lambda *_args: pytest.fail("cloud provider must refresh its own URL"),
            encode_jpeg=lambda _frame: b"jpeg",
            sleep=lambda _seconds: None,
            fps=0,
            max_frames=1,
            max_reconnect_attempts=1,
        ).run()

        assert count == 1
        assert opened == ["rtsp://u:old@127.0.0.1/one", "rtsp://u:new@127.0.0.1/two"]


# ---------------------------------------------------------------------------
# server (loopback integration)
# ---------------------------------------------------------------------------


@pytest.fixture
def served(tmp_path):  # type: ignore[no-untyped-def]
    state = RuntimeState(version="0.1.2", bridge_token="secret-token")
    state.set_discovered([make_discovered()])
    cred = FakeCredentialStore()
    connected = ConnectedCameraStore(tmp_path / "connected.json")
    pairing_refreshes: list[bool] = []
    scan_requests: list[bool] = []
    browser_assertions: list[str] = []
    show_requests: list[bool] = []
    workspace_switches: list[bool] = []
    desktop_shutdowns: list[str] = []
    login_confirmations: list[set[str]] = []

    def fake_resolve(xaddr: str, username: str, password: str) -> FakeStream:
        if password == "wrong":
            raise RuntimeError("auth failed")
        return FakeStream()

    def fake_capture(ref: str):  # type: ignore[no-untyped-def]
        # Model the real camera: a bad login is rejected at the stream layer too,
        # so neither the ONVIF URL nor any RTSP-probe URL carrying the wrong
        # password opens. (Without this, the new RTSP fallback would "succeed" on
        # a wrong password because a blanket fake opens every URL.)
        if "wrong" in ref:
            return FakeCap([], opened=False)
        return FakeCap([_frame(), _frame()], repeat_last=True)

    deps = BridgeDeps(
        state,
        resolve_stream=fake_resolve,
        credential_store=cred,
        connected_store=connected,
        capture_factory=fake_capture,
        request_new_pairing_code=lambda: pairing_refreshes.append(True) or True,
        request_scan_now=lambda: scan_requests.append(True) or True,
        authorize_browser=lambda assertion: (
            browser_assertions.append(assertion) or (time.time() + 300)
        ),
        request_show_window=lambda: show_requests.append(True) or True,
        desktop_token="desktop-control-token-that-is-long-enough",
        request_desktop_shutdown=lambda reason: desktop_shutdowns.append(reason) or True,
        request_desktop_workspace_switch=lambda: workspace_switches.append(True) or (True, None),
        on_camera_login_confirmed=lambda ids: login_confirmations.append(set(ids)),
    )
    server = BridgeServer(deps, host="127.0.0.1", port=0)
    port = server.start()
    assert port is not None
    yield {
        "port": port,
        "server": server,
        "deps": deps,
        "state": state,
        "cred": cred,
        "connected": connected,
        "pairing_refreshes": pairing_refreshes,
        "scan_requests": scan_requests,
        "browser_assertions": browser_assertions,
        "show_requests": show_requests,
        "workspace_switches": workspace_switches,
        "desktop_shutdowns": desktop_shutdowns,
        "login_confirmations": login_confirmations,
    }
    server.stop()


def _req(
    port: int,
    path: str,
    *,
    method: str = "GET",
    origin: str | None = PROD,
    token_header: str | None = None,
    session_header: str | None = None,
    body: dict[str, Any] | None = None,
    request_headers: dict[str, str] | None = None,
) -> tuple[int, bytes, dict[str, str]]:
    url = f"http://127.0.0.1:{port}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if origin is not None:
        req.add_header("Origin", origin)
    if token_header is not None:
        req.add_header("X-Bridge-Token", token_header)
    if session_header is not None:
        req.add_header("X-Bridge-Session", session_header)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    for name, value in (request_headers or {}).items():
        req.add_header(name, value)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read(), dict(e.headers)


def _paired_session(served: dict[str, Any]) -> str:
    served["state"].mark_paired("11111111-1111-4111-8111-111111111111")
    status, body, _ = _req(
        served["port"],
        "/authorize",
        method="POST",
        origin=PROD,
        body={"assertion": "signed-cloud-assertion"},
    )
    assert status == 200
    session = json.loads(body)["session"]
    assert isinstance(session, str)
    return session


def _rendered_setup_unavailable(reason: str) -> NoReturn:
    if os.environ.get("PROCUREMATE_REQUIRE_RENDERED_SETUP") == "1":
        pytest.fail(
            f"{reason}. CI sets PROCUREMATE_REQUIRE_RENDERED_SETUP=1, "
            "so the rendered setup page must run there."
        )
    pytest.skip(reason)


def test_rendered_setup_is_required_when_ci_says_so(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PROCUREMATE_REQUIRE_RENDERED_SETUP", "1")
    with pytest.raises(pytest.fail.Exception, match="PROCUREMATE_REQUIRE_RENDERED_SETUP=1"):
        _rendered_setup_unavailable("x")

    monkeypatch.delenv("PROCUREMATE_REQUIRE_RENDERED_SETUP")
    with pytest.raises(pytest.skip.Exception, match="^x$"):
        _rendered_setup_unavailable("x")


@pytest.mark.parametrize(
    "preview_mode",
    ["", "fast", "slow", "scanning", "unavailable", "hung", "closing", "closing-state"],
)
def test_saved_setup_layout_under_real_csp(served, preview_mode: str) -> None:  # type: ignore[no-untyped-def]
    """Exercise actual CSS/CSP in Chromium with synthetic camera state and pixels."""
    node = shutil.which("node")
    if node is None:
        _rendered_setup_unavailable(
            "Node and Playwright Chromium are required for rendered setup QA"
        )
    result = subprocess.run(  # noqa: S603
        [
            node,
            str(Path(__file__).with_name("setup_layout.cjs")),
            f"http://127.0.0.1:{served['port']}",
            preview_mode,
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if result.returncode == 77:
        _rendered_setup_unavailable(result.stdout.strip())
    assert result.returncode == 0, result.stderr or result.stdout
    if preview_mode:
        print(result.stdout.strip())


class TestStateEndpoint:
    def test_desktop_live_frame_reads_the_existing_monitor(self, served) -> None:  # type: ignore[no-untyped-def]
        agent_id = "11111111-1111-4111-8111-111111111111"
        camera_id = CAM_ID
        served["state"].mark_paired(agent_id)
        requested: list[str] = []
        captured = time.time() - 0.5
        served["deps"].live_frame = lambda camera: (
            requested.append(camera) or LiveCameraFrame("live", b"\xff\xd8jpeg", captured)
        )
        path = f"/desktop/live-frame/{camera_id}?agentId={agent_id}"
        assert _req(served["port"], path, token_header="secret-token")[0] == 403
        assert requested == []
        status, body, headers = _req(
            served["port"],
            path,
            origin=None,
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )
        assert status == 200
        payload = json.loads(body)
        assert payload["cameraId"] == camera_id
        assert payload["state"] == "live"
        assert payload["dataUrl"] == "data:image/jpeg;base64,/9hqcGVn"
        assert payload["capturedAt"]
        assert headers["Cache-Control"] == "no-store"
        assert requested == [camera_id]
        assert not served["state"].preview_grabber_active(CAM_KEY)

    @pytest.mark.parametrize(
        "reason", ["unpaired", "wrong_agent", "invalid_camera", "relinked", "stale", "oversized"]
    )
    def test_desktop_live_frame_fails_closed(self, served, reason: str) -> None:  # type: ignore[no-untyped-def]
        agent_id = "11111111-1111-4111-8111-111111111111"
        camera_id = CAM_ID
        served["state"].mark_paired(
            "33333333-3333-4333-8333-333333333333" if reason == "wrong_agent" else agent_id
        )
        if reason == "unpaired":
            served["state"].mark_relinking()
        if reason == "invalid_camera":
            camera_id = "not-a-camera"

        def live_frame(_camera: str) -> LiveCameraFrame:
            if reason == "relinked":
                served["state"].mark_paired("33333333-3333-4333-8333-333333333333")
            return LiveCameraFrame(
                "live",
                b"x" * (3 * 1024 * 1024) if reason == "oversized" else b"jpeg",
                time.time() - (10 if reason == "stale" else 0.1),
            )

        served["deps"].live_frame = live_frame
        status, body, _ = _req(
            served["port"],
            f"/desktop/live-frame/{camera_id}?agentId={agent_id}",
            origin=None,
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )
        assert status == (422 if reason == "invalid_camera" else 200)
        assert "dataUrl" not in json.loads(body)

    def test_allowed_origin_gets_state_and_token(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(served["port"], "/state")
        assert status == 200
        data = json.loads(body)
        assert data["bridge_token"] == "secret-token"
        assert data["version"] == "0.1.2"
        assert len(data["cameras"]) == 1

    def test_disallowed_origin_is_forbidden(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(served["port"], "/state", origin=EVIL)
        assert status == 403
        assert b"forbidden_origin" in body

    def test_same_origin_browser_get_without_origin_gets_paired_state(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].mark_paired("11111111-1111-4111-8111-111111111111")
        local_origin = f"http://127.0.0.1:{served['port']}"
        authorize_status, authorize_body, _ = _req(
            served["port"],
            "/authorize",
            method="POST",
            origin=local_origin,
            body={"assertion": "signed-cloud-assertion"},
        )
        assert authorize_status == 200
        session = json.loads(authorize_body)["session"]

        status, body, _ = _req(
            served["port"],
            "/state",
            origin=None,
            session_header=session,
            request_headers={
                "Sec-Fetch-Site": "same-origin",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Dest": "empty",
            },
        )

        assert status == 200
        assert json.loads(body)["agent_id"] == "11111111-1111-4111-8111-111111111111"

    def test_retired_identity_route_returns_not_found(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].mark_paired("11111111-1111-4111-8111-111111111111")

        status, body, _ = _req(served["port"], "/identity")

        assert status == 404
        assert json.loads(body) == {"error": "not_found"}

    def test_desktop_state_uses_its_private_control_boundary(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].mark_paired("11111111-1111-4111-8111-111111111111")

        denied_status, denied_body, _ = _req(
            served["port"],
            "/desktop/state",
            origin=None,
        )
        status, body, _ = _req(
            served["port"],
            "/desktop/state",
            origin=None,
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert denied_status == 403
        assert json.loads(denied_body)["error"] == "desktop_authorization_required"
        assert status == 200
        data = json.loads(body)
        assert data["agent_id"] == "11111111-1111-4111-8111-111111111111"
        assert "bridge_token" not in data

    def test_desktop_shutdown_requires_the_private_control_token(self, served) -> None:  # type: ignore[no-untyped-def]
        denied_status, _, _ = _req(
            served["port"],
            "/desktop/shutdown",
            method="POST",
            origin=None,
            body={},
        )
        status, body, _ = _req(
            served["port"],
            "/desktop/shutdown",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert denied_status == 403
        assert status == 200
        assert json.loads(body) == {"ok": True}
        assert served["desktop_shutdowns"] == ["unknown"]

    @pytest.mark.parametrize(
        "query,expected",
        [
            ("?reason=app_quit", "app_quit"),
            ("?reason=update", "update"),
            ("?reason=restart", "restart"),
            ("?reason=system_shutdown", "system_shutdown"),
            ("?reason=user_logoff", "user_logoff"),
            ("?reason=signal", "signal"),
            ("?reason=unknown", "unknown"),
            ("?reason=evil", "unknown"),
            ("?reason=", "unknown"),
            ("?reason=update&reason=restart", "unknown"),
            ("?reason=&reason=app_quit", "unknown"),
            ("", "unknown"),
        ],
    )
    def test_desktop_shutdown_passes_only_a_bounded_stop_reason(
        self, served, query: str, expected: str
    ) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(
            served["port"],
            f"/desktop/shutdown{query}",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )
        assert status == 200
        assert json.loads(body) == {"ok": True}
        assert served["desktop_shutdowns"] == [expected]

    def test_shutdown_query_needs_control_token(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(
            served["port"],
            "/desktop/shutdown?reason=system_shutdown",
            method="POST",
            origin=None,
            body={},
        )
        assert status == 403
        assert json.loads(body)["error"] == "desktop_authorization_required"
        assert served["desktop_shutdowns"] == []

    def test_desktop_workspace_switch_requires_private_control_and_explicit_callback(
        self, served
    ) -> None:  # type: ignore[no-untyped-def]
        denied_status, _, _ = _req(
            served["port"],
            "/desktop/workspace-switch",
            method="POST",
            origin=None,
            body={},
        )
        status, body, _ = _req(
            served["port"],
            "/desktop/workspace-switch",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert denied_status == 403
        assert status == 200
        assert json.loads(body) == {"ok": True}
        assert served["workspace_switches"] == [True]

    @pytest.mark.parametrize(
        "path",
        [
            "/desktop/shutdown",
            "/desktop/shutdown?reason=system_shutdown",
            "/desktop/workspace-switch",
        ],
    )
    def test_desktop_control_rejects_oversized_body_without_running_callback(
        self, served, path: str
    ) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(
            served["port"],
            path,
            method="POST",
            origin=None,
            body={"padding": "x" * MAX_JSON_BODY_BYTES},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert status == 413
        assert json.loads(body) == {"error": "payload_too_large"}
        assert served["desktop_shutdowns"] == []
        assert served["workspace_switches"] == []

    @pytest.mark.parametrize(
        "reason",
        ["pending_evidence", "capture_wont_stop", "not_paired", "internal"],
    )
    def test_desktop_workspace_switch_returns_only_the_safe_refusal_reason(
        self, served, reason: str
    ) -> None:  # type: ignore[no-untyped-def]
        served["deps"].request_desktop_workspace_switch = lambda: (False, reason)

        status, body, _ = _req(
            served["port"],
            "/desktop/workspace-switch",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert status == 409
        assert json.loads(body) == {
            "ok": False,
            "error": "workspace_switch_rejected",
            "reason": reason,
        }

    def test_desktop_workspace_switch_collapses_foreign_or_exception_details(self, served) -> None:  # type: ignore[no-untyped-def]
        served["deps"].request_desktop_workspace_switch = lambda: (False, "secret-detail")
        status, body, _ = _req(
            served["port"],
            "/desktop/workspace-switch",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert status == 409
        assert json.loads(body)["reason"] == "internal"
        assert b"secret-detail" not in body

        def fail_switch() -> tuple[bool, str | None]:
            raise RuntimeError("private exception detail")

        served["deps"].request_desktop_workspace_switch = fail_switch
        status, body, _ = _req(
            served["port"],
            "/desktop/workspace-switch",
            method="POST",
            origin=None,
            body={},
            request_headers={"X-Desktop-Token": "desktop-control-token-that-is-long-enough"},
        )

        assert status == 409
        assert json.loads(body)["reason"] == "internal"
        assert b"private exception detail" not in body

    def test_show_route_restores_the_native_window_then_serves_status(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(served["port"], "/show", origin=None)

        assert status == 200  # urllib followed /show -> /
        assert b"Camera Helper is running" in body
        assert served["show_requests"] == [True]

    def test_retired_workspace_switch_route_does_not_open_native_window(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(served["port"], "/show/workspace-switch", origin=None)

        assert status == 404
        assert json.loads(body) == {"error": "not_found"}
        assert served["show_requests"] == []

    def test_paired_state_requires_a_cloud_verified_browser_session(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].mark_paired("11111111-1111-4111-8111-111111111111")
        status, body, _ = _req(served["port"], "/state")
        assert status == 403
        assert json.loads(body)["error"] == "workspace_authorization_required"

        status, body, _ = _req(
            served["port"],
            "/authorize",
            method="POST",
            body={"assertion": "signed-cloud-assertion"},
        )
        assert status == 200
        authorization = json.loads(body)
        session = authorization["session"]
        assert authorization["expires_at"] >= time.time() + (29 * 60)
        assert served["browser_assertions"] == ["signed-cloud-assertion"]

        status, body, _ = _req(
            served["port"],
            "/state",
            session_header=session,
        )
        assert status == 200
        data = json.loads(body)
        assert len(data["cameras"]) == 1
        assert "bridge_token" not in data


def test_view_only_loopback_can_preview_and_close_but_cannot_connect_reassign_or_remove(
    served, monkeypatch
):
    deps, state, connected = served["deps"], served["state"], served["connected"]
    port = served["port"]
    state.mark_paired("viewer")
    session = deps.bridge_sessions.issue(time.time() + 60, "viewer")
    grants = []
    shared_id = "66666666-6666-4666-8666-666666666666"
    replacement_id = "77777777-7777-4777-8777-777777777777"

    def enable(assertion, key):
        grants.append((assertion, key))
        connected.upsert(
            ConnectedCamera(
                camera_id=shared_id, mac=CAM_MAC, ip="192.168.1.50", counting_owner="original"
            )
        )
        state.restore_connected(connected.all(include_view_only=True))
        state.authorize_view(key, time.time() + 60)
        return None

    deps.enable_camera_view = enable
    payload = {"assertion": "signed-camera-view-assertion-only-12345", "key": CAM_KEY}
    assert _req(port, "/view-only", method="POST", body=payload)[0] == 403
    assert grants == []
    assert _req(port, "/view-only", method="POST", session_header=session, body=payload)[0] == 200
    assert len(grants) == 1 and connected.all() == []
    result = _req(
        port,
        "/credentials",
        method="POST",
        session_header=session,
        body={"key": CAM_KEY, "username": "u", "password": "correct"},
    )
    assert json.loads(result[1])["ok"] is True
    deadline = time.monotonic() + 2
    while not state.has_fresh_preview(CAM_KEY) and time.monotonic() < deadline:
        time.sleep(0.005)
    assert state.has_fresh_preview(CAM_KEY)
    assert state.snapshot()["cameras"][0]["view_only"] is True
    assert served["login_confirmations"] == []
    box = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}
    for path, body in [
        ("/connect", {"key": CAM_KEY, "camera_id": shared_id, "monitoring_box": box}),
        ("/connect", {"key": CAM_KEY, "camera_id": replacement_id, "monitoring_box": box}),
        ("/reconnect/prepare", {"key": CAM_KEY}),
        ("/disconnect", {"camera_id": shared_id}),
    ]:
        status, data, _headers = _req(port, path, method="POST", session_header=session, body=body)
        assert status == 409 and json.loads(data)["error"] == "camera_view_only"
    stopped, _body, _headers = _req(
        port, "/preview/stop", method="POST", session_header=session, body={"key": CAM_KEY}
    )
    assert stopped == 200
    assert not state.has_fresh_preview(CAM_KEY)
    assert not state.preview_grabber_active(CAM_KEY)
    assert connected.get(shared_id).counting_owner == "original"
    monkeypatch.setattr(state, "_view_clock", lambda: time.time() + 3600)
    assert (
        _req(port, "/preview/start", method="POST", session_header=session, body={"key": CAM_KEY})[
            0
        ]
        == 409
    )
    assert (
        _req(
            port,
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "u", "password": "correct"},
        )[0]
        == 409
    )
    assert _req(port, f"/snapshot/{CAM_KEY}?session={session}")[0] == 403


class TestBridgeSessionStore:
    def test_sessions_expire_and_can_be_revoked_together(self) -> None:
        now = [100.0]
        sessions = BridgeSessionStore(clock=lambda: now[0])
        first = sessions.issue(110.0, "agent-1")
        second = sessions.issue(120.0, "agent-1")
        assert sessions.valid(first, "agent-1") is True
        assert sessions.valid(second, "agent-1") is True
        assert sessions.valid(second, "agent-2") is False

        now[0] = 111.0
        assert sessions.valid(first, "agent-1") is False
        assert sessions.valid(second, "agent-1") is True

        sessions.clear()
        assert sessions.valid(second, "agent-1") is False


class TestPairingRefreshEndpoint:
    def test_signals_refresh_with_valid_origin_and_bridge_token(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(
            served["port"],
            "/pairing/refresh",
            method="POST",
            token_header="secret-token",
            body={},
        )

        assert status == 200
        assert json.loads(body) == {"ok": True}
        assert served["pairing_refreshes"] == [True]

    @pytest.mark.parametrize(
        ("origin", "token"),
        [(EVIL, "secret-token"), (PROD, "wrong-token")],
    )
    def test_rejects_untrusted_requests_without_signaling(
        self, served, origin: str, token: str
    ) -> None:  # type: ignore[no-untyped-def]
        status, _, _ = _req(
            served["port"],
            "/pairing/refresh",
            method="POST",
            origin=origin,
            token_header=token,
            body={},
        )

        assert status == 403
        assert served["pairing_refreshes"] == []

    def test_returns_unavailable_when_no_refresh_operation_is_wired(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        state = RuntimeState(bridge_token="secret-token")
        server = BridgeServer(
            BridgeDeps(
                state,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        try:
            status, body, _ = _req(
                port,
                "/pairing/refresh",
                method="POST",
                token_header="secret-token",
                body={},
            )
        finally:
            server.stop()

        assert status == 503
        assert json.loads(body) == {"ok": False, "error": "refresh_unavailable"}

    @pytest.mark.parametrize(
        "callback",
        [lambda: False, lambda: (_ for _ in ()).throw(RuntimeError("offline"))],
    )
    def test_reports_rejected_or_failed_refresh_instead_of_false_success(
        self, tmp_path, callback
    ) -> None:  # type: ignore[no-untyped-def]
        state = RuntimeState(bridge_token="secret-token")
        server = BridgeServer(
            BridgeDeps(
                state,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
                request_new_pairing_code=callback,
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        try:
            status, body, _ = _req(
                port,
                "/pairing/refresh",
                method="POST",
                token_header="secret-token",
                body={},
            )
        finally:
            server.stop()

        assert status == 409
        assert json.loads(body) == {"ok": False, "error": "refresh_rejected"}


class TestScanEndpoint:
    def test_requests_an_immediate_scan(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/scan",
            method="POST",
            session_header=session,
            body={},
        )

        assert status == 202
        assert json.loads(body) == {"ok": True}
        assert served["scan_requests"] == [True]

    def test_prioritizes_a_user_supplied_local_camera_address(self, tmp_path) -> None:
        requested_hosts: list[str] = []
        state = RuntimeState(bridge_token="secret-token")
        server = BridgeServer(
            BridgeDeps(
                state,
                authorize_browser=lambda _assertion: time.time() + 300,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
                request_scan_now=lambda: True,
                request_scan_host=lambda host: (
                    requested_hosts.append(host) or TargetResult("candidate_found")
                ),
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/scan",
                method="POST",
                session_header=session,
                body={"host": "192.168.86.250"},
            )
        finally:
            server.stop()

        assert status == 200
        assert json.loads(body)["status"] == "candidate_found"
        assert json.loads(body)["host"] == "192.168.86.250"
        assert len(json.loads(body)["request_id"]) == 32
        assert requested_hosts == ["192.168.86.250"]

    def test_rejects_an_invalid_manual_camera_address(self, tmp_path) -> None:
        state = RuntimeState(bridge_token="secret-token")
        server = BridgeServer(
            BridgeDeps(
                state,
                authorize_browser=lambda _assertion: time.time() + 300,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
                request_scan_now=lambda: True,
                request_scan_host=lambda _host: TargetResult("invalid_camera_address"),
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/scan",
                method="POST",
                session_header=session,
                body={"host": "8.8.8.8"},
            )
        finally:
            server.stop()

        assert status == 422
        assert json.loads(body) == {"ok": False, "error": "invalid_camera_address"}

    @pytest.mark.parametrize(
        ("origin", "token"),
        [(EVIL, "secret-token"), (PROD, "wrong-token")],
    )
    def test_rejects_untrusted_scan_requests_without_signaling(
        self, served, origin: str, token: str
    ) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, _, _ = _req(
            served["port"],
            "/scan",
            method="POST",
            origin=origin,
            session_header=session if token == "secret-token" else token,
            body={},
        )

        assert status == 403
        assert served["scan_requests"] == []

    @pytest.mark.parametrize(
        ("callback", "expected_status", "expected_error"),
        [
            (None, 503, "scan_unavailable"),
            (lambda: False, 409, "scan_rejected"),
            (lambda: (_ for _ in ()).throw(RuntimeError("stopped")), 409, "scan_rejected"),
        ],
    )
    def test_reports_unavailable_rejected_and_failed_scans(
        self, tmp_path, callback, expected_status: int, expected_error: str
    ) -> None:  # type: ignore[no-untyped-def]
        state = RuntimeState(bridge_token="secret-token")
        server = BridgeServer(
            BridgeDeps(
                state,
                authorize_browser=lambda _assertion: time.time() + 300,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
                request_scan_now=callback,
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/scan",
                method="POST",
                session_header=session,
                body={},
            )
        finally:
            server.stop()

        assert status == expected_status
        assert json.loads(body) == {"ok": False, "error": expected_error}


class TestSavedPreviewEndpoint:
    def test_reopens_preview_from_the_local_keychain(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        served["cred"].saved[CAM_KEY] = ("admin", "correct")

        status, body, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )

        assert status == 200
        assert json.loads(body) == {"ok": True}
        validated = served["state"].get_validated_connection(CAM_KEY)
        assert validated is not None
        assert validated[2] == ("admin", "correct")

    def test_a_saved_login_that_works_again_wakes_waiting_monitors(self, served) -> None:  # type: ignore[no-untyped-def]
        # PM-573: after a power cycle clears a lockout, "Check live view" proves
        # the saved login; that camera's monitor must retry at once, and no
        # other camera's refused login may be re-sent because of it.
        session = _paired_session(served)
        served["connected"].upsert(
            ConnectedCamera(camera_id="cloud-cam-1", mac=CAM_MAC, ip="192.168.1.50")
        )
        served["connected"].upsert(
            ConnectedCamera(camera_id="cloud-cam-2", mac="AA:BB:CC:00:00:02", ip="192.168.1.60")
        )
        failed, _, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert failed == 409
        assert served["login_confirmations"] == []

        served["cred"].saved[CAM_KEY] = ("admin", "correct")
        status, _, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )

        assert status == 200
        assert served["login_confirmations"] == [{"cloud-cam-1"}]

    def test_never_falls_back_to_an_empty_login_when_no_saved_login_exists(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )

        assert status == 409
        assert json.loads(body) == {"ok": False, "error": "saved_preview_unavailable"}

    def test_surfaces_preview_capacity_instead_of_claiming_success(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        served["cred"].saved[CAM_KEY] = ("admin", "correct")
        served["state"]._max_previews = 1
        occupied = served["state"].reserve_grabber("another-camera")
        assert occupied is not None

        status, body, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )

        assert status == 503
        assert json.loads(body) == {"ok": False, "error": "preview_capacity_reached"}
        camera = served["state"].snapshot()["cameras"][0]
        assert camera["preview_available"] is True
        assert camera["preview_starting"] is False
        assert camera["preview_ready"] is False
        served["state"].stop_grab("another-camera")

    def test_authenticated_stop_releases_preview_without_connect(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        served["cred"].saved[CAM_KEY] = ("admin", "correct")
        start_status, _, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert start_status == 200
        assert served["state"].preview_grabber_active(CAM_KEY) is True

        denied_status, _, _ = _req(
            served["port"],
            "/preview/stop",
            method="POST",
            session_header="wrong-session",
            body={"key": CAM_KEY},
        )
        assert denied_status == 403
        assert served["state"].preview_grabber_active(CAM_KEY) is True

        stop_status, body, _ = _req(
            served["port"],
            "/preview/stop",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert stop_status == 200
        assert json.loads(body) == {"ok": True}
        assert served["state"].preview_grabber_active(CAM_KEY) is False


def test_runtime_storage_warning_is_message_only_and_replaceable() -> None:
    state = RuntimeState()
    state.set_storage_warning("Incident A")
    state.set_storage_warning("Incident B")

    assert state.snapshot()["storage_warning"] == "Incident B"
    state.set_storage_warning(None)
    assert state.snapshot()["storage_warning"] is None


class TestPreflight:
    def test_options_allowed_origin_sets_pna_header(self, served) -> None:  # type: ignore[no-untyped-def]
        status, _, headers = _req(served["port"], "/credentials", method="OPTIONS")
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == PROD
        assert headers.get("Access-Control-Allow-Private-Network") == "true"

    def test_options_disallowed_origin_forbidden(self, served) -> None:  # type: ignore[no-untyped-def]
        status, _, _ = _req(served["port"], "/credentials", method="OPTIONS", origin=EVIL)
        assert status == 403

    def test_health_preflight_allows_procuremate_preview_without_unlocking_state(
        self, served
    ) -> None:  # type: ignore[no-untyped-def]
        status, _, headers = _req(served["port"], "/health", method="OPTIONS", origin=PREVIEW)
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == PREVIEW
        assert headers.get("Access-Control-Allow-Private-Network") == "true"

        state_status, _, _ = _req(served["port"], "/state", origin=PREVIEW)
        assert state_status == 403

    def test_health_preflight_rejects_unrelated_https_origin(self, served) -> None:  # type: ignore[no-untyped-def]
        status, _, _ = _req(served["port"], "/health", method="OPTIONS", origin=EVIL)
        assert status == 403

    @pytest.mark.parametrize(
        "origin",
        [
            # Anyone can register a Vercel team whose slug merely ends in
            # "-pm-app"; only our team ("main-pm-app") + project ("frontend") count.
            "https://evil-pm-app.vercel.app",
            "https://frontend-abc123-evil-pm-app.vercel.app",
            "https://backend-abc123-main-pm-app.vercel.app",
            "https://frontend-abc123-main-pm-app.vercel.app.evil.example.com",
            "http://frontend-abc123-main-pm-app.vercel.app",
        ],
    )
    def test_health_preflight_rejects_lookalike_preview_hosts(self, served, origin) -> None:  # type: ignore[no-untyped-def]
        status, _, headers = _req(served["port"], "/health", method="OPTIONS", origin=origin)
        assert status == 403
        assert "Access-Control-Allow-Origin" not in headers

    def test_health_preflight_accepts_git_branch_preview_alias(self, served) -> None:  # type: ignore[no-untyped-def]
        alias = "https://frontend-git-codex-camera-experience-main-pm-app.vercel.app"
        status, _, headers = _req(served["port"], "/health", method="OPTIONS", origin=alias)
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == alias


class TestCredentials:
    def test_bad_session_rejected(self, served) -> None:  # type: ignore[no-untyped-def]
        _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header="nope",
            body={"key": CAM_KEY, "username": "a", "password": "b"},
        )
        assert status == 403
        assert b"workspace_authorization_required" in body

    def test_oversized_json_body_is_rejected_before_camera_access(
        self, served, monkeypatch
    ) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)

        def forbidden_camera_access(*_args: Any, **_kwargs: Any) -> None:
            raise AssertionError("oversized request reached camera state")

        monkeypatch.setattr(served["state"], "snapshot", forbidden_camera_access)
        monkeypatch.setattr(served["state"], "get_camera", forbidden_camera_access)
        monkeypatch.setattr(served["deps"], "resolve_stream", forbidden_camera_access)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "x" * 70_000},
        )

        assert status == 413
        assert json.loads(body) == {"error": "payload_too_large"}
        assert served["state"]._streams.get(CAM_KEY) is None
        assert served["cred"].saved == {}

    def test_json_body_at_cap_is_accepted(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        prefix = json.dumps({"host": ""}).encode("ascii")
        payload = prefix + (b" " * (MAX_JSON_BODY_BYTES - len(prefix)))
        connection = http.client.HTTPConnection("127.0.0.1", served["port"], timeout=2)
        connection.request(
            "POST",
            "/scan",
            body=payload,
            headers={
                "Origin": PROD,
                "X-Bridge-Session": session,
                "Content-Type": "application/json",
            },
        )
        response = connection.getresponse()
        body = response.read()
        connection.close()

        assert response.status == 202
        assert json.loads(body) == {"ok": True}
        assert served["scan_requests"] == [True]

    def test_oversized_json_body_is_consumed_before_413(self, served, monkeypatch) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        monkeypatch.setattr(
            bridge_server_module,
            "_REJECTED_BODY_DRAIN_TIMEOUT_SECONDS",
            2.0,
        )
        payload = b"x" * (MAX_JSON_BODY_BYTES + 1)
        headers = (
            "POST /credentials HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{served['port']}\r\n"
            f"Origin: {PROD}\r\n"
            f"X-Bridge-Session: {session}\r\n"
            "Content-Type: application/json\r\n"
            f"Content-Length: {len(payload)}\r\n"
            "Connection: close\r\n"
            "\r\n"
        ).encode("ascii")

        with socket.create_connection(("127.0.0.1", served["port"]), timeout=2) as client:
            client.sendall(headers + payload[:1])
            client.settimeout(0.05)
            with pytest.raises(TimeoutError):
                client.recv(1)

            client.settimeout(2)
            client.sendall(payload[1:])
            response = http.client.HTTPResponse(client)
            response.begin()
            body = response.read()

        assert response.status == 413
        assert response.getheader("Connection") == "close"
        assert json.loads(body) == {"error": "payload_too_large"}

    def test_absurd_content_length_is_rejected_without_waiting_for_body(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        headers = (
            "POST /credentials HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{served['port']}\r\n"
            f"Origin: {PROD}\r\n"
            f"X-Bridge-Session: {session}\r\n"
            "Content-Type: application/json\r\n"
            "Content-Length: 1000000000000\r\n"
            "Connection: close\r\n"
            "\r\n"
        ).encode("ascii")

        with socket.create_connection(("127.0.0.1", served["port"]), timeout=2) as client:
            client.settimeout(1)
            client.sendall(headers)
            response = http.client.HTTPResponse(client)
            response.begin()
            body = response.read()

        assert response.status == 413
        assert response.getheader("Connection") == "close"
        assert json.loads(body) == {"error": "payload_too_large"}

    def test_valid_login_caches_stream(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        assert status == 200
        assert json.loads(body)["ok"] is True
        assert served["state"]._streams.get(CAM_KEY) is not None
        assert served["cred"].saved[CAM_KEY] == ("admin", "ok")

    @pytest.mark.parametrize(
        "failure", ["stream_not_open", "stream_no_frames", "stream_blank", "stream_timeout"]
    )
    def test_failed_live_view_reports_safe_specific_reason_without_saving_login(
        self, served, failure
    ):
        session = _paired_session(served)
        from procuremate_agent.cameras.capture_process import CaptureTimeout

        def capture(_reference):
            if failure == "stream_timeout":
                raise CaptureTimeout("private rtsp://user:secret@camera/stream")
            if failure == "stream_blank":
                return FakeCap([np.zeros((20, 20, 3), dtype=np.uint8)])
            return FakeCap([], opened=failure != "stream_not_open")

        served["deps"].capture_factory = capture
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "user", "password": "secret"},
        )
        assert status == 200
        assert json.loads(body) == {
            "ok": False,
            "preview_started": False,
            "error": "camera_login_unavailable",
            "reason": failure,
        }
        assert "secret" not in body.decode()
        assert not served["cred"].saved

    def test_saved_login_reopens_after_runtime_memory_is_lost(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        assert status == 200 and json.loads(body)["ok"] is True

        # Model a Helper restart/update: validated URLs and plaintext credentials
        # disappear from memory while Windows Credential Manager survives.
        served["state"]._streams.clear()
        served["state"]._creds.clear()
        served["state"]._cams[CAM_KEY].needs_credentials = True

        status, body, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )

        assert status == 200 and json.loads(body) == {"ok": True}
        camera = served["state"].snapshot()["cameras"][0]
        assert camera["needs_credentials"] is False
        assert camera["preview_ready"] is True

    def test_bad_login_not_cached(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "wrong"},
        )
        assert status == 200
        assert json.loads(body)["ok"] is False
        assert served["state"]._streams.get(CAM_KEY) is None
        assert CAM_KEY not in served["cred"].saved

    def test_subnet_camera_validates_via_rtsp_probe(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        """A camera found by the subnet sweep (RTSP open, NO ONVIF xaddr) connects
        via RTSP path-probing — the P2P/budget-camera path."""
        state = RuntimeState(version="0.1.6", bridge_token="secret-token")
        # No onvif_xaddr → the bridge must use the RTSP-probe resolver.
        state.set_discovered(
            [DiscoveredCamera(ip="192.168.1.77", open_ports=[554], method=DiscoveryMethod.SUBNET)]
        )

        def resolve_should_not_be_called(*_a: Any, **_k: Any) -> Any:
            raise AssertionError("ONVIF resolve must not run for a non-ONVIF camera")

        # Only the correct RTSP sub-stream path yields a frame.
        def capture(ref: str):  # type: ignore[no-untyped-def]
            if "/live/sub" in ref:
                return FakeCap([_frame(), _frame()])
            return FakeCap([], opened=False)

        deps = BridgeDeps(
            state,
            authorize_browser=lambda _assertion: time.time() + 300,
            resolve_stream=resolve_should_not_be_called,
            credential_store=FakeCredentialStore(),
            connected_store=ConnectedCameraStore(tmp_path / "c.json"),
            capture_factory=capture,
        )
        server = BridgeServer(deps, host="127.0.0.1", port=0)
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/credentials",
                method="POST",
                session_header=session,
                body={"key": "ip:192.168.1.77", "username": "admin", "password": "pw"},
            )
            assert status == 200
            assert json.loads(body)["ok"] is True
            cfg = state._streams.get("ip:192.168.1.77")
            assert cfg is not None and "/live/sub" in cfg.video_reference
        finally:
            server.stop()

    def test_subnet_camera_can_connect_without_onvif(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        """Regression: /connect used to require an ONVIF xaddr, which 404'd subnet
        (and cloud) cameras. A no-ONVIF camera must connect and persist its ip."""
        state = RuntimeState(version="0.1.7", bridge_token="secret-token")
        state.set_discovered(
            [DiscoveredCamera(ip="192.168.1.88", open_ports=[554], method=DiscoveryMethod.SUBNET)]
        )
        connected = ConnectedCameraStore(tmp_path / "c.json")
        deps = BridgeDeps(
            state,
            authorize_browser=lambda _assertion: time.time() + 300,
            resolve_stream=lambda *a, **k: FakeStream(),
            credential_store=FakeCredentialStore(),
            connected_store=connected,
            capture_factory=lambda _ref: FakeCap([_frame()]),
        )
        server = BridgeServer(deps, host="127.0.0.1", port=0)
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/credentials",
                method="POST",
                session_header=session,
                body={"key": "ip:192.168.1.88", "username": "admin", "password": "pw"},
            )
            assert status == 200 and json.loads(body)["ok"] is True
            status, body, _ = _req(
                port,
                "/connect",
                method="POST",
                session_header=session,
                body={
                    "key": "ip:192.168.1.88",
                    "camera_id": "33333333-3333-4333-8333-333333333333",
                    "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
                },
            )
            assert status == 200 and json.loads(body)["ok"] is True
            row = connected.get("33333333-3333-4333-8333-333333333333")
            assert row is not None and row.ip == "192.168.1.88" and row.onvif_xaddr is None
        finally:
            server.stop()

    def test_cloud_camera_validates_via_provider(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        """A vendor-cloud camera resolves its stream through the provider (ignoring
        the empty UI login) and serves a preview."""
        state = RuntimeState(version="0.1.7", bridge_token="secret-token")
        state.set_discovered(
            [
                DiscoveredCamera(
                    ip="nest:dev9",
                    method=DiscoveryMethod.CLOUD,
                    requires_credentials=False,
                    cloud_provider="nest",
                    cloud_device_id="dev9",
                )
            ]
        )

        class FakeProvider:
            name = "nest"

            def stream_url(self, device_id: str) -> str:
                assert device_id == "dev9"
                return "rtsps://cloud.example/dev9?token=abc"

            def list_cameras(self) -> list[Any]:  # pragma: no cover
                return []

        captured: list[str] = []

        def capture(ref: str):  # type: ignore[no-untyped-def]
            captured.append(ref)
            return FakeCap([_frame(), _frame()])

        deps = BridgeDeps(
            state,
            authorize_browser=lambda _assertion: time.time() + 300,
            resolve_stream=lambda *a, **k: (_ for _ in ()).throw(AssertionError("no ONVIF")),
            credential_store=FakeCredentialStore(),
            connected_store=ConnectedCameraStore(tmp_path / "c.json"),
            capture_factory=capture,
            cloud_providers={"nest": FakeProvider()},
        )
        server = BridgeServer(deps, host="127.0.0.1", port=0)
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/credentials",
                method="POST",
                session_header=session,
                body={"key": "cloud:nest:dev9", "username": "", "password": ""},
            )
            assert status == 200 and json.loads(body)["ok"] is True
            assert (
                state._streams.get("cloud:nest:dev9").video_reference
                == "rtsps://cloud.example/dev9?token=abc"
            )
            # The provider URL is what gets opened (validation frame-check, then
            # the preview grabber) — never an ONVIF/RTSP-probe URL.
            assert captured and all(u == "rtsps://cloud.example/dev9?token=abc" for u in captured)
        finally:
            server.stop()


class TestConnect:
    @pytest.mark.parametrize("deadline", ["2026-11-01T12:00:00Z", ""])
    def test_reconnect_preserves_saved_monitoring_deadline(self, served, deadline) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        served["connected"].upsert(
            ConnectedCamera(
                camera_id=CAM_ID,
                mac=CAM_MAC,
                monitoring_access_expires_at=deadline,
            )
        )
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
            },
        )

        assert status == 200 and json.loads(body)["ok"] is True
        registered = served["connected"].get(CAM_ID)
        assert registered is not None
        assert registered.monitoring_access_expires_at == deadline
        restored = ConnectedCameraStore(served["connected"]._path).get(CAM_ID)
        assert restored is not None
        assert restored.monitoring_access_expires_at == deadline

    def test_missing_fields_422(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, _, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},  # no camera_id
        )
        assert status == 422

    def test_requires_monitoring_area(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "camera_id": CAM_ID},
        )

        assert status == 422
        assert json.loads(body)["error"] == "monitoring_area_required"
        assert served["connected"].all() == []

    def test_rejects_a_whole_frame_monitoring_area(self, served) -> None:  # type: ignore[no-untyped-def]
        # The whole picture is the retired silent default, not a drawn area
        # (PM-450). A stale setup page or an old client must not reintroduce it.
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0, "y": 0, "width": 1, "height": 1},
            },
        )

        assert status == 422
        assert json.loads(body)["error"] == "monitoring_area_full_frame"
        assert served["connected"].all() == []

    def test_rejects_a_nearly_whole_frame_monitoring_area(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.01, "y": 0.02, "width": 0.96, "height": 0.95},
            },
        )

        assert status == 422
        assert json.loads(body)["error"] == "monitoring_area_full_frame"
        assert served["connected"].all() == []

    @pytest.mark.parametrize(
        "box",
        [
            # Non-numeric coordinate.
            {"x": "bad", "y": 0, "width": 0.5, "height": 0.5},
            # Missing keys.
            {"x": 0.5},
            # Below the 5% floor.
            {"x": 0, "y": 0, "width": 0.04, "height": 0.5},
            # Out of normalized bounds.
            {"x": 0.8, "y": 0, "width": 0.3, "height": 0.5},
        ],
    )
    def test_rejects_an_invalid_monitoring_area_as_a_box_problem(self, served, box) -> None:  # type: ignore[no-untyped-def]
        # A junk box must be answered as a 422 about the BOX. Before the
        # up-front validation, ConnectedCamera's ValueError fell into the
        # stream-fallback handling and was misreported as
        # stream_target_not_persistable (or re-raised unhandled).
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "camera_id": CAM_ID, "monitoring_box": box},
        )

        assert status == 422
        assert json.loads(body)["error"] == "monitoring_area_invalid"
        assert served["connected"].all() == []

    def test_accepts_a_full_width_shelf_box(self, served) -> None:  # type: ignore[no-untyped-def]
        # The whole-frame rule is AND across both dimensions: a wide, shallow
        # shelf that spans the picture horizontally is a legitimate drawn area.
        # This is also what keeps the JS/TS/Python copies of the rule honest —
        # an || "tightening" in any of them would dead-end real setups.
        session = _paired_session(served)
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.02, "y": 0.3, "width": 0.96, "height": 0.4},
            },
        )

        assert status == 200
        assert json.loads(body)["ok"] is True
        registered = served["connected"].get(CAM_ID)
        assert registered is not None
        assert registered.monitoring_box == {"x": 0.02, "y": 0.3, "width": 0.96, "height": 0.4}

    def test_requires_same_cameras_validated_preview(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
            },
        )

        assert status == 409
        assert json.loads(body)["error"] == "preview_required"
        assert served["connected"].all() == []

    @pytest.mark.parametrize(
        ("stream_path", "saved_path"),
        [("/stream", "/stream"), ("/user=admin_password=secret_channel=1", None)],
    )
    def test_reconnect_requires_fresh_preview_and_persists_only_local_credentials(
        self, served, monkeypatch, stream_path, saved_path
    ) -> None:  # type: ignore[no-untyped-def]
        monkeypatch.setattr(
            served["deps"],
            "resolve_stream",
            lambda *_args: FakeStream(video_reference="rtsp://u:p@192.168.1.50" + stream_path),
        )
        session = _paired_session(served)
        port = served["port"]
        status, _, _ = _req(
            port,
            "/reconnect/prepare",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert status == 409
        status, _, _ = _req(
            port,
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        assert status == 200
        deadline = time.monotonic() + 2
        while not served["state"].has_fresh_preview(CAM_KEY) and time.monotonic() < deadline:
            time.sleep(0.01)
        status, body, _ = _req(
            port,
            "/reconnect/prepare",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert status == 200
        result = json.loads(body)
        assert result["local_connection"]["identity_key"] == CAM_KEY
        assert result["local_connection"]["rtsp_path"] == saved_path
        if saved_path is None:
            assert result["local_connection"]["rtsp_scheme"] is None
            assert result["local_connection"]["rtsp_port"] is None
        assert b"password" not in body and b"admin" not in body
        assert served["cred"].saved[CAM_KEY] == ("admin", "ok")
        assert served["connected"].all() == []
        served["state"].stop_grab(CAM_KEY)
        status, _, _ = _req(
            port,
            "/reconnect/prepare",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY},
        )
        assert status == 409

    def test_connect_persists_creds_and_registers(self, served) -> None:  # type: ignore[no-untyped-def]
        # first validate so creds are cached
        session = _paired_session(served)
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        status, body, _ = _req(
            served["port"],
            "/connect",
            method="POST",
            session_header=session,
            body={
                "key": CAM_KEY,
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
            },
        )
        assert status == 200
        assert json.loads(body)["ok"] is True
        assert served["cred"].saved[CAM_KEY] == ("admin", "ok")
        registered = served["connected"].get(CAM_ID)
        assert registered is not None
        assert registered.identity_key == CAM_KEY
        assert registered.mac == CAM_MAC
        assert registered.monitoring_box == {
            "x": 0.1,
            "y": 0.2,
            "width": 0.7,
            "height": 0.6,
        }

    def test_repeated_connect_and_disconnect_converge(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        for _ in range(2):
            status, _, _ = _req(
                served["port"],
                "/connect",
                method="POST",
                session_header=session,
                body={
                    "key": CAM_KEY,
                    "camera_id": CAM_ID,
                    "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
                },
            )
            assert status == 200
        assert len(served["connected"].all()) == 1

        for _ in range(2):
            status, body, _ = _req(
                served["port"],
                "/disconnect",
                method="POST",
                session_header=session,
                body={"camera_id": CAM_ID},
            )
            assert status == 200 and json.loads(body)["ok"] is True

        assert served["connected"].all() == []
        assert served["cred"].saved[CAM_KEY] == ("admin", "ok")
        camera = served["state"].snapshot()["cameras"][0]
        assert camera["connected"] is False

    @pytest.mark.parametrize(
        ("origin", "token"),
        [(EVIL, "secret-token"), (PROD, "wrong-token")],
    )
    def test_disconnect_enforces_origin_and_session(
        self,
        served,
        origin: str,
        token: str,  # type: ignore[no-untyped-def]
    ) -> None:
        session = _paired_session(served)
        status, _, _ = _req(
            served["port"],
            "/disconnect",
            method="POST",
            origin=origin,
            session_header=session if token == "secret-token" else token,
            body={"camera_id": CAM_ID},
        )

        assert status == 403

    @pytest.mark.parametrize(
        ("origin", "token", "error"),
        [
            (EVIL, "secret-token", "forbidden_origin"),
            (PROD, "wrong-token", "workspace_authorization_required"),
        ],
    )
    def test_denied_disconnect_drains_split_body_before_reply(
        self,
        served,
        origin: str,
        token: str,
        error: str,  # type: ignore[no-untyped-def]
    ) -> None:
        _paired_session(served)
        payload = b'{"camera_id":CAM_ID}'
        headers = (
            "POST /disconnect HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{served['port']}\r\n"
            f"Origin: {origin}\r\n"
            f"X-Bridge-Session: {token}\r\n"
            f"Content-Length: {len(payload)}\r\n"
            "Connection: close\r\n\r\n"
        ).encode("ascii")
        with socket.create_connection(("127.0.0.1", served["port"]), timeout=2) as client:
            client.sendall(headers + payload[:1])
            client.settimeout(0.05)
            with pytest.raises(TimeoutError):
                client.recv(1)
            client.settimeout(2)
            client.sendall(payload[1:])
            response = http.client.HTTPResponse(client)
            response.begin()
            body = response.read()

        assert response.status == 403
        assert json.loads(body) == {"error": error}

    def test_validated_8554_port_is_persisted(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        state = RuntimeState(version="0.1.10", bridge_token="secret-token")
        state.set_discovered(
            [
                DiscoveredCamera(
                    ip="192.168.1.99",
                    open_ports=[8554],
                    method=DiscoveryMethod.SUBNET,
                )
            ]
        )
        connected = ConnectedCameraStore(tmp_path / "c.json")

        def capture(ref: str):  # type: ignore[no-untyped-def]
            if ":8554/" in ref and "/live/sub" in ref:
                return FakeCap([_frame(), _frame()])
            return FakeCap([], opened=False)

        server = BridgeServer(
            BridgeDeps(
                state,
                authorize_browser=lambda _assertion: time.time() + 300,
                resolve_stream=lambda *_a, **_k: None,
                credential_store=FakeCredentialStore(),
                connected_store=connected,
                capture_factory=capture,
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/credentials",
                method="POST",
                session_header=session,
                body={"key": "ip:192.168.1.99", "username": "admin", "password": "pw"},
            )
            assert status == 200 and json.loads(body)["ok"] is True
            status, _, _ = _req(
                port,
                "/connect",
                method="POST",
                session_header=session,
                body={
                    "key": "ip:192.168.1.99",
                    "camera_id": "44444444-4444-4444-8444-444444444444",
                    "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
                },
            )
            assert status == 200
            assert connected.get("44444444-4444-4444-8444-444444444444").rtsp_port == 8554  # type: ignore[union-attr]
            assert connected.get("44444444-4444-4444-8444-444444444444").rtsp_scheme == "rtsp"  # type: ignore[union-attr]
            assert connected.get("44444444-4444-4444-8444-444444444444").rtsp_path == "/live/sub"  # type: ignore[union-attr]
        finally:
            server.stop()

    def test_onvif_failure_persists_the_working_fallback_port(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        state = RuntimeState(version="0.1.10", bridge_token="secret-token")
        state.set_discovered(
            [
                DiscoveredCamera(
                    ip="192.168.1.99",
                    mac=CAM_MAC,
                    onvif_xaddr="http://192.168.1.99/onvif/device_service",
                    open_ports=[8554],
                    method=DiscoveryMethod.ONVIF,
                )
            ]
        )
        connected = ConnectedCameraStore(tmp_path / "c.json")

        def capture(ref: str):  # type: ignore[no-untyped-def]
            if ":8554/" in ref and "/live/sub" in ref:
                return FakeCap([_frame(), _frame()])
            return FakeCap([], opened=False)

        server = BridgeServer(
            BridgeDeps(
                state,
                authorize_browser=lambda _assertion: time.time() + 300,
                resolve_stream=lambda *_a, **_k: FakeStream(
                    video_reference="rtsp://192.168.1.99:554/onvif-profile"
                ),
                credential_store=FakeCredentialStore(),
                connected_store=connected,
                capture_factory=capture,
            ),
            host="127.0.0.1",
            port=0,
        )
        port = server.start()
        assert port is not None
        session = _paired_session({"state": state, "port": port})
        try:
            status, body, _ = _req(
                port,
                "/credentials",
                method="POST",
                session_header=session,
                body={"key": CAM_KEY, "username": "admin", "password": "pw"},
            )
            assert status == 200 and json.loads(body)["ok"] is True
            status, _, _ = _req(
                port,
                "/connect",
                method="POST",
                session_header=session,
                body={
                    "key": CAM_KEY,
                    "camera_id": "55555555-5555-4555-8555-555555555555",
                    "monitoring_box": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
                },
            )
            assert status == 200
            assert connected.get("55555555-5555-4555-8555-555555555555").rtsp_port == 8554  # type: ignore[union-attr]
            assert connected.get("55555555-5555-4555-8555-555555555555").rtsp_scheme == "rtsp"  # type: ignore[union-attr]
            assert connected.get("55555555-5555-4555-8555-555555555555").rtsp_path == "/live/sub"  # type: ignore[union-attr]
        finally:
            server.stop()


class TestRestoreConnected:
    def test_restore_uses_canonical_aliases_after_dhcp_change(self) -> None:
        state = RuntimeState()
        state.set_discovered(
            [
                DiscoveredCamera(
                    ip="192.168.1.90",
                    mac=CAM_MAC,
                    method=DiscoveryMethod.SUBNET,
                    open_ports=[8554],
                )
            ]
        )

        state.restore_connected(
            [
                ConnectedCamera(
                    camera_id="cam-1",
                    identity_key=f"mac:{CAM_MAC}",
                    mac=CAM_MAC,
                    ip="192.168.1.50",
                    rtsp_port=8554,
                )
            ]
        )

        assert state.snapshot()["cameras"][0]["connected"] is True
        assert state.snapshot()["cameras"][0]["monitoring_configured"] is False

    def test_restore_marks_only_cameras_with_an_inventory_area_as_configured(self) -> None:
        state = RuntimeState()
        state.set_discovered([make_discovered()])
        state.restore_connected(
            [
                ConnectedCamera(
                    camera_id="cam-1",
                    identity_key=CAM_KEY,
                    mac=CAM_MAC,
                    ip="192.168.1.50",
                    monitoring_box={"x": 0.1, "y": 0.2, "width": 0.6, "height": 0.5},
                )
            ]
        )

        camera = state.snapshot()["cameras"][0]
        assert camera["connected"] is True
        assert camera["monitoring_configured"] is True

    def test_watch_state_reaches_the_connected_camera_by_cloud_id(self) -> None:
        """The run loop publishes verdicts by cloud camera id; the window reads
        rows by bridge key. Restore is where the two identities meet (#614)."""
        state = RuntimeState()
        state.set_discovered(
            [make_discovered(), DiscoveredCamera(ip="10.0.0.9", method=DiscoveryMethod.ONVIF)]
        )
        state.restore_connected(
            [ConnectedCamera(camera_id="cam-1", identity_key=CAM_KEY, mac=CAM_MAC)]
        )

        # Connected but nothing published yet: no verdict, not a guess.
        by_key = {camera["key"]: camera for camera in state.snapshot()["cameras"]}
        assert by_key[CAM_KEY]["connected"] is True
        assert by_key[CAM_KEY]["watch_state"] is None

        state.set_watch_states({"cam-1": "no_stream", "cam-elsewhere": "watching"})

        by_key = {camera["key"]: camera for camera in state.snapshot()["cameras"]}
        assert by_key[CAM_KEY]["watch_state"] == "no_stream"
        # A camera that is not connected never carries a verdict.
        assert by_key["ip:10.0.0.9"]["connected"] is False
        assert by_key["ip:10.0.0.9"]["watch_state"] is None

    def test_watch_state_is_dropped_with_the_connection(self) -> None:
        connected = ConnectedCamera(camera_id="cam-1", identity_key=CAM_KEY, mac=CAM_MAC)
        state = RuntimeState()
        state.set_discovered([make_discovered()])
        state.restore_connected([connected])
        state.set_watch_states({"cam-1": "watching"})
        assert state.snapshot()["cameras"][0]["watch_state"] == "watching"

        state.mark_disconnected(connected)

        camera = state.snapshot()["cameras"][0]
        assert camera["connected"] is False
        assert camera["watch_state"] is None

    def test_watch_state_survives_identity_promotion(self) -> None:
        initial = DiscoveredCamera(
            ip="192.168.1.50",
            onvif_xaddr="http://192.168.1.50:80/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        state = RuntimeState()
        state.set_discovered([initial])
        state.restore_connected(
            [ConnectedCamera(camera_id="cam-1", identity_key=initial.identity_key, mac=None)]
        )
        state.set_watch_states({"cam-1": "watching"})

        state.set_discovered([make_discovered()])

        camera = state.snapshot()["cameras"][0]
        assert camera["key"] == CAM_KEY
        assert camera["watch_state"] == "watching"

    def test_only_the_known_watch_vocabulary_is_accepted(self) -> None:
        state = RuntimeState()
        with pytest.raises(ValueError, match="unknown watch state"):
            state.set_watch_states({"cam-1": "connected"})

    def test_ambiguous_alias_restores_neither_camera(self) -> None:
        state = RuntimeState()
        state.set_discovered(
            [
                DiscoveredCamera(
                    ip="192.168.1.90",
                    mac=CAM_MAC,
                    onvif_epr="urn:uuid:first",
                    method=DiscoveryMethod.ONVIF,
                ),
                DiscoveredCamera(
                    ip="192.168.1.91",
                    mac=CAM_MAC,
                    onvif_epr="urn:uuid:second",
                    method=DiscoveryMethod.ONVIF,
                ),
            ]
        )

        state.restore_connected(
            [
                ConnectedCamera(
                    camera_id="cam-1",
                    identity_key=f"mac:{CAM_MAC}",
                    mac=CAM_MAC,
                    ip="192.168.1.50",
                )
            ]
        )

        assert all(not camera["connected"] for camera in state.snapshot()["cameras"])


class TestSnapshot:
    def test_stale_cached_frame_is_not_served_as_live(self, served, monkeypatch) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        clock = [100.0]
        monkeypatch.setattr("procuremate_agent.bridge.state.time.monotonic", lambda: clock[0])
        state = served["state"]
        token = state.reserve_grabber(CAM_KEY)
        assert token is not None
        assert state.store_grabber_frame(token, b"fresh-jpeg")
        path = f"/snapshot/{CAM_KEY}?session={session}"
        assert _req(served["port"], path)[:2] == (200, b"fresh-jpeg")
        clock[0] += 3.1
        camera = next(camera for camera in state.snapshot()["cameras"] if camera["key"] == CAM_KEY)
        assert camera["preview_ready"] is False
        assert camera["preview_starting"] is True
        status, body, _ = _req(served["port"], path)
        assert status == 409
        assert json.loads(body) == {"error": "no_frame"}
        assert state.store_grabber_frame(token, b"recovered-jpeg")
        assert _req(served["port"], path)[:2] == (200, b"recovered-jpeg")

    def test_bad_session_403(self, served) -> None:  # type: ignore[no-untyped-def]
        _paired_session(served)
        status, _, _ = _req(served["port"], f"/snapshot/{CAM_KEY}?session=nope")
        assert status == 403

    def test_no_frame_yet_409(self, served) -> None:  # type: ignore[no-untyped-def]
        session = _paired_session(served)
        status, _, _ = _req(served["port"], f"/snapshot/{CAM_KEY}?session={session}")
        assert status == 409

    def test_saving_a_working_login_wakes_waiting_monitors(self, served) -> None:  # type: ignore[no-untyped-def]
        # PM-573: a monitor whose login was refused waits minutes before retrying;
        # a login the operator just proved must be tried at once.
        session = _paired_session(served)
        served["connected"].upsert(
            ConnectedCamera(camera_id="cloud-cam-1", mac=CAM_MAC, ip="192.168.1.50")
        )
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "wrong"},
        )
        assert served["login_confirmations"] == []
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        assert served["login_confirmations"] == [{"cloud-cam-1"}]

    def test_serves_jpeg_after_credentials(self, served) -> None:  # type: ignore[no-untyped-def]
        # Validating credentials starts the background grabber, which stores frames.
        session = _paired_session(served)
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        # Poll briefly while the grabber produces the first frame.
        status, body, headers = 0, b"", {}
        for _ in range(20):
            time.sleep(0.1)
            status, body, headers = _req(served["port"], f"/snapshot/{CAM_KEY}?session={session}")
            if status == 200:
                break
        assert status == 200
        assert headers.get("Content-Type") == "image/jpeg"
        assert body[:2] == b"\xff\xd8"  # JPEG SOI marker

    def test_urlencoded_key_resolves(self, served) -> None:  # type: ignore[no-untyped-def]
        # The browser sends encodeURIComponent(key), so a MAC's colons arrive as
        # %3A. The bridge must URL-decode the path key, else every snapshot 409s.
        session = _paired_session(served)
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "ok"},
        )
        status = 0
        for _ in range(20):
            time.sleep(0.1)
            status, body, _ = _req(
                served["port"],
                f"/snapshot/mac%3AAA%3ABB%3ACC%3ADD%3AEE%3AFF?session={session}",
            )
            if status == 200:
                break
        assert status == 200  # encoded colons resolved to the stored "AA:BB:.." key

    def test_authenticated_snapshot_poll_renews_preview_lease(self) -> None:
        now = [100.0]
        state = RuntimeState(preview_lease_seconds=5, preview_clock=lambda: now[0])
        token = state.reserve_grabber("camera")
        assert token is not None

        now[0] = 104.0
        assert state.touch_grab("camera") is True
        now[0] = 108.0
        assert state.expire_idle_grabbers() == 0
        assert state.preview_grabber_active("camera") is True


class TestGrabberCap:
    def test_retiring_preview_keeps_its_slot_after_identity_promotion(self) -> None:
        st = RuntimeState(max_previews=2)
        initial = DiscoveredCamera(ip="192.168.1.50", method=DiscoveryMethod.SUBNET)
        st.set_discovered([initial])
        token = st.reserve_grabber(initial.identity_key)
        assert token is not None
        grabber = SimpleNamespace(stop=lambda: None)
        assert st.register_grabber(token, grabber)
        st.stop_grab(initial.identity_key)
        promoted = DiscoveredCamera(ip=initial.ip, mac=CAM_MAC, method=DiscoveryMethod.SUBNET)
        st.set_discovered([promoted])
        assert st.reserve_grabber(promoted.identity_key) is None
        assert not st.store_grabber_frame(token, b"late")
        st.finish_grabber(token)
        assert st.reserve_grabber(promoted.identity_key) is not None

    def test_cap_and_dedup(self) -> None:
        st = RuntimeState(max_previews=1)
        assert st.reserve_grabber("cam-a") is not None
        assert st.reserve_grabber("cam-a") is None  # already grabbing this key
        assert st.reserve_grabber("cam-b") is None  # cap reached
        st.stop_grab("cam-a")
        assert st.reserve_grabber("cam-b") is not None  # slot freed

    def test_frame_store_round_trips(self) -> None:
        st = RuntimeState()
        assert st.fresh_preview("k") is None
        token = st.reserve_grabber("k")
        assert token is not None
        assert st.store_grabber_frame(token, b"\xff\xd8jpeg") is True
        assert st.fresh_preview("k")[0] == b"\xff\xd8jpeg"

    def test_stop_grab_stops_the_grabber_and_frees_the_slot(self) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        st = RuntimeState(max_previews=1)
        g = _FakeGrabber()
        token = st.reserve_grabber("k")
        assert token is not None
        assert st.register_grabber(token, g) is True
        assert st.store_grabber_frame(token, b"old") is True
        assert st.reserve_grabber("k2") is None  # cap reached while grabbing
        st.stop_grab("k")
        assert g.stopped is True  # thread told to stop
        assert st.fresh_preview("k") is None
        assert st.reserve_grabber("k2") is None  # native session has not exited yet
        assert not st.store_grabber_frame(token, b"late")
        st.finish_grabber(token)
        assert st.reserve_grabber("k2") is not None  # slot freed

    def test_idle_lease_stops_abandoned_preview_and_frees_slot(self) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        now = [10.0]
        st = RuntimeState(
            max_previews=1,
            preview_lease_seconds=5,
            preview_clock=lambda: now[0],
        )
        grabber = _FakeGrabber()
        token = st.reserve_grabber("abandoned")
        assert token is not None
        assert st.register_grabber(token, grabber) is True

        now[0] = 15.0
        assert st.expire_idle_grabbers() == 1
        assert grabber.stopped is True
        assert st.reserve_grabber("next-camera") is None
        st.finish_grabber(token)
        assert st.reserve_grabber("next-camera") is not None

    def test_stop_all_grabbers_releases_every_preview(self) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        st = RuntimeState(max_previews=2)
        grabbers = [_FakeGrabber(), _FakeGrabber()]
        for index, grabber in enumerate(grabbers):
            token = st.reserve_grabber(f"camera-{index}")
            assert token is not None
            assert st.register_grabber(token, grabber) is True

        assert st.stop_all_grabbers() == 2
        assert all(grabber.stopped for grabber in grabbers)
        assert st.reserve_grabber("replacement") is None
        st.finish_grabber(token)
        assert st.reserve_grabber("replacement") is not None

    def test_interrupted_grabber_clears_stale_frame(self) -> None:
        st = RuntimeState()
        token = st.reserve_grabber("k")
        assert token is not None
        captures = iter((FakeCap([_frame()]), FakeCap([], opened=False)))
        grabber = FrameGrabber(
            "rtsp://x",
            lambda jpeg: st.store_grabber_frame(token, jpeg),
            capture_factory=lambda _ref: next(captures),
            encode_jpeg=lambda _frame: b"current",
            sleep=lambda _seconds: None,
            fps=0,
            max_reconnect_attempts=1,
            on_unavailable=lambda: st.clear_grabber_frame(token),
            on_exit=lambda: st.finish_grabber(token),
        )
        assert st.register_grabber(token, grabber) is True

        assert grabber.run() == 1
        assert st.fresh_preview("k") is None

    def test_stale_generation_cannot_write_or_register_after_stop(self) -> None:
        class _FakeGrabber:
            def stop(self) -> None:
                pass

        st = RuntimeState()
        token = st.reserve_grabber("k")
        assert token is not None
        st.stop_grab("k")

        assert st.store_grabber_frame(token, b"stale") is False
        assert st.register_grabber(token, _FakeGrabber()) is False
        assert st.fresh_preview("k") is None

    def test_natural_grabber_exit_releases_the_preview_slot(self) -> None:
        st = RuntimeState(max_previews=1)
        token = st.reserve_grabber("cam-a")
        assert token is not None

        grabber = FrameGrabber(
            "rtsp://cam-a",
            lambda jpeg: st.store_grabber_frame(token, jpeg),
            capture_factory=lambda _ref: FakeCap([], opened=False),
            encode_jpeg=lambda _frame: b"jpeg",
            max_reconnect_attempts=0,
            on_exit=lambda: st.finish_grabber(token),
        )
        assert st.register_grabber(token, grabber) is True
        assert grabber.run() == 0

        assert st.reserve_grabber("cam-b") is not None

    def test_capture_construction_failure_releases_the_preview_slot(self) -> None:
        st = RuntimeState(max_previews=1)
        token = st.reserve_grabber("cam-a")
        assert token is not None

        def fail_capture(_ref: str) -> FakeCap:
            raise RuntimeError("capture backend failed")

        grabber = FrameGrabber(
            "rtsp://cam-a",
            lambda jpeg: st.store_grabber_frame(token, jpeg),
            capture_factory=fail_capture,
            encode_jpeg=lambda _frame: b"jpeg",
            max_reconnect_attempts=0,
            on_exit=lambda: st.finish_grabber(token),
        )
        assert st.register_grabber(token, grabber) is True
        assert grabber.run() == 0

        assert st.reserve_grabber("cam-b") is not None

    def test_rescan_stops_grabbers_for_vanished_cameras(self) -> None:
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        st = RuntimeState()
        st.set_discovered([make_discovered()])
        g = _FakeGrabber()
        token = st.reserve_grabber(CAM_KEY)
        assert token is not None
        assert st.register_grabber(token, g) is True
        st.set_discovered([])
        st.set_discovered([])
        st.set_discovered([])  # third complete miss evicts the camera
        assert g.stopped is True


class TestStatusPage:
    def test_serves_html_with_pairing_link(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].set_pairing_url("https://cloud.test/camera/connect?pair=agent-zed")
        # No Origin (a top-level navigation) is allowed for the same-origin page.
        status, body, headers = _req(served["port"], "/", origin=None)
        assert status == 200
        assert "text/html" in headers.get("Content-Type", "")
        assert headers.get("X-Frame-Options") == "DENY"
        assert b"https://cloud.test/camera/connect?pair=agent-zed" in body
        assert b"Finish sign-in in your browser" in body
        # The 8-character pairing code is gone from every screen.
        assert b"pairing code" not in body.lower()
        assert b"<details" not in body

    def test_health_is_json(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, _ = _req(served["port"], "/health", origin=None)
        assert status == 200
        assert json.loads(body)["running"] is True

    def test_preview_health_is_cors_readable_without_version_or_camera_state(self, served) -> None:  # type: ignore[no-untyped-def]
        status, body, headers = _req(served["port"], "/health", origin=PREVIEW)
        assert status == 204
        assert headers.get("Access-Control-Allow-Origin") == PREVIEW
        assert headers.get("Access-Control-Allow-Private-Network") == "true"
        assert body == b""

    def test_setup_is_a_same_origin_app_with_locked_down_responses(
        self, served, monkeypatch
    ) -> None:  # type: ignore[no-untyped-def]
        monkeypatch.setenv("PROCUREMATE_CLOUD_URL", "https://camera-preview.example/")
        served["state"].set_pairing_url(
            "https://camera-preview.example/camera/connect?pair=agent-x"
        )

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
                return None

        opener = urllib.request.build_opener(NoRedirect)
        request = urllib.request.Request(f"http://127.0.0.1:{served['port']}/setup", method="GET")
        try:
            with opener.open(request, timeout=5) as response:
                status, body, headers = response.status, response.read(), dict(response.headers)
        except urllib.error.HTTPError as error:
            status, body, headers = error.code, error.read(), dict(error.headers)

        assert status == 200
        assert "text/html" in headers.get("Content-Type", "")
        assert headers.get("Cache-Control") == "no-store"
        assert headers.get("X-Frame-Options") == "DENY"
        assert headers.get("Referrer-Policy") == "no-referrer"
        assert "default-src 'self'" in headers.get("Content-Security-Policy", "")
        # Desktop continues to the cloud claim URL in its own setup window.
        assert b"?pair=agent-x" in body
        assert b"Finish sign-in in ProcureMate" in body
        assert b"If nothing opened, click here" in body
        assert b"pairing code" not in body.lower()
        assert b"<details" not in body
        assert b"automatically" in body
        assert body.count(b"class='primary") == 1
        assert b"class='steps'" not in body
        assert b"Install Helper" not in body
        assert b"This computer connects to your ProcureMate workspace" in body
        assert b"ProcureMate Desktop ready" in body
        assert (
            "Camera logins stay on this computer. "
            "Camera clips may be analyzed in ProcureMate’s cloud."
        ).encode() in body
        assert b"live previews stay on this computer" not in body
        assert b"https://camera-preview.example/camera/connect" in body
        assert b"href='https://camera-preview.example/camera'>&larr; Back to Cameras" in body
        # Keep the return link outside the root replaced by each setup step.
        assert body.index(b"Back to Cameras") < body.index(b"id='setup-root'")
        assert b"/setup/app.js" in body
        assert b"No Camera Helper is running" not in body

        asset_status, asset_body, asset_headers = _req(served["port"], "/setup/app.js", origin=None)
        assert asset_status == 200
        assert "javascript" in asset_headers.get("Content-Type", "")
        assert asset_headers.get("Cache-Control") == "no-store"
        assert b"/authorize" in asset_body
        assert b"/credentials" in asset_body
        assert b"/connect" in asset_body
        assert b"Name this camera" not in asset_body
        # The retired custom-name store is purged on load, never read or written again.
        assert b"removeItem('procuremate-camera-profile-names')" in asset_body
        assert b"getItem('procuremate-camera-profile-names'" not in asset_body
        assert b"setItem('procuremate-camera-profile-names'" not in asset_body
        assert b"cloud.label" in asset_body
        assert b"Unassigned camera" in asset_body
        assert b"Camera " in asset_body
        assert b" of " in asset_body
        assert b"briefly cover its lens" in asset_body
        assert b"data-preview-key" in asset_body
        assert b"preview.onload =" in asset_body
        assert b"setInterval(refreshPreviews" not in asset_body
        assert b"window.addEventListener('pagehide', stopOpenPreviews)" in asset_body
        assert b"/preview/stop" in asset_body
        assert b"keepalive: true" in asset_body
        assert b"ProcureMate Desktop" in asset_body
        assert b"Camera Helper" not in asset_body
        assert b"in your browser" not in asset_body
        assert b"Reopen camera setup" in asset_body

        style_status, style_body, style_headers = _req(
            served["port"], "/setup/style.css", origin=None
        )
        assert style_status == 200
        assert "text/css" in style_headers.get("Content-Type", "")
        assert style_headers.get("Cache-Control") == "no-store"
        assert b"color-scheme: light;" in style_body
        assert b"prefers-color-scheme:dark" not in style_body
        # Real brand assets and fonts load with the same offline-only CSP.
        for name, content_type in bridge_server_module._SETUP_ASSETS.items():
            status, asset, headers = _req(served["port"], f"/setup/assets/{name}", origin=None)
            assert status == 200
            assert asset
            assert headers["Content-Type"] == content_type
            assert headers["X-Content-Type-Options"] == "nosniff"
        status, _, _ = _req(served["port"], "/setup/assets/../server.py", origin=None)
        assert status == 404

    def test_setup_app_can_authorize_from_its_own_loopback_origin(self, served) -> None:  # type: ignore[no-untyped-def]
        served["state"].mark_paired("11111111-1111-4111-8111-111111111111")
        local_origin = f"http://127.0.0.1:{served['port']}"

        status, body, _ = _req(
            served["port"],
            "/authorize",
            method="POST",
            origin=local_origin,
            body={"assertion": "signed-cloud-assertion"},
        )

        assert status == 200
        assert json.loads(body)["ok"] is True


class TestAllowedOrigins:
    def test_prod_always_allowed(self) -> None:
        origins = allowed_origins()
        assert PROD in origins
        assert "https://procuremateai.com" in origins

    def test_local_development_requires_explicit_cloud_origin(self, monkeypatch) -> None:
        monkeypatch.delenv("PROCUREMATE_CLOUD_URL", raising=False)
        assert "http://localhost:3000" not in allowed_origins()
        monkeypatch.setenv("PROCUREMATE_CLOUD_URL", "http://localhost:3000")
        assert "http://localhost:3000" in allowed_origins()


class TestSingleInstanceDetection:
    def test_server_reaper_expires_preview_and_shutdown_stops_late_preview(self, tmp_path) -> None:  # type: ignore[no-untyped-def]
        class _FakeGrabber:
            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        now = [10.0]
        state = RuntimeState(preview_lease_seconds=1, preview_clock=lambda: now[0])
        expired = _FakeGrabber()
        token = state.reserve_grabber("abandoned")
        assert token is not None
        assert state.register_grabber(token, expired) is True
        server = BridgeServer(
            BridgeDeps(
                state,
                resolve_stream=lambda *_args: FakeStream(),
                credential_store=FakeCredentialStore(),
                connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
            ),
            host="127.0.0.1",
            port=0,
            preview_reaper_interval_seconds=0.01,
        )
        assert server.start() is not None
        try:
            now[0] = 11.0
            deadline = time.monotonic() + 1
            while not expired.stopped and time.monotonic() < deadline:
                time.sleep(0.01)
            assert expired.stopped is True
            assert state.preview_grabber_active("abandoned") is False

            late = _FakeGrabber()
            late_token = state.reserve_grabber("late")
            assert late_token is not None
            assert state.register_grabber(late_token, late) is True
        finally:
            server.stop()

        assert late.stopped is True
        assert state.preview_grabber_active("late") is False

    @pytest.mark.skipif(os.name == "nt", reason="Windows uses exclusive socket binding")
    def test_clean_shutdown_can_rebind_the_setup_port_immediately(self, served) -> None:  # type: ignore[no-untyped-def]
        port = served["port"]
        server = served["server"]

        status, _, _ = _req(port, "/health")
        assert status == 200
        server.stop()

        replacement = BridgeServer(served["deps"], host="127.0.0.1", port=port)
        try:
            assert replacement.start() == port
        finally:
            replacement.stop()

    def test_verified_existing_helper_is_the_only_bind_collision_treated_as_success(
        self, served
    ) -> None:  # type: ignore[no-untyped-def]
        second = BridgeServer(object(), host="127.0.0.1", port=served["port"])  # type: ignore[arg-type]

        assert second.start() is None

    def test_unrelated_port_collision_is_not_misreported_as_an_existing_helper(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def fail_bind(*_args: Any, **_kwargs: Any) -> Any:
            raise OSError("address already in use")

        monkeypatch.setattr(
            "procuremate_agent.bridge.server._ExclusiveThreadingHTTPServer",
            fail_bind,
        )
        server = BridgeServer(
            object(),  # type: ignore[arg-type]
            existing_bridge_probe=lambda _host, _port: False,
        )

        with pytest.raises(BridgePortUnavailable):
            server.start()


def test_credential_retry_cannot_start_a_second_validation(tmp_path):
    import threading

    state = RuntimeState(version="0.2.0")
    state.set_discovered([make_discovered()])
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def resolve(*args):
        calls.append(True)
        entered.set()
        assert release.wait(2)
        return None

    deps = BridgeDeps(
        state,
        resolve_stream=resolve,
        credential_store=FakeCredentialStore(),
        connected_store=ConnectedCameraStore(tmp_path / "c.json"),
        capture_factory=lambda _: FakeCap([], opened=False),
    )
    worker = threading.Thread(
        target=bridge_server_module._validate_credentials, args=(deps, CAM_KEY, "user", "password")
    )
    worker.start()
    try:
        assert entered.wait(1)
        assert bridge_server_module._validate_credentials(deps, CAM_KEY, "user", "other") == (
            False,
            False,
        )
        assert len(calls) == 1
    finally:
        release.set()
        worker.join(3)
    assert not worker.is_alive()
    assert not deps.credential_validation_lock.locked()


def test_expired_onvif_validation_does_not_start_rtsp_or_cache_late_result(tmp_path, monkeypatch):
    state = RuntimeState(version="0.2.0")
    state.set_discovered([make_discovered()])
    now = [0.0]
    monkeypatch.setattr(bridge_server_module.time, "monotonic", lambda: now[0])

    def resolve(*args):
        now[0] = 26.0
        return FakeStream()

    def capture(_):
        raise AssertionError("expired validation must not start another capture")

    deps = BridgeDeps(
        state,
        resolve_stream=resolve,
        credential_store=FakeCredentialStore(),
        connected_store=ConnectedCameraStore(tmp_path / "c.json"),
        capture_factory=capture,
    )
    assert bridge_server_module._validate_credentials(deps, CAM_KEY, "user", "password") == (
        False,
        False,
    )
    assert CAM_KEY not in state._streams


def test_a_rejected_camera_login_is_reported_after_one_confirming_open(tmp_path):
    """PM-573: one wrong login used to open all 29 RTSP paths, locking a Tapo C110
    against its correct login, and setup never said the login was wrong."""
    from procuremate_agent.cameras.rtsp_login import LoginCheck

    state = RuntimeState(version="0.2.0")
    discovered = make_discovered()
    discovered.open_ports = [554, 8554]
    state.set_discovered([discovered])
    opened: list[str] = []
    checked: list[tuple[int, str]] = []

    def capture(url: str) -> FakeCap:
        opened.append(url)
        return FakeCap([], opened=True)

    def rejected(_host, port, _user, _password, path):  # type: ignore[no-untyped-def]
        checked.append((port, path))
        return LoginCheck.REJECTED

    deps = BridgeDeps(
        state,
        resolve_stream=lambda *_args: None,
        credential_store=FakeCredentialStore(),
        connected_store=ConnectedCameraStore(tmp_path / "c.json"),
        capture_factory=capture,
        check_rtsp_login=rejected,
    )
    reasons: list[str] = []

    assert bridge_server_module._validate_credentials(
        deps, CAM_KEY, "user", "typo", reasons.append
    ) == (False, False)
    assert bridge_server_module._connection_failure_reason(reasons) == "camera_auth_rejected"
    assert checked == [(554, "/stream1")]
    assert len(opened) == 1


@pytest.mark.parametrize("status", [401, 403, None])
def test_wrapped_onvif_rejection_does_not_send_the_login_over_rtsp(tmp_path, status):
    from onvif.exceptions import ONVIFError
    from zeep.exceptions import Fault, TransportError

    state = RuntimeState(version="0.3.0")
    state.set_discovered([make_discovered()])
    underlying = (
        TransportError("camera detail", status_code=status)
        if status is not None
        else Fault("camera detail", code="ter:NotAuthorized")
    )

    def resolve(*_args):
        raise ONVIFError(underlying)

    def unexpected(*_args):
        pytest.fail("definitive ONVIF rejection must stop before RTSP")

    deps = BridgeDeps(
        state,
        resolve_stream=resolve,
        credential_store=FakeCredentialStore(),
        connected_store=ConnectedCameraStore(tmp_path / "connected.json"),
        capture_factory=unexpected,
        check_rtsp_login=unexpected,
    )
    reasons: list[str] = []
    assert bridge_server_module._validate_credentials(
        deps, CAM_KEY, "user", "typo", reasons.append
    ) == (False, False)
    assert reasons == ["camera_auth_rejected"]
    assert CAM_KEY not in state._streams
    assert not state.preview_grabber_active(CAM_KEY)


class TestHostHeader:
    @staticmethod
    def request(served, hosts, *, method="GET", path="/setup", content_length=None, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", served["port"], timeout=2)
        try:
            connection.putrequest(method, path, skip_host=True)
            for host in hosts:
                connection.putheader("Host", host.format(port=served["port"]))
            connection.putheader("Origin", PROD)
            connection.putheader("X-Bridge-Token", "secret-token")
            if content_length is not None:
                connection.putheader("Content-Length", content_length)
            connection.endheaders(body)
            response = connection.getresponse()
            return response.status, response.read(), dict(response.headers)
        finally:
            connection.close()

    @pytest.mark.parametrize("path", ["/", "/setup"])
    def test_rebinding_host_never_gets_pairing_link(self, served, path):
        served["state"].set_pairing_url(
            "https://www.procuremateai.com/camera/connect?pair=sensitive-pairing-id"
        )
        status, body, headers = self.request(served, ["evil.example:{port}"], path=path)
        assert status == 403
        assert json.loads(body) == {"error": "forbidden_host"}
        assert b"pair=" not in body and b"evil.example" not in body
        assert headers["Connection"] == "close"

    @pytest.mark.parametrize(
        "hosts",
        [
            [],
            ["localhost:{port}", "127.0.0.1:{port}"],
            ["localhost"],
            ["127.0.0.1:1"],
            ["localhost:65536"],
            ["localhost:not-port"],
            ["@localhost:{port}"],
            ["user:password@localhost:{port}"],
            ["localhost:{port}/"],
            ["localhost:{port}?"],
            ["localhost:{port}?query=1"],
            ["localhost:{port}#"],
            ["localhost:{port}#fragment"],
            ["local\thost:{port}"],
            ["localhost:{port}\t"],
            ["[::1]:{port}"],
        ],
    )
    def test_requires_one_exact_loopback_host_and_bound_port(self, served, hosts):
        status, body, _ = self.request(served, hosts)
        assert status == 403
        assert json.loads(body) == {"error": "forbidden_host"}

    @pytest.mark.parametrize("host", ["localhost:{port}", "LOCALHOST:{port}", "127.0.0.1:{port}"])
    def test_permits_actual_loopback_address(self, served, host):
        assert self.request(served, [host])[0] == 200

    @pytest.mark.parametrize(
        "content_length,body",
        [("2", b"{}"), ("bad", None), ("-1", None), ("1000000000000", None)],
    )
    def test_host_refusal_precedes_post_body_validation(self, served, content_length, body):
        status, data, headers = self.request(
            served,
            ["evil.example:{port}"],
            method="POST",
            path="/pairing/refresh",
            content_length=content_length,
            body=body,
        )
        assert status == 403
        assert json.loads(data) == {"error": "forbidden_host"}
        assert headers["Connection"] == "close"
        assert served["pairing_refreshes"] == []

    def test_options_rejects_bad_host(self, served):
        status, body, _ = self.request(served, ["evil.example:{port}"], method="OPTIONS")
        assert status == 403
        assert json.loads(body) == {"error": "forbidden_host"}


class TestUnpairedTokenScope:
    @pytest.mark.parametrize(
        "path",
        [
            "/credentials",
            "/view-only",
            "/preview/start",
            "/preview/stop",
            "/connect",
            "/reconnect/prepare",
            "/disconnect",
            "/scan",
        ],
    )
    def test_launch_token_cannot_run_setup_controls(self, served, path):
        status, body, _ = _req(
            served["port"],
            path,
            method="POST",
            token_header="secret-token",
            body={
                "key": CAM_KEY,
                "username": "user",
                "password": "correct",
                "camera_id": CAM_ID,
                "monitoring_box": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
            },
        )
        assert status == 409
        assert json.loads(body) == {"ok": False, "error": "helper_not_paired"}
        assert served["cred"].saved == {}
        assert served["connected"].all() == []
        assert not served["state"].preview_grabber_active(CAM_KEY)
        assert served["scan_requests"] == []

    def test_relinking_cannot_reopen_a_saved_camera_with_bootstrap_token(self, served):
        session = _paired_session(served)
        served["cred"].saved[CAM_KEY] = ("admin", "correct")
        served["state"].mark_relinking()
        status, body, _ = _req(
            served["port"],
            "/preview/start",
            method="POST",
            token_header="secret-token",
            body={"key": CAM_KEY},
        )
        assert status == 409
        assert json.loads(body)["error"] == "helper_not_paired"
        assert not served["state"].preview_grabber_active(CAM_KEY)
        assert served["cred"].saved == {CAM_KEY: ("admin", "correct")}
        assert (
            _req(
                served["port"],
                "/preview/start",
                method="POST",
                session_header=session,
                body={"key": CAM_KEY},
            )[0]
            == 409
        )
        assert _req(served["port"], f"/snapshot/{CAM_KEY}?session={session}")[0] == 403
        state_status, state_body, _ = _req(served["port"], "/state")
        assert state_status == 200 and json.loads(state_body)["bridge_token"] == "secret-token"
        assert (
            _req(
                served["port"],
                "/pairing/refresh",
                method="POST",
                token_header="secret-token",
                body={},
            )[0]
            == 200
        )

    @pytest.mark.parametrize("path", ["/authorize", "/evidence-authorize", "/preview/start"])
    def test_unpaired_refusal_drains_split_body(self, served, monkeypatch, path):
        monkeypatch.setattr(bridge_server_module, "_REJECTED_BODY_DRAIN_TIMEOUT_SECONDS", 2.0)
        payload = b'{"assertion":"synthetic-assertion","key":"synthetic-key"}'
        headers = (
            f"POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{served['port']}\r\n"
            f"Origin: {PROD}\r\nX-Bridge-Token: secret-token\r\n"
            f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        with socket.create_connection(("127.0.0.1", served["port"]), timeout=2) as client:
            client.sendall(headers + payload[:1])
            client.settimeout(0.05)
            with pytest.raises(TimeoutError):
                client.recv(1)
            client.settimeout(2)
            client.sendall(payload[1:])
            response = http.client.HTTPResponse(client)
            response.begin()
            body = response.read()
        assert response.status == 409
        assert json.loads(body) == {"ok": False, "error": "helper_not_paired"}

    @pytest.mark.parametrize("query", ["token", "session"])
    def test_unpaired_snapshot_rejects_bootstrap_token(self, served, query):
        token = served["state"].reserve_grabber(CAM_KEY)
        assert token is not None
        assert served["state"].store_grabber_frame(token, b"private-jpeg")
        status, body, _ = _req(served["port"], f"/snapshot/{CAM_KEY}?{query}=secret-token")
        assert status == 403
        assert json.loads(body) == {"error": "bad_token"}
        assert b"private-jpeg" not in body

    def test_paired_setup_rejects_launch_token_without_session(self, served):
        _paired_session(served)
        status, body, _ = _req(
            served["port"],
            "/credentials",
            method="POST",
            token_header="secret-token",
            body={"key": CAM_KEY},
        )
        assert status == 403
        assert json.loads(body) == {"error": "workspace_authorization_required"}


@pytest.mark.parametrize(
    "camera_id",
    [
        "cam-uuid",
        "B9400000-0000-4000-8000-000000000001",
        "{b9400000-0000-4000-8000-000000000001}",
        "b9400000000040008000000000000001",
        "00000000-0000-0000-0000-000000000001",
        "b9400000-0000-9000-8000-000000000001",
        "b9400000-0000-4000-0000-000000000001",
    ],
)
def test_connect_rejects_noncanonical_camera_id_before_persistence(served, camera_id):
    session = _paired_session(served)
    assert (
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "correct"},
        )[0]
        == 200
    )
    served["cred"].saved.clear()
    status, body, _ = _req(
        served["port"],
        "/connect",
        method="POST",
        session_header=session,
        body={
            "key": CAM_KEY,
            "camera_id": camera_id,
            "monitoring_box": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
        },
    )
    assert status == 422
    assert json.loads(body) == {"ok": False, "error": "invalid_camera_id"}
    assert served["cred"].saved == {}
    assert served["connected"].all() == []


@pytest.mark.parametrize(
    "camera_id",
    [
        "b9400000-0000-1000-8000-000000000001",
        "b9400000-0000-8000-8000-000000000001",
        "00000000-0000-0000-0000-000000000000",
        "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ],
)
def test_connect_accepts_heartbeat_uuid_boundaries(served, camera_id):
    session = _paired_session(served)
    assert (
        _req(
            served["port"],
            "/credentials",
            method="POST",
            session_header=session,
            body={"key": CAM_KEY, "username": "admin", "password": "correct"},
        )[0]
        == 200
    )
    status, body, _ = _req(
        served["port"],
        "/connect",
        method="POST",
        session_header=session,
        body={
            "key": CAM_KEY,
            "camera_id": camera_id,
            "monitoring_box": {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
        },
    )
    assert status == 200
    assert json.loads(body) == {"ok": True}
    assert served["connected"].get(camera_id) is not None


class TestSetupCheckRoutes:
    def test_start_requires_session_and_available_activity(self, served):
        session = _paired_session(served)
        assert (
            _req(served["port"], "/setup-check/start", method="POST", body={"camera_id": CAM_ID})[0]
            == 403
        )
        status, body, _ = _req(
            served["port"],
            "/setup-check/start",
            method="POST",
            session_header=session,
            body={"camera_id": CAM_ID},
        )
        assert (status, json.loads(body)["error"]) == (503, "check_unavailable")

    def test_start_rejects_missing_and_view_only_camera(self, served):
        session = _paired_session(served)
        served["deps"].setup_check_activity = lambda _: {}
        kwargs = dict(method="POST", session_header=session, body={"camera_id": CAM_ID})
        status, body, _ = _req(served["port"], "/setup-check/start", **kwargs)
        assert (status, json.loads(body)["error"]) == (404, "unknown_camera")
        served["connected"].upsert(
            ConnectedCamera(camera_id=CAM_ID, mac=CAM_MAC, counting_owner="another-agent")
        )
        status, body, _ = _req(served["port"], "/setup-check/start", **kwargs)
        assert (status, json.loads(body)["error"]) == (409, "camera_view_only")

    def test_poll_enforces_origin_session_pairing_and_started_check(self, served):
        path = "/setup-check?camera_id=" + CAM_ID
        assert _req(served["port"], path, origin=EVIL)[0] == 403
        assert _req(served["port"], path)[0] == 409
        session = _paired_session(served)
        assert _req(served["port"], path)[0] == 403
        status, body, _ = _req(served["port"], path, session_header=session)
        assert (status, json.loads(body)["error"]) == (404, "no_check")

    def test_check_wire_has_no_counts_and_never_loads_diagnostics(self, served):
        session = _paired_session(served)
        deps, state = served["deps"], served["state"]
        totals, wakes = {}, []
        deps.setup_check_activity = lambda _: dict(totals)
        deps.request_sync_now = lambda: wakes.append(True) or True
        served["connected"].upsert(ConnectedCamera(camera_id=CAM_ID, mac=CAM_MAC))
        state.set_watch_states({CAM_ID: "watching"})
        state.set_recognition_state(ready=False, fault="Update ProcureMate Desktop.")
        state.set_diagnostics_provider(lambda: pytest.fail("poll invoked diagnostics"))
        assert (
            _req(
                served["port"],
                "/setup-check/start",
                method="POST",
                session_header=session,
                body={"camera_id": CAM_ID},
            )[0]
            == 200
        )
        assert wakes == [True]
        path = "/setup-check?camera_id=" + CAM_ID
        status, body, _ = _req(served["port"], path, session_header=session)
        data = json.loads(body)
        assert status == 200
        assert set(data) == {"ok", "verdict", "reason", "elapsed_s", "fault"}
        assert data == {
            "ok": True,
            "verdict": "not_ready",
            "reason": None,
            "elapsed_s": 0,
            "fault": "Update ProcureMate Desktop.",
        }
        totals["reads_with_movement"] = 1
        status, body, _ = _req(served["port"], path, session_header=session)
        assert json.loads(body)["verdict"] == "seen"
        assert json.loads(body)["fault"] is None
        served["connected"].remove(CAM_ID)
        assert _req(served["port"], path, session_header=session)[0] == 404

    @pytest.mark.parametrize(
        ("method", "path"), [("GET", "/setup-check?camera_id=x"), ("POST", "/setup-check/start")]
    )
    def test_check_rejects_untrusted_host(self, served, method, path):
        session = _paired_session(served)
        status, body, _ = _req(
            served["port"],
            path,
            method=method,
            session_header=session,
            body={} if method == "POST" else None,
            request_headers={"Host": "evil.example.com"},
        )
        assert status == 403
        assert json.loads(body)["error"] == "forbidden_host"


def test_view_release_requires_paired_session_and_valid_body(served):
    deps, state, port = served["deps"], served["state"], served["port"]
    calls = []
    deps.release_camera_view = lambda key: calls.append(key)
    payload = {"key": CAM_KEY}
    assert _req(port, "/view-only/release", method="POST", body=payload)[0] == 409
    state.mark_paired("viewer")
    assert _req(port, "/view-only/release", method="POST", body=payload)[0] == 403
    session = deps.bridge_sessions.issue(time.time() + 60, "viewer")
    assert (
        _req(port, "/view-only/release", method="POST", body={}, session_header=session)[0] == 422
    )
    status, body, _ = _req(
        port, "/view-only/release", method="POST", body=payload, session_header=session
    )
    assert status == 200 and json.loads(body) == {"ok": True}
    assert calls == [CAM_KEY]


@pytest.mark.parametrize(
    "reason,expected",
    [
        ("camera_view_busy", "camera_view_busy"),
        ("camera_view_rejected", "camera_view_rejected"),
        ("private detail", "camera_view_rejected"),
    ],
)
def test_view_release_only_returns_safe_reasons(served, reason, expected):
    deps, state, port = served["deps"], served["state"], served["port"]
    state.mark_paired("viewer")
    session = deps.bridge_sessions.issue(time.time() + 60, "viewer")
    deps.release_camera_view = lambda _key: reason
    status, body, _ = _req(
        port, "/view-only/release", method="POST", body={"key": CAM_KEY}, session_header=session
    )
    assert status == 409 and json.loads(body)["error"] == expected
    deps.release_camera_view = None
    status, body, _ = _req(
        port, "/view-only/release", method="POST", body={"key": CAM_KEY}, session_header=session
    )
    assert status == 503 and json.loads(body)["error"] == "release_unavailable"


def test_sweep_setup_session_excludes_expired_other_workspace_and_evidence_grants():
    from procuremate_agent.bridge.server import BridgeSessionStore

    now = [100.0]
    sessions = BridgeSessionStore(clock=lambda: now[0])
    sessions.issue(200, "other")
    sessions.issue(200, "current", evidence_request_id="evidence")
    assert not sessions.has_setup_session("current")
    assert not sessions.has_setup_session(None)
    sessions.issue(101, "current")
    assert sessions.has_setup_session("current")
    now[0] = 101
    assert not sessions.has_setup_session("current")


def test_sweep_preview_accessor_tracks_running_grabbers():
    state = RuntimeState()
    state.set_discovered([SimpleNamespace(ip="10.0.0.1", mac=None, identity_key="ip:10.0.0.1")])
    assert not state.any_preview_grabber_active()
    token = state.reserve_grabber("ip:10.0.0.1")
    assert token is not None
    assert state.register_grabber(token, SimpleNamespace(stop=lambda: None))
    assert state.any_preview_grabber_active()
    state.stop_grab("ip:10.0.0.1")
    assert not state.any_preview_grabber_active()
