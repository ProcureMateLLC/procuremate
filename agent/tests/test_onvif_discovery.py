from procuremate_agent.discovery.models import DiscoveryMethod
from procuremate_agent.discovery.onvif_discovery import discover_onvif

_NVT = "NetworkVideoTransmitter"


def _no_mac(_ip: str) -> None:
    return None


class _FakeQName:
    """Stand-in for wsdiscovery.QName (only getLocalname is used by the filter)."""

    def __init__(self, localname: str):
        self._localname = localname

    def getLocalname(self) -> str:  # noqa: N802 (lib casing)
        return self._localname


class _FakeService:
    def __init__(
        self,
        xaddrs: list[str],
        types: list[_FakeQName] | None = None,
        epr: str | None = None,
    ):
        self._xaddrs = xaddrs
        # Default to a real ONVIF camera type so camera-path tests stay terse.
        self._types = types if types is not None else [_FakeQName(_NVT)]
        self._epr = epr

    def getXAddrs(self) -> list[str]:
        return self._xaddrs

    def getTypes(self) -> list[_FakeQName]:  # noqa: N802 (lib casing)
        return self._types

    def getEPR(self) -> str | None:  # noqa: N802 (lib casing)
        return self._epr


class _FakeScope:
    """Stand-in for wsdiscovery.Scope: getValue() is the raw scope URI."""

    def __init__(self, value: str):
        self._value = value

    def getValue(self) -> str:  # noqa: N802 (lib casing)
        return self._value


class _ScopedService(_FakeService):
    """A responder that also advertises discovery scopes (the fakes above have none)."""

    def __init__(self, xaddrs: list[str], scopes: list[object] | Exception):
        super().__init__(xaddrs)
        self._scopes = scopes

    def getScopes(self) -> list[object]:  # noqa: N802 (lib casing)
        if isinstance(self._scopes, Exception):
            raise self._scopes
        return self._scopes


def _discover_one(scopes: list[object] | Exception):
    wsd = _FakeWSD([_ScopedService(["http://192.168.1.42/onvif/device_service"], scopes)])
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    assert len(cams) == 1
    return cams[0]


class _FakeWSD:
    def __init__(self, services, second_services=None):
        self._windows = [services, services if second_services is None else second_services]
        self.search_count = 0
        self.start_count = 0
        self.stop_count = 0

    def start(self) -> None:
        self.start_count += 1

    def stop(self) -> None:
        self.stop_count += 1

    def searchServices(self, types=None):  # noqa: N802 (lib casing)
        services = self._windows[self.search_count]
        self.search_count += 1
        return services


def test_discover_maps_xaddrs_to_cameras():
    wsd = _FakeWSD(
        [
            _FakeService(["http://192.168.1.42/onvif/device_service"]),
            _FakeService(["http://192.168.1.50:8000/onvif/device_service"]),
        ]
    )
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    assert wsd.start_count == wsd.stop_count == 1
    assert wsd.search_count == 2
    ips = sorted(c.ip for c in cams)
    assert ips == ["192.168.1.42", "192.168.1.50"]
    assert all(c.method is DiscoveryMethod.ONVIF for c in cams)
    assert all(c.onvif_xaddr is not None for c in cams)


def test_discover_tolerates_zero_responders():
    wsd = _FakeWSD([])
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    assert cams == []
    assert wsd.stop_count == 1  # still cleaned up


def test_discover_skips_services_without_xaddrs():
    wsd = _FakeWSD([_FakeService([])])
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    assert cams == []


def test_discover_stops_wsd_even_if_start_raises():
    class _StartRaisesWSD:
        def __init__(self):
            self.stopped = False

        def start(self):
            raise OSError("socket bind failed")

        def stop(self):
            self.stopped = True

        def searchServices(self, types=None):  # noqa: N802
            return []

    wsd = _StartRaisesWSD()
    import pytest

    with pytest.raises(OSError):
        discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    assert wsd.stopped  # cleanup ran despite start() failing


def test_discover_skips_non_camera_responders():
    """Regression: WS-Discovery is answered by printers/scanners too. Only true
    ONVIF NetworkVideoTransmitters may be returned. (A Lexmark printer at
    192.168.86.48:65001 was being surfaced as a camera and failed validation.)"""
    wsd = _FakeWSD(
        [
            _FakeService(["http://192.168.1.42/onvif/device_service"]),  # real camera
            _FakeService(  # WSD printer — advertises non-camera types
                ["http://192.168.86.48:65001/"],
                types=[_FakeQName("Device"), _FakeQName("PrintDeviceType")],
            ),
            _FakeService(["http://192.168.1.77/x"], types=[]),  # no types → not a camera
        ]
    )
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    ips = sorted(c.ip for c in cams)
    assert ips == ["192.168.1.42"]  # printer + typeless responder filtered out


