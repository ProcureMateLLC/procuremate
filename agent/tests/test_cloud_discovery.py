"""Tests for the cloud provider registry + cloud discovery (no network)."""

from __future__ import annotations

from procuremate_agent.cloud_cameras.base import CloudCam, CloudCameraError
from procuremate_agent.cloud_cameras.registry import build_providers
from procuremate_agent.discovery.cloud_discovery import CloudDiscoveryResult, discover_cloud
from procuremate_agent.discovery.models import DiscoveryMethod

# ----- registry -----


def test_registry_empty_without_credentials():
    assert build_providers(env={}) == []


def test_registry_builds_nest_when_configured():
    providers = build_providers(
        env={
            "PROCUREMATE_NEST_PROJECT_ID": "proj",
            "PROCUREMATE_NEST_CLIENT_ID": "cid",
            "PROCUREMATE_NEST_CLIENT_SECRET": "sek",
            "PROCUREMATE_NEST_REFRESH_TOKEN": "rtok",
        }
    )
    assert len(providers) == 1
    assert providers[0].name == "nest"


def test_registry_accepts_bare_nest_env_names():
    providers = build_providers(
        env={
            "NEST_PROJECT_ID": "proj",
            "NEST_CLIENT_ID": "c",
            "NEST_CLIENT_SECRET": "s",
            "NEST_REFRESH_TOKEN": "r",
        }
    )
    assert len(providers) == 1 and providers[0].name == "nest"


def test_registry_needs_all_nest_credentials():
    # Any missing piece (here: no refresh token) → provider not built.
    assert (
        build_providers(
            env={
                "NEST_PROJECT_ID": "proj",
                "NEST_CLIENT_ID": "c",
                "NEST_CLIENT_SECRET": "s",
            }
        )
        == []
    )


# ----- cloud discovery -----


class FakeProvider:
    name = "nest"

    def __init__(self, cams=None, raises=False):
        self._cams = cams or []
        self._raises = raises

    def list_cameras(self):
        if self._raises:
            raise CloudCameraError("boom")
        return self._cams

    def stream_url(self, device_id):  # pragma: no cover - not used here
        return "rtsp://x"


def test_cloud_discovery_maps_cameras():
    prov = FakeProvider(
        [
            CloudCam(device_id="d1", name="Backyard", brand="Google Nest", model="Camera"),
            CloudCam(device_id="d2", name="Garage"),
        ]
    )
    cams = discover_cloud([prov])
    assert len(cams) == 2
    c1 = next(c for c in cams if c.cloud_device_id == "d1")
    assert c1.method is DiscoveryMethod.CLOUD
    assert c1.requires_credentials is False  # pre-authenticated via agent creds
    assert c1.cloud_provider == "nest"
    assert c1.ip == "nest:d1"  # stable synthetic identity


def test_cloud_discovery_one_failing_provider_does_not_abort_others():
    good = FakeProvider([CloudCam(device_id="d9", name="Front")])
    cams = discover_cloud([FakeProvider(raises=True), good])
    assert isinstance(cams, CloudDiscoveryResult)
    assert cams.complete is False
    assert [c.cloud_device_id for c in cams] == ["d9"]


def test_cloud_discovery_empty_providers():
    cams = discover_cloud([])
    assert cams == []
    assert cams.complete is True
