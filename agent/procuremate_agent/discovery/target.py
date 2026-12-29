"""Bounded explicit-address discovery; no credentials or camera imagery."""

from __future__ import annotations

import errno
import socket
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.neighbors import resolve_neighbor_mac
from procuremate_agent.discovery.subnet_discovery import (
    RTSP_PORTS,
    InterfaceProvider,
    _configured_ipv4_interfaces,
    is_local_camera_address,
)

PortStatus = Literal["open", "refused", "unreachable"]
TargetStatus = Literal[
    "invalid_camera_address",
    "candidate_found",
    "video_service_refused",
    "video_service_unavailable",
    "camera_unreachable",
]


@dataclass(frozen=True)
class TargetResult:
    status: TargetStatus
    camera: DiscoveredCamera | None = None


def probe_port(host: str, port: int, timeout: float) -> PortStatus:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as connection:
        connection.settimeout(timeout)
        try:
            result = connection.connect_ex((host, port))
        except OSError:
            return "unreachable"
    if result == 0:
        return "open"
    if result in {errno.ECONNREFUSED, 10061}:  # Winsock WSAECONNREFUSED
        return "refused"
    return "unreachable"


def inspect_target(
    host: str,
    *,
    interfaces: InterfaceProvider = _configured_ipv4_interfaces,
    probe: Callable[[str, int, float], PortStatus] = probe_port,
    neighbor: Callable[[str], str | None] = resolve_neighbor_mac,
) -> TargetResult:
    """Four 0.6s sockets plus a bounded neighbor lookup, never a subnet sweep.

    HTTPS and Tapo's common service port only establish reachability. Neither
    identifies a brand nor proves that the endpoint speaks ONVIF.
    """
    host = host.strip()
    if not is_local_camera_address(host, interfaces()):
        return TargetResult("invalid_camera_address")
    statuses = {port: probe(host, port, 0.6) for port in (*RTSP_PORTS, 2020, 443)}
    open_ports = [port for port in RTSP_PORTS if statuses[port] == "open"]
    if open_ports:
        return TargetResult(
            "candidate_found",
            DiscoveredCamera(
                ip=host,
                mac=neighbor(host),
                open_ports=open_ports,
                method=DiscoveryMethod.SUBNET,
                requires_credentials=True,
            ),
        )
    if any(statuses[port] == "refused" for port in RTSP_PORTS):
        return TargetResult("video_service_refused")
    if "open" in statuses.values():
        return TargetResult("video_service_unavailable")
    return TargetResult("camera_unreachable")