def test_discover_deduplicates_same_host():
    wsd = _FakeWSD(
        [
            _FakeService(["http://192.168.1.10/onvif/device_service"]),
            _FakeService(
                ["http://192.168.1.10:8000/onvif/device_service"]
            ),  # same camera, 2nd service
            _FakeService(["http://192.168.1.20/onvif/device_service"]),
        ]
    )
    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)
    ips = sorted(c.ip for c in cams)
    assert ips == ["192.168.1.10", "192.168.1.20"]  # 192.168.1.10 appears once


def test_discover_preserves_epr_and_resolved_mac():
    epr = "URN:UUID:7C1A5D61-2848-4A54-B7E3-863C318F28C9"
    wsd = _FakeWSD(
        [
            _FakeService(["http://192.168.1.42/onvif/device_service"], epr=epr),
        ]
    )

    cams = discover_onvif(
        wsd_factory=lambda: wsd,
        neighbor_resolver=lambda ip: "00-11-22-33-44-55" if ip == "192.168.1.42" else None,
    )

    assert len(cams) == 1
    assert cams[0].onvif_epr == epr.casefold()
    assert cams[0].mac == "00:11:22:33:44:55"
    assert cams[0].identity_key == "mac:00:11:22:33:44:55"


def test_discover_unions_two_complete_search_windows_and_keeps_second_only_result():
    first = _FakeService(
        ["http://192.168.1.10/onvif/device_service"],
        epr="urn:uuid:first",
    )
    second_only = _FakeService(
        ["http://192.168.1.20/onvif/device_service"],
        epr="urn:uuid:second-only",
    )
    wsd = _FakeWSD([first], [first, second_only])

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)

    assert wsd.start_count == wsd.stop_count == 1
    assert wsd.search_count == 2
    assert {camera.ip for camera in cams} == {"192.168.1.10", "192.168.1.20"}


def test_discover_deduplicates_changed_address_by_stable_epr_identity():
    epr = "urn:uuid:7c1a5d61-2848-4a54-b7e3-863c318f28c9"
    wsd = _FakeWSD(
        [_FakeService(["http://192.168.1.10/onvif/device_service"], epr=epr)],
        [_FakeService(["http://192.168.1.99/onvif/device_service"], epr=epr.upper())],
    )

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)

    assert len(cams) == 1
    assert cams[0].identity_key == f"onvif:{epr}"


def test_discover_merges_shared_epr_when_only_one_observation_resolves_mac():
    epr = "urn:uuid:shared-camera"
    first_xaddr = "http://192.168.1.10/onvif/device_service"
    later_xaddr = "http://192.168.1.99:8000/onvif/device_service"
    wsd = _FakeWSD(
        [_FakeService([first_xaddr], epr=epr)],
        [_FakeService([later_xaddr], epr=epr)],
    )

    cams = discover_onvif(
        wsd_factory=lambda: wsd,
        neighbor_resolver=lambda ip: "00:11:22:33:44:55" if ip == "192.168.1.10" else None,
    )

    assert len(cams) == 1
    assert cams[0].mac == "00:11:22:33:44:55"
    assert cams[0].onvif_epr == epr
    assert cams[0].ip == "192.168.1.99"
    assert cams[0].onvif_xaddr == later_xaddr


def test_discover_bridge_observation_merges_mac_and_epr_components():
    mac = "00:11:22:33:44:55"
    epr = "urn:uuid:bridge-camera"
    bridge_xaddr = "http://192.168.1.30/onvif/device_service"
    wsd = _FakeWSD(
        [
            _FakeService(["http://192.168.1.10/onvif/device_service"]),
            _FakeService(["http://192.168.1.20/onvif/device_service"], epr=epr),
        ],
        [_FakeService([bridge_xaddr], epr=epr)],
    )
    macs = {
        "192.168.1.10": mac,
        "192.168.1.30": mac,
    }

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=macs.get)

    assert len(cams) == 1
    assert cams[0].mac == mac
    assert cams[0].onvif_epr == epr
    assert cams[0].ip == "192.168.1.30"
    assert cams[0].onvif_xaddr == bridge_xaddr


def test_discover_bridge_never_collapses_conflicting_epr_components():
    mac = "00:11:22:33:44:55"
    first_epr = "urn:uuid:camera-first"
    second_epr = "urn:uuid:camera-second"
    wsd = _FakeWSD(
        [
            _FakeService(
                ["http://192.168.1.10/onvif/device_service"],
                epr=first_epr,
            ),
            _FakeService(
                ["http://192.168.1.20/onvif/device_service"],
                epr=second_epr,
            ),
        ],
        [
            _FakeService(
                ["http://192.168.1.30/onvif/device_service"],
                epr=second_epr,
            )
        ],
    )
    macs = {
        "192.168.1.10": mac,
        "192.168.1.30": mac,
    }

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=macs.get)

    assert wsd.start_count == wsd.stop_count == 1
    assert wsd.search_count == 2
    assert {(camera.mac, camera.onvif_epr) for camera in cams} == {
        (mac, first_epr),
        (mac, second_epr),
    }


