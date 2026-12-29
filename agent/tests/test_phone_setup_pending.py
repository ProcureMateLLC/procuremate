from __future__ import annotations

import json
import os
from dataclasses import asdict
from pathlib import Path

import pytest

from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.phone_setup.pending import (
    PendingSetup,
    PendingSetupStore,
    committed_connection,
)

AGENT = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"
CAMERA = "33333333-3333-4333-8333-333333333333"
ROOM = "44444444-4444-4444-8444-444444444444"
BOX = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}


def pending() -> PendingSetup:
    return PendingSetup(
        AGENT,
        SESSION,
        ROOM,
        BOX,
        ConnectedCamera(CAMERA, "AA:BB:CC:DD:EE:FF", ip="192.168.1.50", rtsp_path="/stream1"),
    )


def receipt() -> dict[str, object]:
    return {
        "id": SESSION,
        "agent_id": AGENT,
        "state": "committed",
        "committed_camera_id": CAMERA,
        "prepared": {"camera_id": CAMERA, "room_id": ROOM, "monitoring_box": BOX},
    }


def config() -> list[dict[str, object]]:
    return [{"camera_id": CAMERA, "room_id": ROOM, "monitoring_box": BOX}]


def test_prepared_survives_restart_but_never_enters_counting_store(tmp_path: Path) -> None:
    path = tmp_path / "phone-setup-pending.json"
    store = PendingSetupStore(path)
    store.prepare(pending())
    restored = PendingSetupStore(path).read()
    assert restored == pending()
    assert ConnectedCameraStore(path).all() == []  # Even old code cannot count this journal.
    if os.name == "posix":
        # Windows exposes synthetic mode bits; journal isolation still runs above/below.
        assert path.stat().st_mode & 0o077 == 0
    store.prepare(pending())
    assert store.read() == restored
    other = pending()
    other.room_id = AGENT
    with pytest.raises(ValueError):
        store.prepare(other)
    assert store.read() == restored


@pytest.mark.parametrize(
    "change",
    [
        {"state": "prepared"},
        {"state": "expired"},
        {"agent_id": ROOM},
        {"id": AGENT},
        {"committed_camera_id": ROOM},
        {"prepared": None},
    ],
)
def test_no_counting_without_exact_committed_cloud_receipt(change: dict[str, object]) -> None:
    assert committed_connection(pending(), {**receipt(), **change}, config()) is None


@pytest.mark.parametrize(
    "current",
    [
        None,
        [],
        [{"camera_id": CAMERA, "room_id": SESSION, "monitoring_box": BOX}],
        [{"camera_id": CAMERA, "room_id": ROOM, "monitoring_box": None}],
        config() + config(),
    ],
)
def test_pause_remove_area_change_or_ambiguous_config_never_resumes(
    current: list[dict[str, object]] | None,
) -> None:
    assert committed_connection(pending(), receipt(), current) is None


def test_commit_receipt_records_connection_with_counting_still_off_until_normal_config_sync() -> (
    None
):
    connection = committed_connection(pending(), receipt(), config())
    assert connection == pending().connection
    assert connection is not None and connection.monitoring_box is None


def test_corrupt_pending_is_preserved_and_cannot_be_overwritten(tmp_path: Path) -> None:
    path = tmp_path / "phone-setup-pending.json"
    path.write_text("{broken")
    store = PendingSetupStore(path)
    with pytest.raises(ValueError):
        store.read()
    with pytest.raises(ValueError):
        store.prepare(pending())
    assert path.read_text() == "{broken"


@pytest.mark.parametrize(
    "legacy_path",
    ["/user=admin_password=private-secret_channel=1_stream=0.sdp", "/stream?token=private-secret"],
)
def test_legacy_credential_path_is_sanitized_and_setup_can_finish(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, legacy_path: str
) -> None:
    path = tmp_path / "phone-setup-pending.json"
    record = asdict(pending())
    record["connection"].update(rtsp_path=legacy_path, rtsp_port=8554, rtsp_scheme="rtsp")
    path.write_text(json.dumps({"version": 1, "pending": record}), encoding="utf-8")
    store = PendingSetupStore(path)

    restored = store.read()

    assert restored is not None
    assert restored.session_id == SESSION
    assert restored.monitoring_box == BOX
    assert restored.connection.camera_id == CAMERA
    assert restored.connection.monitoring_box is None
    assert (
        restored.connection.rtsp_path,
        restored.connection.rtsp_port,
        restored.connection.rtsp_scheme,
    ) == (None, None, None)
    assert "private-secret" not in path.read_text(encoding="utf-8")
    assert "private-secret" not in caplog.text
    assert "user=admin" not in caplog.text
    assert store.read() == restored
    store.prepare(restored)
    store.clear(SESSION)
    assert store.read() is None


def test_failed_legacy_rewrite_returns_safe_pending_and_retries_on_next_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "phone-setup-pending.json"
    record = asdict(pending())
    record["connection"]["rtsp_path"] = "/stream?token=private-secret"
    path.write_text(json.dumps({"version": 1, "pending": record}), encoding="utf-8")
    store = PendingSetupStore(path)
    before = path.read_bytes()

    def fail(_pending: PendingSetup | None) -> None:
        raise OSError("disk full")

    with monkeypatch.context() as patch:
        patch.setattr(store, "_write", fail)
        restored = store.read()

    assert restored is not None and restored.connection.rtsp_path is None
    assert path.read_bytes() == before
    assert "could not rewrite" in caplog.text
    assert SESSION in caplog.text
    assert "private-secret" not in caplog.text
    assert store.read() == restored
    assert "private-secret" not in path.read_text(encoding="utf-8")


def test_journal_rejects_credentials_and_counting_settings(tmp_path: Path) -> None:
    for field, value in (
        ("onvif_xaddr", "http://user:password@192.168.1.50/"),
        ("monitoring_box", BOX),
        ("counting_owner", AGENT),
    ):
        record = pending()
        setattr(record.connection, field, value)
        with pytest.raises(ValueError):
            PendingSetupStore(tmp_path / field).prepare(record)


def test_clear_is_session_scoped(tmp_path: Path) -> None:
    path = tmp_path / "phone-setup-pending.json"
    store = PendingSetupStore(path)
    store.prepare(pending())
    store.clear(AGENT)
    assert store.read() == pending()
    store.clear(SESSION)
    assert store.read() is None
    assert json.loads(path.read_text()) is None
