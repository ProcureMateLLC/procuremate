"""Best-effort same-link MAC lookup through platform neighbor caches."""

from __future__ import annotations

import ipaddress
import re
import subprocess
import sys
from collections.abc import Callable

from procuremate_agent.discovery.identity import normalize_mac

_COMMAND_TIMEOUT_SECONDS = 2.0
_BSD_ARP_ENTRY = re.compile(r"\((?P<ip>[^)]+)\)\s+at\s+(?P<mac>\S+)")

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def parse_windows_arp(output: str, ip: str) -> str | None:
    """Extract one exact IP's MAC from Windows ``arp -a`` output."""
    for line in output.splitlines():
        fields = line.split()
        if len(fields) >= 2 and fields[0] == ip:
            return normalize_mac(fields[1])
    return None


def parse_linux_ip_neigh(output: str, ip: str) -> str | None:
    """Extract one exact IP's MAC from Linux ``ip neigh`` output."""
    for line in output.splitlines():
        fields = line.split()
        if not fields or fields[0] != ip:
            continue
        try:
            lladdr_index = fields.index("lladdr")
            candidate = fields[lladdr_index + 1]
        except (ValueError, IndexError):
            return None
        return normalize_mac(candidate)
    return None


def parse_bsd_arp(output: str, ip: str) -> str | None:
    """Extract one exact IP's MAC from macOS/BSD ``arp -n`` output."""
    for line in output.splitlines():
        match = _BSD_ARP_ENTRY.search(line)
        if match is not None and match.group("ip") == ip:
            mac = match.group("mac")
            octets = mac.split(":")
            # BSD arp drops each octet's leading zero (`0:11:22:3:44:55`).
            if len(octets) == 6 and all(1 <= len(octet) <= 2 for octet in octets):
                mac = ":".join(octet.zfill(2) for octet in octets)
            return normalize_mac(mac)
    return None


def resolve_neighbor_mac(
    ip: str,
    runner: CommandRunner = subprocess.run,
) -> str | None:
    """Return a cached same-link MAC, or ``None`` when unavailable.

    Commands receive only a validated IP as a separate argument and have a short
    timeout. Neighbor-cache misses and platform command failures are expected.
    """
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return None

    command: list[str]
    parser: Callable[[str, str], str | None]
    if sys.platform == "win32" and address.version == 4:
        command = ["arp", "-a", ip]
        parser = parse_windows_arp
    elif sys.platform.startswith("linux"):
        command = ["ip", "neigh", "show", ip]
        parser = parse_linux_ip_neigh
    elif (
        sys.platform == "darwin"
        or sys.platform.startswith("freebsd")
        or sys.platform.startswith("openbsd")
        or sys.platform.startswith("netbsd")
    ) and address.version == 4:
        # `-a` lists the whole table and cannot be combined with a host: macOS
        # prints its usage and exits 1, which left every Mac camera IP-only.
        command = ["arp", "-n", ip]
        parser = parse_bsd_arp
    else:
        return None

    try:
        result = runner(
            command,
            capture_output=True,
            text=True,
            timeout=_COMMAND_TIMEOUT_SECONDS,
            check=False,
        )
    except Exception:  # noqa: BLE001 — lookup failure is an expected best-effort miss
        return None

    if result.returncode != 0 or not isinstance(result.stdout, str):
        return None
    return normalize_mac(parser(result.stdout, ip))
