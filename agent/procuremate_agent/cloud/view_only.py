"""Validate text-only view receipts; a view never authorizes monitoring."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from procuremate_agent.cloud.state import ConnectedCamera
from procuremate_agent.discovery.identity import normalize_epr, normalize_mac


def view_connection(receipt: dict[str, Any], camera: Any, *, agent_id: str) -> ConnectedCamera:
    """Bind fresh cloud authorization to the exact local hardware observation."""
    try:
        camera_id = str(UUID(receipt["camera_id"]))
        owner = str(UUID(receipt["owner_agent_id"]))
        expires = datetime.fromisoformat(receipt["expires_at"].replace("Z", "+00:00"))
        if owner == agent_id or expires.tzinfo is None or expires <= datetime.now(UTC):
            raise ValueError("camera_view_rejected")
        mac, epr = normalize_mac(receipt.get("mac")), normalize_epr(receipt.get("onvif_epr"))
        local_mac, local_epr = normalize_mac(camera.mac), normalize_epr(camera.onvif_epr)
        if (mac and local_mac and mac != local_mac) or (epr and local_epr and epr != local_epr):
            raise ValueError("camera_view_identity_changed")
        matched = (mac and mac == local_mac) or (epr and epr == local_epr)
        if not matched and (mac or epr or not camera.ip or camera.ip != receipt.get("ip")):
            raise ValueError("camera_view_identity_changed")
        if camera.cloud_provider:
            raise ValueError("camera_view_identity_changed")
        return ConnectedCamera(
            camera_id=camera_id,
            counting_owner=owner,
            mac=camera.mac,
            identity_key=camera.identity_key,
            ip=camera.ip,
            onvif_epr=camera.onvif_epr,
            onvif_xaddr=camera.onvif_xaddr,
        )
    except (KeyError, TypeError, AttributeError):
        raise ValueError("camera_view_rejected") from None
