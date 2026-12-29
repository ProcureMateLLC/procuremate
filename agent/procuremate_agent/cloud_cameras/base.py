"""Cloud camera provider contract.

Each provider authenticates with one vendor's cloud API (using the owner's API
credentials, supplied via agent config) and can: list the account's cameras, and
mint a fresh playable stream URL (RTSP/RTSPS/HLS) for one camera. Stream URLs are
short-lived, so callers fetch a fresh one each time they (re)open a stream.

Providers never log credentials or stream URLs.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol, runtime_checkable


@dataclass(frozen=True)
class CloudCam:
    """A camera in a vendor cloud account (non-secret identity only)."""

    device_id: str
    name: str | None = None
    online: bool = True
    brand: str | None = None
    model: str | None = None


class CloudCameraError(Exception):
    """A provider call failed (auth, network, unsupported device, expired token)."""


@runtime_checkable
class CloudCameraProvider(Protocol):
    """One vendor cloud integration. Implementations are constructed from config
    and are stateless from the caller's view (they manage their own token)."""

    #: Stable short id, e.g. "nest". Used as the cloud_provider key on a camera.
    name: str

    def list_cameras(self) -> list[CloudCam]:
        """All cameras in the linked account. Raises CloudCameraError on failure."""
        ...

    def stream_url(self, device_id: str) -> str:
        """A fresh, playable RTSP/RTSPS/HLS URL for ``device_id``.

        Raises CloudCameraError if the device is unknown, offline, or doesn't
        support streaming. The returned URL carries a short-lived token and must
        never be logged."""
        ...
