"""Tests for combined ONVIF + subnet discovery (dedup, best-effort sources)."""

from __future__ import annotations

import pytest

from procuremate_agent.discovery.cloud_discovery import CloudDiscoveryResult
from procuremate_agent.discovery.combined import (
    CombinedDiscoveryResult,
    discover_cameras,
)
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.subnet_discovery import ScanCoverage


def _onvif_cam(
    ip: str,
    *,
    mac: str | None = None,
    epr: str | None = None,
) -> DiscoveredCamera:
    return DiscoveredCamera(
        ip=ip,
        mac=mac,
        onvif_epr=epr,
        onvif_xaddr=f"http://{ip}/onvif",
        manufacturer="Acme",
        model="RichCam",
        method=DiscoveryMethod.ONVIF,
    )


def _subnet_cam(
    ip: str,
    *,
    mac: str | None = None,
    epr: str | None = None,
) -> DiscoveredCamera:
    return DiscoveredCamera(
        ip=ip,
        mac=mac,
        onvif_epr=epr,
        onvif_xaddr=None,
        open_ports=[554],
        method=DiscoveryMethod.SUBNET,
    )


def test_merges_distinct_hosts():
    cams = discover_cameras(
        onvif=lambda: [_onvif_cam("10.0.0.1")],
        subnet=lambda: [_subnet_cam("10.0.0.2")],
    )
    assert sorted(c.ip for c in cams) == ["10.0.0.1", "10.0.0.2"]


def test_onvif_wins_on_ip_conflict():
    # Same IP from both sources → keep the ONVIF entry (has the xaddr).
    cams = discover_cameras(
        onvif=lambda: [_onvif_cam("10.0.0.5")],
        subnet=lambda: [_subnet_cam("10.0.0.5")],
    )
    assert len(cams) == 1
    assert cams[0].method is DiscoveryMethod.ONVIF
    assert cams[0].onvif_xaddr == "http://10.0.0.5/onvif"


@pytest.mark.parametrize(
    ("onvif_kwargs", "subnet_kwargs"),
    [
        ({"mac": "00:11:22:33:44:55"}, {"mac": "00-11-22-33-44-55"}),
        ({"epr": "urn:uuid:camera-42"}, {"epr": "URN:UUID:CAMERA-42"}),
    ],
)
def test_merges_changed_ip_by_stable_alias_and_preserves_rich_onvif_fields(
    onvif_kwargs: dict[str, str],
    subnet_kwargs: dict[str, str],
) -> None:
    cams = discover_cameras(
        onvif=lambda: [_onvif_cam("10.0.0.9", **onvif_kwargs)],
        subnet=lambda: [_subnet_cam("10.0.0.44", **subnet_kwargs)],
    )

    assert len(cams) == 1
    assert cams[0].ip == "10.0.0.9"
    assert cams[0].onvif_xaddr == "http://10.0.0.9/onvif"
    assert cams[0].manufacturer == "Acme"
    assert cams[0].model == "RichCam"
    assert cams[0].open_ports == [554]
    assert cams[0].method is DiscoveryMethod.ONVIF


def test_carries_exact_subnet_scan_coverage_for_runtime_retention() -> None:
    coverage = ScanCoverage(
        scanned_hosts=frozenset({"10.0.0.20", "10.0.0.21"}),
        cameras=(_subnet_cam("10.0.0.20"),),
    )

    result = discover_cameras(onvif=lambda: [], subnet=lambda: coverage)

    assert isinstance(result, CombinedDiscoveryResult)
    assert result.subnet_scanned_hosts == coverage.scanned_hosts
    assert result.completed_methods == {
        DiscoveryMethod.ONVIF,
        DiscoveryMethod.SUBNET,
        DiscoveryMethod.CLOUD,
    }
    assert [camera.ip for camera in result] == ["10.0.0.20"]


def test_bridge_observation_unions_compatible_alias_components() -> None:
    mac = "00:11:22:33:44:55"
    epr = "urn:uuid:bridge-camera"
    cams = discover_cameras(
        onvif=lambda: [
            _onvif_cam("10.0.0.10", mac=mac),
            _onvif_cam("10.0.0.20", epr=epr),
        ],
        subnet=lambda: [_subnet_cam("10.0.0.30", mac=mac, epr=epr)],
    )

    assert len(cams) == 1
    assert cams[0].mac == mac
    assert cams[0].onvif_epr == epr
    assert cams[0].method is DiscoveryMethod.ONVIF


def test_partial_cloud_result_retains_successes_without_marking_cloud_complete() -> None:
    successful = DiscoveredCamera(
        ip="nest:online",
        method=DiscoveryMethod.CLOUD,
        requires_credentials=False,
        cloud_provider="nest",
        cloud_device_id="online",
    )

    result = discover_cameras(
        onvif=lambda: [],
        subnet=lambda: [],
        cloud=lambda: CloudDiscoveryResult([successful], complete=False),
    )

    assert [camera.identity_key for camera in result] == [successful.identity_key]
    assert DiscoveryMethod.CLOUD not in result.completed_methods


def test_onvif_failure_does_not_suppress_subnet():
    def boom() -> list[DiscoveredCamera]:
        raise RuntimeError("wsd exploded")

    cams = discover_cameras(onvif=boom, subnet=lambda: [_subnet_cam("10.0.0.7")])
    assert [c.ip for c in cams] == ["10.0.0.7"]


def test_subnet_failure_does_not_suppress_onvif():
    def boom() -> list[DiscoveredCamera]:
        raise OSError("socket fail")

    cams = discover_cameras(onvif=lambda: [_onvif_cam("10.0.0.8")], subnet=boom)
    assert [c.ip for c in cams] == ["10.0.0.8"]


def test_both_empty_is_empty():
    assert discover_cameras(onvif=lambda: [], subnet=lambda: []) == []


def test_skipped_subnet_is_incomplete_without_warning(caplog):
    import logging

    with caplog.at_level(logging.INFO):
        result = discover_cameras(onvif=lambda: [], subnet=lambda: None, cloud=lambda: [])
    assert result == []
    assert DiscoveryMethod.SUBNET not in result.completed_methods
    assert DiscoveryMethod.ONVIF in result.completed_methods
    assert "subnet skipped" in caplog.text
    assert not [record for record in caplog.records if record.levelno >= logging.WARNING]
