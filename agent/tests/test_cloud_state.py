"""Tests for the connected-camera JSON store (spec §3.1).

Pure file I/O over a tmp_path — no network, no secrets. Verifies upsert/all/get/
remove, persistence across reopen, and corrupt/missing-file tolerance.
"""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

import pytest

from procuremate_agent.cloud.monitoring_access import monitoring_deadline
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore


class TestViewOnlyPersistence:
    def test_legacy_camera_becomes_view_only_across_restart_and_old_loader(self, tmp_path):
        path = tmp_path / "cameras.json"
        store = ConnectedCameraStore(path)
        camera = _cam("shared", monitoring_box={"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5})
        store.upsert(camera)
        store.upsert(replace(camera, counting_owner="original-computer", monitoring_box=None))

        rows = json.loads(path.read_text())
        # Shipped Helpers only restore rows carrying camera_id. A flag they
        # ignore would silently grant a counting role on downgrade.
        assert [row for row in rows if "camera_id" in row] == []
        assert rows[0]["view_only_camera_id"] == "shared"
        restored = ConnectedCameraStore(path)
        assert restored.all() == []
        assert restored.all(include_view_only=True)[0].counting_owner == "original-computer"
        assert restored.get("shared").monitoring_box is None

    def test_reconnect_and_generic_connect_cannot_promote_or_erase_view(self, tmp_path):
        store = ConnectedCameraStore(tmp_path / "cameras.json")
        camera = _cam("shared")
        store.upsert(replace(camera, counting_owner="original-computer"))
        for candidate in (camera, replace(camera, camera_id="replacement")):
            with pytest.raises(ValueError, match="view_only"):
                store.upsert(candidate)
        with pytest.raises(ValueError, match="view_only"):
            store.remove("shared")
        assert store.get("shared").counting_owner == "original-computer"

    def test_duplicate_legacy_alias_cannot_reenter_monitor_set(self, tmp_path):
        path = tmp_path / "cameras.json"
        store = ConnectedCameraStore(path)
        store.upsert(_cam("legacy-alias"))
        store.upsert(replace(_cam("shared"), counting_owner="original-computer"))
        assert store.all() == []
        assert ConnectedCameraStore(path).all() == []

    def test_view_cannot_carry_a_monitoring_area(self):
        with pytest.raises(ValueError, match="view_only"):
            replace(
                _cam("shared", monitoring_box={"x": 0, "y": 0, "width": 1, "height": 1}),
                counting_owner="original-computer",
            )


def _cam(camera_id: str, **kw: object) -> ConnectedCamera:
    return ConnectedCamera(
        camera_id=camera_id,
        mac=kw.get("mac", "AA:BB:CC:DD:EE:FE"),  # type: ignore[arg-type]
        onvif_xaddr=kw.get("onvif_xaddr", f"http://10.0.0.1/{camera_id}"),  # type: ignore[arg-type]
        rtsp_port=kw.get("rtsp_port"),  # type: ignore[arg-type]
        rtsp_scheme=kw.get("rtsp_scheme"),  # type: ignore[arg-type]
        rtsp_path=kw.get("rtsp_path"),  # type: ignore[arg-type]
        ip=kw.get("ip"),  # type: ignore[arg-type]
        monitoring_box=kw.get("monitoring_box"),  # type: ignore[arg-type]
    )


class TestLegacyWholeFrameBoxes:
    def test_a_legacy_whole_frame_box_still_constructs_and_round_trips(
        self, tmp_path: Path
    ) -> None:
        # Whole-frame rejection is a SETUP-boundary rule (PM-450, /connect and
        # the cloud writes) — never a persistence rule. Every camera deployed
        # before PM-450 has {0,0,1,1} in its stored config and in the cloud
        # sync; if construction or restore ever rejected it, those fleets
        # would silently stop monitoring on the next helper restart.
        legacy = _cam("pre-pm450", monitoring_box={"x": 0, "y": 0, "width": 1, "height": 1})
        assert legacy.monitoring_box == {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}

        store = ConnectedCameraStore(tmp_path / "cams.json")
        store.upsert(legacy)
        restored = ConnectedCameraStore(tmp_path / "cams.json").get("pre-pm450")
        assert restored is not None
        assert restored.monitoring_box == {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


class TestUpsertGetAllRemove:
    def test_upsert_then_get_and_all(self, tmp_path: Path) -> None:
        store = ConnectedCameraStore(tmp_path / "cams.json")
        store.upsert(_cam("c1"))
        store.upsert(_cam("c2", mac="CC:DD"))

        assert store.get("c1") == _cam("c1")
        assert {c.camera_id for c in store.all()} == {"c1", "c2"}

    def test_upsert_replaces_by_camera_id(self, tmp_path: Path) -> None:
        store = ConnectedCameraStore(tmp_path / "cams.json")
        store.upsert(_cam("c1", mac="AA:BB:CC:DD:EE:FE"))
        store.upsert(_cam("c1", mac="02:11:22:33:44:55"))

        assert len(store.all()) == 1
        got = store.get("c1")
        assert got is not None and got.mac == "02:11:22:33:44:55"

    def test_get_missing_returns_none(self, tmp_path: Path) -> None:
        store = ConnectedCameraStore(tmp_path / "cams.json")
        assert store.get("nope") is None

    def test_remove(self, tmp_path: Path) -> None:
        store = ConnectedCameraStore(tmp_path / "cams.json")
        store.upsert(_cam("c1"))
        store.remove("c1")
        assert store.get("c1") is None
        # removing an absent key is a no-op
        store.remove("c1")
        assert store.all() == []


class TestPersistence:
    def test_persists_complete_identity_and_address_fields(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        store.upsert(
            ConnectedCamera(
                camera_id="c1",
                identity_key="cloud:nest:device-1",
                mac="AA-BB-CC-DD-EE-FE",
                onvif_epr="URN:UUID:CAMERA-1",
                ip="10.0.0.9",
                onvif_xaddr="http://10.0.0.9/onvif/device_service",
                cloud_provider="Nest",
                cloud_device_id="device-1",
                monitoring_box={"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
            )
        )

        got = ConnectedCameraStore(path).get("c1")

        assert got == ConnectedCamera(
            camera_id="c1",
            identity_key="cloud:nest:device-1",
            mac="AA:BB:CC:DD:EE:FE",
            onvif_epr="urn:uuid:camera-1",
            ip="10.0.0.9",
            onvif_xaddr="http://10.0.0.9/onvif/device_service",
            cloud_provider="Nest",
            cloud_device_id="device-1",
            monitoring_box={"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.6},
        )

    def test_loads_legacy_row_and_derives_identity(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        path.write_text(
            json.dumps(
                [
                    {
                        "camera_id": "legacy",
                        "mac": "AA-BB-CC-DD-EE-FE",
                        "onvif_xaddr": "http://10.0.0.8/onvif/device_service",
                        "ip": "10.0.0.8",
                    }
                ]
            ),
            encoding="utf-8",
        )

        got = ConnectedCameraStore(path).get("legacy")

        assert got is not None
        assert got.identity_key == "mac:AA:BB:CC:DD:EE:FE"
        assert got.mac == "AA:BB:CC:DD:EE:FE"
        assert got.onvif_epr is None
        assert got.rtsp_port is None

    def test_a_pre_0_2_0_row_with_a_workflow_id_still_loads(self, tmp_path: Path) -> None:
        # Every camera connected before Helper 0.2.0 has "workflow_id" persisted.
        # The field is gone from ConnectedCamera; the extra key must be
        # ignored on load, not brick the fleet's saved configuration.
        path = tmp_path / "cams.json"
        path.write_text(
            json.dumps(
                [
                    {
                        "camera_id": "pre-pm448",
                        "identity_key": "mac:AA:BB:CC:DD:EE:FE",
                        "mac": "AA:BB:CC:DD:EE:FE",
                        "ip": "10.0.0.8",
                        "workflow_id": "wf-legacy",
                    }
                ]
            ),
            encoding="utf-8",
        )

        got = ConnectedCameraStore(path).get("pre-pm448")

        assert got is not None
        assert got.ip == "10.0.0.8"
        assert not hasattr(got, "workflow_id")

    def test_persists_validated_rtsp_location(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        store.upsert(
            _cam(
                "c1",
                mac=None,
                onvif_xaddr=None,
                ip="10.0.0.8",
                rtsp_port=8554,
                rtsp_scheme="rtsps",
                rtsp_path="/cam/realmonitor?channel=1&subtype=1",
            )
        )

        got = ConnectedCameraStore(path).get("c1")

        assert got is not None
        assert got.rtsp_port == 8554
        assert got.rtsp_scheme == "rtsps"
        assert got.rtsp_path == "/cam/realmonitor?channel=1&subtype=1"

    @pytest.mark.parametrize("port", [0, -1, 65536, "8554", True])
    def test_rejects_invalid_rtsp_ports(self, port: object) -> None:
        with pytest.raises(ValueError, match="rtsp_port"):
            ConnectedCamera(camera_id="c1", mac=None, ip="10.0.0.8", rtsp_port=port)  # type: ignore[arg-type]

    @pytest.mark.parametrize(
        "path",
        ["live/sub", "/live?token=secret", "/live#fragment", "/u@host"],
    )
    def test_rejects_invalid_rtsp_paths(self, path: str) -> None:
        with pytest.raises(ValueError, match="rtsp_path"):
            ConnectedCamera(camera_id="c1", mac=None, ip="10.0.0.8", rtsp_path=path)

    @pytest.mark.parametrize("scheme", ["http", "RTSP", "", "rtsp://"])
    def test_rejects_invalid_rtsp_schemes(self, scheme: str) -> None:
        with pytest.raises(ValueError, match="rtsp_scheme"):
            ConnectedCamera(camera_id="c1", mac=None, ip="10.0.0.8", rtsp_scheme=scheme)

    @pytest.mark.parametrize(
        "box",
        [
            {},
            {"x": 0, "y": 0, "width": 0, "height": 1},
            {"x": -0.1, "y": 0, "width": 0.5, "height": 1},
            {"x": 0.8, "y": 0, "width": 0.3, "height": 1},
            {"x": float("nan"), "y": 0, "width": 0.5, "height": 1},
            {"x": 0, "y": 0, "width": float("inf"), "height": 1},
        ],
    )
    def test_rejects_invalid_monitoring_boxes(self, box: dict[str, float]) -> None:
        with pytest.raises(ValueError, match="monitoring_box"):
            ConnectedCamera(camera_id="c1", mac=None, monitoring_box=box)

    def test_persists_across_reopen(self, tmp_path: Path) -> None:
        path = tmp_path / "nested" / "cams.json"  # parent dir does not exist yet
        store = ConnectedCameraStore(path)
        store.upsert(_cam("c1", ip="10.0.0.7"))

        reopened = ConnectedCameraStore(path)
        got = reopened.get("c1")
        assert got is not None
        assert got.ip == "10.0.0.7"
        assert got.onvif_xaddr == "http://10.0.0.1/c1"

    def test_remove_persists(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        store.upsert(_cam("c1"))
        store.upsert(_cam("c2"))
        store.remove("c1")

        reopened = ConnectedCameraStore(path)
        assert {c.camera_id for c in reopened.all()} == {"c2"}


class TestMonitoringDeadlinePersistence:
    @pytest.mark.parametrize(
        "deadline", [None, "2026-10-20T00:00:00Z", "", "invalid", "2026-10-20T00:00:00"]
    )
    def test_deadline_round_trips_without_erasing_invalid_values(
        self, tmp_path: Path, deadline: str | None
    ) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        store.upsert(replace(_cam("trial"), monitoring_access_expires_at=deadline))

        saved = json.loads(path.read_text(encoding="utf-8"))
        assert saved[0]["monitoring_access_expires_at"] == deadline
        reopened = ConnectedCameraStore(path).get("trial")
        assert reopened is not None
        assert reopened.monitoring_access_expires_at == deadline

    def test_legacy_camera_without_deadline_keeps_unlimited_access(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        path.write_text(json.dumps([{"camera_id": "legacy", "ip": "10.0.0.8"}]), encoding="utf-8")

        camera = ConnectedCameraStore(path).get("legacy")

        assert camera is not None
        assert camera.monitoring_access_expires_at is None

    @pytest.mark.parametrize("deadline", [0, 1792456800, False, [], {}])
    def test_corrupt_non_string_deadline_never_reopens_access(
        self, tmp_path: Path, deadline: object
    ) -> None:
        path = tmp_path / "cams.json"
        path.write_text(
            json.dumps(
                [
                    {
                        "camera_id": "trial",
                        "ip": "10.0.0.8",
                        "monitoring_access_expires_at": deadline,
                    }
                ]
            ),
            encoding="utf-8",
        )
        store = ConnectedCameraStore(path)
        camera = store.get("trial")

        assert camera is not None
        assert camera.monitoring_access_expires_at is not None
        now = datetime(2026, 10, 19, tzinfo=UTC)
        assert monitoring_deadline(camera.monitoring_access_expires_at, now=now) == now
        store.upsert(camera)
        reopened = ConnectedCameraStore(path).get("trial")
        assert reopened is not None
        assert monitoring_deadline(reopened.monitoring_access_expires_at, now=now) == now


class TestTolerance:
    def test_missing_file_starts_empty(self, tmp_path: Path) -> None:
        store = ConnectedCameraStore(tmp_path / "absent.json")
        assert store.all() == []

    def test_corrupt_file_starts_empty(self, tmp_path: Path) -> None:
        path = tmp_path / "cams.json"
        path.write_text("{ this is not valid json", encoding="utf-8")
        store = ConnectedCameraStore(path)
        assert store.all() == []
        # and it self-heals: a subsequent upsert writes valid json
        store.upsert(_cam("c1"))
        assert ConnectedCameraStore(path).get("c1") is not None

    def test_failed_atomic_upsert_keeps_memory_and_disk_unchanged(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        original = _cam("c1")
        store.upsert(original)
        original_bytes = path.read_bytes()

        monkeypatch.setattr(
            store,
            "_persist_candidate",
            lambda _cams: (_ for _ in ()).throw(OSError("disk full")),
        )

        with pytest.raises(OSError, match="disk full"):
            store.upsert(_cam("c2"))

        assert store.all() == [original]
        assert path.read_bytes() == original_bytes

    def test_failed_atomic_remove_keeps_memory_and_disk_unchanged(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        path = tmp_path / "cams.json"
        store = ConnectedCameraStore(path)
        original = _cam("c1")
        store.upsert(original)
        original_bytes = path.read_bytes()
        monkeypatch.setattr(
            store,
            "_persist_candidate",
            lambda _cams: (_ for _ in ()).throw(OSError("disk full")),
        )

        with pytest.raises(OSError, match="disk full"):
            store.remove("c1")

        assert store.all() == [original]
        assert path.read_bytes() == original_bytes


_RTSP_CASES = json.loads(
    (
        Path(__file__).resolve().parents[2] / "fixtures/camera/rtsp-credential-path-cases.json"
    ).read_text(encoding="utf-8")
)


@pytest.mark.parametrize("path", _RTSP_CASES["credential"])
def test_credential_stream_paths_are_rejected(path: str) -> None:
    with pytest.raises(ValueError, match="rtsp_path must not contain credentials"):
        _cam("camera", rtsp_path=path)


@pytest.mark.parametrize("path", _RTSP_CASES["clean"])
def test_clean_stream_paths_are_retained(path: str) -> None:
    assert _cam("camera", rtsp_path=path).rtsp_path == path


@pytest.mark.parametrize("onvif", [None, "http://10.0.0.1/onvif/device_service"])
def test_loading_credential_stream_path_keeps_camera_and_rewrites_file(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, onvif: str | None
) -> None:
    path = tmp_path / "connected.json"
    box = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}
    path.write_text(
        json.dumps(
            [
                {
                    "camera_id": "saved",
                    "ip": "10.0.0.1",
                    "onvif_xaddr": onvif,
                    "rtsp_port": 8554,
                    "rtsp_scheme": "rtsp",
                    "rtsp_path": "/user=admin_password=private-secret_channel=1_stream=0.sdp",
                    "monitoring_box": box,
                    "reassociation_request_id": "kept-receipt",
                }
            ]
        ),
        encoding="utf-8",
    )
    store = ConnectedCameraStore(path)
    camera = store.get("saved")
    assert camera is not None
    assert camera.monitoring_box == box
    assert camera.reassociation_request_id == "kept-receipt"
    assert camera.onvif_xaddr == onvif
    assert (camera.rtsp_port, camera.rtsp_scheme, camera.rtsp_path) == (None, None, None)
    persisted = json.loads(path.read_text(encoding="utf-8"))
    assert len(persisted) == 1 and persisted[0]["camera_id"] == "saved"
    assert persisted[0]["rtsp_path"] is None
    assert "private-secret" not in path.read_text(encoding="utf-8")
    assert "private-secret" not in caplog.text and "user=admin" not in caplog.text
    warnings = [record.getMessage() for record in caplog.records if record.levelname == "WARNING"]
    assert warnings == [
        "camera saved: its saved stream path contained a camera login; removed it, "
        "the stream will be found through ONVIF"
    ]
    caplog.clear()
    assert ConnectedCameraStore(path).get("saved") == camera
    assert not caplog.records


def test_failed_credential_rewrite_retains_sanitized_cameras_until_next_upsert(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "connected.json"
    path.write_text(
        json.dumps(
            [
                {
                    "camera_id": "saved",
                    "ip": "10.0.0.1",
                    "rtsp_port": 8554,
                    "rtsp_scheme": "rtsp",
                    "rtsp_path": "/stream?token=private-secret",
                    "monitoring_access_expires_at": "2026-11-01T12:00:00Z",
                }
            ]
        ),
        encoding="utf-8",
    )
    before = path.read_bytes()

    def fail(_self: ConnectedCameraStore, _cams: dict[str, ConnectedCamera]) -> None:
        raise OSError("disk full")

    with monkeypatch.context() as patch:
        patch.setattr(ConnectedCameraStore, "_persist_candidate", fail)
        store = ConnectedCameraStore(path)

    camera = store.get("saved")
    assert camera is not None
    assert (camera.rtsp_port, camera.rtsp_scheme, camera.rtsp_path) == (None, None, None)
    assert camera.monitoring_access_expires_at == "2026-11-01T12:00:00Z"
    assert path.read_bytes() == before
    assert "could not rewrite" in caplog.text
    assert "private-secret" not in caplog.text

    store.upsert(_cam("other"))
    assert "private-secret" not in path.read_text(encoding="utf-8")
    assert ConnectedCameraStore(path).get("saved") == camera


class TestReleaseViewOnly:
    def test_removes_fenced_duplicates_atomically_and_survives_reload(self, tmp_path):
        path = tmp_path / "connected.json"
        store = ConnectedCameraStore(path)
        store.upsert_many([_cam("one"), _cam("two")])
        store.upsert(replace(_cam("one"), counting_owner="owner"))
        removed = store.remove_view_only(["one", "two"])
        assert {row.camera_id for row in removed} == {"one", "two"}
        assert store.all(include_view_only=True) == []
        assert ConnectedCameraStore(path).all(include_view_only=True) == []

    @pytest.mark.parametrize("invalid", ["counting", "missing"])
    def test_rejects_mixed_requests_without_removing_any_row(self, tmp_path, invalid):
        path = tmp_path / "connected.json"
        store = ConnectedCameraStore(path)
        store.upsert(replace(_cam("view"), counting_owner="owner"))
        store.upsert(_cam("counting", mac="02:00:00:00:00:09"))
        before = path.read_bytes()
        with pytest.raises(ValueError, match="only view_only"):
            store.remove_view_only(["view", invalid])
        assert path.read_bytes() == before
        assert store.get("view") is not None

    def test_failed_persistence_keeps_restrictions(self, tmp_path, monkeypatch):
        path = tmp_path / "connected.json"
        store = ConnectedCameraStore(path)
        view = replace(_cam("view"), counting_owner="owner")
        store.upsert(view)

        def fail(_candidate):
            raise OSError("disk full")

        monkeypatch.setattr(store, "_persist_candidate", fail)
        with pytest.raises(OSError):
            store.remove_view_only(["view"])
        assert store.get("view") == view
        assert ConnectedCameraStore(path).get("view") == view
