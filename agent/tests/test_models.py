import uuid

import pytest
from pydantic import ValidationError

from procuremate_agent.discovery.identity import camera_identity
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod, StreamSource


def test_minimal_discovered_camera_defaults():
    cam = DiscoveredCamera(ip="192.168.1.42", method=DiscoveryMethod.ONVIF)
    assert uuid.UUID(cam.discovery_id)  # auto-generated valid uuid
    assert cam.source is StreamSource.CAMERA
    assert cam.requires_credentials is True
    assert cam.mac is None
    assert cam.onvif_epr is None
    assert cam.identity_key == camera_identity(ip=cam.ip)
    assert cam.open_ports == []


def test_full_discovered_camera_roundtrips():
    cam = DiscoveredCamera(
        ip="192.168.1.42",
        mac="aa-bb-cc-dd-ee-ff",
        onvif_epr=" URN:UUID:ABC ",
        onvif_xaddr="http://192.168.1.42/onvif/device_service",
        manufacturer="Hikvision",
        model="DS-2CD",
        open_ports=[554, 80],
        method=DiscoveryMethod.ONVIF,
        source=StreamSource.NVR_CHANNEL,
    )
    dumped = cam.model_dump()
    assert dumped["manufacturer"] == "Hikvision"
    assert dumped["source"] == "nvr_channel"
    assert dumped["mac"] == "AA:BB:CC:DD:EE:FF"
    assert dumped["onvif_epr"] == "urn:uuid:abc"
    assert dumped["identity_key"] == camera_identity(
        mac=cam.mac,
        onvif_epr=cam.onvif_epr,
        ip=cam.ip,
    )


def test_discovered_camera_discards_non_mac_values_and_uses_epr_identity():
    cam = DiscoveredCamera(
        ip="192.168.1.42",
        mac="urn:uuid:ABC",
        onvif_epr="urn:uuid:ABC",
        method=DiscoveryMethod.ONVIF,
    )
    assert cam.mac is None
    assert cam.identity_key == camera_identity(onvif_epr=cam.onvif_epr, ip=cam.ip)


def test_discovered_cloud_camera_uses_cloud_identity_before_lan_fields():
    cam = DiscoveredCamera(
        ip="nest:42",
        mac="AA:BB:CC:DD:EE:FF",
        onvif_epr="urn:uuid:ABC",
        method=DiscoveryMethod.CLOUD,
        cloud_provider="Nest",
        cloud_device_id="42",
    )
    assert cam.identity_key == camera_identity(
        cloud_provider=cam.cloud_provider,
        cloud_device_id=cam.cloud_device_id,
        mac=cam.mac,
        onvif_epr=cam.onvif_epr,
        ip=cam.ip,
    )


def test_invalid_method_rejected():
    with pytest.raises(ValidationError):
        DiscoveredCamera(ip="192.168.1.42", method="telepathy")  # type: ignore[arg-type]
