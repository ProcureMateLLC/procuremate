"""Typed discovery contract (spec §3.2 / §3.2.1)."""

from __future__ import annotations

import uuid
from enum import StrEnum

from pydantic import BaseModel, Field, model_validator

from procuremate_agent.discovery.identity import camera_identity, normalize_epr, normalize_mac


class DiscoveryMethod(StrEnum):
    ONVIF = "onvif"
    MDNS = "mdns"
    SSDP = "ssdp"
    SUBNET = "subnet"
    USB = "usb"
    NVR = "nvr"
    CLOUD = "cloud"


class StreamSource(StrEnum):
    CAMERA = "camera"
    NVR_CHANNEL = "nvr_channel"


def _new_id() -> str:
    return str(uuid.uuid4())


class DiscoveredCamera(BaseModel):
    """A camera (or NVR channel) found on the LAN. Never carries an RTSP URL."""

    discovery_id: str = Field(default_factory=_new_id)
    ip: str
    mac: str | None = None
    onvif_epr: str | None = None
    identity_key: str = ""
    onvif_xaddr: str | None = None
    manufacturer: str | None = None
    model: str | None = None
    open_ports: list[int] = Field(default_factory=list)
    method: DiscoveryMethod
    requires_credentials: bool = True
    source: StreamSource = StreamSource.CAMERA
    # Cloud cameras (method=CLOUD): the vendor provider key + device id used to
    # mint a fresh stream URL on demand. None for LAN (ONVIF/subnet) cameras.
    cloud_provider: str | None = None
    cloud_device_id: str | None = None

    @model_validator(mode="after")
    def normalize_and_derive_identity(self) -> DiscoveredCamera:
        self.mac = normalize_mac(self.mac)
        self.onvif_epr = normalize_epr(self.onvif_epr)
        self.identity_key = camera_identity(
            cloud_provider=self.cloud_provider,
            cloud_device_id=self.cloud_device_id,
            mac=self.mac,
            onvif_epr=self.onvif_epr,
            ip=self.ip,
        )
        return self