def test_discover_enriches_ip_fallback_with_epr_from_later_observation():
    later_epr = "urn:uuid:later-enrichment"
    later_xaddr = "http://192.168.1.42:8000/onvif/device_service"
    wsd = _FakeWSD(
        [_FakeService(["http://192.168.1.42/onvif/device_service"])],
        [_FakeService([later_xaddr], epr=later_epr)],
    )

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)

    assert len(cams) == 1
    assert cams[0].onvif_epr == later_epr
    assert cams[0].identity_key == f"onvif:{later_epr}"
    assert cams[0].onvif_xaddr == later_xaddr


def test_discover_keeps_conflicting_strong_eprs_on_one_ip_separate():
    first_xaddr = "http://192.168.1.42/onvif/device_service"
    second_xaddr = "http://192.168.1.42:8000/onvif/device_service"
    first_epr = "urn:uuid:camera-a"
    second_epr = "urn:uuid:camera-b"
    wsd = _FakeWSD(
        [_FakeService([first_xaddr], epr=first_epr)],
        [_FakeService([second_xaddr], epr=second_epr)],
    )

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)

    assert len(cams) == 2
    assert {camera.identity_key for camera in cams} == {
        f"onvif:{first_epr}",
        f"onvif:{second_epr}",
    }
    assert {camera.onvif_xaddr for camera in cams} == {first_xaddr, second_xaddr}


def test_discover_keeps_conflicting_honest_macs_separate():
    epr = "urn:uuid:cloned-or-stale-epr"
    wsd = _FakeWSD(
        [_FakeService(["http://192.168.1.10/onvif/device_service"], epr=epr)],
        [_FakeService(["http://192.168.1.20/onvif/device_service"], epr=epr)],
    )
    macs = {
        "192.168.1.10": "00:11:22:33:44:55",
        "192.168.1.20": "00:11:22:33:44:66",
    }

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=macs.get)

    assert len(cams) == 2
    assert {camera.identity_key for camera in cams} == {
        "mac:00:11:22:33:44:55",
        "mac:00:11:22:33:44:66",
    }


def test_discover_reads_brand_and_model_from_onvif_scopes():
    """PM-545: before anyone signs in, the advertised name/hardware scopes are the
    only thing that tells a Tapo apart from the other cameras on the network."""
    camera = _discover_one(
        [
            _FakeScope("onvif://www.onvif.org/type/video_encoder"),
            _FakeScope("onvif://www.onvif.org/name/TP-IPC"),
            _FakeScope("onvif://www.onvif.org/hardware/Tapo%20C200"),
            _FakeScope("onvif://www.onvif.org/location/country/us"),
        ]
    )

    assert camera.manufacturer == "TP-IPC"
    assert camera.model == "Tapo C200"


def test_discover_reads_plain_string_scopes():
    camera = _discover_one(
        [
            "onvif://www.onvif.org/name/TP-IPC",
            "onvif://www.onvif.org/hardware/Tapo%20C200",
        ]
    )

    assert (camera.manufacturer, camera.model) == ("TP-IPC", "Tapo C200")


def test_discover_reads_scopes_regardless_of_casing():
    camera = _discover_one([_FakeScope("ONVIF://www.onvif.org/Name/Axis")])

    assert camera.manufacturer == "Axis"
    assert camera.model is None


def test_discover_does_not_repeat_a_name_as_the_model():
    camera = _discover_one(
        [
            _FakeScope("onvif://www.onvif.org/name/C200"),
            _FakeScope("onvif://www.onvif.org/hardware/C200"),
        ]
    )

    assert (camera.manufacturer, camera.model) == ("C200", None)


def test_discover_ignores_location_profile_type_and_empty_scopes():
    camera = _discover_one(
        [
            _FakeScope("onvif://www.onvif.org/location/country/us"),
            _FakeScope("onvif://www.onvif.org/Profile/Streaming"),
            _FakeScope("onvif://www.onvif.org/type/video_encoder"),
            _FakeScope("onvif://www.onvif.org/name/"),
        ]
    )

    assert (camera.manufacturer, camera.model) == (None, None)


def test_discover_keeps_a_camera_whose_scopes_cannot_be_read():
    camera = _discover_one(RuntimeError("malformed scopes"))

    assert camera.ip == "192.168.1.42"
    assert (camera.manufacturer, camera.model) == (None, None)


def test_discover_keeps_a_camera_that_advertises_no_scopes_at_all():
    wsd = _FakeWSD([_FakeService(["http://192.168.1.42/onvif/device_service"])])

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=_no_mac)

    assert len(cams) == 1
    assert (cams[0].manufacturer, cams[0].model) == (None, None)


def test_neighbor_lookup_failure_never_suppresses_camera():
    def lookup_fails(_ip: str) -> str | None:
        raise OSError("neighbor cache unavailable")

    wsd = _FakeWSD(
        [
            _FakeService(
                ["http://192.168.1.42/onvif/device_service"],
                epr="urn:uuid:camera-without-neighbor-entry",
            ),
        ]
    )

    cams = discover_onvif(wsd_factory=lambda: wsd, neighbor_resolver=lookup_fails)

    assert len(cams) == 1
    assert cams[0].mac is None
    assert cams[0].identity_key == "onvif:urn:uuid:camera-without-neighbor-entry"
