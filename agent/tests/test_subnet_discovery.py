"""Tests for subnet RTSP discovery — pure, no real sockets."""

from __future__ import annotations

from collections.abc import Callable
from ipaddress import IPv4Interface

import ifaddr
import pytest

from procuremate_agent.discovery import subnet_discovery
from procuremate_agent.discovery.models import DiscoveryMethod
from procuremate_agent.discovery.subnet_discovery import (
    ScanCoverage,
    SubnetScanner,
    _configured_ipv4_interfaces,
)


@pytest.fixture(autouse=True)
def no_real_neighbor_commands(monkeypatch):
    monkeypatch.setattr(subnet_discovery, "resolve_neighbor_mac", lambda _host: None)


def test_rtsp_only_camera_keeps_identity_after_dhcp_address_change():
    active = {"10.0.0.2"}
    looked_up: list[str] = []

    def neighbor(host: str) -> str:
        looked_up.append(host)
        return "02-11-22-33-44-55"

    scanner = SubnetScanner(
        hosts=("10.0.0.2", "10.0.0.3"),
        ports=(554,),
        port_check=lambda host, *_args: host in active,
        neighbor_resolver=neighbor,
    )
    before = scanner.scan().cameras[0]
    active.clear()
    active.add("10.0.0.3")
    after = scanner.scan().cameras[0]

    assert before.ip != after.ip
    assert before.identity_key == after.identity_key == "mac:02:11:22:33:44:55"
    assert looked_up == ["10.0.0.2", "10.0.0.3"]


def test_rtsp_camera_without_neighbor_entry_is_still_discovered():
    scanner = SubnetScanner(
        hosts=("10.0.0.2",),
        ports=(554,),
        port_check=lambda *_args: True,
        neighbor_resolver=lambda _host: None,
    )
    camera = scanner.scan().cameras[0]
    assert camera.mac is None
    assert camera.identity_key == "ip:10.0.0.2"


def _interfaces(*values: str) -> Callable[[], tuple[IPv4Interface, ...]]:
    configured = tuple(IPv4Interface(value) for value in values)
    return lambda: configured


def test_configured_ipv4_interfaces_enumerates_every_adapter_without_a_route():
    adapters = [
        ifaddr.Adapter(
            "ethernet",
            "Ethernet",
            [ifaddr.IP("10.20.0.4", 29, "Ethernet")],
        ),
        ifaddr.Adapter(
            "camera-lan",
            "Camera LAN",
            [
                ifaddr.IP("192.168.50.9", 28, "Camera LAN"),
                ifaddr.IP(("fe80::1", 0, 2), 64, "Camera LAN"),
            ],
        ),
    ]

    interfaces = _configured_ipv4_interfaces(adapters=lambda: adapters)

    assert interfaces == (
        IPv4Interface("10.20.0.4/29"),
        IPv4Interface("192.168.50.9/28"),
    )


def test_scanner_uses_real_prefix_lengths_and_every_interface():
    checked: list[str] = []
    scanner = SubnetScanner(
        interfaces=_interfaces("10.20.0.4/29", "192.168.50.9/30"),
        ports=(554,),
        port_check=lambda host, _port, _timeout: not checked.append(host),
        host_budget=32,
        max_workers=1,
    )

    coverage = scanner.scan()

    assert coverage.scanned_hosts == frozenset(
        {
            "10.20.0.1",
            "10.20.0.2",
            "10.20.0.3",
            "10.20.0.5",
            "10.20.0.6",
            "192.168.50.10",
        }
    )
    assert frozenset(checked) == coverage.scanned_hosts


def test_scanner_excludes_loopback_link_local_self_network_and_broadcast():
    scanner = SubnetScanner(
        interfaces=_interfaces(
            "127.0.0.1/30",
            "169.254.10.2/30",
            "10.0.0.1/29",
            "10.0.0.2/29",
        ),
        ports=(554,),
        port_check=lambda *_args: False,
        host_budget=32,
        max_workers=1,
    )

    coverage = scanner.scan()

    assert coverage.scanned_hosts == frozenset({"10.0.0.3", "10.0.0.4", "10.0.0.5", "10.0.0.6"})
    assert "10.0.0.0" not in coverage.scanned_hosts
    assert "10.0.0.7" not in coverage.scanned_hosts


