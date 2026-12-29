"""Text-only, durable reconnect receipts. No receipt can authorize monitoring."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from procuremate_agent.cloud.state import ConnectedCamera, rtsp_path_has_credentials
from procuremate_agent.discovery.identity import camera_identity


def connection_from_preview(
    camera: Any, stream: Any, *, camera_id: str, monitoring_box: dict[str, float] | None
) -> ConnectedCamera:
    fields: dict[str, Any] = {}
    if not camera.cloud_provider:
        target = urlsplit(stream.video_reference)
        if target.scheme in {"rtsp", "rtsps"}:
            fields = {
                "rtsp_scheme": target.scheme,
                "rtsp_port": target.port or (322 if target.scheme == "rtsps" else 554),
                "rtsp_path": (target.path or "/") + (f"?{target.query}" if target.query else ""),
            }
    common = {
        "camera_id": camera_id,
        "identity_key": camera.identity_key,
        "mac": camera.mac,
        "ip": camera.ip or None,
        "onvif_epr": camera.onvif_epr,
        "onvif_xaddr": camera.onvif_xaddr,
        "cloud_provider": camera.cloud_provider,
        "cloud_device_id": camera.cloud_device_id,
        "monitoring_box": monitoring_box,
    }
    try:
        return ConnectedCamera(**common, **fields)
    except ValueError:
        if not camera.onvif_xaddr:
            raise
        return ConnectedCamera(**common)


def connection_from_receipt(receipt: dict[str, Any], *, agent_id: str) -> ConnectedCamera | None:
    """Fail closed on a malformed/foreign receipt; consume only authenticated HTTPS reads."""
    try:
        if receipt.get("agent_id") != agent_id:
            return None
        request_id = str(UUID(receipt["request_id"]))
        saved_id = str(UUID(receipt["saved_camera_id"]))
        snapshot = receipt["saved_snapshot"]
        connection = receipt["local_connection"]
        if not isinstance(snapshot, dict) or not isinstance(connection, dict):
            return None
        ip = connection["ip"]
        if not ip or ip != snapshot.get("ip_address") or snapshot.get("removed_at"):
            return None
        for local, cloud in (("mac", "mac_address"), ("onvif_epr", "onvif_epr")):
            if connection.get(local) != snapshot.get(cloud):
                return None
        identity = camera_identity(
            mac=connection.get("mac"), onvif_epr=connection.get("onvif_epr"), ip=ip
        )
        if identity != connection.get("identity_key"):
            return None
        onvif = snapshot.get("onvif_service_url")
        if onvif:
            parsed = urlsplit(onvif)
            if (
                parsed.scheme not in {"http", "https"}
                or parsed.hostname != ip
                or parsed.username
                or parsed.password
            ):
                return None
        path = connection.get("rtsp_path")
        if onvif and isinstance(path, str) and rtsp_path_has_credentials(path):
            connection = {**connection, "rtsp_port": None, "rtsp_scheme": None, "rtsp_path": None}
        return ConnectedCamera(
            camera_id=saved_id,
            mac=connection.get("mac"),
            ip=ip,
            identity_key=identity,
            onvif_epr=connection.get("onvif_epr"),
            onvif_xaddr=onvif,
            rtsp_port=connection.get("rtsp_port"),
            rtsp_scheme=connection.get("rtsp_scheme"),
            rtsp_path=connection.get("rtsp_path"),
            reassociation_request_id=request_id,
        )
    except (KeyError, ValueError, TypeError, AttributeError):
        return None
