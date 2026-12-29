"""Explicit-address discovery uses synthetic interfaces and sockets only."""

from ipaddress import IPv4Interface

import pytest

from procuremate_agent.discovery.target import inspect_target


@pytest.mark.parametrize("host", ["8.8.8.8", "127.0.0.1", "192.168.1.1", "192.168.1.255", "bad"])
def test_invalid_or_non_camera_address_never_opens_a_socket(host):
    def forbidden(*_args):
        pytest.fail("invalid target reached the network")

    result = inspect_target(
        host,
        interfaces=lambda: [IPv4Interface("192.168.1.1/24")],
        probe=forbidden,
    )
    assert result.status == "invalid_camera_address"
    assert result.camera is None


@pytest.mark.parametrize(
    ("port_status", "expected"),
    [("refused", "video_service_refused"), ("unreachable", "camera_unreachable")],
)
def test_refused_service_is_distinct_from_an_unreachable_camera(port_status, expected):
    result = inspect_target(
        "192.168.1.50",
        interfaces=lambda: [IPv4Interface("192.168.1.1/24")],
        probe=lambda *_: port_status,
    )
    assert result.status == expected
    assert result.camera is None


def test_video_candidate_has_stable_identity_and_only_rtsp_ports():
    result = inspect_target(
        "192.168.1.50",
        interfaces=lambda: [IPv4Interface("192.168.1.1/24")],
        probe=lambda _host, port, _timeout: "open" if port in (554, 2020) else "refused",
        neighbor=lambda _: "AA:BB:CC:DD:EE:FF",
    )
    assert result.status == "candidate_found"
    assert result.camera is not None
    assert result.camera.identity_key == "mac:AA:BB:CC:DD:EE:FF"
    assert result.camera.open_ports == [554]
    assert result.camera.onvif_xaddr is None  # An open port does not prove ONVIF.


def test_https_alone_does_not_claim_a_camera_was_found():
    result = inspect_target(
        "192.168.1.50",
        interfaces=lambda: [IPv4Interface("192.168.1.1/24")],
        probe=lambda _host, port, _timeout: "open" if port == 443 else "unreachable",
    )
    assert result.status == "video_service_unavailable"
