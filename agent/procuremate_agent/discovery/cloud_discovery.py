"""Discover cameras from configured cloud providers (Phase 2).

Lists each provider's account cameras and returns them as ``DiscoveredCamera``s
with method=CLOUD and the provider/device-id needed to mint a stream later. Cloud
cameras are pre-authenticated (the agent holds the vendor API creds), so they
``requires_credentials=False`` — the connect UI shows them ready to preview +
assign, with no per-camera login. Each provider is best-effort.
"""

from __future__ import annotations

from collections.abc import Iterable

from procuremate_agent.cloud_cameras.base import CloudCameraProvider
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.discovery.cloud")


class CloudDiscoveryResult(list[DiscoveredCamera]):
    """List-compatible cloud observations plus provider-set completeness."""

    def __init__(self, cameras: list[DiscoveredCamera], *, complete: bool) -> None:
        super().__init__(cameras)
        self.complete = complete


def discover_cloud(providers: Iterable[CloudCameraProvider]) -> CloudDiscoveryResult:
    cameras: list[DiscoveredCamera] = []
    complete = True
    for provider in providers:
        try:
            cams = provider.list_cameras()
        except Exception as e:  # noqa: BLE001 — one bad provider must not abort others
            logger.warning("cloud provider %s list failed: %s", provider.name, type(e).__name__)
            complete = False
            continue
        for c in cams:
            if not c.device_id:
                continue
            cameras.append(
                DiscoveredCamera(
                    # No LAN IP for a cloud camera; use a stable synthetic id so
                    # the camera_key + cloud row match (provider:device_id).
                    ip=f"{provider.name}:{c.device_id}",
                    onvif_xaddr=None,
                    manufacturer=c.brand,
                    model=c.model,
                    method=DiscoveryMethod.CLOUD,
                    requires_credentials=False,
                    cloud_provider=provider.name,
                    cloud_device_id=c.device_id,
                )
            )
    logger.info("cloud discovery found %d camera(s)", len(cameras))
    return CloudDiscoveryResult(cameras, complete=complete)
