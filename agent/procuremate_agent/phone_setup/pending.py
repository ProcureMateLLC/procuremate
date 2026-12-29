"""A setup journal is not a connected-camera store and never authorizes counting."""

from __future__ import annotations

import json
import os
import tempfile
import threading
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from procuremate_agent.cloud.state import (
    ConnectedCamera,
    normalized_monitoring_box,
    rtsp_path_has_credentials,
)
from procuremate_agent.phone_setup.tls import private_ipv4
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.phone_setup.pending")


@dataclass
class PendingSetup:
    agent_id: str
    session_id: str
    room_id: str
    monitoring_box: dict[str, float]
    connection: ConnectedCamera

    def validate(self) -> None:
        for value in (self.agent_id, self.session_id, self.room_id, self.connection.camera_id):
            if str(UUID(value)) != value:
                raise ValueError("invalid setup identity")
        normalized_monitoring_box(self.monitoring_box)
        if self.monitoring_box["width"] >= 0.95 and self.monitoring_box["height"] >= 0.95:
            raise ValueError("draw a watched area")
        camera = replace(self.connection)  # Revalidate even a mutated dataclass.
        if (
            camera.monitoring_box is not None
            or camera.counting_owner is not None
            or camera.cloud_provider
            or camera.cloud_device_id
            or not camera.ip
            or not private_ipv4(camera.ip)
        ):
            raise ValueError("pending setup cannot count or reference a remote camera")
        if camera.onvif_xaddr:
            target = urlsplit(camera.onvif_xaddr)
            if (
                target.scheme not in {"http", "https"}
                or target.hostname != camera.ip
                or target.username
                or target.password
                or target.query
                or target.fragment
            ):
                raise ValueError("pending setup must not contain credentials")


class PendingSetupStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.RLock()

    def read(self) -> PendingSetup | None:
        with self._lock:
            try:
                # A damaged journal must not be silently replaced on a retry.
                if self.path.stat().st_size > 16384:
                    raise ValueError("setup journal is invalid")
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if raw is None:
                    return None
                if (
                    not isinstance(raw, dict)
                    or set(raw) != {"version", "pending"}
                    or raw["version"] != 1
                ):
                    raise ValueError("setup journal is invalid")
                fields = dict(raw["pending"])
                connection = dict(fields["connection"])
                saved_path = connection.get("rtsp_path")
                sanitized = isinstance(saved_path, str) and rtsp_path_has_credentials(saved_path)
                if sanitized:
                    connection.update(rtsp_path=None, rtsp_port=None, rtsp_scheme=None)
                fields["connection"] = ConnectedCamera(**connection)
                result = PendingSetup(**fields)
                result.validate()
                if sanitized:
                    try:
                        self._write(result)
                    except OSError:
                        logger.warning(
                            "setup session %s: could not rewrite its saved stream path; "
                            "sanitized it in memory, the next read will retry",
                            result.session_id,
                        )
                    else:
                        logger.warning(
                            "setup session %s: removed a camera login from its saved stream path",
                            result.session_id,
                        )
                return result
            except FileNotFoundError:
                return None
            except (TypeError, KeyError, AttributeError, ValueError) as error:
                raise ValueError("setup journal is invalid; retain it for recovery") from error

    def _write(self, pending: PendingSetup | None) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.path.parent,
                prefix=f".{self.path.name}.",
                delete=False,
            ) as output:
                temporary_path = Path(output.name)
                json.dump(
                    {"version": 1, "pending": asdict(pending)} if pending else None,
                    output,
                    allow_nan=False,
                )
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary_path, self.path)
        finally:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)

    def prepare(self, pending: PendingSetup) -> None:
        pending.validate()
        with self._lock:
            existing = self.read()
            if existing is not None and existing != pending:
                raise ValueError("another prepared setup needs reconciliation")
            self._write(pending)

    def clear(self, session_id: str) -> None:
        with self._lock:
            existing = self.read()
            if existing is not None and existing.session_id == session_id:
                self._write(None)


def committed_connection(
    pending: PendingSetup, receipt: dict[str, Any], config: list[dict[str, Any]] | None
) -> ConnectedCamera | None:
    """A receipt plus fresh authoritative config can remember a connection.

    Its area remains unset: the existing Agent config synchronization owns the
    transition to monitoring, preventing a receipt racing Pause from resuming it.
    """
    pending.validate()
    prepared = receipt.get("prepared")
    if (
        receipt.get("id") != pending.session_id
        or receipt.get("agent_id") != pending.agent_id
        or receipt.get("state") != "committed"
        or receipt.get("committed_camera_id") != pending.connection.camera_id
        or prepared
        != {
            "camera_id": pending.connection.camera_id,
            "room_id": pending.room_id,
            "monitoring_box": pending.monitoring_box,
        }
        or config is None
    ):
        return None
    matching = [row for row in config if row.get("camera_id") == pending.connection.camera_id]
    if (
        len(matching) != 1
        or matching[0].get("room_id") != pending.room_id
        or matching[0].get("monitoring_box") != pending.monitoring_box
    ):
        return None
    return replace(pending.connection, monitoring_box=None)
