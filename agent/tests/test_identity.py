from procuremate_agent.discovery.identity import (
    camera_aliases,
    camera_identity,
    normalize_epr,
    normalize_mac,
)


def test_normalize_mac_accepts_real_device_addresses():
    assert normalize_mac("aa-bb-cc-dd-ee-ff") == "AA:BB:CC:DD:EE:FF"
    assert normalize_mac("aabbccddeeff") == "AA:BB:CC:DD:EE:FF"
    assert normalize_mac(" 02:00:00:00:00:01 ") == "02:00:00:00:00:01"


def test_normalize_mac_rejects_non_device_addresses():
    assert normalize_mac(None) is None
    assert normalize_mac("") is None
    assert normalize_mac("urn:uuid:ABC") is None
    assert normalize_mac("AA:BB") is None
    assert normalize_mac("00:00:00:00:00:00") is None
    assert normalize_mac("FF:FF:FF:FF:FF:FF") is None
    assert normalize_mac("01:00:5E:00:00:01") is None


def test_normalize_epr_strips_and_casefolds():
    assert normalize_epr(" urn:uuid:ABC ") == "urn:uuid:abc"
    assert normalize_epr(None) is None
    assert normalize_epr("  ") is None


def test_camera_identity_uses_stable_precedence():
    assert camera_identity(cloud_provider="nest", cloud_device_id="42") == "cloud:nest:42"
    assert camera_identity(onvif_epr="urn:uuid:ABC") == "onvif:urn:uuid:abc"
    assert camera_identity(ip="10.0.0.8") == "ip:10.0.0.8"
    assert (
        camera_identity(
            cloud_provider="nest",
            cloud_device_id="42",
            mac="AA:BB:CC:DD:EE:FF",
            onvif_epr="urn:uuid:ABC",
            ip="10.0.0.8",
        )
        == "cloud:nest:42"
    )
    assert (
        camera_identity(
            mac="aa-bb-cc-dd-ee-ff",
            onvif_epr="urn:uuid:ABC",
            ip="10.0.0.8",
        )
        == "mac:AA:BB:CC:DD:EE:FF"
    )
    assert camera_identity(onvif_epr="urn:uuid:ABC", ip="10.0.0.8") == "onvif:urn:uuid:abc"


def test_camera_aliases_returns_each_valid_identity_once_in_precedence_order():
    assert camera_aliases(
        cloud_provider=" Nest ",
        cloud_device_id=" 42 ",
        mac="aa-bb-cc-dd-ee-ff",
        onvif_epr="URN:UUID:ABC",
        ip=" 10.0.0.8 ",
    ) == [
        "cloud:nest:42",
        "mac:AA:BB:CC:DD:EE:FF",
        "onvif:urn:uuid:abc",
        "ip:10.0.0.8",
    ]
