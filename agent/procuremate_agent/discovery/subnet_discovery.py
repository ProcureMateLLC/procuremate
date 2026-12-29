"""Stateful RTSP discovery across every configured IPv4 camera network.

The scanner does not need an internet route. It enumerates configured adapters,
uses each interface's real prefix, and probes a bounded round-robin slice on
large networks. Results are cached per host until that exact host is observed
again, so an unscanned slice is never mistaken for a camera miss.
"""

from __future__ import annotations

import socket
import threading
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Interface, IPv4Network

import ifaddr

from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.neighbors import resolve_neighbor_mac
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.discovery.subnet")

# 1,024 hosts / 64 workers × 2 sequential ports × 0.4 s = 12.8 s worst-case
# connect timeout per scan, plus small executor overhead.
MAX_HOSTS_PER_SCAN = 1_024
DEFAULT_MAX_WORKERS = 64
DEFAULT_TIMEOUT_SECONDS = 0.4

#: RTSP ports to probe. 554 is standard; 8554 is the common alternate.
RTSP_PORTS: tuple[int, ...] = (554, 8554)

PortCheck = Callable[[str, int, float], bool]
InterfaceProvider = Callable[[], Iterable[IPv4Interface]]
AdapterProvider = Callable[[], Iterable[ifaddr.Adapter]]


@dataclass(frozen=True)
class ScanCoverage:
    """Cameras returned and the exact hosts observed during this scan cycle."""

    scanned_hosts: frozenset[str]
    cameras: tuple[DiscoveredCamera, ...]


def _configured_ipv4_interfaces(
    *,
    adapters: AdapterProvider = ifaddr.get_adapters,
) -> tuple[IPv4Interface, ...]:
    """Return every configured IPv4 address and its actual network prefix."""
    interfaces: set[IPv4Interface] = set()
    for adapter in adapters():
        for configured_ip in adapter.ips:
            if not configured_ip.is_IPv4 or not isinstance(configured_ip.ip, str):
                continue
            try:
                interfaces.add(IPv4Interface(f"{configured_ip.ip}/{configured_ip.network_prefix}"))
            except ValueError:
                logger.warning(
                    "ignoring invalid IPv4 interface on adapter %s",
                    adapter.name,
                )
    return tuple(
        sorted(
            interfaces,
            key=lambda interface: (int(interface.ip), interface.network.prefixlen),
        )
    )


def _is_scannable_address(address: IPv4Address) -> bool:
    return not (
        address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_unspecified
    )


def _deduplicated_networks(
    interfaces: Iterable[IPv4Interface],
) -> tuple[IPv4Network, ...]:
    """Collapse overlapping CIDRs to their broadest configured network."""
    candidates = {
        interface.network for interface in interfaces if _is_scannable_address(interface.ip)
    }
    broadest_first = sorted(
        candidates,
        key=lambda network: (network.prefixlen, int(network.network_address)),
    )
    retained: list[IPv4Network] = []
    for network in broadest_first:
        if any(network.subnet_of(existing) for existing in retained):
            continue
        retained.append(network)
    return tuple(
        sorted(
            retained,
            key=lambda network: (int(network.network_address), network.prefixlen),
        )
    )


def _tcp_open(host: str, port: int, timeout: float) -> bool:
    connection = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    connection.settimeout(timeout)
    try:
        return connection.connect_ex((host, port)) == 0
    except OSError:
        return False
    finally:
        connection.close()


def is_local_camera_address(host: str, interfaces: Iterable[IPv4Interface]) -> bool:
    """Accept only a unicast peer on a currently configured local subnet."""
    try:
        address = IPv4Address(host.strip())
    except ValueError:
        return False
    configured = tuple(interfaces)
    if address in {interface.ip for interface in configured} or not _is_scannable_address(address):
        return False
    return any(
        address in network
        and address != network.network_address
        and address != network.broadcast_address
        for network in _deduplicated_networks(configured)
    )