def test_scanner_deduplicates_overlapping_network_hosts():
    checked: list[str] = []
    scanner = SubnetScanner(
        interfaces=_interfaces("10.0.0.1/29", "10.0.0.2/30"),
        ports=(554,),
        port_check=lambda host, _port, _timeout: not checked.append(host),
        host_budget=32,
        max_workers=1,
    )

    coverage = scanner.scan()

    assert len(checked) == len(set(checked))
    assert coverage.scanned_hosts == frozenset({"10.0.0.3", "10.0.0.4", "10.0.0.5", "10.0.0.6"})


def test_large_network_uses_bounded_deterministic_round_robin_shards():
    scanner = SubnetScanner(
        interfaces=_interfaces("10.20.0.1/16"),
        ports=(554,),
        port_check=lambda *_args: False,
        host_budget=3,
        max_workers=1,
    )

    first = scanner.scan()
    second = scanner.scan()

    assert first.scanned_hosts == frozenset({"10.20.0.2", "10.20.0.3", "10.20.0.4"})
    assert second.scanned_hosts == frozenset({"10.20.0.5", "10.20.0.6", "10.20.0.7"})
    assert first.scanned_hosts.isdisjoint(second.scanned_hosts)


def test_prioritized_local_host_is_scanned_immediately_within_budget():
    checked: list[str] = []
    scanner = SubnetScanner(
        interfaces=_interfaces("192.168.86.39/24"),
        ports=(554,),
        port_check=lambda host, _port, _timeout: not checked.append(host),
        host_budget=1,
        max_workers=1,
    )

    assert scanner.prioritize_host("192.168.86.250") is True

    coverage = scanner.scan()

    assert checked == ["192.168.86.250"]
    assert coverage.scanned_hosts == frozenset({"192.168.86.250"})


@pytest.mark.parametrize(
    "host",
    [
        "not-an-address",
        "127.0.0.1",
        "169.254.1.2",
        "8.8.8.8",
        "192.168.86.0",
        "192.168.86.39",
        "192.168.86.255",
    ],
)
def test_prioritized_host_rejects_addresses_outside_the_local_camera_network(host: str):
    scanner = SubnetScanner(
        interfaces=_interfaces("192.168.86.39/24"),
        ports=(554,),
        port_check=lambda *_args: False,
        host_budget=1,
        max_workers=1,
    )

    assert scanner.prioritize_host(host) is False


def test_cached_camera_survives_until_its_own_shard_rescans_and_misses():
    open_hosts = {"10.0.0.2"}
    scanner = SubnetScanner(
        interfaces=_interfaces("10.0.0.1/29"),
        ports=(554,),
        port_check=lambda host, _port, _timeout: host in open_hosts,
        host_budget=2,
        max_workers=1,
    )

    first = scanner.scan()
    open_hosts.clear()
    unscanned = scanner.scan()
    rescanned = scanner.scan()

    assert [camera.ip for camera in first.cameras] == ["10.0.0.2"]
    assert "10.0.0.2" not in unscanned.scanned_hosts
    assert [camera.ip for camera in unscanned.cameras] == ["10.0.0.2"]
    assert "10.0.0.2" in rescanned.scanned_hosts
    assert rescanned.cameras == ()


def test_explicit_hosts_with_rtsp_open_become_subnet_cameras():
    open_map = {("10.0.0.42", 554): True}

    scanner = SubnetScanner(
        hosts=["10.0.0.42", "10.0.0.43"],
        port_check=lambda host, port, _timeout: open_map.get((host, port), False),
    )
    cameras = list(scanner.scan().cameras)

    assert len(cameras) == 1
    camera = cameras[0]
    assert camera.ip == "10.0.0.42"
    assert camera.method is DiscoveryMethod.SUBNET
    assert camera.onvif_xaddr is None
    assert camera.requires_credentials is True
    assert camera.open_ports == [554]


def test_scan_records_all_open_rtsp_ports():
    scanner = SubnetScanner(
        hosts=["10.0.0.9"],
        port_check=lambda host, _port, _timeout: host == "10.0.0.9",
    )
    cameras = list(scanner.scan().cameras)

    assert sorted(cameras[0].open_ports) == [554, 8554]


def test_scan_coverage_is_explicit_when_nothing_is_found():
    scanner = SubnetScanner(
        hosts=["10.0.0.1", "10.0.0.2"],
        port_check=lambda *_args: False,
        max_workers=1,
    )

    coverage = scanner.scan()

    assert coverage == ScanCoverage(
        scanned_hosts=frozenset({"10.0.0.1", "10.0.0.2"}),
        cameras=(),
    )
