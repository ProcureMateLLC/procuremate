import subprocess
import sys

import pytest

from procuremate_agent.discovery.neighbors import (
    parse_bsd_arp,
    parse_linux_ip_neigh,
    parse_windows_arp,
    resolve_neighbor_mac,
)


def test_parse_windows_arp_selects_exact_ip_and_normalizes_mac():
    output = """
Interface: 192.168.1.5 --- 0x7
  Internet Address      Physical Address      Type
  192.168.1.4           00-00-00-00-00-00     invalid
  192.168.1.42          00-11-22-33-44-55     dynamic
  192.168.1.99          ff-ff-ff-ff-ff-ff     static
"""

    assert parse_windows_arp(output, "192.168.1.42") == "00:11:22:33:44:55"
    assert parse_windows_arp(output, "192.168.1.4") is None


def test_parse_linux_ip_neigh_selects_lladdr_for_exact_ip():
    output = """
192.168.1.4 dev eth0 FAILED
192.168.1.42 dev eth0 lladdr aa:bb:cc:dd:ee:fe REACHABLE
192.168.1.99 dev eth0 lladdr 01:00:5e:00:00:01 STALE
"""

    assert parse_linux_ip_neigh(output, "192.168.1.42") == "AA:BB:CC:DD:EE:FE"
    assert parse_linux_ip_neigh(output, "192.168.1.4") is None


def test_parse_macos_bsd_arp_selects_exact_ip_and_rejects_incomplete_entry():
    output = """
? (192.168.1.4) at (incomplete) on en0 ifscope [ethernet]
? (192.168.1.42) at a0:b1:c2:d3:e4:f5 on en0 ifscope [ethernet]
? (192.168.1.99) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
"""

    assert parse_bsd_arp(output, "192.168.1.42") == "A0:B1:C2:D3:E4:F5"
    assert parse_bsd_arp(output, "192.168.1.4") is None


def test_parse_macos_bsd_arp_pads_octets_printed_without_leading_zeros():
    # macOS prints `0:11:22:3:44:55`, not `00:11:22:03:44:55`. Any camera with
    # a byte below 0x10 (about one in five) was otherwise saved IP-only.
    output = """
? (192.168.1.42) at 0:11:22:3:44:55 on en0 ifscope [ethernet]
? (192.168.1.43) at 0:1:2:3:4:5:6 on en0 ifscope [ethernet]
? (192.168.1.44) at 0::22:3:44:55 on en0 ifscope [ethernet]
"""

    assert parse_bsd_arp(output, "192.168.1.42") == "00:11:22:03:44:55"
    assert parse_bsd_arp(output, "192.168.1.43") is None
    assert parse_bsd_arp(output, "192.168.1.44") is None


@pytest.mark.parametrize("platform_name", ["win32", "linux", "darwin"])
def test_resolve_neighbor_mac_uses_bounded_platform_command(monkeypatch, platform_name):
    calls: list[tuple[list[str], float]] = []
    outputs = {
        "win32": "  192.168.1.42  00-11-22-33-44-55  dynamic",
        "linux": "192.168.1.42 dev eth0 lladdr 00:11:22:33:44:55 REACHABLE",
        "darwin": "? (192.168.1.42) at 0:11:22:33:44:55 on en0 ifscope [ethernet]",
    }

    def runner(
        command: list[str],
        *,
        capture_output: bool,
        text: bool,
        timeout: float,
        check: bool,
    ) -> subprocess.CompletedProcess[str]:
        assert capture_output is True
        assert text is True
        assert check is False
        calls.append((command, timeout))
        return subprocess.CompletedProcess(command, 0, stdout=outputs[platform_name], stderr="")

    monkeypatch.setattr("procuremate_agent.discovery.neighbors.sys.platform", platform_name)

    assert resolve_neighbor_mac("192.168.1.42", runner=runner) == "00:11:22:33:44:55"
    assert len(calls) == 1
    assert 0 < calls[0][1] <= 3
    # The exact argv matters: macOS rejects `arp -an <host>` with a usage error,
    # so a fake runner that accepts any argv hid that every Mac camera was saved
    # without a MAC and could never be recognised at a new address.
    assert (
        calls[0][0]
        == {
            "win32": ["arp", "-a", "192.168.1.42"],
            "linux": ["ip", "neigh", "show", "192.168.1.42"],
            "darwin": ["arp", "-n", "192.168.1.42"],
        }[platform_name]
    )


@pytest.mark.skipif(sys.platform != "darwin", reason="exercises the real macOS arp binary")
def test_resolve_neighbor_mac_uses_an_invocation_macos_arp_accepts():
    seen: list[subprocess.CompletedProcess[str]] = []

    def recording_runner(command, **kwargs):
        result = subprocess.run(command, **kwargs)
        seen.append(result)
        return result

    resolve_neighbor_mac("127.0.0.1", runner=recording_runner)

    assert len(seen) == 1
    assert "usage:" not in seen[0].stderr.lower()


def test_resolve_neighbor_mac_rejects_unvalidated_ip_without_running_command():
    def runner(*_args, **_kwargs):
        raise AssertionError("runner must not be called")

    assert resolve_neighbor_mac("192.168.1.42; cat /etc/passwd", runner=runner) is None


@pytest.mark.parametrize(
    "failure",
    [
        OSError("command unavailable"),
        subprocess.TimeoutExpired(["ip", "neigh"], timeout=2),
    ],
)
def test_resolve_neighbor_mac_returns_none_on_lookup_failure(failure):
    def runner(*_args, **_kwargs):
        raise failure

    assert resolve_neighbor_mac("192.168.1.42", runner=runner) is None