class SubnetScanner:
    """Bounded, stateful scanner with per-network cursors and camera cache."""

    def __init__(
        self,
        *,
        interfaces: InterfaceProvider = _configured_ipv4_interfaces,
        hosts: Iterable[str] | None = None,
        ports: Iterable[int] = RTSP_PORTS,
        port_check: PortCheck = _tcp_open,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        host_budget: int = MAX_HOSTS_PER_SCAN,
        max_workers: int = DEFAULT_MAX_WORKERS,
        neighbor_resolver: Callable[[str], str | None] | None = None,
    ) -> None:
        if host_budget <= 0:
            raise ValueError("host_budget must be positive")
        if max_workers <= 0:
            raise ValueError("max_workers must be positive")

        self._interfaces = interfaces
        self._explicit_hosts = self._normalize_explicit_hosts(hosts)
        self._ports = tuple(dict.fromkeys(ports))
        self._port_check = port_check
        self._timeout = timeout
        self._host_budget = host_budget
        self._max_workers = max_workers
        self._neighbor_resolver = neighbor_resolver or resolve_neighbor_mac
        self._network_cursors: dict[IPv4Network, int] = {}
        self._network_turn = 0
        self._explicit_cursor = 0
        self._camera_cache: dict[str, DiscoveredCamera] = {}
        self._priority_hosts: dict[str, None] = {}
        self._priority_lock = threading.Lock()

    def prioritize_host(self, host: str) -> bool:
        """Queue one user-supplied address only when it is on this computer's LAN."""
        if not is_local_camera_address(host, self._interfaces()):
            return False
        with self._priority_lock:
            self._priority_hosts[host.strip()] = None
        return True

    @staticmethod
    def _normalize_explicit_hosts(hosts: Iterable[str] | None) -> tuple[str, ...] | None:
        if hosts is None:
            return None
        unique: dict[IPv4Address, None] = {}
        for host in hosts:
            try:
                address = IPv4Address(host)
            except ValueError:
                logger.warning("ignoring invalid explicit subnet host")
                continue
            if _is_scannable_address(address):
                unique[address] = None
        return tuple(str(address) for address in sorted(unique, key=int))

    def _explicit_shard(self) -> list[str]:
        hosts = self._explicit_hosts
        if not hosts:
            return []
        count = min(self._host_budget, len(hosts))
        selected = [hosts[(self._explicit_cursor + offset) % len(hosts)] for offset in range(count)]
        self._explicit_cursor = (self._explicit_cursor + count) % len(hosts)
        return selected

    def _next_network_host(
        self,
        network: IPv4Network,
        *,
        self_addresses: frozenset[IPv4Address],
        selected: set[str],
    ) -> str | None:
        # Network and broadcast are excluded even for /31 and /32.
        usable_offsets = max(network.num_addresses - 2, 0)
        if usable_offsets == 0:
            return None

        offset = self._network_cursors.get(network, 1)
        for _ in range(usable_offsets):
            if offset >= network.num_addresses - 1:
                offset = 1
            address = IPv4Address(int(network.network_address) + offset)
            offset += 1
            self._network_cursors[network] = offset
            host = str(address)
            if address in self_addresses or host in selected or not _is_scannable_address(address):
                continue
            return host
        return None

    def _network_shard(self) -> list[str]:
        interfaces = tuple(self._interfaces())
        self_addresses = frozenset(interface.ip for interface in interfaces)
        networks = _deduplicated_networks(interfaces)
        if not networks:
            return []

        active_networks = set(networks)
        self._network_cursors = {
            network: cursor
            for network, cursor in self._network_cursors.items()
            if network in active_networks
        }

        start = self._network_turn % len(networks)
        ordered = networks[start:] + networks[:start]
        with self._priority_lock:
            priorities = [
                priority_host
                for priority_host in self._priority_hosts
                if IPv4Address(priority_host) not in self_addresses
                and any(IPv4Address(priority_host) in network for network in networks)
            ]
            selected = priorities[: self._host_budget]
            for priority_host in selected:
                self._priority_hosts.pop(priority_host, None)
        selected_set: set[str] = set(selected)
        while len(selected) < self._host_budget:
            made_progress = False
            for network in ordered:
                next_host = self._next_network_host(
                    network,
                    self_addresses=self_addresses,
                    selected=selected_set,
                )
                if next_host is None:
                    continue
                selected.append(next_host)
                selected_set.add(next_host)
                made_progress = True
                if len(selected) == self._host_budget:
                    break
            if not made_progress:
                break

        self._network_turn = (start + 1) % len(networks)
        return selected

    def _probe(self, hosts: list[str]) -> dict[str, list[int]]:
        def scan(host: str) -> tuple[str, list[int]]:
            open_ports = [
                port for port in self._ports if self._port_check(host, port, self._timeout)
            ]
            return host, open_ports

        if not hosts:
            return {}
        found: dict[str, list[int]] = {}
        with ThreadPoolExecutor(max_workers=min(self._max_workers, len(hosts))) as pool:
            for host, open_ports in pool.map(scan, hosts):
                if open_ports:
                    found[host] = open_ports
        return found

    def scan(self) -> ScanCoverage:
        """Probe one bounded shard and return cameras plus exact host coverage."""
        hosts = (
            self._explicit_shard() if self._explicit_hosts is not None else self._network_shard()
        )
        found = self._probe(hosts)
        # Resolve only hosts that answered RTSP, after probing has populated the
        # neighbor cache. Stable identity lets saved logins survive DHCP changes.
        macs: dict[str, str | None] = {}
        if found:
            with ThreadPoolExecutor(max_workers=min(self._max_workers, len(found))) as pool:
                macs = dict(zip(found, pool.map(self._neighbor_resolver, found), strict=True))

        for host in hosts:
            open_ports = found.get(host)
            if open_ports:
                self._camera_cache[host] = DiscoveredCamera(
                    ip=host,
                    mac=macs.get(host),
                    onvif_xaddr=None,
                    open_ports=open_ports,
                    method=DiscoveryMethod.SUBNET,
                    requires_credentials=True,
                )
            else:
                self._camera_cache.pop(host, None)

        cameras = tuple(
            self._camera_cache[host]
            for host in sorted(
                self._camera_cache,
                key=lambda value: int(IPv4Address(value)),
            )
        )
        logger.info(
            "subnet discovery scanned %d host(s); retaining %d camera(s)",
            len(hosts),
            len(cameras),
        )
        return ScanCoverage(scanned_hosts=frozenset(hosts), cameras=cameras)
